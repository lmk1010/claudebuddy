/**
 * 用量统计。
 *
 * 数据源只有一处：这个环境自己 configDir 下的 projects/＊/＊.jsonl。
 * 本地只读，不联网、不写、不发任何东西 —— 这是这个栏目最重要的性质：
 * 它统计的是**已经发生的事**，而不是去问服务端要数据。
 *
 * ── 一个必须处理的坑：重复记录 ──────────────────────────────
 * 一条助手消息如果带多个内容块（文本 + 工具调用），会被写成多行，
 * 每行的 message.usage 都一模一样。实测 14146 行里有 8096 行是重复。
 * 直接累加会让 token 虚高两倍多，所以必须按 message.id 去重。
 *
 * 会话次数同理：按 (sessionId, requestId) 去重才是「真实的请求次数」；
 * 按 message.id 去重得到的是「助手消息条数」。两者都报，但要说清是哪个。
 */

const fs = require("fs");
const path = require("path");

/**
 * 官方 API 价格（美元 / 每百万 token）。
 *
 * 这是**换算展示**用的，不是用户实际账单 —— Pro/Max 订阅是包月的。
 * 界面上必须写明这句话，否则会让人误以为自己在被按量计费。
 *
 * 不同模型价格差好几倍，所以按模型名匹配；认不出来的模型用 opus 那档，
 * 宁可估高一点，也不要让人以为便宜。
 */
const PRICING = {
  opus: { input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 },
  sonnet: { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 },
  haiku: { input: 0.8, cacheWrite: 1, cacheRead: 0.08, output: 4 },
};

function priceOf(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("haiku")) return PRICING.haiku;
  if (m.includes("sonnet")) return PRICING.sonnet;
  return PRICING.opus;
}

/** 把一行记录的 usage 折成四个量，并按价格换算成美元 */
function costOf(usage, model) {
  const p = priceOf(model);
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const usd =
    (input * p.input + output * p.output + cacheRead * p.cacheRead + cacheWrite * p.cacheWrite) / 1_000_000;
  return { input, output, cacheRead, cacheWrite, usd };
}

/** 本地日期键 YYYY-MM-DD（用本机时区，跟用户看日历的方式一致） */
function dayKey(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 解析单个会话文件，返回**已归一化**的记录数组。
 *
 * 拆出来是为了缓存：同一个文件不重复解析。按 (mtime, size) 判断有没有变，
 * 没变就直接用上次的结果 —— 实测 17 天、58 个会话要读 3.6 秒，
 * 每次切页面都这样是没法用的。
 */
const fileCache = new Map(); // full -> { mtimeMs, size, records }

function recordsOf(full) {
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    return null;
  }
  // 太大的文件直接跳过，宁可少算也不要把界面卡死
  if (st.size > 200 * 1024 * 1024) return null;

  const hit = fileCache.get(full);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.records;

  let text;
  try {
    text = fs.readFileSync(full, "utf8");
  } catch {
    return null;
  }

  const records = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const m = r.message;
    const u = m && m.usage;
    if (!u) continue;
    if (m.model === "<synthetic>") continue;
    const ts = Date.parse(r.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    records.push({
      ts,
      // 去重键：同一条消息只算一次（一条消息多个内容块会写成多行）
      mid: m.id || r.uuid || null,
      sid: r.sessionId || r.session_id || null,
      reqId: r.requestId || null,
      usage: u,
      model: m.model || "unknown",
      /**
       * 耗时样本。
       *
       * 实测（3001 条记录）：`message.durationMs` 和 `root.durationMs` 都是 0，
       * 只有 `thinkingDurationMs` 有值（839/3001 条）。也就是说 CLI **不记录**
       * 生成耗时，我们手上唯一的时间信号是「思考耗时」。
       *
       * 所以这个字段只用于 thinkingDurationMs，算出来的速度是
       * **「思考阶段每秒产出多少 token」**，不是全速生成速度 ——
       * 界面上必须按这个口径写，写成「输出速度」就是虚报。
       */
      thinkMs: Number(r.thinkingDurationMs) || 0,
    });
  }
  fileCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, records });
  return records;
}

/**
 * 扫一个环境目录，按天聚合。
 *
 * @param {object} opts
 * @param {string} opts.dir       configDir 的绝对路径（已经由调用方校验过）
 * @param {number} opts.sinceMs   只统计这个时刻之后的记录
 * @param {number} opts.untilMs   统计到这一刻（含）
 */
function aggregate({ dir, sinceMs = 0, untilMs = Date.now() } = {}) {
  const projects = path.join(dir, "projects");
  const empty = {
    days: [],
    totals: { tokens: 0, usd: 0, messages: 0, requests: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
    cacheHitRate: null,
    models: [],
    sessions: 0,
  };
  let entries;
  try {
    entries = fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return empty;
  }

  /** day -> 当天累计 */
  const days = new Map();
  /** 去重：同一条消息只算一次 */
  const seenMsg = new Set();
  /** 去重：同一次 API 请求只算一次（跨文件也要去重，resume 会产生副本） */
  const seenReq = new Set();
  const models = new Map();
  const sessions = new Set();

  const bucketOf = (key) => {
    let b = days.get(key);
    if (!b) {
      b = {
        day: key,
        tokens: 0,
        usd: 0,
        messages: 0,
        requests: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessions: new Set(),
        /** 输出 tok/s 的样本：只累加时长，最后除 */
        outTokens: 0,
        ms: 0,
      };
      days.set(key, b);
    }
    return b;
  };

  for (const d of entries) {
    const pdir = path.join(projects, d.name);
    let files;
    try {
      files = fs.readdirSync(pdir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(pdir, f);
      const records = recordsOf(full);
      if (!records) continue;
      const fallbackSid = f.replace(/\.jsonl$/, "");

      for (const rec of records) {
        if (rec.ts < sinceMs || rec.ts > untilMs) continue;

        if (rec.mid) {
          if (seenMsg.has(rec.mid)) continue;
          seenMsg.add(rec.mid);
        }

        const sid = rec.sid || fallbackSid;
        const c = costOf(rec.usage, rec.model);
        const b = bucketOf(dayKey(rec.ts));

        b.tokens += c.input + c.output + c.cacheRead + c.cacheWrite;
        b.input += c.input;
        b.output += c.output;
        b.cacheRead += c.cacheRead;
        b.cacheWrite += c.cacheWrite;
        b.usd += c.usd;
        b.messages += 1;
        b.sessions.add(sid);
        sessions.add(sid);

        /**
         * 思考阶段的速度：只统计有 thinkingDurationMs 的那部分记录。
         *
         * 分母是「思考耗时」，分子是这些记录各自的输出 token。
         * 样本少的时候这个数会很飘，所以前端只在有值时才显示，并标明口径。
         */
        if (rec.thinkMs > 0 && c.output > 0) {
          b.outTokens += c.output;
          b.ms += rec.thinkMs;
        }

        if (rec.reqId) {
          if (seenReq.has(rec.reqId)) continue;
          seenReq.add(rec.reqId);
          b.requests += 1;
        }

        const mm = models.get(rec.model) || { model: rec.model, tokens: 0, usd: 0, messages: 0 };
        mm.tokens += c.input + c.output + c.cacheRead + c.cacheWrite;
        mm.usd += c.usd;
        mm.messages += 1;
        models.set(rec.model, mm);
      }
    }
  }

  const out = [...days.values()]
    .sort((a, b) => (a.day < b.day ? -1 : 1))
    .map((b) => ({
      day: b.day,
      tokens: b.tokens,
      usd: Number(b.usd.toFixed(4)),
      messages: b.messages,
      requests: b.requests,
      input: b.input,
      output: b.output,
      cacheRead: b.cacheRead,
      cacheWrite: b.cacheWrite,
      sessions: b.sessions.size,
      tps: b.ms > 0 ? Number((b.outTokens / (b.ms / 1000)).toFixed(1)) : null,
    }));

  const totals = out.reduce(
    (a, d) => ({
      tokens: a.tokens + d.tokens,
      usd: a.usd + d.usd,
      messages: a.messages + d.messages,
      requests: a.requests + d.requests,
      input: a.input + d.input,
      output: a.output + d.output,
      cacheRead: a.cacheRead + d.cacheRead,
      cacheWrite: a.cacheWrite + d.cacheWrite,
    }),
    { tokens: 0, usd: 0, messages: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  totals.usd = Number(totals.usd.toFixed(4));

  /**
   * 缓存命中率 = 读缓存 / (读缓存 + 写缓存 + 未缓存输入)。
   *
   * 分母刻意不含输出 token —— 输出本来就不会命中缓存，
   * 放进分母只会让命中率看起来永远偏低。
   */
  const denom = totals.cacheRead + totals.cacheWrite + totals.input;
  const cacheHitRate = denom > 0 ? Number(((totals.cacheRead / denom) * 100).toFixed(1)) : null;

  return {
    days: out,
    totals,
    cacheHitRate,
    models: [...models.values()].sort((a, b) => b.tokens - a.tokens),
    sessions: sessions.size,
  };
}

/**
 * 批量读若干会话的「当前上下文占用」。
 *
 * ── 为什么不复用 aggregate ──────────────────────────
 * 侧栏每 3 秒就要刷新一次所有会话的读数。aggregate 会扫整个目录下所有文件，
 * 30 个会话就是几秒 —— 那是打开统计页才付得起的代价，不能拿来画侧栏。
 *
 * 这里只读**每个文件末尾 256KB**，倒着找最后一条带 usage 的记录：
 *   · 一次 read 就够，不解析整份历史
 *   · 断头行（从中间切开的）直接跳过
 *   · 读不到就返回 null，侧栏不画条 —— 不编一个数
 *
 * @param {string} dir    configDir 绝对路径
 * @param {string[]} ids  会话 id（= jsonl 文件名，不含扩展名）
 * @returns {Record<string, {input:number,model:string|null}>}
 */
function contextOf(dir, ids) {
  const out = {};
  if (!dir || !Array.isArray(ids) || ids.length === 0) return out;
  const projects = path.join(dir, "projects");
  let dirs;
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }

  const want = new Set(ids.filter((x) => typeof x === "string" && /^[\w-]{8,}$/.test(x)));
  if (want.size === 0) return out;

  const TAIL = 256 * 1024;
  for (const d of dirs) {
    const pdir = path.join(projects, d.name);
    let files;
    try {
      files = fs.readdirSync(pdir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const id = f.slice(0, -6);
      if (!want.has(id)) continue;
      want.delete(id);

      const full = path.join(pdir, f);
      let tail = "";
      try {
        const st = fs.statSync(full);
        const start = Math.max(0, st.size - TAIL);
        const fd = fs.openSync(full, "r");
        try {
          const buf = Buffer.alloc(Math.min(TAIL, st.size));
          fs.readSync(fd, buf, 0, buf.length, start);
          tail = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        out[id] = null;
        continue;
      }

      // 倒着找最后一条有 usage 的助手记录
      const lines = tail.split("\n");
      let found = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.startsWith("{") || !line.includes('"usage"')) continue;
        try {
          const r = JSON.parse(line);
          const m = r.message;
          if (!m || !m.usage || m.model === "<synthetic>") continue;
          const u = m.usage;
          found = {
            input:
              (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            model: m.model || null,
          };
          break;
        } catch {
          /* 断头行：从中间切开的 JSON，跳过 */
        }
      }
      out[id] = found;
      if (want.size === 0) break;
    }
    if (want.size === 0) break;
  }
  return out;
}

module.exports = {
  aggregate,
  contextOf,
  priceOf,
  PRICING,
  /** 清掉会话记录解析缓存（删了会话记录后必须调，否则还拿着旧内容） */
  dropCache: () => fileCache.clear(),
};
