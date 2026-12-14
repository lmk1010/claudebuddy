import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Sidebar from "./components/Sidebar";
import SessionMain from "./components/SessionMain";
import Inspector, { InspectorEmpty } from "./components/Inspector";
import AccountsPage, { CreateEnvDialog, EnvModal, ImportDialog, type EnvSection } from "./components/Accounts";
import Sessions from "./components/Sessions";
import Home from "./components/Home";
import Settings, { type SettingsCat } from "./components/Settings";
import CommandPalette from "./components/CommandPalette";
import CleanPage from "./components/CleanPage";
import NetTestPage from "./components/NetTestPage";
import UsagePage from "./components/Usage";
import Guide, { type GuideTopic } from "./components/Guide";
import { setLang, systemLang, tr } from "./lib/i18n";
import { askDetect } from "./lib/detect";
import DetectGate from "./components/DetectGate";
import { invalidateNetReport, resetNetReports } from "./components/NetReport";
import { clearPendingClone, clearPendingPrompt, getPendingClone, setPendingClone, setPendingPrompt } from "./lib/pendingPrompt";
import type { ApprovedSessionRoute, SessionRoute } from "./lib/bridge";
import { browserLabel, defaultBrowser, loadBrowsers } from "./components/LoginButton";
import Onboarding from "./components/Onboarding";
import Modal, { ConfirmDialog } from "./components/Modal";

/**
 * 出口量测缓存。
 *
 * 切会话、连开几个窗口不该每次都等一次网络往返，所以同一个环境量过的结果
 * 留 45 秒。超过就重量 —— 真正会出事的时间尺度是分钟级，不是秒级。
 */
type ExitSeen = { ok: boolean; ip: string | null; at: number };
const exitSeen = new Map<string, ExitSeen>();
const EXIT_TTL = 45_000;
/** 量出口最多等这么久，超时算「量不到」而不是把会话入口挂住 */
const EXIT_WAIT = 4000;
import { assessSafety } from "./components/SafetyBadge";
import {
  IconAccounts,
  IconAuto,
  IconCheck,
  IconClose,
  IconGear,
  IconPanel,
  IconPlan,
  IconSettings,
  IconShield,
  IconTrash,
} from "./components/iconAliases";
import {
  ACCOUNT_TINTS,
  LEGACY_TINTS,
  nextTint,
  AUTH_LABEL,
  createAccount,
  defaultAccount,
  prettyName,
  compareEnvironments,
  suggestDistinctTerminal,
  migrateExits,
  migrateTimeZone,
  type Account,
  type AccountStatusSnapshot,
  type BuddyState,
  type GitInfo,
  type PermissionMode,
  type ProxyConfig,
  type RecentProject,
  type RhythmStats,
  type ShellWindow,
  type ThemeMode,
  type View,
} from "./lib/model";
import type {
  CheckupResult,
  ProxyCandidate,
  SessionUsage,
  TraceItem,
  KeychainEntry,
  ScannedDir,
  LeakReport,
  DesktopProbe,
  SessionSummary,
  TunProbe,
} from "./lib/bridge";
import "./styles/app.css";
import "./styles/ui.css";
import "./styles/usage.css";
import "./styles/guide.css";

/**
 * ClaudeBuddy 主应用。
 *
 * 一条数据主线：账号是所有隔离的载体。
 *   · 账号 → 配置目录 → CLAUDE_CONFIG_DIR → 一整套独立痕迹
 *   · 账号 → 代理 → HTTPS_PROXY → 一个固定的网络出口
 *   · 账号 → userID / machineID → 遥测里的 device_id
 *
 * 所有"状态"都从主进程实时读，不在渲染层缓存结论：
 * 登录态、出口 IP、身份、痕迹体积，都不是本地猜的。
 */

const EMPTY_STATE: BuddyState = {
  accounts: [defaultAccount()],
  exits: [],
  windows: [],
  activeWindowId: null,
  activeAccountId: null,
  view: "home",
  theme: "system",
  uiScale: 1,
  onboarded: false,
  lastCwd: null,
  /**
   * 会话权限默认「逐次确认」。
   *
   * 以前默认 acceptEdits：文件改动不再问。对一个主打「安全地用 Claude Code」
   * 的产品，默认放宽权限是反的 —— 用户第一次跑起来就应该看到每一次操作。
   * 需要顺手的自己去权限菜单里放宽，那是他自己选的。
   */
  permission: "manual",
  rhythmGuard: true,
  rhythmThreshold: 12,
  cursorStyle: "bar",
  cursorBlink: true,
  copyOnSelect: false,
  terminalFontSize: 13,
  terminalFontFamily: "JetBrains Mono",
  restoreSessions: true,
  sidebarOpen: true,
  bannerDismissed: false,
  onboardingStep: 1,
};

/** 触发弹层的按钮矩形（视口坐标）—— 弹层靠它决定上下左右 */
interface AnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

type Menu =
  | { kind: "account"; at: AnchorRect }
  | { kind: "permission"; at: AnchorRect }
  | null;

export default function App() {
  const [state, setState] = useState<BuddyState>(EMPTY_STATE);
  // 语言在渲染前定下来：下面所有子组件里的 tr() 读的都是这一次的值
  setLang(state.lang ?? systemLang());

  /**
   * 切语言时，把应用自己起的名字一起换掉：默认环境叫「默认 / Default」，
   * 开在家目录的会话叫「主目录 / Home」。用户自己改过的名字不动。
   */
  const langNow = state.lang ?? systemLang();
  useEffect(() => {
    resetNetReports();
    setState((s) => {
      const accName = tr("默认", "Default");
      const winName = tr("主目录", "Home");
      let changed = false;
      const accounts = s.accounts.map((a) => {
        if (a.configDir === ".claude" && (a.label === "默认" || a.label === "Default") && a.label !== accName) {
          changed = true;
          return { ...a, label: accName };
        }
        return a;
      });
      const windows = s.windows.map((w) => {
        if ((w.title === "主目录" || w.title === "Home") && w.title !== winName) {
          changed = true;
          return { ...w, title: winName };
        }
        return w;
      });
      return changed ? { ...s, accounts, windows } : s;
    });
    // 账号数变化 = 存档刚读进来，也要对一遍
  }, [langNow, state.accounts.length]);
  const [ready, setReady] = useState(false);
  const [sysDark, setSysDark] = useState(false);
  const [forcedTheme, setForcedTheme] = useState<"light" | "dark" | null>(null);
  const [ptyOk, setPtyOk] = useState(true);
  const [username, setUsername] = useState("");
  const [home, setHome] = useState("/Users/you");

  // 账号实时状态（全部来自主进程）
  const [status, setStatus] = useState<Record<string, AccountStatusSnapshot>>({});
  const [exitIp, setExitIp] = useState<Record<string, string | null>>({});
  const [, setChecking] = useState<Record<string, boolean>>({});
  /** 从别处直接跳进设置的某个分类（比如账号菜单里的「清理本机」） */
  const [settingsCat, setSettingsCat] = useState<SettingsCat>("general");
  const [guideTopic, setGuideTopic] = useState<GuideTopic>("direct");
  /** 回调里要读最新 state 又不想把 state 塞进依赖时用 */
  const stateRef = useRef(state);
  stateRef.current = state;
  const exitIpRef = useRef(exitIp);
  exitIpRef.current = exitIp;
  /** 进设置之前在哪一页 —— 「返回应用」回到那里，而不是一律回首页 */
  const lastViewRef = useRef<View>("home");
  useEffect(() => {
    if (state.view !== "settings") lastViewRef.current = state.view;
  }, [state.view]);
  const [loginTerm, setLoginTerm] = useState<Record<string, string>>({});
  const lastLoginExit = useRef(new Map<string, string>());
  const [traces, setTraces] = useState<Record<string, TraceItem[] | undefined>>({});
  /** 每个环境碰过的仓库指纹：undefined = 还没量（要跑 git，按需取） */
  const [repos, setRepos] = useState<Record<string, string[] | undefined>>({});
  const [keychain, setKeychain] = useState<KeychainEntry[] | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [scanned, setScanned] = useState<ScannedDir[] | null>(null);

  // 运行期
  const [stats, setStats] = useState<RhythmStats | null>(null);
  const [usage, setUsage] = useState<SessionUsage | null>(null);
  const [git, setGit] = useState<GitInfo | null>(null);
  const [recent, setRecent] = useState<RecentProject[]>([]);
  const [menu, setMenu] = useState<Menu>(null);
  const [palette, setPalette] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  /**
   * 右侧面板默认收起。
   *
   * 它显示的是「这个会话在跑什么」，而绝大多数时间用户在看终端本身；
   * 默认展开等于把三分之一宽度让给一个暂时不需要看的报表。
   */
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [toast, setToast] = useState<{ title: string; body?: string } | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const launchRequests = useRef(new Map<string, ApprovedSessionRoute>());
  const approveLaunch = useCallback((id: string, { configDir, exitId, enforceProxy, proxy }: Account) => {
    launchRequests.current.set(id, { configDir, exitId, enforceProxy, proxy });
  }, []);
  /** 编辑环境弹窗：哪个环境、先停在哪个分类 */
  const [editor, setEditor] = useState<{ id: string; section: EnvSection } | null>(null);
  const drawerAccountId = editor?.id ?? null;
  const [createOpen, setCreateOpen] = useState(false);
  /** 二次确认（关会话等不可撤回的操作） */
  const [confirm, setConfirm] = useState<{
    title: string;
    body: string;
    okLabel: string;
    /** 拆掉安全模型这类操作必须手动点，不能回车过 */
    requireManual?: boolean;
    onOk: () => void;
  } | null>(null);
  /** 让主界面输入框重新拿焦点的信号 —— 侧栏「新建会话」在主界面上再点一次时用 */
  const [focusSignal, setFocusSignal] = useState(0);
  /** 每个环境的历史会话：undefined = 还没加载 */
  const [sessionsByAccount, setSessionsByAccount] = useState<
    Record<string, SessionSummary[] | undefined>
  >({});

  // ── 环境自检：打开软件第一件事就是查能不能用
  const [checkup, setCheckup] = useState<CheckupResult | null>(null);
  const [checkingUp, setCheckingUp] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installLog, setInstallLog] = useState("");

  // ── 代理探测：找本机可用的小飞机
  const [proxyCandidates, setProxyCandidates] = useState<ProxyCandidate[] | null>(null);
  const [scanningProxy, setScanningProxy] = useState(false);

  const loadedRef = useRef(false);

  // ── 启动加载
  useEffect(() => {
    let alive = true;
    void (async () => {
      const i = await window.claudeBuddy.info();
      if (!alive) return;
      setSysDark(i.darkMode);
      setUsername(i.username);
      setHome(i.home);
      setPtyOk(i.ptyAvailable);
      if (i.forcedTheme) setForcedTheme(i.forcedTheme);

      const raw = (await window.claudeBuddy.loadState()) as Partial<BuddyState> | null;
      if (!alive) return;
      if (raw && Array.isArray(raw.accounts) && raw.accounts.length > 0) {
        // 旧版标识色全是墨灰、互相分不清 —— 按顺序换成新色板，第一个保持墨色
        const accs = raw.accounts
          .map(normalizeAccount)
          .map((a, i) =>
            LEGACY_TINTS.includes(a.tint.toLowerCase()) ? { ...a, tint: ACCOUNT_TINTS[i % ACCOUNT_TINTS.length] } : a,
          );
        const ids = new Set(accs.map((a) => a.id));
        /**
         * 丢掉引用了已删除环境的会话。
         * 留着的话启动时会拿一个不存在的 accountId 去 spawn，
         * 终端里直接冒一句「启动失败：未知账号」。
         */
        const wins =
          Array.isArray(raw.windows) && raw.restoreSessions !== false
            ? raw.windows
                .filter((w) => ids.has(w.accountId))
                // 老会话：开在家目录、名字还是用户名的，改叫「主目录」
                .map((w) => (w.cwd === i.home && w.title === prettyName(i.home) ? { ...w, title: tr("主目录", "Home") } : w))
                // 标一下：这些是磁盘上恢复回来的，启动时要 --resume 而不是拿旧 id 当新会话
                .map((w) => ({ ...w, restored: true }))
            : [];
        const keptActive = wins.some((w) => w.id === raw.activeWindowId);
        setState(
          migrateTimeZone(
            migrateExits({
              ...EMPTY_STATE,
              ...raw,
              accounts: accs,
              windows: wins,
              activeWindowId: raw.restoreSessions !== false && keptActive ? (raw.activeWindowId ?? null) : null,
              activeAccountId: raw.activeAccountId ?? raw.accounts[0]?.id ?? null,
              theme: isTheme(raw.theme) ? raw.theme : "system",
              /**
               * 重启后不自动回到上次的会话页。
               *
               * 以前这里原样恢复 view；而会话页一挂载 TerminalView 就 spawnTerm，
               * 那条路不经过 gateExit —— 于是「重启 → 直接进会话 → claude 已经带着
               * 当前出口开会话」整个过程一次核对都没做。恢复会话列表可以，
               * 但落点必须是首页：出口在这儿重新核实，用户自己按进去。
               */
              view: isView(raw.view) && raw.view === "session" ? "home" : isView(raw.view) ? raw.view : "home",
            }),
          ),
        );
      } else {
        setState((s) => ({ ...s, theme: i.darkMode ? "dark" : "light" }));
      }
      loadedRef.current = true;
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!loadedRef.current) return;
    const windows = state.windows.filter((w) => !getPendingClone(w.id));
    window.claudeBuddy.saveState(windows.length === state.windows.length ? state : { ...state, windows });
  }, [state]);

  // 主题
  const resolvedTheme: "light" | "dark" =
    forcedTheme ?? (state.theme === "system" ? (sysDark ? "dark" : "light") : state.theme);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    document.documentElement.style.fontSize = `${13.5 * state.uiScale}px`;
  }, [state.uiScale]);

  useEffect(() => {
    const off = window.claudeBuddy.onSystemTheme?.((dark) => setSysDark(dark));
    return off;
  }, []);

  const update = useCallback((patch: Partial<BuddyState>) => {
    setState((s) => ({ ...s, ...patch }));
  }, []);

  /** 跑环境自检 —— 启动时、装完之后、用户手动点，都走这里 */
  const runCheckup = useCallback(async () => {
    setCheckingUp(true);
    try {
      setCheckup(await window.claudeBuddy.checkupRun());
    } catch (error) {
      setToast({ title: tr("本地检查失败", "Local check failed"), body: String(error) });
    } finally {
      setCheckingUp(false);
    }
  }, []);

  /** 一键装 Claude Code，日志实时显示 */
  const installCli = useCallback(async () => {
    setInstalling(true);
    setInstallLog("");
    try {
      const r = await window.claudeBuddy.checkupInstall();
      setCheckup(await window.claudeBuddy.checkupRecheck());
      setToast({
        title: r.ok ? tr("装好了", "Installed") : tr("安装失败", "Install failed"),
        body: r.ok ? tr("可以继续了", "You can continue") : tr("查看安装日志，或按页面上的命令手动安装。", "Check the install log or use the manual command shown here."),
      });
    } catch (error) {
      setToast({ title: tr("安装失败", "Install failed"), body: String(error) });
    } finally {
      setInstalling(false);
    }
  }, []);

  // 装的时候把日志接过来
  useEffect(() => {
    const off = window.claudeBuddy.onCheckupLog((text) =>
      setInstallLog((prev) => (prev + text).slice(-4000)),
    );
    return off;
  }, []);

  const activeAccount = useMemo(
    () => state.accounts.find((a) => a.id === state.activeAccountId) ?? state.accounts[0] ?? null,
    [state.accounts, state.activeAccountId],
  );

  /** 找本机可用代理：系统代理 + 常见端口，只列实测能通的 */
  const scanProxy = useCallback(async () => {
    setScanningProxy(true);
    try {
      if (!(await askDetect({
        targets: ["api.ipify.org"],
        exposes: tr("候选代理线路的出口 IP 和请求时间。", "The candidate proxies' exit IPs and request timing."),
        why: tr("检查本机检测到的代理端口中，哪些能连接外网。", "Check which of the detected proxy ports can reach the internet."),
      }))) return;
      const r = await window.claudeBuddy.proxyDiscover(activeAccount?.id);
      setProxyCandidates(r.list);
    } catch (error) {
      setToast({ title: tr("代理检测失败", "Proxy discovery failed"), body: String(error) });
    } finally {
      setScanningProxy(false);
    }
  }, [activeAccount?.id]);

  const activeWindow = useMemo(
    () => state.windows.find((w) => w.id === state.activeWindowId) ?? null,
    [state.windows, state.activeWindowId],
  );

  /** 抽屉当前指向的账号（按 id 查，切账号不会串） */
  const drawerAccount = useMemo(
    () => (drawerAccountId ? state.accounts.find((a) => a.id === drawerAccountId) ?? null : null),
    [state.accounts, drawerAccountId],
  );

  const [desktop, setDesktop] = useState<DesktopProbe | null>(null);
  /** UDP / STUN 泄漏面 —— 跟 Desktop 一起周期性体检 */
  const [leak, setLeak] = useState<LeakReport | null>(null);
  /**
   * 正在跑的会话 id。
   *
   * 侧栏那个圆点看的是这个，不是“我是不是正在看它”——
   * 离开页面不等于会话停了，进程还在跑就该是绿的。
   */
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [sessionRoutes, setSessionRoutes] = useState<Record<string, SessionRoute>>({});
  /** 安全状态：常驻右栏顶部，四步全过才显示"环境就绪" */
  const [safetyOpen, setSafetyOpen] = useState(false);
  const safety = useMemo(
    () =>
      assessSafety(
        activeAccount,
        activeAccount ? status[activeAccount.id] : undefined,
        activeAccount ? exitIp[activeAccount.id] : null,
        desktop,
        leak,
      ),
    [activeAccount, status, exitIp, desktop, leak],
  );

  /**
   * 和"另一个环境"的对比。
   *
   * 挑哪个作对照：优先选另一个已登录的环境 —— 那才是真正需要拉开的两间屋子。
   * 只有一个环境时不显示，免得自说自话。
   */
  const drawerSimilar = useMemo(() => {
    if (!drawerAccount) return null;
    const others = state.accounts.filter((a) => a.id !== drawerAccount.id);
    if (others.length === 0) return null;
    const other = others.find((a) => a.auth === "signedIn") ?? others[0];
    return {
      otherLabel: other.label,
      report: compareEnvironments(
        drawerAccount,
        other,
        (id) => exitIp[id],
        (id) => repos[id],
      ),
    };
  }, [drawerAccount, state.accounts, exitIp, repos]);

  /**
   * Claude Desktop 的本地体检。
   *
   * 只读文件和进程，不发请求 —— 探测本身不能变成新的风控信号。
   * 主进程那边有 30 秒缓存，这边隔几分钟问一次就够了。
   */
  useEffect(() => {
    let alive = true;
    const load = () => {
      void window.claudeBuddy.desktopProbe().then(
        (r) => {
          if (alive) setDesktop(r);
        },
        () => {
          /* 探测失败就当没装，不干扰使用 */
        },
      );
      void window.claudeBuddy.leakProbe().then(
        (r) => {
          if (alive) setLeak(r);
        },
        () => {
          /* 体检失败不干扰使用 */
        },
      );
    };
    load();
    const timer = setInterval(load, 5 * 60 * 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  /**
   * 同步“哪些会话在跑”。
   *
   * 事件驱动为主（进程退出立刻反应），外加一个慢轮询兜底（进程自然结束、
   * 或者渲染层重载后对不上时能自己纠回来）。集合没变就不写 state，
   * 否则每 2.5 秒白重渲染一次。
   */
  useEffect(() => {
    let alive = true;
    const same = (a: Set<string>, b: string[]) => a.size === b.length && b.every((x) => a.has(x));
    const sync = async () => {
      try {
        const ids = await window.claudeBuddy.liveTerms();
        if (!alive) return;
        setRunning((prev) => (same(prev, ids) ? prev : new Set(ids)));
        /**
         * 顺手把每个会话的最后活动时间写回 state。
         *
         * 以前这个值只在新建窗口时写一次，所以侧栏「最近」的顺序永远是开窗顺序，
         * 右边那个时间也一直停在建窗那一刻 —— 一个跑了一下午的会话不会浮上来，
         * 反而把刚开的空会话排在它上面。主进程本来就在统计，直接接上就行。
         */
        const rows = await window.claudeBuddy.activity();
        if (!alive) return;
        const routes = Object.fromEntries(rows.flatMap(({ id, route }) => route ? [[id, route] as const] : []));
        setSessionRoutes((prev) => JSON.stringify(prev) === JSON.stringify(routes) ? prev : routes);
        const at = new Map(rows.map((r) => [r.id, r.lastActivityAt] as const));
        setState((s) => {
          let changed = false;
          const wins = s.windows.map((w) => {
            const t = at.get(w.id);
            if (!t || t <= w.lastActivityAt) return w;
            changed = true;
            return { ...w, lastActivityAt: t };
          });
          return changed ? { ...s, windows: wins } : s;
        });
      } catch {
        /* 主进程不可用就保持上一次的值 */
      }
    };
    void sync();
    const timer = setInterval(sync, 2500);
    const offExit = window.claudeBuddy.onTermExit(() => void sync());
    return () => {
      alive = false;
      clearInterval(timer);
      offExit();
    };
  }, []);

  /**
   * 侧栏用的「每个会话当前上下文占用」。
   *
   * ── 为什么单独一个轮询、间隔还更长 ──────────────────
   * 上面那个 2.5s 的循环只读内存里的时间戳，很便宜。
   * 这个要碰磁盘（每个会话读文件尾部 256KB），跟它绑在一起会让「同步运行状态」
   * 从几毫秒变成几十毫秒。8 秒一次足够 —— 上下文是慢慢长的，
   * 用户盯着侧栏也不会因为晚几秒就误判。
   *
   * 只问**还在跑**的会话：进程已经结束的那些，数字不会变了，
   * 上一次读到的值继续显示就行。
   */
  const [ctx, setCtx] = useState<Record<string, { input: number; model: string | null } | null>>({});
  useEffect(() => {
    let alive = true;
    const sync = async () => {
      // 只拿真的在跑的：state.windows 里可能有一堆早就关掉的
      const live = stateRef.current.windows.filter((w) => w.runsClaude && w.sessionId && running.has(w.id));
      if (live.length === 0) return;
      try {
        const r = await window.claudeBuddy.usageContexts({
          items: live.map((w) => ({ windowId: w.id, sessionId: w.sessionId!, accountId: w.accountId })),
        });
        if (alive) setCtx((prev) => ({ ...prev, ...r }));
      } catch {
        /* 读不到就保持上一次的值，不要把条清空——那会像“突然归零” */
      }
    };
    void sync();
    const t = setInterval(sync, 8000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [running]);

  /**
   * 打开环境详情时，把参与对比的两个环境的仓库指纹量出来。
   *
   * 这一步要真的跑 git（本地、不联网），所以不能塞进状态刷新，
   * 也不能每次保存都跑 —— 只在箱庭打开时取一次，取到就缓在 repos 里。
   */
  useEffect(() => {
    if (!drawerAccountId) return;
    const others = stateRef.current.accounts.filter((a) => a.id !== drawerAccountId);
    const other = others.find((a) => a.auth === "signedIn") ?? others[0];
    for (const id of [drawerAccountId, other?.id]) {
      if (!id || repos[id] !== undefined) continue;
      void window.claudeBuddy.accountRepos(id).then(
        (h) => setRepos((m) => ({ ...m, [id]: h })),
        () => setRepos((m) => ({ ...m, [id]: [] })),
      );
    }
  }, [drawerAccountId, repos]);

  /**
   * 一键拉开差距：把终端画像换成和现有环境都不同的一组。
   *
   * 只动能动的东西 —— 内核、架构、账号 UUID 一律不碰，也不假装能碰。
   */
  const diversify = useCallback(
    (acc: Account) => {
      const used = state.accounts.filter((a) => a.id !== acc.id).map((a) => a.terminal);
      const next = suggestDistinctTerminal(acc, used.filter(Boolean));
      setState((s) => ({
        ...s,
        accounts: s.accounts.map((a) =>
          a.id === acc.id ? { ...a, terminal: next } : a,
        ),
      }));
      setToast({
        title: tr("终端画像已换", "Terminal profile changed"),
        body: `${next.term} · ${next.lang} · ${next.tz}`,
      });
    },
    [state.accounts],
  );

  // ── 刷新账号状态（登录态 + 身份）
  const refreshAccount = useCallback(async (id: string) => {
    try {
      const s = await window.claudeBuddy.accountStatus(id);
      setStatus((prev) => ({
        ...prev,
        [id]: {
          exists: s.exists,
          // 会话里 Claude 亲口说过「账号正在暂时风控」的，凭据再在也照样标出来，直到重新登录
          /**
           * auth 只说本地凭据（登着 / 失效 / 没登），不再把 heldAt 揉进来。
           *
           * 以前是 `s.auth === "signedIn" && heldAt ? "suspended" : s.auth`——
           * 于是凭据一消失就退回“未登录”，“这个号被风控了”这件事跟着一起不见了。
           * 现在两条轴分开：auth 管凭据，heldAt 管风控，界面两者都显示。
           */
          auth: s.auth,
          configDir: s.configDir,
          email: s.email,
          accountUuid: s.accountUuid,
          orgUuid: s.orgUuid,
          tier: s.tier,
          identity: s.identity,
          profile: s.profile
            ? { ...s.profile, repoHashes: [] }
            : undefined,
        },
      }));
    } catch {
      /* 主进程不可用时保持上一次的值 */
    }
  }, []);

  const refreshAll = useCallback(async () => {
    for (const a of state.accounts) {
      await refreshAccount(a.id);
    }
  }, [state.accounts, refreshAccount]);

  useEffect(() => {
    if (!ready) return;
    void refreshAll();
    void window.claudeBuddy.recentProjects(activeAccount?.id).then(setRecent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, refreshAll, activeAccount?.id]);

  useEffect(() => {
    if (ready && !state.onboarded) void runCheckup();
  }, [ready, state.onboarded, runCheckup]);

  // 登录中轮询：只认 CLI 写下的结果，2 秒一次
  useEffect(() => {
    const loggingIn = Object.keys(loginTerm);
    if (loggingIn.length === 0) return;
    const t = setInterval(() => {
      for (const id of loggingIn) void refreshAccount(id);
    }, 2000);
    return () => clearInterval(t);
  }, [loginTerm, refreshAccount]);

  // 登录成功后，把该账号的 email 回写到本地账号表
  useEffect(() => {
    setState((current) => {
      let changed = false;
      const accounts = current.accounts.map((a) => {
        const snapshot = status[a.id];
        if (!snapshot) return a;
        const patch: Partial<Account> = {};
        if (snapshot.auth !== a.auth) patch.auth = snapshot.auth;
        if (snapshot.email && snapshot.email !== a.email) patch.email = snapshot.email;
        if (snapshot.tier && snapshot.tier !== a.tier) patch.tier = snapshot.tier;
        if (snapshot.accountUuid && snapshot.accountUuid !== a.accountUuid) patch.accountUuid = snapshot.accountUuid;
        if (!Object.keys(patch).length) return a;
        changed = true;
        return { ...a, ...patch };
      });
      return changed ? { ...current, accounts } : current;
    });
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  // 登录进程退出：清掉控制台并复核状态，避免界面挂在"等待输出"
  useEffect(() => {
    const off = window.claudeBuddy.onLoginExit(({ id, termId, exitCode }) => {
      lastLoginExit.current.set(id, termId);
      setLoginTerm((m) => {
        if (m[id] !== termId) return m;
        const n = { ...m };
        delete n[id];
        return n;
      });
      // 重新登录成功 = 换了凭据，之前记下的「暂时风控」作废，重新判断
      if (exitCode === 0) {
        stateRef.current = {
          ...stateRef.current,
          accounts: stateRef.current.accounts.map((a) => (a.id === id ? { ...a, heldAt: undefined } : a)),
        };
        setState((s) => ({ ...s, accounts: s.accounts.map((a) => (a.id === id ? { ...a, heldAt: undefined } : a)) }));
      } else if (exitCode !== null) {
        setToast({
          title: tr("授权未完成", "Authorization did not complete"),
          body: tr("确认网络出口和浏览器设置后，可以重新登录。", "Check your network exit and browser settings, then try signing in again."),
        });
      }
      void refreshAccount(id);
    });
    // 会话里 Claude 说账号在暂时风控：记下来、立刻标红，并告诉用户
    const offFlag = window.claudeBuddy.onAccountFlag(({ accountId }) => {
      const acc = stateRef.current.accounts.find((a) => a.id === accountId);
      setState((s) => ({ ...s, accounts: s.accounts.map((a) => (a.id === accountId ? { ...a, heldAt: Date.now() } : a)) }));
      setStatus((prev) => (prev[accountId] ? { ...prev, [accountId]: { ...prev[accountId] } } : prev));
      setToast({
        title: tr(`「${acc?.label ?? ""}」的账号进入暂时风控`, `"${acc?.label ?? ""}" is temporarily restricted`),
        body: tr("这是风控状态，不等于封号。可以先换一个环境用、等它解除；要看具体原因去 claude.ai/restricted", "This is a risk-control state, not necessarily a ban. Switch to another environment and let it clear; check claude.ai/restricted for the reason"),
      });
    });
    /**
     * 抓到直连：这不是预测，是「已经带着外层 IP 出去了」。
     *
     * 风控上只要一次就足够，所以弹窗要把话说死 —— 停会话、查工具，
     * 不能让人以为是统计提示随手关掉。
     */
    const offLeak = window.claudeBuddy.onSessionLeak((p) => {
      setToast({
        title: tr(`「${p.label || p.accountId}」有直连：${p.remote}`, `"${p.label || p.accountId}" went direct to ${p.remote}`),
        body: tr(
          "这条连接没有走环境出口，已经带着外层 IP 出去了。风控上只要一次就够——建议立刻停掉这个会话，检查是哪个工具绕过了代理。",
          "This connection bypassed the environment exit and left with the outer IP. One is enough for risk control — stop this session and find which tool bypassed the proxy.",
        ),
      });
    });
    return () => {
      off();
      offFlag();
      offLeak();
    };
  }, [refreshAccount]);

  // 登录终端只在"正在等授权"时才有意义：一旦账号已登录就立刻收掉，
  // 否则 shell 会一直挂着，界面永远停在"等待 CLI 输出"
  useEffect(() => {
    for (const [accId, termId] of Object.entries(loginTerm)) {
      if (status[accId]?.auth !== "signedIn") continue;
      void window.claudeBuddy.accountCloseLogin(accId, termId);
      setLoginTerm((m) => {
        const n = { ...m };
        delete n[accId];
        return n;
      });
      setToast({ title: tr("登录成功", "Signed in"), body: status[accId]?.email ?? "" });
    }
  }, [status, loginTerm]);

  // 页面卸载时把还开着的登录终端关掉，不留孤儿进程
  useEffect(() => {
    const onUnload = () => {
      for (const [accId, termId] of Object.entries(loginTerm)) {
        void window.claudeBuddy.accountCloseLogin(accId, termId);
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [loginTerm]);

  // ── 节奏采样
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (!activeWindow || !state.rhythmGuard) {
        setStats(null);
        return;
      }
      const rows = await window.claudeBuddy.activity();
      if (!alive) return;
      const mine = rows.find((r) => r.id === activeWindow.id);
      if (!mine) {
        setStats(null);
        return;
      }
      const perMinute = mine.buckets.length ? mine.buckets[mine.buckets.length - 1] : 0;
      setStats({
        lastHour: mine.lastHour,
        perMinute,
        // 主进程算好的真中位数；以前这里是 sessionSeconds / lastHour 平均值
        medianGap: mine.medianGap,
        sessionTotal: mine.lastHour,
        sessionSeconds: mine.sessionSeconds,
        buckets: mine.buckets,
      });
    };
    void tick();
    const t = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [activeWindow, state.rhythmGuard]);

  // ── 上下文用量
  useEffect(() => {
    if (!activeWindow || !activeAccount) {
      setUsage(null);
      return;
    }
    let alive = true;
    const read = () => {
      void window.claudeBuddy
        .sessionUsage({
          configDir: activeAccount.configDir,
          cwd: activeWindow.cwd,
          sessionId: activeWindow.sessionId,
        })
        .then((u) => {
          if (alive) setUsage(u);
        });
    };
    read();
    const t = setInterval(read, 8000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [activeWindow, activeAccount]);

  // ── git
  useEffect(() => {
    if (!activeWindow) {
      setGit(null);
      return;
    }
    let alive = true;
    const read = () => {
      void window.claudeBuddy.gitInfo(activeWindow.cwd).then((g) => {
        if (alive) setGit(g);
      });
    };
    read();
    const t = setInterval(read, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [activeWindow]);

  /**
   * 出口闸的弹窗。
   *
   * 挂在 state 上而不是 toast 上：这件事必须等用户点一下才能继续，
   * 一闪而过的提示拦不住任何东西。
   */
  const [ipGate, setIpGate] = useState<{
    account: Account;
    kind: "mismatch" | "unknown";
    current: string | null;
    expected: string;
    next: () => void;
  } | null>(null);

  /**
   * TUN 接管闸的弹窗。
   *
   * 跟出口不一致是两件不同的事（一个是“走错了出口”、一个是“出口隔离根本不成立”），
   * 所以分开一个状态，文案才能说到点上。
   */
  const [tunGate, setTunGate] = useState<{
    account: Account;
    tun: TunProbe;
    next: () => void;
  } | null>(null);

  // ── 建会话
  const spawnNow = useCallback((account: Account, cwd: string, runsClaude: boolean, firstPrompt?: string, rawCommand?: string, resumeSessionId?: string, cloneUrl?: string) => {
    if (account.enforceProxy && account.proxy.protocol === "none") {
      setEditor({ id: account.id, section: "network" });
      setToast({
        title: tr("这个环境还没配出口", "No exit configured yet"),
        body: tr("请配置代理，或在网络出口中明确选择直连。", "Configure a proxy or explicitly choose Direct under Network Exits."),
      });
      return;
    }
    // 家目录的目录名就是用户名，几个会话全叫同一个名字分不清 —— 直接叫「主目录」
    const base = cwd === home ? tr("主目录", "Home") : prettyName(cwd);
    const win: ShellWindow = {
      id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: base,
      accountId: account.id,
      cwd,
      runsClaude,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      permission: stateRef.current.permission,
      /**
       * 起 claude 时固定用它做 --session-id，右栏的上下文读数就能精确对上这个窗口。
       * 恢复历史会话时不另生成：沿用被恢复那个 id，读数才对得上同一份对话。
       */
      sessionId: resumeSessionId ?? crypto.randomUUID(),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(rawCommand ? { rawCommand } : {}),
    };
    if (firstPrompt) setPendingPrompt(win.id, firstPrompt);
    if (cloneUrl) setPendingClone(win.id, cloneUrl);
    approveLaunch(win.id, account);
    setState((s) => ({
      ...s,
      // 同一个目录开第二个时，页签上要能分得清：api-server · 2
      windows: [
        ...s.windows,
        {
          ...win,
          title: (() => {
            const taken = new Set(s.windows.map((w) => w.title));
            if (!taken.has(base)) return base;
            let n = 2;
            while (taken.has(`${base} · ${n}`)) n++;
            return `${base} · ${n}`;
          })(),
        },
      ],
      activeWindowId: win.id,
      activeAccountId: account.id,
      view: "session",
      lastCwd: cloneUrl ? s.lastCwd : cwd,
      lastCwdByAccount: cloneUrl ? s.lastCwdByAccount : { ...(s.lastCwdByAccount ?? {}), [account.id]: cwd },
    }));
    setShowDiff(false);
    // 进会话先看终端本身，右栏要看再展开
    setInspectorOpen(false);
    void refreshAccount(account.id);
  }, [refreshAccount, home, approveLaunch]);

  /**
   * 出口闸 —— 开任何会话之前先把出口核实一道。
   *
   * 会话一开，里面跑的 CLI 就会带着这台机器的真实出口发请求。环境里记的出口 IP
   * 和当前不一致，或者根本量不出来（代理挂了、断网、超时），都先停下来问一句：
   * 这一步挡的正是「在国内的 IP 上打开美国环境的会话」—— 那种情况一旦真连上，
   * 账号那边看到的是异地，不是我们的 bug。
   *
   * 没记录过出口的环境不拦：第一次进就是它定基线的那一次。
   */
  const gateExit = useCallback(async (account: Account, run: () => void) => {
    /**
     * 先查 TUN —— 纯本地（ifconfig / route / netstat），不发包、无需确认。
     *
     * 为什么这件事必须放在会话闸里：多出口隔离靠的是注入 HTTPS_PROXY，
     * 而 TUN 在网络层接管整机流量，进程级变量直接被绕过 —— 用户以为自己
     * 给每个环境配了不同出口，实际全走同一条。以前这个结论只在「网络出口」
     * 页展示一下，开会话时根本不看，于是用户可以带着一个失效的隔离开一整天。
     */
    let tun: TunProbe | null = null;
    try {
      tun = await window.claudeBuddy.tunProbe();
    } catch {
      /* 查不到就不拦，交给下面正常流程 */
    }
    /**
     * 只有「直连」的环境才受 TUN 影响。
     *
     * 走本地代理端口的环境（App 托管、或者用户自己配的 127.0.0.1:xxxx）
     * 连的是回环，TUN 不劫持回环流量 —— 实测过：托管 185.186.60.71、
     * 直连同一时刻也是 185.186.60.71，但那是外层的节点恰好相同，
     * 两个通道本身是独立的。
     *
     * 以前这里对所有环境都拦，把正常状态报成故障，用户只能每次点
     * 「仍然进入」。真正的风险只剩一种：**直连**的出口由 TUN 决定，
     * 所有直连环境共用同一条，用户却以为它们各自独立。
     *
     * TUN 下托管实例会双跳（慢），那个由 instances.cjs 绑物理网卡解决，
     * 属于性能问题，不该拦开会话。
     */
    const p = account.proxy;
    const usesLocalProxy = Boolean(account.exitId) || Boolean(p?.protocol && p.protocol !== "none" && p.host);
    if (tun?.active && !usesLocalProxy) {
      setTunGate({ account, tun, next: run });
      return;
    }

    const expected = account.lastExitIp;
    if (!expected) {
      run();
      return;
    }

    const routeKey = JSON.stringify([account.id, account.exitId, p.protocol, p.host, p.port, p.username]);
    const cached = exitSeen.get(routeKey);
    let seen: ExitSeen;
    if (cached && Date.now() - cached.at < EXIT_TTL) {
      seen = cached;
    } else {
      /**
       * 开会话前这道核对要往外发请求，所以先问。
       *
       * 拒绝就**跳过核对、照常开会话** —— 这道闸门是保护措施，
       * 不是使用前提。拒绝的人只是选择自己承担"出口可能变了"的风险，
       * 不该因此连会话都开不了。但要说清楚跳过了什么。
       */
      const allow = await askDetect({
        targets: ["api.ipify.org", "ifconfig.co"],
        exposes: tr(
          `环境「${account.label}」当前的出口 IP 与请求时间。`,
          `The current exit IP of environment “${account.label}”, plus the request time.`,
        ),
        why: tr(
          `开会话前核对一下出口还是不是上次那个 ${expected}。变了就提醒你，避免在陌生的 IP 上开会话。`,
          `Verify the exit still matches the recorded ${expected} before starting a session, so you are not signing in from an unfamiliar IP.`,
        ),
      });
      if (!allow) {
        setToast({
          title: tr("已跳过出口核对", "Exit check skipped"),
          body: tr(
            `这次没确认出口还是不是 ${expected}。会话照常在开。`,
            `Did not confirm the exit is still ${expected}. The session starts anyway.`,
          ),
        });
        run();
        return;
      }
      let r: { ok: boolean; ip: string | null } | null = null;
      try {
        r = await Promise.race([
          window.claudeBuddy.accountCheckExit(account.id),
          new Promise<null>((res) => setTimeout(() => res(null), EXIT_WAIT)),
        ]);
      } catch {
        r = null;
      }
      seen = { ok: Boolean(r?.ok && r?.ip), ip: r?.ip ?? null, at: Date.now() };
      if (seen.ok) exitSeen.set(routeKey, seen);
    }

    if (!seen.ok || !seen.ip) {
      /**
       * 量不到不拦。
       *
       * 量不到只说明这个检测端点此刻不可达（断网、DNS、代理挂了），
       * 不等于出口就一定错 —— 拿它硬拦，一次网络抖动就能让人连会话都开不了。
       * 真的跳了 IP 是下面那个分支，那里才必须停下来问。
       */
      setToast({
        title: tr("量不到出口 IP", "Exit IP could not be measured"),
        body: tr(`这个环境记录的是 ${expected}，这次没测到。`, `Recorded ${expected}, but this check measured nothing.`),
      });
      run();
      return;
    }
    if (seen.ip !== expected) {
      setIpGate({ account, kind: "mismatch", current: seen.ip, expected, next: run });
      return;
    }
    run();
  }, []);

  const withLaunchRoute = useCallback((account: Account, run: (current: Account) => void) => {
    void gateExit(account, () => {
      const current = stateRef.current.accounts.find((a) => a.id === account.id);
      if (!current || current.configDir !== account.configDir || current.exitId !== account.exitId ||
          current.enforceProxy !== account.enforceProxy || JSON.stringify(current.proxy) !== JSON.stringify(account.proxy)) {
        setToast({ title: tr("环境或出口已变更", "The environment or exit changed"), body: tr("请核对当前设置后再打开会话。", "Review the current settings and open the session again.") });
        return;
      }
      run(current);
    });
  }, [gateExit]);

  const spawnWindow = useCallback(
    (account: Account, cwd: string, runsClaude: boolean, firstPrompt?: string, rawCommand?: string, resumeSessionId?: string, cloneUrl?: string) => {
      withLaunchRoute(account, (current) => spawnNow(current, cwd, runsClaude, firstPrompt, rawCommand, resumeSessionId, cloneUrl));
    },
    [spawnNow, withLaunchRoute],
  );

  const requestWindowLaunch = useCallback((id: string, run: () => void) => {
    const win = stateRef.current.windows.find((w) => w.id === id);
    const account = stateRef.current.accounts.find((a) => a.id === win?.accountId);
    if (!account) return;
    withLaunchRoute(account, (current) => {
      if (!stateRef.current.windows.some((w) => w.id === id)) return;
      approveLaunch(id, current);
      run();
    });
  }, [withLaunchRoute, approveLaunch]);

  const openWindow = useCallback((id: string) => {
    const go = () => update({ activeWindowId: id, view: "session" });
    if (running.has(id) || launchRequests.current.has(id)) go();
    else requestWindowLaunch(id, go);
  }, [update, requestWindowLaunch, running]);

  const pickFolder = useCallback(async (): Promise<string | null> => {
    const picked = await window.claudeBuddy.pickFolder();
    if (!picked) return null;
    const accId = stateRef.current.activeAccountId;
    update({
      lastCwd: picked,
      // 记到这个号账下：切到别的号时不该沿用这个目录
      ...(accId ? { lastCwdByAccount: { ...(stateRef.current.lastCwdByAccount ?? {}), [accId]: picked } } : {}),
    });
    return picked;
  }, [update]);

  const newSession = useCallback(
    async (runsClaude = true) => {
      const acc = activeAccount;
      if (!acc) return;
      // 先看这个号自己上次用的目录 —— 多个号的项目夹不一样，拿全局那份会开错地方
      const cwd = state.lastCwdByAccount?.[acc.id] ?? state.lastCwd ?? (await pickFolder()) ?? home;
      spawnWindow(acc, cwd, runsClaude);
    },
    [activeAccount, state.lastCwd, state.lastCwdByAccount, pickFolder, home, spawnWindow],
  );

  /**
   * 「新建会话」= 回到主界面、输入框拿焦点。
   * 跟 Claude Desktop 的 New chat 一样：先落到起点，环境和目录都在眼前，写一句回车就开。
   */
  const goNew = useCallback(() => {
    setState((s) => ({ ...s, view: "home" }));
    setFocusSignal((n) => n + 1);
  }, []);

  /** 主界面回车：在当前环境 + 当前目录里起 Claude Code；没选过目录先选 */
  const homeSubmit = useCallback(
    async (text: string) => {
      const acc = activeAccount;
      if (!acc) return;
      const cwd = state.lastCwdByAccount?.[acc.id] ?? state.lastCwd ?? (await pickFolder());
      if (!cwd) return;
      // 第一句话作为 Claude Code 的启动参数传进去，不再等几秒后往终端里「打字」——
      // Claude 启动慢一点（比如在自动更新）那句话就丢了或者打进了 shell
      spawnWindow(acc, cwd, true, text);
    },
    [activeAccount, state.lastCwd, state.lastCwdByAccount, pickFolder, spawnWindow],
  );

  const cloneRepo = useCallback(
    async (url: string) => {
      const acc = activeAccount;
      if (!acc) return;
      const parent = await window.claudeBuddy.pickFolder();
      if (!parent) return;
      const name = repoName(url);
      setCloneOpen(false);
      const cwd = `${parent.replace(/\/$/, "")}/${name}`;
      spawnWindow(acc, cwd, true, undefined, undefined, undefined, url);
    },
    [activeAccount, spawnWindow],
  );

  const rememberClonedFolder = useCallback((id: string) => {
    setState((s) => {
      const win = s.windows.find((w) => w.id === id);
      if (!win) return s;
      return { ...s, lastCwd: win.cwd, lastCwdByAccount: { ...s.lastCwdByAccount, [win.accountId]: win.cwd } };
    });
  }, []);

  const requestRestartWindow = useCallback((id: string) => {
    const win = stateRef.current.windows.find((w) => w.id === id);
    const account = stateRef.current.accounts.find((a) => a.id === win?.accountId);
    if (!win || !account) return;
    setConfirm({
      title: tr("按当前配置重启会话？", "Restart with the current settings?"),
      body: tr("当前运行的任务会中断。重启后会续接已保存的对话。", "Running work will stop. The session will resume its saved conversation."),
      okLabel: tr("重启会话", "Restart session"),
      onOk: () => {
        withLaunchRoute(account, async (current) => {
          try {
            if (!(await window.claudeBuddy.stopTerm(id))) throw new Error();
          } catch {
            setToast({ title: tr("终端尚未退出", "The terminal did not exit"), body: tr("请结束当前任务后重试。", "Finish the running task and try again.") });
            return;
          }
          if (!stateRef.current.windows.some((w) => w.id === id)) return;
          const nextId = `w-${crypto.randomUUID()}`;
          approveLaunch(nextId, current);
          const now = Date.now();
          setState((s) => {
            if (!s.windows.some((w) => w.id === id)) return s;
            return {
              ...s,
              windows: s.windows.map((w) => w.id === id ? { ...w, id: nextId, restored: true, startedAt: now, lastActivityAt: now } : w),
              activeWindowId: s.activeWindowId === id ? nextId : s.activeWindowId,
            };
          });
        });
      },
    });
  }, [withLaunchRoute, approveLaunch]);

  /**
   * 请求关闭：先弹确认，确认后才真的关。
   * 直接关会丢掉这个会话的终端进程，而它可能正在跑任务。
   */
  const closeWindow = useCallback((id: string) => {
    window.claudeBuddy.killTerm(id);
    launchRequests.current.delete(id);
    clearPendingPrompt(id);
    clearPendingClone(id);
    setState((s) => {
      const idx = s.windows.findIndex((w) => w.id === id);
      const windows = s.windows.filter((w) => w.id !== id);
      // 关掉当前页签时落到相邻那一个（右边优先），跟浏览器一样
      const activeWindowId =
        s.activeWindowId === id ? (windows[Math.min(idx, windows.length - 1)]?.id ?? null) : s.activeWindowId;
      return {
        ...s,
        windows,
        activeWindowId,
        view: windows.length === 0 && s.view === "session" ? "home" : s.view,
      };
    });
  }, []);

  const requestCloseWindow = useCallback(
    (id: string) => {
      const w = state.windows.find((x) => x.id === id);
      if (!w) return;
      setConfirm({
        title: tr(`关闭「${w.title}」？`, `Close “${w.title}”?`),
        body: tr("这个会话的终端进程会被结束，正在跑的命令会中断。对话记录还在环境目录里。", "This session's terminal process will end and any running command will be interrupted. The conversation history stays in the environment folder."),
        okLabel: tr("关闭会话", "Close session"),
        onOk: () => closeWindow(id),
      });
    },
    [state.windows, closeWindow],
  );

  const requestCloseOthers = useCallback(
    (id: string) => {
      const rest = state.windows.filter((x) => x.id !== id);
      if (rest.length === 0) return;
      setConfirm({
        title: tr(`关闭其他 ${rest.length} 个会话？`, `Close ${rest.length} other sessions?`),
        body: tr("这些会话的终端进程都会被结束，正在跑的命令会中断。", "These sessions' terminal processes will end and any running commands will be interrupted."),
        okLabel: tr(`关闭 ${rest.length} 个`, `Close ${rest.length}`),
        onOk: () => {
          for (const w of rest) closeWindow(w.id);
          setState((s) => ({ ...s, activeWindowId: id }));
        },
      });
    },
    [state.windows, closeWindow],
  );

  const renameWindow = useCallback((id: string, title: string) => {
    setState((s) => ({ ...s, windows: s.windows.map((w) => (w.id === id ? { ...w, title } : w)) }));
  }, []);

  const requestCloseMany = useCallback(
    (ids: string[], what: string) => {
      if (ids.length === 0) return;
      setConfirm({
        title: tr(`关闭${what}？`, `Close ${what}?`),
        body: tr("这些会话的终端进程都会被结束，正在跑的命令会中断。对话记录还在环境目录里。", "These sessions' terminal processes will end and any running commands will be interrupted. Conversation history stays in the environment folder."),
        okLabel: tr(`关闭 ${ids.length} 个`, `Close ${ids.length}`),
        onOk: () => ids.forEach(closeWindow),
      });
    },
    [closeWindow],
  );

  const reveal = useCallback(async (p: string) => {
    const ok = await window.claudeBuddy.reveal(p);
    if (!ok) setToast({ title: tr("打不开这个目录", "Can't open this folder"), body: tr("目录不存在，或者不在家目录下", "The folder doesn't exist or isn't under your home folder") });
  }, []);

  const patchAccount = useCallback((id: string, patch: Partial<Account>) => {
    setState((s) => ({ ...s, accounts: s.accounts.map((a) => (a.id === id ? { ...a, ...patch } : a)) }));
  }, []);

  // ── 账号操作
  /**
   * 新环境：终端画像自动分配成和现有环境不重样的一组。
   *
   * 用户不需要知道 TERM/LANG/TZ 是什么 —— 软件本来就该自动做对。
   * 想手动改的，去账号详情里改。
   */
  const addAccount = useCallback(
      (label: string): Account => {
        const taken = state.accounts.map((a) => a.configDir);
        const base = createAccount(label, taken, nextTint(state.accounts.map((a) => a.tint)));
        const used = state.accounts.map((a) => a.terminal).filter(Boolean);
        /**
         * 按设置里的默认代理方式，自动指到一个现成的出口上。
         *
         * 「默认方式」只决定起点，不负责创建出口 —— 如果选的方式下还没有出口，
         * 就落回直连，而不是给用户一个指向不存在端口的出口。
         */
        const pref = state.defaultProxyMode ?? "managed";
        const pool = (state.exits ?? []).filter((e) => (pref === "managed" ? Boolean(e.managed) : !e.managed));
        const pick = pref === "direct" ? undefined : pool[0];
        const acc: Account = {
          ...base,
          terminal: suggestDistinctTerminal(base, used),
          ...(pick ? { exitId: pick.id, proxy: { ...pick.proxy } } : {}),
        };
        setState((s) => ({
          ...s,
          accounts: [...s.accounts, acc],
          activeAccountId: acc.id,
        }));
        setToast({ title: tr(`已创建 ${acc.label}`, `Created ${acc.label}`), body: tr(`~/${acc.configDir} · 设备码与画像已独立分配`, `~/${acc.configDir} · Device ID and profile assigned separately`) });
        return acc;
      },
      [state.accounts, state.exits, state.defaultProxyMode],
    );

  const importDir = useCallback(
    (configDir: string, label: string) => {
      if (state.accounts.some((a) => a.configDir === configDir)) {
        setToast({ title: tr("这个目录已经导入过了", "This folder has already been imported") });
        return;
      }
      const acc: Account = {
        ...defaultAccount(),
        id: `acc-${configDir.replace(/^\./, "").replace(/[^a-z0-9]/g, "-")}`,
        label: label || configDir,
        configDir,
        tint: nextTint(state.accounts.map((a) => a.tint)),
        note: tr("导入的已有环境", "Imported existing environment"),
      };
      setState((s) => ({ ...s, accounts: [...s.accounts, acc], activeAccountId: acc.id }));
      void refreshAccount(acc.id);
      setToast({ title: tr(`已导入 ${acc.label}`, `Imported ${acc.label}`), body: `~/${acc.configDir}` });
    },
    [state.accounts, refreshAccount],
  );

  const setProxy = useCallback((id: string, proxy: ProxyConfig) => {
    setState((s) => ({
      ...s,
      accounts: s.accounts.map((a) => a.id === id
        ? { ...a, proxy, exitId: undefined, enforceProxy: proxy.protocol !== "none", lastExitIp: undefined, lastExitCheckedAt: undefined }
        : a),
    }));
    exitSeen.clear();
    invalidateNetReport(id);
    setExitIp((prev) => ({ ...prev, [id]: null }));
  }, []);

  /** 哪些环境已经用过这个出口 IP（包含刚测出来还没存的值） */
  const exitHoldersOf = useCallback(
    (ip: string, exceptId: string) =>
      stateRef.current.accounts
        .filter((a) => a.id !== exceptId && (a.lastExitIp === ip || exitIpRef.current[a.id] === ip))
        .map((a) => a.label),
    [],
  );

  /**
   * 记下出口 IP —— 但这个 IP 已经在别的环境名下时，先问一句再落。
   *
   * 风控不看这台机器上开了几个环境，看的是同一个出口后面出现了哪些身份。
   * 两个环境共用一个出口，等于把这两条线亲手连起来，所以发现就要说一声。
   * 返回 false 表示卡在确认框上、还没写入。
   */
  const recordExitIp = useCallback(
    (id: string, ip: string): boolean => {
      const holders = exitHoldersOf(ip, id);
      const commit = () => {
        setExitIp((m) => ({ ...m, [id]: ip }));
        setState((s) => ({
          ...s,
          accounts: s.accounts.map((a) =>
            a.id === id ? { ...a, lastExitIp: ip, lastExitCheckedAt: Date.now() } : a,
          ),
        }));
      };
      if (holders.length === 0) {
        commit();
        return true;
      }
      setConfirm({
        title: tr("这个出口已经有环境在用了", "This exit is already in use"),
        body: tr(
          `${ip} 已经被「${holders.join("、")}」用过。两个环境共用同一个出口，服务端看到的就是同一台机器后面的两个身份 —— 这也正是风控最容易把它们连起来的一条线。确定要这么做？`,
          `${ip} has already been used by ${holders.join(", ")}. Two environments behind one exit look like two identities on one machine, which is exactly the link that gets picked up. Are you sure?`,
        ),
        okLabel: tr("仍然用这个 IP", "Use it anyway"),
        onOk: commit,
      });
      return false;
    },
    [exitHoldersOf],
  );

  /**
   * 登录。browser 不给就用这个环境上次选的；给了就记住，下次直接用。
   * 提示等 CLI 真把链接交出来（login:url）再报「已在 xx 打开」，不提前说。
   */
  const login = useCallback(
    async (id: string, browser?: string) => {
      const acc = stateRef.current.accounts.find((a) => a.id === id);
      /**
       * 没选过就用隐私窗口，不用系统默认浏览器。
       *
       * 理由同 defaultBrowser：系统默认浏览器带着用户日常的登录态，
       * 拿它开 OAuth 等于把日常身份和新环境绑到一起。
       */
      const choice = browser ?? acc?.loginBrowser ?? defaultBrowser(await loadBrowsers());
      if (browser && acc && acc.loginBrowser !== browser) {
        setState((s) => ({ ...s, accounts: s.accounts.map((a) => (a.id === id ? { ...a, loginBrowser: browser } : a)) }));
      }
      setBusy((b) => ({ ...b, [id]: true }));
      try {
        const r = await window.claudeBuddy.accountLogin(id, choice);
        const termId = r.termId;
        if (!r.ok || !termId) throw new Error(r.error ?? tr("请确认已安装 Claude Code。", "Make sure Claude Code is installed."));
        if (lastLoginExit.current.get(id) === termId) return;
        setLoginTerm((m) => ({ ...m, [id]: termId }));
        setToast({
          title: tr("正在等待授权链接", "Waiting for the authorization link"),
          body: tr("授权页面由浏览器打开，并使用浏览器自己的网络设置。", "The authorization page opens in your browser using its own network settings."),
        });
      } catch (error) {
        setToast({ title: tr("登录启动失败", "Couldn't start sign-in"), body: error instanceof Error ? error.message : String(error) });
      } finally {
        setBusy((b) => ({ ...b, [id]: false }));
      }
    },
    [],
  );

  const cancelLogin = useCallback((id: string) => {
    const termId = loginTerm[id];
    void window.claudeBuddy.accountCloseLogin(id, termId).catch(() => {});
    setLoginTerm((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
  }, [loginTerm]);

  useEffect(
    () =>
      window.claudeBuddy.onLoginUrl(({ browser }) => {
        void loadBrowsers().then((list) =>
          setToast(
            browser === "copy"
              ? { title: tr("登录链接已复制", "Sign-in link copied"), body: tr("粘到任意浏览器打开，授权后这里会自动识别", "Paste it into any browser. We'll detect it here once you authorize") }
              : { title: tr(`已在「${browserLabel(list, browser)}」打开授权页`, `Opened the authorization page in ${browserLabel(list, browser)}`), body: tr("在网页上点授权，回来会自动识别", "Click authorize on the page, then come back. We'll detect it automatically") },
          ),
        );
      }),
    [],
  );

  const logout = useCallback(
    async (id: string) => {
      setBusy((b) => ({ ...b, [id]: true }));
      const r = await window.claudeBuddy.accountLogout(id);
      setBusy((b) => ({ ...b, [id]: false }));
      setLoginTerm((m) => {
        const n = { ...m };
        delete n[id];
        return n;
      });
      await refreshAccount(id);
      setToast({
        title: r.ok ? tr("已退出登录", "Signed out") : tr("退出失败", "Sign-out failed"),
        body: r.ok ? tr("凭据已从 Keychain 清除", "Credentials removed from Keychain") : r.output.slice(0, 120),
      });
    },
    [refreshAccount],
  );

  const checkExit = useCallback(
    async (id: string) => {
      /**
       * 先问，再发。这条路会从这个环境的线路打 ipify / ifconfig.co，
       * 把出口 IP 报给它们 —— 和别处的检测一样，得用户点头。
       */
      const acct = state.accounts.find((a) => a.id === id);
      const allow = await askDetect({
        targets: ["api.ipify.org", "ifconfig.co"],
        exposes: tr(
          `环境「${acct?.label ?? id}」的出口 IP 和请求时间。`,
          `The exit IP of environment “${acct?.label ?? id}”, plus the request time.`,
        ),
        why: tr(
          "这一步会从这个环境自己的线路发一次请求，确认它到底从哪个 IP 出去。",
          "This sends one request through the environment's own route to confirm which IP it exits from.",
        ),
      });
      if (!allow) return;
      setChecking((c) => ({ ...c, [id]: true }));
      const r = await window.claudeBuddy.accountCheckExit(id).catch((error) => ({
        ok: false, ip: null, reason: String(error),
      })).finally(() => setChecking((c) => ({ ...c, [id]: false })));
      if (!r.ok || !r.ip) {
        setToast({ title: tr("出口检测失败", "Exit check failed"), body: r.reason ?? tr("网络不通或代理不可达", "Network unreachable or proxy unavailable") });
        return;
      }
      const prev = state.accounts.find((a) => a.id === id)?.lastExitIp ?? null;
      // 撞到别的环境用过的出口就不落库，也不再叠一个 toast：确认框已经在问了
      if (!recordExitIp(id, r.ip)) return;
      setToast({
        title: tr(`出口 IP ${r.ip}`, `Exit IP ${r.ip}`),
        body: prev && prev !== r.ip ? tr(`注意：从 ${prev} 变了，频繁跳变本身是信号`, `Note: changed from ${prev}. Frequent changes are a signal in themselves`) : tr("已记录，跟这个账号绑定", "Saved and tied to this account"),
      });
    },
    [state.accounts, recordExitIp],
  );

  const rotate = useCallback(
    async (id: string) => {
      setBusy((b) => ({ ...b, [id]: true }));
      const r = await window.claudeBuddy.accountRotateIdentity(id);
      setBusy((b) => ({ ...b, [id]: false }));
      if (!r.ok) {
        setToast({ title: tr("轮换失败", "Rotation failed"), body: r.reason });
        return;
      }
      await refreshAccount(id);
      setToast({
        title: tr("设备身份已轮换", "Device identity rotated"),
        body: tr(`新 userID ${r.userID?.slice(0, 12)}… · 账号本身没变`, `New userID ${r.userID?.slice(0, 12)}… · The account itself is unchanged`),
      });
    },
    [refreshAccount],
  );

  const loadTraces = useCallback(async (id: string) => {
    const t = await window.claudeBuddy.accountTraces(id);
    setTraces((m) => ({ ...m, [id]: t }));
  }, []);

  const loadKeychain = useCallback(async () => {
    const k = await window.claudeBuddy.accountKeychain();
    setKeychain(k);
  }, []);

  const scanImport = useCallback(async () => {
    setScanned(await window.claudeBuddy.accountScan());
  }, []);

  const copy = useCallback((text: string) => {
    void navigator.clipboard.writeText(text).catch(() => {});
    setToast({ title: tr("已复制", "Copied"), body: text });
  }, []);

  // ── 快捷键
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (meta && e.key === ",") {
        e.preventDefault();
        // 再按一次 ⌘, 就退出设置，跟 macOS 原生应用一样
        update({ view: state.view === "settings" ? lastViewRef.current : "settings" });
        return;
      }
      if (meta && e.key.toLowerCase() === "n") {
        e.preventDefault();
        goNew();
        return;
      }
      if (meta && e.key.toLowerCase() === "t") {
        e.preventDefault();
        // 在当前会话的同一环境、同一目录再开一个；没有会话就回主界面
        const acc = activeWindow && state.accounts.find((a) => a.id === activeWindow.accountId);
        if (activeWindow && acc && state.view === "session") spawnWindow(acc, activeWindow.cwd, true);
        else goNew();
        return;
      }
      if (meta && e.key.toLowerCase() === "w") {
        if (activeWindow && state.view === "session") {
          e.preventDefault();
          requestCloseWindow(activeWindow.id);
        }
        return;
      }
      if (meta && e.key === "\\") {
        e.preventDefault();
        setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }));
        return;
      }
      if (meta && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setInspectorOpen((v) => !v);
        return;
      }
      if (meta && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setShowDiff((v) => !v);
        return;
      }
      // 弹窗自己处理 Esc（带退场动画），这里只管菜单和命令面板
      if (e.key === "Escape") {
        if (palette) setPalette(false);
        else if (menu) setMenu(null);
        // 设置里按 Esc 返回应用；有弹窗、或焦点在输入框里时不抢
        else if (
          state.view === "settings" &&
          !document.querySelector(".mask, .cmenu") &&
          !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
        )
          update({ view: lastViewRef.current });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeWindow, goNew, menu, palette, requestCloseWindow, spawnWindow, state.accounts, state.view, update]);

  useEffect(() => {
      if (!toast) return;
      const t = setTimeout(() => setToast(null), 3200);
      return () => clearTimeout(t);
    }, [toast]);

    /**
     * 托管出口：应用启动后把实例拉回来。
     *
     * mihomo 实例不跨应用生命周期 —— 退出时会被 stopAll 收走，所以每次启动
     * 都得重新起。端口是实例分配的，起来后要把真实端口同步回出口本身
     * 和用它的环境，否则会话会指着一个已经不存在的旧端口。
     *
     * 只跑一次（managedBoot）：state.exits 每次改动都重跑会把实例反复重启。
     */
    const managedBoot = useRef(false);
    useEffect(() => {
      if (managedBoot.current) return;
      const list = (state.exits ?? []).filter((e) => e.managed);
      if (list.length === 0) return;
      managedBoot.current = true;
      void (async () => {
        let live: string[] = [];
        try {
          live = (await window.claudeBuddy.exitInstances()).map((r) => r.exitId);
        } catch {
          /* 主进程是旧版本，没有这个 handler —— 当作一个实例都没有 */
        }
        for (const e of list) {
          if (live.includes(e.id)) continue;
          const r = await window.claudeBuddy.exitStart({
            exitId: e.id,
            subId: e.managed!.subId,
            node: e.managed!.node,
          });
          if (!r.ok || !r.port) {
            /**
             * 实例没起来**必须说出来**。
             *
             * 之前这里直接 continue：用户只看到出口没有 IP、也不报错，
             * 完全不知道是节点失效、内核没装、还是端口被占。
             * 出口是会自动恢复的东西，静默失败比报错更糟 —— 用户会以为配好了。
             */
            setToast({
              title: tr(`出口「${e.label}」没起来`, `Exit “${e.label}” failed to start`),
              body: r.reason ?? tr("实例启动失败，去出口列表点「重启实例」看原因", "Start failed. Hit Restart in the exit list to see why."),
            });
            continue;
          }
          const port = r.port;
          const host = r.host ?? "127.0.0.1";
          setState((s) => ({
            ...s,
            exits: (s.exits ?? []).map((x) => (x.id === e.id ? { ...x, proxy: { ...x.proxy, port } } : x)),
            accounts: s.accounts.map((a) =>
              a.exitId === e.id ? { ...a, proxy: { ...a.proxy, host, port } } : a,
            ),
          }));
          /**
           * 实例就绪了 —— 把启动期那次失败的体检结果丢掉。
           *
           * 应用刚起来那几秒实例还没监听端口，首页已经去测了，测出来是"不通"。
           * 不清缓存的话它会继续显示红字，而实际线路已经能用了。
           */
          for (const a of stateRef.current.accounts) {
            if (a.exitId === e.id) invalidateNetReport(a.id);
          }
        }
      })();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.exits]);

  // 开发期钩子：主进程可以直接推一个窗口进来
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__claudeBuddyE2EAddWindow = (w: ShellWindow) => {
      setState((s) => ({
        ...s,
        windows: [...s.windows.filter((x) => x.id !== w.id), w],
        activeWindowId: w.id,
        view: "session",
      }));
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__claudeBuddyState = () => state;
  }, [state]);


  const feedback = (
    <>
      <DetectGate />
      {toast && (
        <div className="toast" role="status">
          <div>
            <b>{toast.title}</b>
            {toast.body ? <small>{toast.body}</small> : null}
          </div>
        </div>
      )}
    </>
  );

  if (!ready) return <div className="shell" />;

  // ── 首次引导
  if (!state.onboarded) {
    return (
      <div className="shell">
        <div className="wm">
          <Onboarding
            checkup={checkup}
            checkingUp={checkingUp}
            installLog={installLog}
            installing={installing}
            accounts={state.accounts}
            status={status}
            activeAccount={activeAccount}
            exits={state.exits ?? []}
            busy={Boolean(activeAccount && busy[activeAccount.id])}
            loginTermId={activeAccount ? (loginTerm[activeAccount.id] ?? null) : null}
            exitIp={exitIp}
            proxyCandidates={proxyCandidates}
            scanningProxy={scanningProxy}
            onRunCheckup={() => void runCheckup()}
            onInstall={() => void installCli()}
            onCopyCmd={(cmd) => copy(cmd)}
            onOpenFolderScan={async () => window.claudeBuddy.accountScan()}
            onImportDir={importDir}
            onCreateAccount={addAccount}
            onSelectAccount={(id) => update({ activeAccountId: id })}
            onLogin={login}
            onCancelLogin={cancelLogin}
            onScanProxy={() => void scanProxy()}
            onSetProxy={setProxy}
            onCheckExit={checkExit}
            /**
             * 引导里建托管出口。
             *
             * 只作用在当前这个环境上 —— 引导时用户就是在配这一个环境，
             * 没有"同时给多个环境"这回事。
             */
            onCreateExit={(draft) => {
              if (!activeAccount) return;
              const id = draft.id ?? `x-${Date.now().toString(36)}`;
              const { id: _dropped, ...rest } = draft;
              exitSeen.clear();
              invalidateNetReport(activeAccount.id);
              setExitIp((prev) => ({ ...prev, [activeAccount.id]: null }));
              setState((s) => ({
                ...s,
                exits: [...(s.exits ?? []), { ...rest, id }],
                accounts: s.accounts.map((a) =>
                  a.id === activeAccount.id
                    ? { ...a, exitId: id, proxy: { ...draft.proxy }, enforceProxy: true, lastExitIp: undefined, lastExitCheckedAt: undefined }
                    : a,
                ),
              }));
            }}
            onFinish={() => {
              update({ onboarded: true, view: "home" });
              void refreshAll();
            }}
            onExit={
              // 已经配过环境的人是从设置里回来重看引导的，给个出口
              state.accounts.length > 1 || state.accounts.some((a) => a.auth === "signedIn")
                ? () => update({ onboarded: true })
                : undefined
            }
          />
        </div>
        {feedback}
      </div>
    );
  }

  const view: View = state.view;

  return (
    <div className={`shell${state.sidebarOpen ? "" : " ws-closed"}`}>
      <Sidebar
        open={state.sidebarOpen}
        windows={state.windows}
        running={running}
        ctx={ctx}
        accounts={state.accounts}
        activeId={state.activeWindowId}
        activeAccount={activeAccount}
        accountStatus={status}
        view={view}
        username={username}
        onSelectWindow={openWindow}
        onCloseWindow={requestCloseWindow}
        onNew={goNew}
        onNav={(v) => update({ view: v })}
        onAccount={(el) => setMenu(anchor("account", el))}
        accountMenuOpen={menu?.kind === "account"}
        onToggleSidebar={() => update({ sidebarOpen: false })}
        onRename={renameWindow}
        onCopy={copy}
        onReveal={(p) => void reveal(p)}
        settingsCat={settingsCat}
        onSettingsCat={setSettingsCat}
        onExitSettings={() => update({ view: lastViewRef.current })}
      />

      <div className={`wm${view === "session" && activeWindow ? " term-bg" : ""}`}>
        {view === "sessions" && (
          <Sessions
            accounts={state.accounts}
            windows={state.windows}
            activeWindowId={state.activeWindowId}
            history={sessionsByAccount}
            onLoadHistory={async (id) => {
              const list = await window.claudeBuddy.accountSessions(id);
              setSessionsByAccount((m) => ({ ...m, [id]: list }));
            }}
            onOpen={openWindow}
            onRequestClose={requestCloseWindow}
            onResume={(id, cwd, sessionId) => {
              const acc = state.accounts.find((a) => a.id === id);
              if (acc) spawnWindow(acc, cwd, true, undefined, undefined, sessionId);
            }}
            onNew={goNew}
            onSearch={() => setPalette(true)}
            onRename={renameWindow}
            onCloseMany={requestCloseMany}
            onCopy={copy}
            onReveal={(p) => void reveal(p)}
            onEditAccount={(id) => setEditor({ id, section: "health" })}
          />
        )}

        {(view === "home" || (view === "session" && !activeWindow)) && (
          <Home
            key={focusSignal}
            username={username}
            accounts={state.accounts}
            activeAccount={activeAccount}
            exits={state.exits ?? []}
            status={status}
            runningBy={state.windows.reduce<Record<string, number>>((m, w) => {
              m[w.accountId] = (m[w.accountId] ?? 0) + 1;
              return m;
            }, {})}
            cwd={activeAccount ? state.lastCwdByAccount?.[activeAccount.id] ?? state.lastCwd : state.lastCwd}
            permission={state.permission}
            recent={recent}
            onSelectAccount={(id) => update({ activeAccountId: id })}
            onEditAccount={(id) => setEditor({ id, section: "health" })}
            onCreateAccount={() => setCreateOpen(true)}
            onLogin={(id) => {
              void login(id);
              setEditor({ id, section: "general" });
            }}
            onPickFolder={async () => {
              const cwd = await pickFolder();
              if (cwd) setToast({ title: tr(`已选择 ${prettyName(cwd)}`, `Selected ${prettyName(cwd)}`) });
            }}
            onSetCwd={(cwd) =>
              update({
                lastCwd: cwd,
                ...(activeAccount
                  ? { lastCwdByAccount: { ...(state.lastCwdByAccount ?? {}), [activeAccount.id]: cwd } }
                  : {}),
              })
            }
            onEditNetwork={(id) => setEditor({ id, section: "network" })}
            onPickPermission={(el) => setMenu(anchor("permission", el))}
            onStart={(t) => void homeSubmit(t)}
            onQuickStart={(proj) => {
              const acc = state.accounts.find((a) => a.id === proj.accountId) ?? activeAccount;
              if (!acc) return;
              spawnWindow(acc, proj.cwd, true);
            }}
            onQuickBlank={() => void newSession(false)}
            onQuickClone={() => setCloneOpen(true)}
            onSearch={() => setPalette(true)}
            onSettings={() => update({ view: "settings" })}
          />
        )}

        {view === "session" &&
          activeWindow && (
            <SessionMain
              windows={state.windows}
              accounts={state.accounts}
              active={activeWindow}
              git={git}
              uiScale={state.uiScale}
              fontSize={state.terminalFontSize}
              fontFamily={state.terminalFontFamily}
              cursorStyle={state.cursorStyle}
              cursorBlink={state.cursorBlink}
              copyOnSelect={state.copyOnSelect}
              ptyOk={ptyOk}
              running={running}
              sessionRoutes={sessionRoutes}
              onSelect={openWindow}
              onToggleConsole={() => setShowDiff(false)}
              onTogglePanel={() => setInspectorOpen((v) => !v)}
              panelOpen={inspectorOpen}
              /**
               * 权限模式传到会话里。
               *
               * 以前会话页完全不显示这件事：切了「跳过所有确认」后，界面上
               * 唯一的痕迹就是菜单里那个小勾，而菜单是关着的 —— 接下来几小时
               * 里每一条命令都不再问，但屏幕上没有任何东西提醒他。
               */
              permission={state.permission}
              onPickPermission={(el) => setMenu(anchor("permission", el))}
              onRequestClose={requestCloseWindow}
              onRequestCloseOthers={requestCloseOthers}
              onRename={renameWindow}
              onEditNetwork={(id) => setEditor({ id, section: "network" })}
              onCloneComplete={rememberClonedFolder}
              onRestart={requestRestartWindow}
              getApprovedRoute={(id) => launchRequests.current.get(id)}
              onLaunchAttemptEnd={(id) => launchRequests.current.delete(id)}
              onRetryRequested={requestWindowLaunch}
              onOpenShell={(win) => {
                const account = state.accounts.find((a) => a.id === win.accountId);
                if (account) spawnWindow(account, win.cwd, false);
              }}
              onGoHome={goNew}
              termState={state}
              onTermChange={update}
              showDiff={showDiff}
              onToggleDiff={() => setShowDiff((v) => !v)}
              onNew={() => {
                const acc = state.accounts.find((a) => a.id === activeWindow.accountId) ?? activeAccount;
                if (acc) spawnWindow(acc, activeWindow.cwd, true);
              }}
            />
          )}

        {view === "accounts" && (
          <AccountsPage
            accounts={state.accounts}
            activeId={activeAccount?.id ?? null}
            status={status}
            sessionCount={state.windows.reduce<Record<string, number>>((m, w) => {
              m[w.accountId] = (m[w.accountId] ?? 0) + 1;
              return m;
            }, {})}
            bannerDismissed={state.bannerDismissed}
            onDismissBanner={() => update({ bannerDismissed: true })}
            onCreate={() => setCreateOpen(true)}
            onScanImport={() => void scanImport()}
            onOpenDetail={(a, section) => setEditor({ id: a.id, section: section ?? "health" })}
            onSetActive={(id) => update({ activeAccountId: id })}
            onNewIn={(id) => {
              update({ activeAccountId: id });
              goNew();
            }}
            onLogin={(id) => {
              void login(id);
              setEditor({ id, section: "general" });
            }}
            onLogout={(id) => {
              const a = state.accounts.find((x) => x.id === id);
              setConfirm({
                title: tr(`退出「${a?.label ?? ""}」的登录？`, `Sign out of “${a?.label ?? ""}”?`),
                body: tr("会从 Keychain 清掉这个环境的凭据，之后要重新授权。", "This removes the environment's credentials from Keychain. You'll need to authorize again."),
                okLabel: tr("退出登录", "Sign out"),
                onOk: () => void logout(id),
              });
            }}
            onCheckExit={(id) => void checkExit(id)}
            onCopy={copy}
            onReveal={(p) => void reveal(p)}
          />
        )}

        {drawerAccountId && drawerAccount && (
          <EnvModal
            key={drawerAccount.id}
            initialSection={editor?.section}
            canRemove={state.accounts.length > 1}
            onPatch={(patch) => {
              // 出口 IP 单独走一道：其它字段直接写，IP 要先看是不是已有环境占着
              const { lastExitIp, ...rest } = patch;
              if (lastExitIp) recordExitIp(drawerAccount.id, lastExitIp);
              if (Object.keys(rest).length > 0) patchAccount(drawerAccount.id, rest);
            }}
            account={drawerAccount}
            status={status[drawerAccount.id]}
            exitIp={exitIp[drawerAccount.id] ?? null}
            loginTermId={loginTerm[drawerAccount.id] ?? null}
            traces={traces[drawerAccount.id]}
            keychain={keychain}
            busy={Boolean(busy[drawerAccount.id])}
            onClose={() => setEditor(null)}
            onLogin={(browser) => login(drawerAccount.id, browser)}
            onLogout={() => logout(drawerAccount.id)}
            onRotate={() => rotate(drawerAccount.id)}
            onCheckExit={() => void checkExit(drawerAccount.id)}
            onOpenNetworkTest={() => {
              setEditor(null);
              update({ view: "network", activeAccountId: drawerAccount.id });
            }}
            peers={state.accounts.map((a) => ({
              ...a,
              identity: { ...a.identity, ...status[a.id]?.identity },
            }))}
            desktop={desktop}
            leak={leak}
            onLoadTraces={() => loadTraces(drawerAccount.id)}
            onLoadKeychain={loadKeychain}
            exits={state.exits ?? []}
            onUseExit={(exitId) => {
              const ex = (state.exits ?? []).find((e) => e.id === exitId);
              if (!ex && exitId) return;
              exitSeen.clear();
              invalidateNetReport(drawerAccount.id);
              setExitIp((prev) => ({ ...prev, [drawerAccount.id]: null }));
              patchAccount(drawerAccount.id, {
                exitId,
                proxy: ex ? { ...ex.proxy } : { protocol: "none", host: "", port: 0 },
                /**
                 * 换出口要清掉旧基线。
                 *
                 * lastExitIp 是「这个环境上次在**某条线路**上测到的出口」。
                 * 换了出口还留着它，会话启动时的比对就会拿旧线路的 IP
                 * 去比新线路，每次开会话都弹"出口变了"。
                 * 新出口的 IP 由它自己实测后写回 exit.lastIp，
                 * 环境这边的基线等下一次实测再建立。
                 */
                enforceProxy: Boolean(ex),
                lastExitIp: ex?.lastIp,
                lastExitCheckedAt: ex?.checkedAt,
              });
            }}
            onCreateExit={(draft) => {
                          // 托管出口由弹窗先起实例、拿真端口，id 也是它生成的 ——
                          // 那个 id 同时是实例目录名，必须和出口 id 一致，重启后才能认回来
                          const id = draft.id ?? `x-${Date.now().toString(36)}`;
                          const { id: _ignored, ...rest } = draft;
                          setState((s) => ({ ...s, exits: [...(s.exits ?? []), { ...rest, id }] }));
                          // 新建完直接给当前环境用上，省一次点击
                          exitSeen.clear();
                          invalidateNetReport(drawerAccount.id);
                          setExitIp((prev) => ({ ...prev, [drawerAccount.id]: null }));
                          patchAccount(drawerAccount.id, { exitId: id, proxy: { ...draft.proxy }, enforceProxy: true, lastExitIp: undefined, lastExitCheckedAt: undefined });
                        }}
            onRenameExit={(id, label) =>
              setState((s) => ({ ...s, exits: (s.exits ?? []).map((e) => (e.id === id ? { ...e, label } : e)) }))
            }
            onDeleteExit={(id) =>
              setState((s) => ({ ...s, exits: (s.exits ?? []).filter((e) => e.id !== id) }))
            }
            onMeasureExit={(id, ip) =>
                          setState((s) => ({
                            ...s,
                            exits: (s.exits ?? []).map((e) =>
                              e.id === id ? { ...e, lastIp: ip ?? undefined, checkedAt: ip ? Date.now() : e.checkedAt } : e,
                            ),
                          }))
                        }
                        /**
                         * 托管实例重启后端口变了。
                         *
                         * 出口和用它的环境都得改到新端口，否则它们还指着已经被收走的旧端口 ——
                         * 表现就是"前几天还好好的，今天会话连不上了"。
                         */
                        onRepairExit={(id, port, host) =>
                          setState((s) => ({
                            ...s,
                            exits: (s.exits ?? []).map((e) => (e.id === id ? { ...e, proxy: { ...e.proxy, host, port } } : e)),
                            accounts: s.accounts.map((a) => (a.exitId === id ? { ...a, proxy: { ...a.proxy, host, port } } : a)),
                          }))
                        }
                        /** 托管出口换了节点：subId/node 一起改，否则重启后会按旧节点拉实例 */
                        onSwapNode={(id, subId, node) =>
                          setState((s) => ({
                            ...s,
                            exits: (s.exits ?? []).map((e) =>
                              e.id === id ? { ...e, managed: { subId, node }, node, label: e.label } : e,
                            ),
                          }))
                        }
            onRefresh={() => refreshAccount(drawerAccount.id)}
            onOpenShell={() => {
              spawnWindow(drawerAccount, home, false);
              setEditor(null);
            }}
            onCancelLogin={() => cancelLogin(drawerAccount.id)}
            onOpenTerminal={() =>
              spawnWindow(drawerAccount, state.lastCwdByAccount?.[drawerAccount.id] ?? state.lastCwd ?? home, true)
            }
            onDiversify={() => diversify(drawerAccount)}
            similar={drawerSimilar}
            sessions={sessionsByAccount[drawerAccount.id]}
            onLoadSessions={async () => {
              const list = await window.claudeBuddy.accountSessions(drawerAccount.id);
              setSessionsByAccount((m) => ({ ...m, [drawerAccount.id]: list }));
            }}
            onOpenSession={(s) => spawnWindow(drawerAccount, s.cwd, true, undefined, undefined, s.id)}
            onRemove={async (purge) => {
              const acc = drawerAccount;
              setBusy((b) => ({ ...b, [acc.id]: true }));
              const r = await window.claudeBuddy.accountRemove(acc.id, purge);
              setBusy((b) => ({ ...b, [acc.id]: false }));
              if (!r.ok) {
                setToast({ title: tr("没能删除", "Couldn't delete"), body: r.reason });
                return;
              }
              setState((s) => {
                const accounts = s.accounts.filter((a) => a.id !== acc.id);
                return {
                  ...s,
                  accounts,
                  activeAccountId:
                    s.activeAccountId === acc.id ? (accounts[0]?.id ?? null) : s.activeAccountId,
                };
              });
              setEditor(null);
              setToast({
                title: tr(`已移除 ${acc.label}`, `Removed ${acc.label}`),
                body: r.purged ? tr("磁盘目录也一起删了", "The folder on disk was deleted too") : tr("目录保留在磁盘上", "The folder was kept on disk"),
              });
            }}
            onClearTraces={async (keys) => {
              setBusy((b) => ({ ...b, [drawerAccount.id]: true }));
              const r = await window.claudeBuddy.accountClearTraces(drawerAccount.id, keys);
              setBusy((b) => ({ ...b, [drawerAccount.id]: false }));
              if (!r.ok) {
                setToast({ title: tr("清理失败", "Cleanup failed"), body: r.reason ?? "" });
                return;
              }
              await loadTraces(drawerAccount.id);
              setToast({
                title: r.removed.length ? tr(`清掉了 ${r.removed.length} 项`, `Removed ${r.removed.length} items`) : tr("没有可清的项", "Nothing to clean up"),
                body: r.failed.length ? tr(`${r.failed.length} 项被跳过`, `${r.failed.length} skipped`) : tr("凭据和身份已保留", "Credentials and identity were kept"),
              });
            }}
          />
        )}

        {view === "settings" && settingsCat !== "clean" && settingsCat !== "guide" && (
          <Settings key={settingsCat} cat={settingsCat} state={state} update={update} />
        )}

        {view === "settings" && settingsCat === "guide" && (
          <>
            <div className="wh" />
            <Guide
              key={guideTopic}
              initialTopic={guideTopic}
              onGo={(to) => {
                if (to === "home" || to === "sessions" || to === "accounts") update({ view: to });
                else if (to === "net") update({ view: "network" });
                else if (to === "editNet" || to === "editLogin") {
                  update({ view: "accounts" });
                  if (activeAccount) setEditor({ id: activeAccount.id, section: to === "editNet" ? "network" : "general" });
                } else setSettingsCat(to);
              }}
            />
          </>
        )}

        {view === "usage" && (
          <UsagePage
            accounts={state.accounts}
            activeAccount={activeAccount}
            onPickAccount={(id) => update({ activeAccountId: id })}
            onOpenClean={() => {
              update({ view: "settings" });
              setSettingsCat("clean");
            }}
          />
        )}

        {view === "network" && <div className="wh" />}
        {(view === "network" || (view === "settings" && settingsCat === "guide" && lastViewRef.current === "network")) && (
          <div style={{ display: view === "network" ? "contents" : "none" }}>
            <NetTestPage
              accounts={state.accounts}
              activeAccountId={activeAccount?.id ?? null}
              onOpenGuide={() => {
                setGuideTopic("ipv6");
                setSettingsCat("guide");
                update({ view: "settings" });
              }}
            />
          </div>
        )}

        {view === "settings" && settingsCat === "clean" && (
          <CleanPage
            inUse={state.accounts.filter((a) => state.windows.some((w) => w.accountId === a.id)).map((a) => a.configDir)}
            onFix={(fix) => {
              // 清痕迹就在本页做，另外两种要打开对应环境的抽屉
              if (fix.kind === "open-clean") return;
              if (!fix.accountId) return;
              update({ view: "accounts" });
              setEditor({
                id: fix.accountId,
                section:
                  fix.kind === "open-network"
                    ? "network"
                    : fix.kind === "open-general"
                      ? "general"
                      : "fingerprint",
              });
            }}
            onRelogin={() => {
              // 去环境页，直接打开当前环境的「通用」—— 登录按钮就在最上面
              update({ view: "accounts" });
              const target = activeAccount ?? state.accounts[0];
              if (target) setEditor({ id: target.id, section: "general" });
            }}
            onPurged={(paths) => {
              // 目录被移走的环境从列表里摘掉；还有会话开着的先留着，免得把正在用的页签弄丢
              const gone = new Set(paths.map((p) => p.replace(/^.*\//, "")));
              setState((s) => {
                const busyIds = new Set(s.windows.map((w) => w.accountId));
                const accounts = s.accounts.filter(
                  (a) => a.configDir === ".claude" || !gone.has(a.configDir) || busyIds.has(a.id),
                );
                if (accounts.length === s.accounts.length) return s;
                return {
                  ...s,
                  accounts,
                  activeAccountId: accounts.some((a) => a.id === s.activeAccountId)
                    ? s.activeAccountId
                    : (accounts[0]?.id ?? null),
                };
              });
              void refreshAll();
            }}
          />
        )}

        {!ptyOk && (
          <div className="browser-note">
            {tr("浏览器预览模式 · 无 PTY，终端与登录不可用", "Browser preview · no PTY, terminal and sign-in unavailable")}
          </div>
        )}
      </div>

      {view === "session" && (
        <div className={`insp-wrap${inspectorOpen ? "" : " shut"}`}>
            {activeWindow ? (
              <Inspector
                win={activeWindow}
                accountLabel={activeAccount?.label ?? "—"}
                accountEmail={activeAccount ? status[activeAccount.id]?.email : undefined}
                proxy={activeAccount?.proxy}
                exitIp={
                  (activeAccount && (exitIp[activeAccount.id] ?? activeAccount.lastExitIp)) || null
                }
                stats={stats}
                threshold={state.rhythmThreshold}
                usage={usage}
                git={git}
                safety={safety}
                safetyOpen={safetyOpen}
                onToggleSafety={() => setSafetyOpen((v) => !v)}
                onCopy={copy}
                onShowDiff={() => setShowDiff(true)}
                onClose={() => setInspectorOpen(false)}
              />
            ) : (
              <InspectorEmpty />
            )}
          </div>
      )}

      {palette && (
        <CommandPalette
          windows={state.windows}
          accounts={state.accounts}
          onClose={() => setPalette(false)}
          onOpenWindow={openWindow}
          onNew={goNew}
          onNav={(v) => update({ view: v })}
          onSettings={(cat) => {
            setSettingsCat(cat);
            update({ view: "settings" });
          }}
          onTogglePanel={() => setInspectorOpen((v) => !v)}
          onToggleSidebar={() => update({ sidebarOpen: !state.sidebarOpen })}
          onClone={() => setCloneOpen(true)}
          onSwitchAccount={(id) => {
            update({ activeAccountId: id });
            const a = state.accounts.find((x) => x.id === id);
            if (a) setToast({ title: tr(`已切到 ${a.label}`, `Switched to ${a.label}`), body: `~/${a.configDir}` });
          }}
          onOpenDiff={() => {
            update({ view: "session" });
            setShowDiff(true);
          }}
        />
      )}

      {menu && (
        <>
          <div className="pop-backdrop" onClick={() => setMenu(null)} />
          <MenuBody
            menu={menu}
            state={state}
            onPickAccount={(id) => {
              update({ activeAccountId: id });
              setMenu(null);
            }}
            onPickPermission={(p: PermissionMode) => {
              /**
               * 「跳过所有确认」不跟其它模式平级一键切换。
               *
               * 其它四档只是松紧不同，选了随时能改；这一档是把整个确认机制拆掉 ——
               * Claude 能改任何文件、跑任何命令、读任何凭据，而它想的是“用户既然选了
               * 就是知道”。菜单就挨着「自动判定」，手一滑就过去了。
               * 所以先把后果写清楚、焦点放在取消上，让他必须真的点一下。
               */
              if (p === "bypassPermissions" && state.permission !== "bypassPermissions") {
                setMenu(null);
                setConfirm({
                  title: tr("关掉所有权限确认？", "Turn off every permission check?"),
                  body: tr(
                    "这个会话里 Claude 可以任意改文件、执行命令、读取这个环境目录里的凭据，不再问你一次。它读错一个文件、跑错一条命令，没有东西挡在中间。只在你完全信得过的目录里用。",
                    "In this session Claude can edit any file, run any command and read credentials in this environment without asking once. If it reads the wrong file or runs the wrong command, nothing stands in the way. Only use it in folders you fully trust.",
                  ),
                  okLabel: tr("我明白，关掉确认", "I understand, turn it off"),
                  requireManual: true,
                  onOk: () => update({ permission: p }),
                });
                return;
              }
              update({ permission: p });
              setMenu(null);
            }}
            onEditAccount={(id) => {
              setMenu(null);
              setEditor({ id, section: "health" });
            }}
            onManageAccounts={() => {
              setMenu(null);
              update({ view: "accounts" });
            }}
            onGuide={() => {
              setMenu(null);
              update({ onboarded: false });
            }}
            onOpenClean={() => {
              setMenu(null);
              setSettingsCat("clean");
              update({ view: "settings" });
            }}
            onOpenSettings={(cat) => {
              setMenu(null);
              if (cat) setSettingsCat(cat);
              update({ view: "settings" });
            }}
          />
        </>
      )}

      {cloneOpen && <CloneDialog onClose={() => setCloneOpen(false)} onClone={cloneRepo} />}

      {createOpen && (
        <CreateEnvDialog
          existing={state.accounts.map((a) => a.label)}
          onClose={() => setCreateOpen(false)}
          onCreate={(label) => {
            const acc = addAccount(label);
            void refreshAccount(acc.id);
            // 建完直接进编辑，第一件事就是登录
            setTimeout(() => setEditor({ id: acc.id, section: "general" }), 160);
          }}
        />
      )}

      {scanned && (
        <ImportDialog
          list={scanned}
          imported={state.accounts.map((a) => a.configDir)}
          onImport={importDir}
          onClose={() => setScanned(null)}
        />
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          body={confirm.body}
          okLabel={confirm.okLabel}
          requireManual={confirm.requireManual}
          onOk={confirm.onOk}
          onClose={() => setConfirm(null)}
        />
      )}

      {ipGate && (
        <Modal onClose={() => setIpGate(null)} className="dlg-sm ipgate" label={tr("出口 IP 不一致", "Exit IP mismatch")}>
          {(close) => (
            <>
              <div className="dlg-h">
                <b>
                  {ipGate.kind === "mismatch"
                    ? tr("出口 IP 不是这个环境的", "Not this environment's exit IP")
                    : tr("量不到出口 IP", "Exit IP could not be measured")}
                </b>
              </div>
              <p className="ipgate-body">
                {ipGate.kind === "mismatch"
                  ? tr(
                      `环境「${ipGate.account.label}」记录的是 ${ipGate.expected}，现在量到 ${ipGate.current}。`,
                      `“${ipGate.account.label}” is recorded on ${ipGate.expected}, but the current exit is ${ipGate.current}.`,
                    )
                  : tr(
                      `环境「${ipGate.account.label}」记录的是 ${ipGate.expected}，但现在量不出来 —— 代理不通、或者断网。这种状态下流量可能直接走本机出口。`,
                      `“${ipGate.account.label}” is recorded on ${ipGate.expected}, but nothing could be measured — the proxy is down or you are offline. Traffic may go out on this machine's own exit.`,
                    )}
              </p>
              <p className="ipgate-body">
                {tr(
                  "现在进会话，账号那边看到的是异地登录 —— 这就是封号的典型形态。建议先把出口修好。",
                  "Entering now shows the account a login from somewhere else — the classic ban pattern. Fix the exit first.",
                )}
              </p>
              {ipGate.account.heldAt && (
                <p className="ipgate-body ipgate-risk">
                  {tr("这个环境已经被标记为暂时风控，再叠一个异地出口风险很高。", "This environment is already flagged. Stacking a foreign exit on top is risky.")}
                </p>
              )}
              <div className="dlg-acts">
                <button className="btn ghost" onClick={close}>
                  {tr("取消", "Cancel")}
                </button>
                <button
                  className="btn ghost"
                  onClick={() => {
                    const id = ipGate.account.id;
                    close();
                    setEditor({ id, section: "network" });
                  }}
                >
                  {tr("先修出口", "Fix the exit")}
                </button>
                <button
                  className="btn danger"
                  onClick={() => {
                    const g = ipGate;
                    const next = g.next;
                    /**
                     * 留痕：用户明确选择在出口不对的情况下进入。
                     *
                     * 这一步不是走形式。真出事时（账号那边看到异地登录），
                     * 需要有一条带时间戳的记录证明这是用户的决定，
                     * 而且当时界面已经把风险写清楚了。
                     */
                    void window.claudeBuddy.auditAppend({
                      kind: "force-enter",
                      accountId: g.account.id,
                      accountLabel: g.account.label,
                      expected: g.expected,
                      actual: g.current,
                      note:
                        g.kind === "mismatch"
                          ? tr("出口 IP 与记录不符，用户选择仍然进入", "Exit IP mismatched the record; user chose to enter anyway")
                          : tr("出口 IP 量不出来，用户选择仍然进入", "Exit IP could not be measured; user chose to enter anyway"),
                    });
                    close();
                    setTimeout(next, 170);
                  }}
                >
                  {tr("仍然进入", "Enter anyway")}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {/*
       * TUN 接管闸。
       *
       * 跟出口 IP 不一致是两件不同的事：那个是「走错了出口」，
       * 这个是「按端口分流根本不成立」—— 所有环境实际上在同一条线上出。
       * 所以文案必须分开写，否则用户会去修一个根本不对的东西。
       */}
      {tunGate && (
        <Modal onClose={() => setTunGate(null)} className="dlg-sm ipgate" label={tr("TUN 接管了整机流量", "TUN is capturing all traffic")}>
          {(close) => (
            <>
              <div className="dlg-h">
                <b>{tr("这个环境是直连，出口由 TUN 决定", "This environment is Direct, so TUN decides its exit")}</b>
              </div>
              <p className="ipgate-body">
                {tr(
                  `${tunGate.tun.iface ?? "utun"} 正在接管整机流量。这个环境没有配出口，走的是本机网络 —— 所有直连的环境会共用同一个 IP，服务端看到的就是它们没分开。`,
                  `${tunGate.tun.iface ?? "utun"} is capturing all traffic. This environment has no exit configured and uses the Mac's own network — every Direct environment shares one IP, so the server cannot tell them apart.`,
                )}
              </p>
              <p className="ipgate-body">
                {tr(
                  "走代理端口的环境不受影响（它们连的是 127.0.0.1 回环，TUN 不劫持回环）。要给这个环境一个独立出口，回上一页给它选一个。",
                  "Environments with a proxy port are unaffected (they use loopback, which TUN does not hijack). To give this one its own exit, go back and pick one for it.",
                )}
              </p>
              <div className="dlg-acts">
                <button className="btn ghost" onClick={close}>
                  {tr("取消", "Cancel")}
                </button>
                <button
                  className="btn danger"
                  onClick={() => {
                    const g = tunGate;
                    const next = g.next;
                    void window.claudeBuddy.auditAppend({
                      kind: "force-enter",
                      accountId: g.account.id,
                      accountLabel: g.account.label,
                      expected: g.account.lastExitIp ?? null,
                      actual: null,
                      note: tr(
                        `TUN (${g.tun.iface ?? "utun"}) 接管中，用户选择仍然进入`,
                        `TUN (${g.tun.iface ?? "utun"}) was active; user chose to enter anyway`,
                      ),
                    });
                    close();
                    setTimeout(next, 170);
                  }}
                >
                  {tr("仍然进入", "Enter anyway")}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {feedback}

      {/* 展开侧栏按钮必须放在 DOM 最后：Electron 按 DOM 顺序合并拖拽区，
          放在前面会被后面顶栏的 -webkit-app-region: drag 盖掉，看得见却点不动 */}
      {!state.sidebarOpen && (
        <button className="ib ws-open" title={tr("展开侧栏 ⌘\\", "Show sidebar ⌘\\")} onClick={() => update({ sidebarOpen: true })}>
          <IconPanel />
        </button>
      )}
    </div>
  );
}

/**
 * 弹层锚点 —— 只记录按钮在哪，**不在这里算坐标**。
 *
 * 早前这里是 onclick 里直接量 getBoundingClientRect 然后 Math.min 夹住，
 * 结果侧栏底部那个账号按钮（贴着窗口底边）算出来的 y 被强行顶到
 * "窗口高 - 260"，菜单凭空出现在按钮上方一截、左右也对不齐。
 * 菜单该往上开还是往下开，取决于它自己有多高 —— 那只有渲染出来才知道，
 * 所以定位挪到 MenuBody 里做（useLayoutEffect 先量后摆，不会闪）。
 */
function anchor(kind: "account" | "permission", el: HTMLElement): Menu {
  const r = el.getBoundingClientRect();
  return {
    kind,
    at: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
  } as Menu;
}

function isTheme(v: unknown): v is ThemeMode {
  return v === "light" || v === "dark" || v === "system";
}
function isView(v: unknown): v is View {
  return (
    v === "home" ||
    v === "sessions" ||
    v === "session" ||
    v === "accounts" ||
    v === "network" ||
    v === "settings" ||
    v === "clean" ||
    v === "usage"
  );
}

/** 老状态文件升级：补齐新增字段，避免旧数据把新字段变成 undefined */
function normalizeAccount(a: Partial<Account>): Account {
  const base = defaultAccount();
  return {
    ...base,
    ...a,
    id: a.id ?? base.id,
    label: a.label ?? base.label,
    configDir: a.configDir ?? base.configDir,
    proxy: a.proxy ?? { protocol: "none", host: "", port: 0 },
    /**
     * 老状态文件没有这个字段时补成 true —— 跟 defaultAccount 的安全默认一致。
     *
     * 不能只靠 defaultAccount：normalizeAccount 会用旧数据的展开覆盖它，
     * 而旧数据里这个字段是 undefined。
     */
    enforceProxy: a.enforceProxy ?? true,
    identity: a.identity ?? { userID: null, machineID: null, rotateOnNextLaunch: false },
    auth: a.auth ?? "unknown",
    maxPermission: a.maxPermission ?? "manual",
    createdAt: a.createdAt ?? Date.now(),
    lastUsedAt: a.lastUsedAt ?? Date.now(),
  };
}

/**
 * 弹层本体 —— 先渲染到不可见位置量出真实尺寸，再决定往哪开。
 *
 * 为什么不能提前算：菜单项数量是变的（账号几个、有没有分隔线），
 * 高度只有渲染完才知道。以前写死 `Math.min(y, vh - 260)` 就是拿
 * 一个猜的数字去夹，贴着窗口底的按钮必然错位。
 *
 * 三个规则（跟 CDS 的 popover 一致）：
 *   1. 下方空间够就往下开，不够就翻上去（侧栏底部账号按钮走这条）
 *   2. 横向优先左对齐锚点；右边放不下就改成右对齐锚点，都不行才夹到边界
 *   3. 离窗口边至少留 8px，不让菜单贴死在边上
 */
const GAP = 6;
const EDGE = 8;

function useAnchoredPosition(at: AnchorRect) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 先量：此时元素在 left/top=-9999，宽度仍按内容撑开
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // 纵向：下方够就往下，否则翻到上方；上方也不够就选空间大的一侧并夹住
    const below = vh - at.bottom - GAP - EDGE;
    const above = at.top - GAP - EDGE;
    let top: number;
    if (below >= height) top = at.bottom + GAP;
    else if (above >= height) top = at.top - GAP - height;
    else top = below >= above ? Math.max(EDGE, vh - height - EDGE) : EDGE;

    // 横向：默认左对齐锚点；右侧溢出就右对齐；仍然溢出就夹到边界
    let left = at.left;
    if (left + width > vw - EDGE) {
      left = at.right - width;
      if (left < EDGE) left = Math.min(EDGE, vw - width - EDGE);
    }
    if (left < EDGE) left = EDGE;

    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [at.left, at.right, at.top, at.bottom]);

  return { ref, pos };
}

function MenuBody({
  menu,
  state,
  onPickAccount,
  onPickPermission,
  onEditAccount,
  onManageAccounts,
  onGuide,
  onOpenSettings,
  onOpenClean,
}: {
  onOpenClean: () => void;
  onGuide: () => void;
  onOpenSettings: (cat?: SettingsCat) => void;
  menu: NonNullable<Menu>;
  state: BuddyState;
  onPickAccount: (id: string) => void;
  onPickPermission: (p: PermissionMode) => void;
  onEditAccount: (id: string) => void;
  onManageAccounts: () => void;
}) {
  const { ref, pos } = useAnchoredPosition(menu.at);
  // 首次量之前先藏在屏幕外，避免在 (0,0) 闪一帧
  const style = pos
    ? { left: pos.left, top: pos.top }
    : { left: -9999, top: -9999, visibility: "hidden" as const };

  // 从触发按钮那一侧长出来，而不是永远从上面掉下来
  const dir = pos && pos.top < menu.at.top ? "up" : "down";

  if (menu.kind === "permission") {
    return (
      <div className="pop" ref={ref} style={style} data-dir={dir} role="menu">
        <div className="pop-hint">{tr("启动 Claude Code 时用哪种权限模式", "Permission mode for new Claude Code sessions")}</div>
        {/* 跟 Claude Code 的启动参数一一对应：选什么，启动命令里就带什么（右边小字就是实际参数） */}
        {(
          [
            // 不带参数 = 用 Claude 自己 settings 里的默认模式（每个人不一样，比如有人设成 auto）
            ["default", tr("跟随 Claude 设置", "Use Claude's default"), "claude", IconSettings, false],
            ["manual", tr("逐次确认", "Ask each time"), "--permission-mode manual", IconShield, false],
            ["acceptEdits", tr("自动接受编辑", "Auto-accept edits"), "--permission-mode acceptEdits", IconAuto, false],
            ["plan", tr("计划模式", "Plan mode"), "--permission-mode plan", IconPlan, false],
            ["auto", tr("自动判定", "Auto"), "--permission-mode auto", IconAuto, false],
            ["bypassPermissions", tr("跳过所有确认", "Skip all permissions"), "--dangerously-skip-permissions", IconShield, true],
          ] as const
        ).map(([p, label, flag, Icon, danger]) => (
          <div key={p}>
            {danger && <div className="pop-sep" />}
            <button
              className={`pi pi-perm${state.permission === p ? " on" : ""}${danger ? " danger" : ""}`}
              onClick={() => onPickPermission(p)}
              role="menuitemradio"
              aria-checked={state.permission === p}
              title={
                danger
                  ? tr("Claude 执行任何命令、改任何文件都不再问你。只在你信得过的目录里用", "Claude runs any command and edits any file without asking. Only use in folders you trust")
                  : undefined
              }
            >
              <Icon size={15} />
              <span className="pi-main">{label}</span>
              <small className="mono">{flag}</small>
              <span className="pi-mark">{state.permission === p ? <IconCheck size={11} /> : null}</span>
            </button>
          </div>
        ))}
      </div>
    );
  }

  const cur = state.accounts.find((a) => a.id === state.activeAccountId) ?? state.accounts[0];
  return (
      <div className="pop pop-env" ref={ref} style={style} data-dir={dir} role="menu">
        <div className="pop-hint">{tr("切换环境 · 新会话会建在选中的环境里", "Switch environment · New sessions start in the selected one")}</div>
        {state.accounts.map((a) => {
          const on = a.id === state.activeAccountId;
          return (
            <button
              key={a.id}
              className={`pi${on ? " on" : ""}`}
              onClick={() => onPickAccount(a.id)}
              role="menuitemradio"
              aria-checked={on}
            >
              <span className="av xs" style={{ background: a.tint }}>
                {a.label.slice(0, 1)}
              </span>
              <span className="pi-main">{a.label}</span>
              <small>{AUTH_LABEL[a.auth] ?? AUTH_LABEL.unknown}</small>
              <span className="pi-mark">{on ? <IconCheck size={11} /> : null}</span>
            </button>
          );
        })}
        <div className="pop-sep" />
        {cur && (
          <button className="pi" onClick={() => onEditAccount(cur.id)} role="menuitem">
            <IconGear size={15} />
            <span className="pi-main">{tr(`编辑「${cur.label}」…`, `Edit “${cur.label}”…`)}</span>
          </button>
        )}
        <button className="pi" onClick={onManageAccounts} role="menuitem">
          <IconAccounts size={15} />
          <span className="pi-main">{tr("管理环境…", "Manage environments…")}</span>
        </button>
        <button className="pi" onClick={onOpenClean} role="menuitem">
          <IconTrash size={15} />
          <span className="pi-main">{tr("清理本机…", "Clean up this Mac…")}</span>
        </button>
        <button className="pi" onClick={onGuide} role="menuitem">
          <IconAuto size={15} />
          <span className="pi-main">{tr("新手引导", "Onboarding")}</span>
        </button>
        <button className="pi" onClick={() => onOpenSettings("guide")} role="menuitem">
          <IconPlan size={15} />
          <span className="pi-main">{tr("使用教程", "Guide")}</span>
        </button>
        <button className="pi" onClick={() => onOpenSettings()} role="menuitem">
          <IconSettings size={15} />
          <span className="pi-main">{tr("设置…", "Settings…")}</span>
          <small>⌘,</small>
        </button>
      </div>
  );
}

/** git@github.com:a/b.git / https://x/a/b → b */
function repoName(url: string): string {
  const tail = url.trim().replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  const name = tail.replace(/\.git$/, "").replace(/[^\p{L}\p{N}_.-]+/gu, "-");
  return !name || /^\.+$/.test(name) ? "repo" : name;
}

function CloneDialog({ onClose, onClone }: { onClose: () => void; onClone: (url: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const picking = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const ok = /^(https?:\/\/|git@|ssh:\/\/)\S+$/.test(url.trim());
  const submit = async () => {
    if (!ok || picking.current) return;
    picking.current = true;
    setBusy(true);
    setError(false);
    try {
      await onClone(url.trim());
    } catch {
      setError(true);
    } finally {
      picking.current = false;
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} closeDisabled={busy} className="dlg-sm" label={tr("从 Git 克隆", "Clone from Git")}>
      {(close) => (
        <>
          <div className="dlg-h">
            <h2>{tr("从 Git 克隆", "Clone from Git")}</h2>
            <button className="ib" title={tr("关闭 esc", "Close esc")} onClick={close} disabled={busy}>
              <IconClose />
            </button>
          </div>
          <p>{tr("粘贴仓库地址，下一步选放在哪个目录下。克隆完成后会在仓库里直接启动 Claude Code。", "Paste the repository URL, then choose which folder to clone into. Claude Code starts in the repo when cloning finishes.")}</p>
          <input
            className="dlg-in mono selectable"
            autoFocus
            value={url}
            readOnly={busy}
            placeholder="https://github.com/owner/repo.git"
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
            }}
          />
          {error && <p role="alert">{tr("打不开目录选择器，请重试。", "Could not open the folder picker. Try again.")}</p>}
          <div className="dlg-acts">
            <button className="btn ghost" onClick={close} disabled={busy}>
              {tr("取消", "Cancel")}
            </button>
            <button className="btn pri" disabled={!ok || busy} onClick={() => void submit()}>
              {busy ? tr("等待选择目录…", "Waiting for a folder…") : tr("选择目录并克隆", "Choose folder and clone")}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
