import { useEffect, useState } from "react";
import { tr } from "../lib/i18n";
import { askDetect } from "../lib/detect";
import type { Account, Exit } from "../lib/model";
import { exitKey } from "../lib/model";
import type { ExitVerify, TunProbe } from "../lib/bridge";
import { IconCopy, IconPlus } from "./iconAliases";
import Modal from "./Modal";
import ExitPicker from "./ExitPicker";
import ExitSubscribe from "./ExitSubscribe";
import ExitMonitor from "./ExitMonitor";

/**
 * 出口列表 —— 这台机器配了几个出口，各自是什么 IP，谁在用。
 *
 * 设计上刻意只做三件事：
 *   1. 列出来（名字、IP、谁在用）
 *   2. 切换（点一个，当前环境就换过去）
 *   3. 新建（弹窗里选节点，不在这页铺开）
 *
 * 为什么不在这页列节点：一个订阅动辄十几个节点，铺在这里既读不完，
 * 也把「我有几个出口」这个真正的问题淹掉了。节点属于"新建出口"那一步。
 */
export default function ExitList({
  exits,
  accounts,
  currentExitId,
  onUse,
  onCreate,
  onRename,
  onDelete,
  onMeasure,
  onMeasureDirect,
  onRepaired,
  onSwapNode,
  onOpenShell,
}: {
  exits: Exit[];
  accounts: Account[];
  /** 当前环境用的出口；undefined = 直连 */
  currentExitId?: string;
  onUse: (exitId: string | undefined) => void;
  /** 新建：传回调，由父层弹窗 */
  onCreate: (exit: Omit<Exit, "id"> & { id?: string }) => void;
  onRename?: (id: string, label: string) => void;
  onDelete?: (id: string) => void;
  /** 实测到一个出口的真实 IP 后，写回这个出口 */
  onMeasure?: (id: string, ip: string | null) => void;
  /**
   * 直连那条路测到的 IP。
   *
   * 直连没有出口 id，写不回 exits —— 它是环境自己的属性（lastExitIp），
   * 所以单独一个回调。
   */
  onMeasureDirect?: (ip: string | null) => void;
  /**
   * 托管实例重启后端口可能变，回写给父层。
   *
   * 端口是实例分配的，不是存在出口里的常量 —— 实例崩了重起拿到新端口后
   * 得把出口和用它的环境一起改掉，否则它们指着已经不存在的旧端口。
   */
  onRepaired?: (id: string, port: number, host: string) => void;
  /**
   * 托管出口换了节点。
   *
   * 之前换节点只能删掉重建：会丢掉测过的 IP、会打断正在用它的环境，
   * 而且"重建"这个动作看起来像在删东西，用户不敢点。
   */
  onSwapNode?: (id: string, subId: string, node: string) => void;
  /**
   * 开一个空白终端（不经 claude）来自己测网络。
   *
   * 用户不信任"界面上那个 IP"是合理的 —— 那是应用测的，不是他自己验的。
   * 给他一个真终端，能跑 curl、能看 env、能自己下结论。
   */
  onOpenShell?: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [copiedCfg, setCopiedCfg] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [tun, setTun] = useState<TunProbe | null>(null);
  /** 正在测的出口 id 集合 */
  const [testing, setTesting] = useState<Set<string>>(new Set());
  /** 刚测到的结果，key 是出口 id；优先于存档里的旧值 */
  const [fresh, setFresh] = useState<Record<string, { ip: string | null; reason?: string | null }>>({});
  /** 核验结果（国家/城市/ISP，两个来源交叉验证） */
  const [verify, setVerify] = useState<Record<string, ExitVerify>>({});
  /**
   * 直连那条路的测量状态。
   *
   * 单独一套，因为直连没有出口 id 可以挂 —— 它没有 host/port，
   * 测法也完全不同（走本机网络，不是某个端口）。硬塞进 exits 的 key 里
   * 会得到一个永远对不上的假 id。
   */
  const [directBusy, setDirectBusy] = useState(false);
  const [directFresh, setDirectFresh] = useState<{ ip: string | null; reason?: string | null } | null>(null);
  const [directVerify, setDirectVerify] = useState<ExitVerify | null>(null);
  /** 正在确认删除的出口 id（只对被占用的出口需要确认） */
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  /** 正在查看「怎么配」的出口 id */
  const [configFor, setConfigFor] = useState<string | null>(null);

  /**
   * TUN 检测。
   *
   * 这一条必须放在最上面：TUN 开着的时候，下面这些"环境走哪个端口"
   * 全都不作数 —— 进程级代理变量被整机透明代理绕过了。
   * 不说清楚的话，用户会以为配好了，实际三个环境还是同一个出口。
   */
  useEffect(() => {
    void window.claudeBuddy.tunProbe().then(setTun, () => setTun(null));
  }, []);

  /**
   * 通过出口自己的端口量 IP。
   *
   * 这是唯一可信的测法。之前那版直接用「环境上次测到的 IP」当出口 IP，
   * 但那个值是环境在别的线路上测出来的 —— 换个端口它不会变，
   * 于是界面显示的和实际走的是两回事。
   */
  const measure = async (e: Exit) => {
    /**
     * 先问，再发。
     *
     * 这一步会做两件往外的事：从出口端口探一次拿 IP（打 ipify），
     * 再拿这个 IP 去 ip-api / proxycheck 查归属。两件都会把出口 IP
     * 报给第三方，所以一次说清、一次确认。
     *
     * 拒绝就到此为止 —— 不标记为"失败"，因为什么都没发。
     */
    const allow = await askDetect({
      targets: ["api.ipify.org", "ip-api.com", "proxycheck.io"],
      exposes: tr(
        `出口「${e.label}」的 IP 与归属（城市、运营商），以及请求时间。`,
        `The IP and location (city, carrier) of exit “${e.label}”, plus the request time.`,
      ),
      why: tr(
        "实测会从这个出口自己的端口发一次请求，拿回它真实的出口 IP —— 界面上的数字只有实测过才算数。",
        "A measurement sends one request through this exit's own port to get its real exit IP. Only a measured number counts.",
      ),
    });
    if (!allow) return;
    setTesting((s) => new Set(s).add(e.id));
    try {
      const r = await window.claudeBuddy.proxyTest({
        host: e.proxy.host,
        port: e.proxy.port,
        protocol: e.proxy.protocol === "socks5" ? "socks5" : "http",
      });
      setFresh((m) => ({ ...m, [e.id]: { ip: r.ok ? r.ip : null, reason: r.reason } }));
      onMeasure?.(e.id, r.ok ? r.ip : null);

      /**
       * IP 拿到了再核验归属。
       *
       * 分两步而不是一步：端口通不通是一回事，这个 IP 属于哪是另一回事。
       * 后者要走两个外部服务交叉验证，慢一些，失败也不该影响"端口是通的"
       * 这个已经确定的事实。
       */
      if (r.ok) {
        try {
          /**
           * 必须把出口自己的地址一起传下去。
           *
           * 之前只传了一个 key 字符串，而核验的 curl 走的是**本机**网络 ——
           * 于是「国家 · 城市 · ISP」这一栏不管选哪个出口，显示的都是
           * 本机出口的归属。看起来在核验出口，实际一直在核验本机。
           */
          const via = `${e.proxy.protocol === "socks5" ? "socks5" : "http"}://${e.proxy.host}:${e.proxy.port}`;
          const v = await window.claudeBuddy.exitVerify(`${e.proxy.host}:${e.proxy.port}`, via);
          setVerify((m) => ({ ...m, [e.id]: v }));
        } catch {
          /* 核验失败就留空，不编造 */
        }
      }
    } catch (err) {
      setFresh((m) => ({ ...m, [e.id]: { ip: null, reason: (err as Error)?.message } }));
    } finally {
      setTesting((s) => {
        const n = new Set(s);
        n.delete(e.id);
        return n;
      });
    }
  };

  /**
   * 测「直连」这条路。
   *
   * 为什么必须有：直连的出口会变 —— 本机 TUN 一开一关、换 WiFi、切热点，
   * 出口 IP 立刻就不一样。之前这一行只显示存档里那个数，过一小时标个「旧」，
   * 但**没有任何办法重测**：它没有 host/port，proxyTest 用不上，
   * 「全部实测」也只遍历 exits。于是用户只能盯着一个旧数字，改不了。
   */
  const measureDirect = async () => {
    const allow = await askDetect({
      targets: ["api.ipify.org", "ipwho.is", "ipinfo.io"],
      exposes: tr(
        "这台电脑此刻的出口 IP 与归属（城市、运营商），以及请求时间。",
        "This Mac's current exit IP and location (city, carrier), plus the request time.",
      ),
      why: tr(
        "直连走的是本机网络，TUN 开关、换 WiFi 都会让它变 —— 只有实测一次才知道现在是什么。",
        "Direct uses this Mac's own network; toggling TUN or switching Wi-Fi changes it. Only a measurement tells you what it is right now.",
      ),
    });
    if (!allow) return;
    setDirectBusy(true);
    try {
      const r = await window.claudeBuddy.exitTestDirect();
      setDirectFresh({ ip: r.ok ? r.ip : null, reason: r.reason });
      if (r.ok && r.ip) onMeasureDirect?.(r.ip);
      /**
       * IP 拿到了再核验归属。
       *
       * 直连传 null 作 via：核验的 curl 会加 `--noproxy '*'`，
       * 才是真正"从本机网络走"的那个出口，而不是被进程里的代理变量顶掉。
       */
      if (r.ok) {
        try {
          const v = await window.claudeBuddy.exitVerify("direct", null);
          setDirectVerify(v);
        } catch {
          /* 核验失败就留空，不编造 */
        }
      }
    } catch (err) {
      setDirectFresh({ ip: null, reason: (err as Error)?.message });
    } finally {
      setDirectBusy(false);
    }
  };

  const measureAll = async () => {
    await Promise.all([...exits.map(measure), measureDirect()]);
  };

  /**
   * 重启一个托管出口的实例。
   *
   * 实例崩了、或订阅刷新后节点变了，从原来的节点重新拉一个。
   * 端口可能是新的，所以要把真实端口回写 —— 不写的话环境还指着旧端口。
   */
  const restartManaged = async (e: Exit) => {
    if (!e.managed) return;
    setTesting((s) => new Set(s).add(e.id));
    try {
      const r = await window.claudeBuddy.exitStart({
        exitId: e.id,
        subId: e.managed.subId,
        node: e.managed.node,
      });
      if (!r.ok || !r.port) {
        setFresh((m) => ({ ...m, [e.id]: { ip: null, reason: r.reason ?? tr("实例启动失败", "Failed to start") } }));
        return;
      }
      const host = r.host ?? "127.0.0.1";
      onRepaired?.(e.id, r.port, host);
      // 端口变了，之前测到的 IP 就不是这条线路的了 —— 清掉，让用户重测
      setFresh((m) => {
        const n = { ...m };
        delete n[e.id];
        return n;
      });
      setVerify((m) => {
        const n = { ...m };
        delete n[e.id];
        return n;
      });
    } catch (err) {
      setFresh((m) => ({ ...m, [e.id]: { ip: null, reason: (err as Error)?.message } }));
    } finally {
      setTesting((s) => {
        const n = new Set(s);
        n.delete(e.id);
        return n;
      });
    }
  };

  /** 谁在用这个出口 —— 用 exitKey 比，和迁移时同一套规则 */
  const usersOf = (e: Exit) =>
    accounts.filter((a) => a.exitId === e.id || (!a.exitId && exitKey(a.proxy) === exitKey(e.proxy)));

  /**
   * **不自动测。**
   *
   * 这里原来是"托管出口一起来就自动实测"，理由是托管该做到"起来即生效"。
   * 但实测是往外发请求、把出口 IP 报给 ipify / ip-api —— 没有用户同意就发，
   * 和「任何检测之前都要确认」直接矛盾。安全优先于便利。
   *
   * 代价是出口刚建好时显示「未实测」，需要点一下「实测出口」。
   * 这一下是用户自己的选择，不是我们替他做的。
   */

  const anyTesting = testing.size > 0;

  /** 正在换节点的出口 + 新选的节点 */
  const [swapFor, setSwapFor] = useState<Exit | null>(null);
  const [swapPick, setSwapPick] = useState<{ subId: string; node: string; label: string } | null>(null);
  const [swapping, setSwapping] = useState(false);
  /** 正在监控连接的出口 */
  const [monitorFor, setMonitorFor] = useState<Exit | null>(null);

  /**
   * 把托管出口换到另一个节点。
   *
   * 顺序和创建时一致：先起新实例（拿真端口），成功后才改出口本身。
   * 失败就停在原地，旧实例还在跑 —— 不能先改状态再起实例，
   * 那样失败之后出口指向一个不存在的节点。
   */
  const doSwap = async () => {
    if (!swapFor || !swapPick) return;
    setSwapping(true);
    try {
      const r = await window.claudeBuddy.exitStart({
        exitId: swapFor.id,
        subId: swapPick.subId,
        node: swapPick.node,
      });
      if (!r.ok || !r.port) {
        setFresh((m) => ({ ...m, [swapFor.id]: { ip: null, reason: r.reason ?? tr("实例启动失败", "Failed to start") } }));
        return;
      }
      onRepaired?.(swapFor.id, r.port, r.host ?? "127.0.0.1");
      onSwapNode?.(swapFor.id, swapPick.subId, swapPick.node);
      // 换节点了，之前那个 IP 不是这条线路的
      setFresh((m) => {
        const n = { ...m };
        delete n[swapFor.id];
        return n;
      });
      setVerify((m) => {
        const n = { ...m };
        delete n[swapFor.id];
        return n;
      });
      setSwapFor(null);
      setSwapPick(null);
    } catch (err) {
      setFresh((m) => ({ ...m, [swapFor.id]: { ip: null, reason: (err as Error)?.message } }));
    } finally {
      setSwapping(false);
    }
  };

  return (
    <>
      {/**
       * TUN 提示 —— 说清楚哪部分不受影响、哪部分会出问题。
       *
       * 老版本这里只有前半句「App 托管的出口不受影响」。那句话**是对的**
       * （环境连 127.0.0.1 回环，TUN 不劫持回环，实测出口 IP 也是真的），
       * 但它漏了后半段：我们自己的 mihomo 往节点服务器拨号是公网流量，
       * **会被 TUN 抓走**，于是变成 环境 → 实例 → TUN → 用户的代理 → 节点
       * 的两跳。实测同一台落地机：直连 0.14s，双层 2.27s，日志里满是
       * `connect error: context deadline exceeded`。出口 IP 还是对的，
       * 所以光看界面根本发现不了。
       *
       * 现在的修法是启动实例时把出站绑到物理网卡（interface-name），
       * 绕开 utun。已经跑着的实例要重启一次才生效。
       */}
      {tun?.active && (
        <div className="tun-note">
          <span>
            <b>{tr("检测到 TUN 模式", "TUN mode detected")}</b>
            {tr(
              "出口 IP 不受影响：环境连的是 127.0.0.1 回环，TUN 不劫持回环流量。但 App 自己的 mihomo 往节点拨号会经过 TUN，多走一跳、变慢、流量也被算两遍 —— 新启动的实例会自动把出站绑到物理网卡绕开它；已经在跑的实例需要重启一次才生效。直连那个出口此刻由本机 TUN 决定，点它右边的「实测」可以立刻量一次。",
              "The exit IP is unaffected: the environment talks to loopback, which TUN does not hijack. But the app's own mihomo is captured by TUN when dialing the node — an extra hop, slower, and traffic counted twice. New instances now bind their outbound to the physical interface; restart a running instance for it to take effect. The Direct row is decided by TUN right now — hit “Test” next to it to measure it.",
            )}
          </span>
        </div>
      )}
      {tun?.partial && (
        <div className="tun-note">
          <span>{tun.reason}</span>
        </div>
      )}
      <div className="em-sub">
        <span>{tr("出口", "Exits")}</span>
        <span className="ex-head-acts">
          {exits.length > 0 && (
            <button className="det-k" onClick={() => void measureAll()} disabled={anyTesting}>
              {anyTesting ? tr("测量中…", "Measuring…") : tr("全部实测", "Measure all")}
            </button>
          )}
          <button className="det-k" onClick={() => setPicking(true)}>
            <IconPlus size={11} />
            {tr("新建出口", "New exit")}
          </button>
        </span>
      </div>

      <div className="em-card">
        {/* 直连也是一行：它是"没有出口"这个选择，不该只藏在别处 */}
        <div
          className={`ex-item${currentExitId ? "" : " on"}`}
          role="button"
          tabIndex={0}
          onClick={() => onUse(undefined)}
          onKeyDown={(ev) => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              onUse(undefined);
            }
          }}
        >
          <span className="ex-radio" />
          <span className="ex-main">
            <b>{tr("直连", "Direct")}</b>
            <small>
              {tun?.active
                ? tr(
                    "用本机当前的网络 —— 本机开着 TUN，真正出口由它决定",
                    "This Mac's own network — TUN is on, so its exit decides",
                  )
                : tr("用这台电脑当前的网络，不经过代理", "This Mac's own network, no proxy")}
            </small>
          </span>
          <span className="ex-tail">
            <span className={`ex-ip mono${directFresh ? (directFresh.ip ? " ok" : " fail") : ""}`}>
              {directBusy
                ? tr("测量中", "…")
                : directFresh
                  ? (directFresh.ip ?? tr("连不上", "Failed"))
                  : (() => {
                      /**
                       * 没实测过就显示存档里的值。
                       *
                       * 它是**上次实测的缓存**，不是"此刻的出口"：TUN 一开一关、
                       * 换 WiFi、切热点，直连出口就会变，而缓存还留着上一个 IP。
                       * 所以超过一小时标「旧」—— 但光标数字不给办法不行，
                       * 右边那个「实测」按钮才是关键：让用户随时能把它刷新掉。
                       */
                      const d = accounts.find((a) => !a.exitId);
                      const ip = d?.lastExitIp;
                      if (!ip) return tr("未测", "—");
                      const age = d?.lastExitCheckedAt ? Date.now() - d.lastExitCheckedAt : Infinity;
                      const stale = age > 3600e3;
                      return (
                        <>
                          {ip}
                          {stale && <em className="ex-stale">{tr("旧", "old")}</em>}
                        </>
                      );
                    })()}
            </span>
            <button
              className="ex-measure"
              disabled={directBusy}
              onClick={(ev) => {
                ev.stopPropagation();
                void measureDirect();
              }}
              title={tr("实测这台电脑此刻的出口 IP", "Measure this Mac's exit now")}
            >
              {directBusy ? tr("测量中", "…") : tr("实测", "Test")}
            </button>
          </span>
        </div>
        {directFresh && !directFresh.ip && directFresh.reason && (
          <div className="ex-fail">{directFresh.reason}</div>
        )}
        {directFresh?.ip && directVerify && (
          <div
            className={`ex-geo v-${
              directVerify.consistent === true ? "ok" : directVerify.consistent === false ? "bad" : "unk"
            }`}
          >
            <span className="ex-geo-main">
              {directVerify.primary && (
                <>
                  <b>{directVerify.primary.country || "?"}</b>
                  {directVerify.primary.city && <span>{directVerify.primary.city}</span>}
                  {directVerify.primary.isp && <small>{directVerify.primary.isp}</small>}
                </>
              )}
              <span className="ex-geo-tag">
                {directVerify.consistent === true
                  ? tr("两源一致", "2 sources agree")
                  : directVerify.consistent === false
                    ? tr("两源不一致", "Sources disagree")
                    : tr("单源，未核验", "Single source")}
              </span>
            </span>
            {directVerify.consistent !== true && directVerify.reason && (
              <small className="ex-geo-why">{directVerify.reason}</small>
            )}
          </div>
        )}

        {exits.map((e) => {
          const users = usersOf(e);
          /**
           * 只认「通过这个端口实测到的」IP。
           *
           * 之前这里回退到 `users[0].lastExitIp`，那是环境在**别的线路**上
           * 测出来的值 —— 换个端口它不会变，于是界面显示 185.x，
           * 实际这条端口走的可能是 172.x。宁可显示「未测」也不显示错的值。
           */
          const f = fresh[e.id];
          const ip = f ? f.ip : e.lastIp ?? null;
          /**
           * 这个 IP 是本次实测的，还是上次留下的？
           *
           * `f` 是本次会话里测出来的结果；没有 `f` 就说明用的是 `e.lastIp`
           * 这个缓存 —— 它可能是几天前、甚至换节点之前量的。同一个数字，
           * 含义完全不同，不能一样地显示。
           */
          const fromNow = Boolean(f?.ip);
          /**
           * 缓存值也要标过期。
           *
           * 一小时，不是一周：托管出口换过节点、节点本身失效、或者本机 TUN 状态变了，
           * 量到的出口都会不一样。留着一周前的数字只会误导。
           */
          const stale = !fromNow && Boolean(e.lastIp) && Boolean(e.checkedAt) && Date.now() - e.checkedAt! > 3600e3;
          const failed = f && !f.ip;
          const on = currentExitId === e.id;
          const shared = users.length > 1;
          const busy = testing.has(e.id);
          /**
           * 待配置：建了但从来没测通过。
           *
           * 这跟"测了但连不上"不同 —— 前者是还没配端口，后者是配了但不通。
           * 两种都要显示出来，但用户要采取的动作不一样：一个是去配置，
           * 一个是去查线路。
           */
          const pending = !ip && !failed;
          return (
            <div className={`ex-item-wrap${on ? " on" : ""}`} key={e.id}>
              <button className={`ex-item${on ? " on" : ""}`} onClick={() => onUse(e.id)}>
                <span className="ex-radio" />
                <span className="ex-main">
                  {editing === e.id ? (
                    <input
                      className="em-in ex-rename"
                      autoFocus
                      value={draft}
                      onChange={(ev) => setDraft(ev.target.value)}
                      onBlur={() => {
                        if (draft.trim()) onRename?.(e.id, draft.trim());
                        setEditing(null);
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter") (ev.target as HTMLInputElement).blur();
                        if (ev.key === "Escape") setEditing(null);
                      }}
                      onClick={(ev) => ev.stopPropagation()}
                    />
                  ) : (
                    <b>{e.label}</b>
                  )}
                  {/**
                   * 一行元信息：标签 · 地址 · 谁在用。
                   *
                   * 之前全挤在一个 <small> 里靠 ` · ` 手拼，字宽不一（标签是彩色块、
                   * 地址是等宽、用户名是普通字）时基线会错开，几行并排看着就是歪的。
                   * 改成 flex + gap，每段自己对齐，标签高度也不再撑歪行高。
                   */}
                  <small className="ex-meta">
                    {e.managed ? (
                      <span className="ex-tag">{tr("App 托管", "Managed")}</span>
                    ) : (
                      <span className="ex-tag own">{tr("你自己的", "Your own")}</span>
                    )}
                    <span className="ex-addr">
                      {e.proxy.protocol}://{e.proxy.host}:{e.proxy.port}
                    </span>
                    {users.length > 0 && (
                      <span className="ex-user">
                        {tr(
                          `${users.map((u) => u.label).join("、")} 在用`,
                          `used by ${users.map((u) => u.label).join(", ")}`,
                        )}
                      </span>
                    )}
                  </small>
                </span>
                <span className={`ex-ip mono${shared ? " bad" : ip ? (stale ? " old" : " ok") : failed ? " fail" : pending ? " pend" : ""}`}>
                  {busy
                    ? tr("测量中", "…")
                    : ip ? (
                        <>
                          {ip}
                          {/* 缓存值超过一周就明说，别让旧数字冒充现状 */}
                          {stale && <em className="ex-stale">{tr("旧", "old")}</em>}
                        </>
                      ) : failed ? (
                        tr("连不上", "Failed")
                      ) : e.managed ? (
                        tr("未实测", "Not measured")
                      ) : (
                        tr("待配置", "Pending")
                      )}
                </span>
              </button>
              {/* 测失败要说清为什么：端口没开、代理没跑、还是线路挂了 */}
              {failed && f?.reason && <div className="ex-fail">{f.reason}</div>}
              {/* 原来这里在 TUN 开着时把测到的 IP 标成「不可信」。删了 ——
                  环境走 127.0.0.1 回环，TUN 碰不到，实测出口 IP 就是节点落地。 */}
              {/**
               * 归属核验：国家 · 城市 · ISP。
               *
               * 只有两个服务都对上才用中性色显示；对不上或只有一个来源时
               * 用告警色并附一句说明 —— 宁可让用户看到"不确定"，
               * 也不要让他以为配好了。
               */}
              {ip && verify[e.id] && (
                <div className={`ex-geo v-${verify[e.id].consistent === true ? "ok" : verify[e.id].consistent === false ? "bad" : "unk"}`}>
                  <span className="ex-geo-main">
                    {verify[e.id].primary && (
                      <>
                        <b>{verify[e.id].primary!.country || "?"}</b>
                        {verify[e.id].primary!.city && <span>{verify[e.id].primary!.city}</span>}
                        {verify[e.id].primary!.isp && <small>{verify[e.id].primary!.isp}</small>}
                      </>
                    )}
                    <span className="ex-geo-tag">
                      {verify[e.id].consistent === true
                        ? tr("两源一致", "2 sources agree")
                        : verify[e.id].consistent === false
                          ? tr("两源不一致", "Sources disagree")
                          : tr("单源，未核验", "Single source")}
                    </span>
                  </span>
                  {verify[e.id].consistent !== true && verify[e.id].reason && (
                    <small className="ex-geo-why">{verify[e.id].reason}</small>
                  )}
                </div>
              )}
              {shared && (
                <div className="ex-warn">
                  {tr(
                    `这个出口被 ${users.length} 个环境共用，在服务端看来是同一台机器。`,
                    `${users.length} environments share this exit, so they look like one machine.`,
                  )}
                </div>
              )}
              {editing !== e.id && (
                <div className="ex-acts">
                  {/**
                                     * 待配置的出口，第一个动作就是「怎么配」。
                                     *
                                     * 之前建完只显示「待配置」，然后什么都没有 —— 用户卡在这里，
                                     * 不知道下一步做什么。这一条是断掉的业务链上最关键的一环：
                                     * 明确告诉他这段 YAML 要贴到哪、贴完怎么回来。
                                     *
                                     * 托管出口不走这条路：它的端口是应用自己开的，没有 YAML 要贴。
                                     * 没测通只可能是实例没起来，所以给的是「重启实例」。
                                     */}
                                    {pending && !e.managed && (
                                      <button className="det-k pri" onClick={() => setConfigFor(e.id)}>
                                        {tr("怎么配", "How to set up")}
                                      </button>
                                    )}
                                    {pending && e.managed && (
                                      <button className="det-k pri" onClick={() => void restartManaged(e)} disabled={busy}>
                                        {busy ? tr("启动中…", "Starting…") : tr("重启实例", "Restart instance")}
                                      </button>
                                    )}
                  {/* 托管出口：看这个出口上真实的连接 —— 证明流量真的走了代理 */}
                  {e.managed && (
                    <button className="det-k" onClick={() => setMonitorFor(e)} disabled={busy}>
                      {tr("连接监控", "Connections")}
                    </button>
                  )}
                  {/* 托管出口换节点：不用删掉重建，实例会原地换掉 */}
                  {e.managed && onSwapNode && (
                    <button
                      className="det-k"
                      onClick={() => {
                        setSwapFor(e);
                        setSwapPick(null);
                      }}
                      disabled={busy}
                    >
                      {tr("换节点", "Change node")}
                    </button>
                  )}
                  {/* 实测：通过这个端口真发一次请求，量它自己的出口 IP */}
                  <button className="det-k" onClick={() => void measure(e)} disabled={busy}>
                    {busy ? tr("测量中…", "Measuring…") : tr("实测出口", "Measure exit")}
                  </button>
                  {/* 自己验：开个真终端，不经过 claude，想跑什么都行 */}
                  {onOpenShell && (
                    <button className="det-k" onClick={onOpenShell}>
                      {tr("开终端自己验", "Verify in a terminal")}
                    </button>
                  )}
                  <button
                    className="det-k"
                    onClick={() => {
                      setEditing(e.id);
                      setDraft(e.label);
                    }}
                  >
                    {tr("重命名", "Rename")}
                  </button>
                  {/**
                   * 删除始终可用 —— 包括正在被使用的出口。
                   *
                   * 之前这里卡了 `users.length === 0`，结果是：配错了一个
                   * 连不上的出口，偏偏它又被某个环境指着，于是永远删不掉，
                   * 只能看着它坏在那里。坏掉的配置必须能清掉。
                   *
                   * 有人用时删掉要二次确认，并把受影响的环境说清楚 ——
                   * 删完之后那些环境会回到「直连」，不能悄悄发生。
                   */}
                  {onDelete && (
                    <button
                      className="det-k danger"
                      onClick={() => {
                        if (users.length === 0) {
                          onDelete(e.id);
                          return;
                        }
                        setConfirmDelete(e.id);
                      }}
                    >
                      {tr("删除", "Delete")}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {picking && (
        <ExitPicker
          onClose={() => setPicking(false)}
          onCreate={(exit) => {
            onCreate(exit);
            setPicking(false);
          }}
        />
      )}

      {/* 删除被占用的出口：说清谁会受影响，再让用户决定 */}
      {confirmDelete &&
        (() => {
          const e = exits.find((x) => x.id === confirmDelete);
          if (!e) return null;
          const users = usersOf(e);
          return (
            <Modal onClose={() => setConfirmDelete(null)} className="dlg-sm" label={tr("删除出口", "Delete exit")}>
              {(close) => (
                <>
                  <h3>{tr("删除这个出口？", "Delete this exit?")}</h3>
                  <p>
                    {tr(
                      `「${e.label}」正在被 ${users.map((u) => u.label).join("、")} 使用。删掉之后，这些环境会回到「直连」，用这台电脑当前的网络出去。`,
                      `“${e.label}” is used by ${users.map((u) => u.label).join(", ")}. After deleting, they fall back to Direct and use this Mac's own network.`,
                    )}
                  </p>
                  <div className="dlg-foot">
                    <button className="btn ghost" onClick={close}>
                      {tr("取消", "Cancel")}
                    </button>
                    <button
                      className="btn danger"
                      onClick={() => {
                        onDelete?.(e.id);
                        setConfirmDelete(null);
                      }}
                    >
                      {tr("删除", "Delete")}
                    </button>
                  </div>
                </>
              )}
            </Modal>
          );
        })()}

      {/**
       * 「怎么配」—— 待配置出口的下一步。
       *
       * 这一段是把业务链接起来的关键：用户建完出口看到「待配置」，
       * 必须知道三件事：贴什么、贴到哪、贴完怎么验证。
       * 少任何一件，他就会卡在这里。
       */}
      {configFor &&
        (() => {
          const e = exits.find((x) => x.id === configFor);
          if (!e) return null;
          const snippet = `listeners:
  - name: claude-${e.proxy.port}
    type: mixed
    port: ${e.proxy.port}
    proxy: "${e.node ?? "节点名"}"`;
          return (
            <Modal onClose={() => setConfigFor(null)} className="dlg-md" label={tr("怎么配", "How to set up")}>
              {(close) => (
                <>
                  <h3>{tr("把这段加进代理配置", "Add this to your proxy config")}</h3>
                  <p className="cfg-lead">
                    {tr(
                      `「${e.label}」用的是 ${e.proxy.host}:${e.proxy.port}，但这个端口还没开。让代理软件多开一个端口，就能单独给这个环境用。`,
                      `“${e.label}” uses ${e.proxy.host}:${e.proxy.port}, but that port is not open yet. Have your proxy app listen on one more port so this environment can use it alone.`,
                    )}
                  </p>

                  <div className="gx-code">
                    <div className="gx-code-h">
                      <span>{tr("粘在配置文件的顶层", "Paste at the top level of the config")}</span>
                      <button
                        className="det-k"
                        onClick={() => {
                          void navigator.clipboard.writeText(snippet);
                          setCopiedCfg(true);
                          setTimeout(() => setCopiedCfg(false), 1500);
                        }}
                      >
                        <IconCopy size={11} />
                        {copiedCfg ? tr("已复制", "Copied") : tr("复制", "Copy")}
                      </button>
                    </div>
                    <pre>{snippet}</pre>
                  </div>

                  <ol className="cfg-steps">
                    <li>
                      {tr(
                        "和 mixed-port 同级，加在配置文件最外层（不是缩进到别的段落里）",
                        "Same level as mixed-port, at the outermost level of the file",
                      )}
                    </li>
                    <li>
                      {tr(
                        `proxy 填你想让这个出口走的节点名。不确定就先用当前在用的那个。`,
                        `Set proxy to the node this exit should use. If unsure, use the one currently active.`,
                      )}
                    </li>
                    <li>{tr("保存后重启代理软件，让它读新配置。", "Save and restart your proxy app so it picks up the change.")}</li>
                    <li>
                      {tr(
                        "回到这里点「实测出口」；通了就会从「待配置」变成具体 IP。",
                        "Come back and hit Measure exit. Once it responds, Pending turns into a real IP.",
                      )}
                    </li>
                  </ol>

                  <div className="dlg-foot">
                    <button className="btn ghost" onClick={close}>
                      {tr("知道了", "Got it")}
                    </button>
                    <button
                      className="btn pri"
                      onClick={() => {
                        close();
                        void measure(e);
                      }}
                    >
                      {tr("我现在去配好了，重测", "I've done it — re-measure")}
                    </button>
                  </div>
                </>
              )}
            </Modal>
          );
        })()}

      {monitorFor && <ExitMonitor exit={monitorFor} onClose={() => setMonitorFor(null)} />}

      {/*
       * 换节点弹窗。
       *
       * 复用 ExitSubscribe —— 它已经是"订阅 + 节点列表"的完整选法，
       * 换节点要的就是同一件事，没必要再写一个选法不一样的弹窗。
       */}
      {swapFor && (
        <Modal onClose={() => setSwapFor(null)} className="xp" label={tr("换节点", "Change node")}>
          {(close) => (
            <>
              <div className="xp-head">
                <b>{tr("给这个出口换个节点", "Change this exit's node")}</b>
                <small>
                  {tr("当前：", "Now: ")}
                  {swapFor.managed?.node ?? swapFor.label}
                </small>
              </div>
              <ExitSubscribe selected={swapPick} onPick={setSwapPick} />
              <div className="xp-foot">
                <button className="btn ghost" onClick={close}>
                  {tr("取消", "Cancel")}
                </button>
                <button className="btn pri" disabled={!swapPick || swapping} onClick={() => void doSwap()}>
                  {swapping ? tr("切换中…", "Switching…") : tr("换到这个节点", "Switch to this node")}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  );
}
