import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Account } from "../lib/model";
import type { UsageDay, UsageStatsResult } from "../lib/bridge";
import { tr } from "../lib/i18n";
import { IconRefresh } from "./iconAliases";

/**
 * 用量统计。
 *
 * ── 数据从哪来 ───────────────────────────────────────────
 * 只读这个环境自己 configDir 下的 jsonl。不联网、不上报、不写盘。
 * 统计的是**已经发生的事**，所以不会影响任何风控面。
 *
 * ── 为什么默认按天、按这三个月窗口 ────────────────────────
 * 用户真正关心的只有三件事：今天用了多少、大概花了多少、请求了几次。
 * 其他指标（缓存命中率、输出速度、模型分布）放第二屏，不抢主线。
 */

interface Props {
  accounts: Account[];
  /** 当前选中的环境（跟着主界面的环境走，也能在这里切） */
  activeAccount: Account | null;
  onPickAccount: (id: string) => void;
  /**
   * 去清理页。
   *
   * 不在这里直接删 —— 清会话记录会连带影响“历史会话”列表，
   * 而且删错了找不回来。统一走体检页那套「先展示再确认」。
   */
  onOpenClean: () => void;
}

const SPANS = [
  { days: 7, label: () => tr("7 天", "7 days") },
  { days: 30, label: () => tr("30 天", "30 days") },
  { days: 90, label: () => tr("90 天", "90 days") },
];

/** 1000 以上换单位，保留一位小数 —— 「1.2M」比「1234567」好读 */
function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

/** 美元：小于 1 块时给两位小数，否则整数就够 */
function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0";
  if (n < 1) return `$${n.toFixed(2)}`;
  if (n < 100) return `$${n.toFixed(1)}`;
  return `$${Math.round(n).toLocaleString()}`;
}

/** 2026-11-05 → 11/05 */
function shortDay(d: string): string {
  const [, m, day] = d.split("-");
  return `${m}/${day}`;
}

/**
 * 模型名缩到能看的长度。
 *
 * 记录里的名字可能是 `claude-opus-5-5-20251001` 这种带日期的完整名，
 * 模型行只有一列宽度，不缩会被省略号吃掉后半截，反而看不出是哪个模型。
 */
function shortModel(m: string): string {
  return String(m)
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "");
}

/**
 * 一个指标的大型读数。
 *
 * 用衬线体、字重 300 —— 跟首页那句问候语同一套字号逻辑，
 * 大数字在纸色底上很轻，不会变成仪表盘那种压迫感。
 */
function Metric({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: boolean;
}) {
  return (
    <div className={`us-metric${accent ? " on" : ""}`}>
      <span className="us-metric-k">{label}</span>
      <b className="us-metric-v">{value}</b>
      {sub ? <span className="us-metric-s">{sub}</span> : null}
    </div>
  );
}

/**
 * 柱状图。
 *
 * 纯 CSS 柱，不用 SVG：柱子要能 hover、能点、能在窄屏自动变细，
 * 这些用 div + flex 比维护一份 SVG 坐标系简单得多。
 *
 * 纵轴不画网格线 —— 每根柱子上方直接标数值，比让人对着网格估读更准。
 */
function Bars({
  days,
  metric,
  onPick,
}: {
  days: UsageDay[];
  metric: "tokens" | "usd" | "requests";
  onPick: (d: UsageDay | null) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => d[metric]));

  return (
    <div className="us-bars" onMouseLeave={() => setHover(null)}>
      {days.map((d, i) => {
        const v = d[metric];
        // 最低给 2%：数值很小的那天也要看得见，不能是零高度
        const h = Math.max(v > 0 ? 2 : 0, (v / max) * 100);
        const on = hover === i;
        // 最高的一根常驻标数值：整张图至少要有一个可读的刻度锚点，
        // 否则默认状态下一个数字都看不到，只能靠猜高度
        const isPeak = v > 0 && v === max;
        return (
          <button
            key={d.day}
            className={`us-bar${on ? " on" : ""}${isPeak ? " peak" : ""}`}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onClick={() => onPick(d)}
            title={`${d.day} · ${fmtTokens(d.tokens)} · ${fmtUsd(d.usd)} · ${d.requests} ${tr("次", "req")}`}
          >
            {/* 标签跟着柱高走：把高度写进自定义属性，CSS 用它把数值贴在柱顶 */}
            <span className="us-bar-v" style={{ ["--bar-h" as string]: `${h}%` }}>
              {metric === "usd" ? fmtUsd(v) : metric === "requests" ? String(v) : fmtTokens(v)}
            </span>
            <span className="us-bar-f" style={{ height: `${h}%` }} />
            <span className="us-bar-x">{shortDay(d.day)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 一个横向占条的构成拆解：缓存读 / 缓存写 / 未缓存输入 / 输出 */
function Composition({ r }: { r: UsageStatsResult }) {
  const t = r.totals;
  if (!t) return null;
  const parts = [
    { k: () => tr("读缓存", "Cache read"), v: t.cacheRead, c: "cr" },
    { k: () => tr("写缓存", "Cache write"), v: t.cacheWrite, c: "cw" },
    { k: () => tr("输入", "Input"), v: t.input, c: "in" },
    { k: () => tr("输出", "Output"), v: t.output, c: "out" },
  ];
  const sum = parts.reduce((a, p) => a + p.v, 0) || 1;
  return (
    <div className="us-comp">
      <div className="us-comp-bar">
        {parts.map((p) => (
          <i key={p.c} className={`us-comp-${p.c}`} style={{ width: `${(p.v / sum) * 100}%` }} />
        ))}
      </div>
      <div className="us-comp-legend">
        {parts.map((p) => (
          <span key={p.c}>
            <i className={`us-comp-dot us-comp-${p.c}`} />
            {p.k()} <b>{fmtTokens(p.v)}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

export default function UsagePage({ accounts, activeAccount, onPickAccount, onOpenClean }: Props) {
  const [span, setSpan] = useState(30);
  const [metric, setMetric] = useState<"tokens" | "usd" | "requests">("tokens");
  const [data, setData] = useState<UsageStatsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** 点某一天 → 展开当天详情，不跳页（跳页会丢掉“我在看哪段”的上下文） */
  const [picked, setPicked] = useState<UsageDay | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [exporting, setExporting] = useState(false);
  /** 导出后告诉用户文件落在哪 —— 不说的话，点了按钮什么反应都没有 */
  const [saved, setSaved] = useState<string | null>(null);
  const alive = useRef(true);
  /** 导出时只截这块：三个指标 + 柱状图 + 构成，不含侧栏和标题栏 */
  const shotRef = useRef<HTMLDivElement>(null);

  /**
   * 导出为图片。
   *
   * 量的是 DOM 的真实矩形，交给主进程按窗口缩放比截取 ——
   * 截的是合成结果，跟屏幕上完全一致，不是另渲染一份。
   */
  const exportPng = async () => {
    const el = shotRef.current;
    if (!el || exporting) return;
    setExporting(true);
    setSaved(null);
    try {
      const r = el.getBoundingClientRect();
      const res = await window.claudeBuddy.exportRegion({
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        name: `usage-${activeAccount?.label ?? "export"}`,
      });
      if (res.ok && res.path) {
        setSaved(res.path);
        // 9 秒后收起：够看清路径，又不至于一直挂着
        window.setTimeout(() => setSaved(null), 9000);
      } else {
        setSaved(res.reason ?? tr("导出失败", "Export failed"));
      }
    } catch (e) {
      setSaved(String((e as Error)?.message ?? e));
    } finally {
      setExporting(false);
    }
  };

  const load = useCallback(async () => {
    if (!activeAccount) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await window.claudeBuddy.usageStats({ accountId: activeAccount.id, days: span });
      if (!alive.current) return;
      if (!r.ok) {
        setErr(r.reason ?? tr("读不到用量", "Could not read usage"));
        setData(null);
      } else {
        setData(r);
      }
    } catch (e) {
      if (alive.current) setErr(String((e as Error)?.message ?? e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [activeAccount, span]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  /**
   * 补齐没有记录的日期。
   *
   * 只画有数据的天，柱状图会撒谎 —— 中间空了一周的话，
   * 看起来像是每天都连续在用。空的天也要占一格，高度为 0。
   */
  const days = useMemo(() => {
    if (!data?.days) return [];
    const byDay = new Map(data.days.map((d) => [d.day, d]));
    const out: UsageDay[] = [];
    const now = new Date();
    for (let i = span - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const p = (n: number) => String(n).padStart(2, "0");
      const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      out.push(
        byDay.get(key) ?? {
          day: key,
          tokens: 0,
          usd: 0,
          messages: 0,
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          sessions: 0,
          tps: null,
        },
      );
    }
    return out;
  }, [data, span]);

  const t = data?.totals;
  const activeDays = days.filter((d) => d.requests > 0).length;
  const peak = days.reduce<UsageDay | null>((a, d) => (!a || d.tokens > a.tokens ? d : a), null);

  if (!activeAccount) {
    return (
      <div className="pg">
        <div className="wh" />
        <div className="empty">
          <h1>{tr("还没有环境", "No environment yet")}</h1>
          <p>{tr("先建一个环境，统计才有对象。", "Create an environment first — there is nothing to measure yet.")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="pg">
      <div className="wh" />

      <div className="pg-h">
        <div>
          <h1>{tr("用量", "Usage")}</h1>
          <p>
            {tr(
              "本地解析会话记录，不联网、不上报。",
              "Parsed locally from session records. No network, nothing reported.",
            )}
          </p>
        </div>
        <div className="us-head-r">
          {/* 环境切换：多个号时这里是唯一需要切的地方 */}
          <div className="us-acct">
            {accounts.map((a) => (
              <button
                key={a.id}
                className={`us-acct-b${a.id === activeAccount.id ? " on" : ""}`}
                onClick={() => onPickAccount(a.id)}
                title={tr(`只看「${a.label}」的用量`, `Usage for “${a.label}” only`)}
              >
                <span className="us-acct-av" style={{ background: a.tint }}>
                  {a.label.slice(0, 1)}
                </span>
                {a.label}
              </button>
            ))}
          </div>
          <div className="seg sm">
            {SPANS.map((s) => (
              <button key={s.days} className={span === s.days ? "on" : ""} onClick={() => setSpan(s.days)}>
                {s.label()}
              </button>
            ))}
          </div>
          <button className="ib" title={tr("重新统计", "Recompute")} onClick={() => void load()}>
            <IconRefresh />
          </button>
          {/* 导出：只在有数据时才给，没数据导出去是张空白图 */}
          {t ? (
            <button
              className="ib"
              title={tr("导出为图片", "Export as image")}
              onClick={() => void exportPng()}
              disabled={exporting}
            >
              {exporting ? (
                <span className="us-spin" />
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 2v8M5 7l3 3 3-3M3 12.5h10" />
                </svg>
              )}
            </button>
          ) : null}
          {/* 设置：清理类操作都收在这里，不占主界面 */}
          <button
            className="ib"
            title={tr("统计设置", "Usage settings")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 8, y: r.bottom + 6 });
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <circle cx="8" cy="3" r="1" />
              <circle cx="8" cy="8" r="1" />
              <circle cx="8" cy="13" r="1" />
            </svg>
          </button>
        </div>
      </div>

      {err ? (
        <div className="us-err">
          <b>{tr("读不到这个环境的用量", "Could not read usage for this environment")}</b>
          <span>{err}</span>
        </div>
      ) : null}

      {busy && !data ? (
        <div className="us-load">{tr("正在解析会话记录…首次统计需要读完全部文件", "Parsing session records… the first run has to read every file")}</div>
      ) : null}

      {/*
        导出区域：三个指标 + 柱状图 + 构成。
        不含侧栏、标题栏、设置按钮 —— 导出去是给人看数据的，
        频道外壳（导航、头像）跟「这张图讲什么」无关，带上只会让它显得像截图。
      */}
      <div ref={shotRef} className="us-shot">
        {/* ── 三个主指标。用户只关心这三个，所以字最大 ── */}
      {t ? (
        <div className="us-metrics">
          <Metric
            label={tr("总 token", "Total tokens")}
            value={fmtTokens(t.tokens)}
            sub={tr(`${activeDays} 天有使用记录`, `${activeDays} active days`)}
            accent
          />
          <Metric
            label={tr("按 API 价折算", "At API prices")}
            value={fmtUsd(t.usd)}
            sub={tr("参考价，不是账单", "Reference only, not a bill")}
          />
          <Metric
            label={tr("请求次数", "Requests")}
            value={t.requests.toLocaleString()}
            sub={tr(`缓存命中率 ${data?.cacheHitRate ?? "—"}%`, `Cache hit ${data?.cacheHitRate ?? "—"}%`)}
          />
        </div>
      ) : null}

      {/* ── 柱状图 ── */}
      <section className="us-card">
        <div className="us-card-h">
          <div className="us-card-t">
            <b>{tr("每天用量", "Daily usage")}</b>
            {peak && peak.tokens > 0 ? (
              <span>
                {tr(`最高 ${shortDay(peak.day)} · ${fmtTokens(peak.tokens)}`, `Peak ${shortDay(peak.day)} · ${fmtTokens(peak.tokens)}`)}
              </span>
            ) : null}
          </div>
          <div className="seg sm">
            <button className={metric === "tokens" ? "on" : ""} onClick={() => setMetric("tokens")}>
              Token
            </button>
            <button className={metric === "usd" ? "on" : ""} onClick={() => setMetric("usd")}>
              USD
            </button>
            <button className={metric === "requests" ? "on" : ""} onClick={() => setMetric("requests")}>
              {tr("次数", "Requests")}
            </button>
          </div>
        </div>
        {days.length ? <Bars days={days} metric={metric} onPick={setPicked} /> : null}
        <div className="us-hint">{tr("点任意一天看当天详情", "Click any day for its detail")}</div>
      </section>

      {/* ── 当天详情（就地展开，不跳页） ── */}
      {picked ? (
        <section className="us-card us-day">
          <div className="us-card-h">
            <div className="us-card-t">
              <b>{picked.day}</b>
              <span>{tr("当天明细", "That day")}</span>
            </div>
            <button className="btn ghost sm" onClick={() => setPicked(null)}>
              {tr("收起", "Close")}
            </button>
          </div>
          <div className="us-day-grid">
            <div>
              <span>{tr("会话", "Sessions")}</span>
              <b>{picked.sessions}</b>
            </div>
            <div>
              <span>{tr("请求", "Requests")}</span>
              <b>{picked.requests}</b>
            </div>
            <div>
              <span>{tr("消息", "Messages")}</span>
              <b>{picked.messages}</b>
            </div>
            <div>
              <span>{tr("思考阶段速度", "Thinking-phase speed")}</span>
              {/*
                只能叫这个名字：CLI 不记录生成耗时，我们手上唯一的时间信号是 thinkingDurationMs。
                叫「输出速度」会让用户以为这是全速生成速度，而那个数我们根本算不出来。
              */}
              <b>{picked.tps ? `${picked.tps} tok/s` : "—"}</b>
            </div>
          </div>
        </section>
      ) : null}

      {/* 导出区的收尾：到这里为止都是那张图的内容 */}
      </div>

      {/* ── 第二屏：构成 + 模型。不参与导出，它是细看用的 ── */}
      {data && t ? (
        <section className="us-card">
          <div className="us-card-h">
            <div className="us-card-t">
              <b>{tr("token 构成", "Token composition")}</b>
              <span>
                {tr(
                  `缓存命中率 ${data.cacheHitRate ?? "—"}% · ${data.sessions ?? 0} 个会话`,
                  `Cache hit ${data.cacheHitRate ?? "—"}% · ${data.sessions ?? 0} sessions`,
                )}
              </span>
            </div>
          </div>
          <Composition r={data} />
          {data.models && data.models.length > 0 ? (
            <div className="us-models">
              {data.models.map((m) => (
                <div key={m.model} className="us-model">
                  <span className="us-model-n" title={m.model}>
                    {shortModel(m.model)}
                  </span>
                  <span className="us-model-v">{fmtTokens(m.tokens)}</span>
                  <span className="us-model-u">{fmtUsd(m.usd)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {saved ? (
        <div className="us-saved">
          <b>{tr("已导出", "Exported")}</b>
          <span title={saved}>{saved}</span>
          <button className="btn ghost sm" onClick={() => void window.claudeBuddy.revealFile(saved)}>
            {tr("在访达中显示", "Show in Finder")}
          </button>
          <button className="btn ghost sm" onClick={() => setSaved(null)}>
            {tr("知道了", "Got it")}
          </button>
        </div>
      ) : null}

      {/* ── 速览：今天 / 本周 / 平均。数据现成，只是换个时间尺度看 ── */}
      {days.length ? (
        <section className="us-card">
          <div className="us-card-h">
            <div className="us-card-t">
              <b>{tr("速览", "At a glance")}</b>
            </div>
          </div>
          <div className="us-glance">
            {(() => {
              const today = days[days.length - 1];
              const week = days.slice(-7);
              const sum = (k: "tokens" | "usd" | "requests") => week.reduce((a, d) => a + (d[k] as number), 0);
              const active = days.filter((d) => d.requests > 0);
              const avgTokens = active.length ? active.reduce((a, d) => a + d.tokens, 0) / active.length : 0;
              return [
                { k: tr("今天", "Today"), v: today ? fmtTokens(today.tokens) : "—", s: today ? `${today.requests} ${tr("次请求", "requests")}` : "" },
                { k: tr("最近 7 天", "Last 7 days"), v: fmtTokens(sum("tokens")), s: fmtUsd(sum("usd")) },
                { k: tr("日均（有使用的天）", "Daily avg (active days)"), v: fmtTokens(avgTokens), s: tr(`${active.length} 天`, `${active.length} days`) },
                { k: tr("请求最多的天", "Busiest day"), v: (() => {
                  const best = days.reduce((a, d) => (d.requests > a.requests ? d : a), days[0]);
                  return best ? shortDay(best.day) : "—";
                })(), s: (() => {
                  const best = days.reduce((a, d) => (d.requests > a.requests ? d : a), days[0]);
                  return best ? `${best.requests} ${tr("次", "req")}` : "";
                })() },
              ];
            })().map((g) => (
              <div key={g.k} className="us-glance-i">
                <span>{g.k}</span>
                <b>{g.v}</b>
                <i>{g.s}</i>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {menu ? (
        <>
          <div className="us-menu-mask" onClick={() => setMenu(null)} />
          <div className="us-menu" style={{ left: menu.x, top: menu.y }}>
            <div className="us-menu-t">{tr("关于这些数字", "About these numbers")}</div>
            <p>
              {tr(
                "金额按官方 API 价格换算，仅供参考。Pro / Max 是包月订阅，你并不会被按量扣费。",
                "Amounts are converted at official API prices for reference. Pro / Max are flat subscriptions — you are not billed per token.",
              )}
            </p>
            <p>
              {tr(
                "统计只读本机会话记录，不发任何请求，也不影响账号风控。",
                "Only local session records are read. No requests are made and account risk is unaffected.",
              )}
            </p>
            {/*
              清理入口。
              会话记录本身是服务端画像的原料之一 —— 留着能复盘，删掉能减少本机暴露面。
              这是用户自己的选择，所以放在这里，不主动推。
            */}
            <button
              className="us-menu-b"
              onClick={() => {
                setMenu(null);
                onOpenClean();
              }}
            >
              {tr("清理会话记录…", "Clear session records…")}
              <span>{tr("会失去历史会话与统计依据", "You lose history and the data behind these numbers")}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
