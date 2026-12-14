/*
 * 托管实例 —— 每个环境一个 mihomo 进程，只绑一个节点。
 *
 * 这是「一个客户端搞定全部隔离 IP」的核心：
 *
 *   订阅节点 → 生成本实例的极简配置 → 独立 `-d` 目录 + 独立端口 → 环境走这个端口
 *
 * 为什么必须独立进程，而不是在用户的 Clash 里加 listeners：
 *   · 不用用户手写 YAML、不用重启他的代理、不会把他的配置改坏
 *   · 一个节点挂了不会拖垮其他环境
 *   · 不碰系统代理，本机流量完全不受影响
 *
 * 已验证：两个实例的出口 IP 可以完全不同（见开发记录）。
 */

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const { spawn, execFile, execFileSync } = require("node:child_process");

const kernel = require("./kernel.cjs");
const subs = require("./subscription.cjs");

/**
 * TUN 检测（只读）。故意用一个方向的依赖：tun.cjs 不认识 instances，
 * 所以不会绕成循环。
 */
let tunModule = null;
try {
  tunModule = require("./tun.cjs");
} catch {
  /* 拿不到就不绑网卡，退化成旧行为，不影响启动 */
}

/** 端口从 7950 起 —— 避开 7890/7891 这些各代理软件的默认值 */
const PORT_BASE = 7950;
/** 控制端口另开一段，避免和 mixed-port 抢 */
const CTL_BASE = 8450;

/**
 * 在出口层直接拒绝的遥测域名。
 *
 * 环境变量能关掉绝大部分上报（CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC），
 * 但那是「客户端愿意遵守」的一层；版本升级、开关改名、继承漏一项，都能让它失效。
 * 出口是我们自己的 mihomo 实例，规则写死在这里就没人能绕过去 —— 这是第二道。
 *
 * 域名是从 2.1.322 / 2.1.346 的二进制字符串表里核对过的：
 *   · Sentry 错误上报：o1158394.ingest.us.sentry.io（后缀 sentry.io）
 *   · GrowthBook 特性开关：cdn.growthbook.io（后缀 growthbook.io）
 * 事件日志与 RUM 走 api.anthropic.com 自己的路径，不能按域名拦 ——
 * 拦了会把模型请求一起打断，那边只能靠环境变量。
 */
const TELEMETRY_BLOCK_RULES = [
  "DOMAIN-SUFFIX,sentry.io,REJECT",
  "DOMAIN-SUFFIX,ingest.us.sentry.io,REJECT",
  "DOMAIN-SUFFIX,growthbook.io,REJECT",
  "DOMAIN-SUFFIX,statsig.com,REJECT",
  "DOMAIN-SUFFIX,statsigapi.net,REJECT",
];

/**
 * 跨进程锁。
 *
 * `running` 这个 Map 只在**本进程内**有效。同时开两个应用窗口（开发版 + 安装版，
 * 用户双击两次图标）时，两边都会给同一个出口跑 managedBoot —— 各自看到的
 * `running` 都是空的，于是第二个也会启动一个实例。
 *
 * 实测后果不是「多一个进程」这么轻：
 *   · 第二个实例发现 7950 被占，pickPort 给了它 7951
 *   · 它**重写了同一份 config.yaml**，把 mixed-port 改成 7951
 *   · 再把 7951 写回 state.json
 *   · 然后其中一个进程被关掉 —— 出口就指着没人监听的 7951，彻底断掉
 *
 * 所以启动前必须先抢锁。锁里同时记「谁拉起的」（owner，应用进程）和
 * 「拉起了谁」（pid，mihomo 进程），两者的存活要分开判断。
 */
function lockFile(exitId) {
  return path.join(dirOf(exitId), "instance.lock");
}

/** 进程还在不在。信号 0 只做存在性检查，不发信号 */
function isAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(exitId) {
  try {
    return JSON.parse(fs.readFileSync(lockFile(exitId), "utf8"));
  } catch {
    return null;
  }
}

function writeLock(exitId, info) {
  try {
    fs.writeFileSync(lockFile(exitId), JSON.stringify(info), { mode: 0o600 });
  } catch {
    /* 写不进去不致命：锁是防重复的，不是数据 */
  }
}

function clearLock(exitId) {
  try {
    fs.unlinkSync(lockFile(exitId));
  } catch {
    /* 没有就算了 */
  }
}

/**
 * 抢锁。拿不到就抛错，并且把原因说清楚。
 *
 * 两种情况要分开处理：
 *   · 持有者（应用进程）还活着 → 真的有人占着，拒绝
 *   · 持有者已经死了 → 那是上次崩溃/被强杀留下的孤儿 mihomo，清掉再接管
 */
function acquireLock(exitId) {
  const held = readLock(exitId);
  if (!held) return;

  const ownerAlive = held.owner && held.owner !== process.pid && isAlive(held.owner);
  if (ownerAlive) {
    throw new Error(
      `出口「${exitId}」正被另一个应用实例使用（进程 ${held.owner}）。关掉那个窗口再试，或者重启应用。`,
    );
  }

  // 持有者已死：清掉孤儿 mihomo，别让它继续占着端口
  if (held.pid && isAlive(held.pid)) {
    try {
      process.kill(held.pid, "SIGTERM");
    } catch {
      /* 刚好自己退了 */
    }
  }
  clearLock(exitId);
}

/** 运行中的实例：exitId → { proc, port, node, subId, dir } */
const running = new Map();

let BASE = null;

function baseDir() {
  if (BASE) return BASE;
  try {
    BASE = path.join(require("electron").app.getPath("userData"), "exits");
  } catch {
    BASE = path.join(os.homedir(), ".claude-buddy", "exits");
  }
  return BASE;
}

function setBaseDir(dir) {
  BASE = dir;
}

function dirOf(exitId) {
  return path.join(baseDir(), String(exitId));
}

/** 端口在不在监听 */
function isListening(port, host = "127.0.0.1", timeout = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeout);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

/** 找一个空闲端口。已被占用的（包括用户别的代理）全部跳过 */
async function pickPort(avoid = new Set(), from = PORT_BASE, span = 200) {
  for (let p = from; p < from + span; p += 1) {
    if (avoid.has(p)) continue;
    if (await isListening(p)) continue;
    return p;
  }
  throw new Error(`没有可用端口（${from}-${from + span - 1} 全被占用）`);
}

/**
 * 网卡现在真的能用吗。
 *
 * 这一步必须在绑定前做。`scutil --nwi` 在某些状态下会把一块已经没上网的
 * 网卡列出来（拔掉网线、刚断开 Wi-Fi、刚切到有线而 en0 还挂着配置），
 * 那时候把 `interface-name: en0` 写进配置，mihomo 起来就绑不上，
 * 实例直接启动失败 —— 用户看到的是「出口起不来」，很难自己在原因上联想到
 * 网卡切换。
 *
 * 判断标准就一条：这块网卡上有没有一个非回环的 IPv4 地址。
 * 让它退化成「不绑」比让它「起不来」好得多：不绑只是慢一点，
 * 功能还在。
 */
function ifaceHasAddress(name) {
  try {
    const list = os.networkInterfaces()[name];
    return Boolean(list?.some((a) => !a.internal && a.family === "IPv4" && a.address));
  } catch {
    return false;
  }
}

/**
 * 找出这台机器当前用哪块物理网卡上网。
 *
 * 为什么需要它：本机开着 TUN（Clash / mihomo / Surge 的增强模式）时，
 * 连我们自己的 mihomo 往节点服务器拨的那一跳也会被 utun 抓走 ——
 * 于是 环境 → 我们的实例 → TUN → 用户的代理 → 节点，成了两跳。
 * 实测：同一台落地机，直连 0.14s，双层 2.27s，日志里全是
 * `connect error: context deadline exceeded`。出口 IP 还是对的，
 * 所以从界面上完全看不出来，只是慢、白耗流量。
 *
 * 解法是给实例配置 `interface-name`，让它出站直接绑物理网卡，
 * 不进 utun。
 *
 * 探测走 `scutil --nwi`，不是 `route get default` —— TUN 开着时
 * 后者会返回 utun4，那正是我们要避开的东西。
 *
 * 认不出就返回 null：宁可不绑（保持旧行为），也不要绑一个错的网卡名
 * 把实例直接弄挂。
 */
function detectPhysicalIface() {
  try {
    const out = execFileSync("scutil", ["--nwi"], { encoding: "utf8", timeout: 3000 });
    /** 结尾那行最可靠：`Network interfaces: en0`（多块网卡时逗号分隔） */
    const tail = out.match(/Network interfaces:\s*([^\n]+)/);
    if (tail) {
      for (const name of tail[1].split(",")) {
        const n = name.trim();
        // utun / lo / bridge / awdl / llw 都不是出网网卡
        if (/^(en|pdp_ip|wwan|eth)\d+$/.test(n) && ifaceHasAddress(n)) return n;
      }
    }
    /** 退一步：IPv4 段里第一个带 DNS 的接口 */
    const seg = out.split(/IPv4 network interface information/)[1] ?? "";
    const first = seg.match(/^\s{2,}([a-z]+\d+)\s*:/m);
    if (first && /^(en|pdp_ip|wwan|eth)\d+$/.test(first[1]) && ifaceHasAddress(first[1])) return first[1];
  } catch {
    /* scutil 不在、被限权、输出格式变了 —— 都退化成"不绑" */
  }
  return null;
}

/**
 * 决定这个实例要不要绑物理网卡。
 *
 * 只在**确认是 TUN 代理**时才绑。`partial` 是"有 utun 但流量没走它"
 * （只是连了 VPN），那种情况下代理变量照常生效，绑网卡反而会把 VPN
 * 绕开、把流量漏到本地 ISP —— 那是比慢严重得多的问题。
 */
function outboundIface() {
  try {
    const t = tunModule?.probe?.();
    if (!t?.active) return null;
    return detectPhysicalIface();
  } catch {
    return null;
  }
}

/**
 * 生成一个实例的配置。
 *
 * 故意写得极简：只有这条线路上的节点、一条 MATCH 规则、不加载任何规则集。
 * 这不是偷懒 —— 规则集会让 mihomo 去拉几百 KB 的 geosite/geoip，
 * 实例启动慢好几秒，而我们只需要「全部流量走这一个节点」。
 *
 * nodeBlocks 是**一组**：链式节点要靠 dialer-proxy 指的跳板出去，
 * 只写目标节点的话 mihomo 找不到那个名字，直接判配置无效。
 *
 * `iface` 非空时把出站绑到物理网卡上 —— 绕开本机 TUN，消掉双跳。
 */
function buildConfig(port, nodeBlocks, nodeName, ctlPort, secret, iface = null) {
  return [
    `mixed-port: ${port}`,
    "allow-lan: false",
    "bind-address: 127.0.0.1",
    "mode: rule",
    "log-level: warning",
    "ipv6: false",
    /**
     * 出站绑定：只影响我们往外拨节点的那一跳，不改变 mixed-port 的监听。
     * TUN 开着时它能让流量绕开 utun，直接走物理网卡出去。
     */
    ...(iface ? [`interface-name: ${iface}`] : []),
    /**
     * 只绑回环 + 随机 secret。
     *
     * 这个 API 能列出这台机器经过代理的**每一条连接**（域名、目标、上下行字节），
     * 等于一个完整的浏览记录。所以它不能对外开、也不能无鉴权：
     * 局域网里任何人扫到端口就能读走。
     */
    `external-controller: 127.0.0.1:${ctlPort}`,
    `secret: "${secret}"`,
    "proxies:",
    ...nodeBlocks,
    "rules:",
    /**
     * 先拦遥测，再 MATCH 到节点。
     *
     * 顺序不能反：mihomo 从上往下匹配，MATCH 放在前面会把后面的规则全部吃掉。
     * REJECT 不产生上游连接，等于这些域名在这个环境里根本出不去。
     */
    ...TELEMETRY_BLOCK_RULES.map((rule) => `  - ${rule}`),
    `  - MATCH,${nodeName}`,
    "",
  ].join("\n");
}

/** 用 mihomo -t 校验配置，不通过就不启动 —— 启动一个坏配置只会浪费时间 */
function validate(bin, dir, cfgFile) {
  return new Promise((resolve) => {
    execFile(bin, ["-d", dir, "-f", cfgFile, "-t"], { timeout: 15000 }, (err, stdout, stderr) => {
      const out = `${stdout || ""}\n${stderr || ""}`;
      if (/is successful/i.test(out)) return resolve({ ok: true });
      // 只把最有信息量的那几行给出去，不刷整个日志
      const lines = out
        .split("\n")
        .filter((l) => /error|failed|not allowed/i.test(l))
        .slice(0, 3)
        .join("\n");
      resolve({ ok: false, reason: lines || (err?.message ?? "配置校验失败") });
    });
  });
}

/** 等实例真的开始监听。mihomo 从启动到 listen 有几百毫秒 */
async function waitReady(port, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await isListening(port)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * 启动一个托管实例。
 *
 * exitId 由调用方（渲染层创建出口时）给，同一个 exitId 重复 start 会先停旧的 ——
 * 否则换节点后会出现两个进程抢同一个端口。
 */
async function start({ exitId, subId, node, onLog } = {}) {
  if (!exitId) throw new Error("缺少 exitId");
  if (!subId || !node) throw new Error("缺少订阅或节点");

  // 先抢锁：另一个应用实例正在用这个出口的话，直接拒绝，别去动它的配置
  acquireLock(exitId);

  await stop(exitId);

  const bin = await kernel.ensure();
  const text = await subs.readText(subId);
  // 链式节点要靠跳板出去，所以取的是「这个节点 + 它的依赖」，不是单块
  const blocks = subs.nodeBlocks(text, node);
  if (blocks.length === 0) throw new Error(`订阅里找不到节点「${node}」，可能已过期，重新拉取订阅`);

  const dir = dirOf(exitId);
  await fsp.mkdir(dir, { recursive: true });
  const taken = new Set([...running.values()].map((r) => r.port));
  const port = await pickPort(taken);
  // 控制端口也避开已用的 mixed-port，免得两段撞上
  const ctlPort = await pickPort(new Set([...taken, port]), CTL_BASE);
  const secret = crypto.randomBytes(16).toString("hex");
  const cfgFile = path.join(dir, "config.yaml");
  /**
   * 本机开着 TUN 时绑物理网卡。
   *
   * 不绑的话我们自己的 mihomo 往节点拨的那一跳会被 utun 抓走，
   * 变成 环境 → 实例 → TUN → 用户的代理 → 节点 的双层转发：
   * 出口 IP 还对，但延迟翻十几倍、日志里全是连不上。
   */
  const iface = outboundIface();
  await fsp.writeFile(cfgFile, buildConfig(port, blocks, node, ctlPort, secret, iface), { mode: 0o600 });

  const v = await validate(bin.path, dir, cfgFile);
  if (!v.ok) throw new Error(`节点配置无法启动：${v.reason}`);

  const logFile = path.join(dir, "mihomo.log");
  const fd = fs.openSync(logFile, "a");
  const proc = spawn(bin.path, ["-d", dir, "-f", cfgFile], {
    stdio: ["ignore", fd, fd],
    detached: false,
  });
  fs.closeSync(fd);

  proc.on("exit", (code) => {
    if (running.get(exitId)?.proc === proc) running.delete(exitId);
    onLog?.(`实例 ${exitId} 已退出（code ${code}）`);
  });

  const ready = await waitReady(port);
  if (!ready) {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* 已退出 */
    }
    throw new Error(`实例没能开始监听端口 ${port}，看 ${logFile} 里的原因`);
  }

  running.set(exitId, { proc, port, node, subId, dir, pid: proc.pid, ctlPort, secret, iface });
  /**
   * 起来了才写锁。
   * 中途失败（配置校验不过、没监听上）不写 —— 否则会留下一个
   * 指向不存在实例的锁，下次启动被自己挡住。
   */
  writeLock(exitId, {
    owner: process.pid,
    pid: proc.pid,
    port,
    ctlPort,
    exitId,
    iface,
    startedAt: Date.now(),
  });
  return { ok: true, exitId, port, pid: proc.pid, host: "127.0.0.1", node, iface };
}

/** 停一个实例。已经停了也算成功 */
async function stop(exitId) {
  const r = running.get(exitId);
  /**
   * 锁只由**自己的**实例清理。
   * 别的进程占着这个出口时，我们无权删它的锁 —— 删了它下次会以为没人用，
   * 于是又多起一个实例，正是这个锁要防的事。
   */
  const held = readLock(exitId);
  if (!held || held.owner === process.pid) clearLock(exitId);

  if (!r) return { ok: true, already: true };
  running.delete(exitId);
  try {
    r.proc.kill("SIGTERM");
  } catch {
    /* 已经没了 */
  }
  // 给 2 秒体面退出，不然强杀
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    if (!(await isListening(r.port))) return { ok: true };
    await new Promise((x) => setTimeout(x, 100));
  }
  try {
    r.proc.kill("SIGKILL");
  } catch {
    /* 已经没了 */
  }
  return { ok: true };
}

/** 运行中的实例列表 */
function list() {
  return [...running.entries()].map(([exitId, r]) => ({
    exitId,
    port: r.port,
    pid: r.pid,
    node: r.node,
    subId: r.subId,
  }));
}

function get(exitId) {
  const r = running.get(exitId);
  return r && r.proc.exitCode === null && r.proc.signalCode === null
    ? { exitId, port: r.port, pid: r.pid, node: r.node, subId: r.subId }
    : null;
}

/**
 * 读一个实例的实时连接。
 *
 * 走 mihomo 的 RESTful API（`/connections`），返回正在进行的连接：
 * 目标域名、链路、上下行字节、规则。这就是"过代理的链接"的证据 ——
 * 没有它，用户只能靠猜"到底走没走代理"。
 *
 * API 只绑 127.0.0.1 且带 secret，所以这里直接带 Bearer 头请求本机。
 * 拿不到就返回空 + 原因，不编造数据。
 */
function connections(exitId) {
  return new Promise((resolve) => {
    const r = running.get(exitId);
    if (!r) return resolve({ ok: false, reason: "实例没在运行", list: [], up: 0, down: 0 });
    if (!r.ctlPort) return resolve({ ok: false, reason: "这个实例没有开控制端口（重启一次即可）", list: [], up: 0, down: 0 });

    const req = http.request(
      {
        host: "127.0.0.1",
        port: r.ctlPort,
        path: "/connections",
        method: "GET",
        headers: { Authorization: `Bearer ${r.secret}` },
        timeout: 4000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            return resolve({ ok: false, reason: `控制接口返回 ${res.statusCode}`, list: [], up: 0, down: 0 });
          }
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const list = (j.connections ?? []).map((c) => {
              const m = c.metadata ?? {};
              return {
                id: c.id,
                host: m.host || m.destinationIP || "",
                // 只给域名，不把完整 URL / 查询串带出来
                type: m.type || "",
                network: m.network || "",
                destIp: m.destinationIP || "",
                destPort: m.destinationPort || "",
                source: m.sourceIP || "",
                chains: c.chains ?? [],
                rule: c.rule || "",
                rulePayload: c.rulePayload || "",
                up: c.upload ?? 0,
                down: c.download ?? 0,
                start: c.start || "",
              };
            });
            resolve({
              ok: true,
              list,
              up: j.uploadTotal ?? 0,
              down: j.downloadTotal ?? 0,
              count: list.length,
            });
          } catch (e) {
            resolve({ ok: false, reason: `解析失败：${e.message}`, list: [], up: 0, down: 0 });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, reason: "控制接口超时", list: [], up: 0, down: 0 });
    });
    req.on("error", (e) => resolve({ ok: false, reason: e.message, list: [], up: 0, down: 0 }));
    req.end();
  });
}

/** 清空这个实例的累计流量与连接（mihomo 支持 DELETE /connections） */
function clearConnections(exitId) {
  return new Promise((resolve) => {
    const r = running.get(exitId);
    if (!r?.ctlPort) return resolve({ ok: false, reason: "实例没在运行" });
    const req = http.request(
      {
        host: "127.0.0.1",
        port: r.ctlPort,
        path: "/connections",
        method: "DELETE",
        headers: { Authorization: `Bearer ${r.secret}` },
        timeout: 4000,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ ok: res.statusCode === 204 || res.statusCode === 200 }));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, reason: "超时" });
    });
    req.on("error", (e) => resolve({ ok: false, reason: e.message }));
    req.end();
  });
}

/** 应用退出时全停。不清理的话 mihomo 会成孤儿进程一直跑着 */
function stopAll() {
  for (const [exitId, r] of running) {
    try {
      r.proc.kill("SIGTERM");
    } catch {
      /* 已经没了 */
    }
    /**
     * 退出时把自己的锁一起删掉。
     *
     * 不删的话，下次启动会看到一把「持有者已死」的锁 —— 那一步虽然会
     * 自动清理，但中间要多绕一圈（还得去 kill 一个已经不存在的 pid）。
     * 正常退出就干脆收干净。
     */
    const held = readLock(exitId);
    if (!held || held.owner === process.pid) clearLock(exitId);
  }
  running.clear();
}

module.exports = {
  PORT_BASE,
  setBaseDir,
  baseDir,
  dirOf,
  isListening,
  pickPort,
  buildConfig,
  detectPhysicalIface,
  start,
  stop,
  stopAll,
  list,
  get,
  connections,
  clearConnections,
};
