/**
 * ClaudeBuddy 的数据模型 —— 整个应用对"隔离"的定义都在这里。
 *
 * 隔离不是一句口号，拆成四层，每层对应一组真实可改的开关：
 *
 *   1. **配置隔离** — 一份独立的 CLAUDE_CONFIG_DIR。
 *      token、projects、file-history、telemetry、stats 全在目录里。
 *      这是最硬的一层，只要目录不同就不可能串号。
 *
 *   2. **网络隔离** — 一组出口代理环境变量。
 *      Claude Code 明确读 HTTPS_PROXY / HTTP_PROXY，遥测里还会上报
 *      https_proxy 字段；出口 IP 是风控里最实在的关联线之一，
 *      所以"一个账号固定一个出口"比什么都重要。
 *
 *   3. **身份隔离** — ~/.claude.json 里的 userID / machineID。
 *      这两个就是遥测上报的 device_id（实证 331/331 相等），
 *      可以再生，但换什么值都比不上"换一个账号"来得彻底。
 *
 *   4. **环境画像** — uname / 终端 / shell / 包管理器组合。
 *      报告里说得很清楚：这是换不掉的一条线。客户端能做的只是
 *      "别让它跟另一个账号的画像完全重合"，所以我们记录它、展示它，
 *      不假装能改掉它。
 *
 * 还有一条**谁都改不了**的：账号 UUID。它是风控真正的支点，
 * account_on_hold 在 API 请求 / OAuth 回调 / Token 刷新三个环节都判定。
 * 界面上必须诚实地告诉用户这一点，而不是给一个"已完全隔离"的假象。
 */

import { tr } from "./i18n";

/** 主题 */
export type ThemeMode = "light" | "dark" | "system";

/** 顶层视图 */
export type View = "home" | "sessions" | "session" | "accounts" | "network" | "settings" | "clean" | "usage";

/** 权限模式 —— 对应 claude --permission-mode */
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "manual"
  | "auto"
  | "dontAsk"
  | "bypassPermissions";

export const PERMISSION_LABEL: Record<PermissionMode, string> = {
  get default() { return tr("跟随 Claude 设置", "Claude's default"); },
  get acceptEdits() { return tr("自动接受编辑", "Auto-accept edits"); },
  get plan() { return tr("计划模式", "Plan mode"); },
  get manual() { return tr("逐次确认", "Ask each time"); },
  get auto() { return tr("自动判定", "Auto"); },
  get dontAsk() { return tr("不问不做", "Don't ask"); },
  get bypassPermissions() { return tr("跳过所有确认", "Skip all permissions"); },
};

/** 只给引导页挑三个常用的，其余在设置里 */
export const PERMISSION_COMMON: PermissionMode[] = ["default", "acceptEdits", "plan"];

// ─────────────────────────────────────────── 账号

/** 账号的登录状态 —— 由 claude auth status 读回，不是猜的 */
export type AuthState =
  | "signedOut" // 目录存在但没有凭据
  | "signedIn" // 有凭据且能读到账号
  | "expired" // 有凭据但已失效
  | "suspended" // 暂时风控（account_on_hold）
  | "unknown"; // 读不到（CLI 未安装 / 超时）

/** 出口代理配置 */
export interface ProxyConfig {
  /** http | socks5 | none */
  protocol: "http" | "socks5" | "none";
  host: string;
  port: number;
  /** 可选账号密码，多数本地代理不需要 */
  username?: string;
  password?: string;
  /** 不走代理的地址，默认 localhost */
  noProxy?: string;
}

/**
 * 一个具名的出口配置。
 *
 * 为什么要有这一层：出口（代理端口）是可以被多个环境复用的，而"哪个环境
 * 走哪个出口"是另一件事。之前把它塞在每个环境自己的 proxy 字段里，结果
 * 界面上只能看到"这个环境填了什么端口"，看不到"这台机器一共有几个出口、
 * 谁在跟谁共用"—— 发现问题也没地方换。
 *
 * 拆成独立实体之后：
 *   · 出口列表是这台机器的事实，和环境数量无关
 *   · 环境只记一个 exitId 指向它
 *   · 换出口 = 改一个 id，不用重填端口
 */
export interface Exit {
  id: string;
  /** 用户起的名字，默认从节点名或端口生成 */
  label: string;
  proxy: ProxyConfig;
  /** 来源节点名（只是备注，改配置时能对上是哪个） */
  node?: string;
  /** 来源代理软件，例如 Sparkle */
  app?: string;
  /** 上次实测的出口 IP */
  lastIp?: string;
  /** 上次实测时间 */
  checkedAt?: number;
  /**
   * 由 App 自己拉起的 mihomo 实例托管。
   *
   * 有这一项时，这个出口不依赖用户本机的代理软件，也不要求手写 listeners：
   * 应用启动时会照着 subId + node 起一个独立实例，端口由实例分配。
   * proxy.port 在实例起来之前是占位值，起来后会被真实端口覆盖。
   */
  managed?: { subId: string; node: string };
}

/**
 * 一个环境怎么出去 —— 这是产品里的一等概念，不是从 IP 数据里反推出来的。
 *
 * 三种方式覆盖了所有情况：
 *   · direct  —— 用本机网络
 *   · managed —— App 自带内核，为节点单起一个实例（不碰用户的配置）
 *   · own     —— 复用用户已装好的代理软件，或他手填的端口
 *
 * 之所以要从数据推导而不是存字段：老数据里没有这个字段，新增一个就得
 * 写迁移；而“出口带不带 managed”这件事数据里本来就有，推出来更准确，
 * 也不会和 exitId 不同步。
 */
export type ProxyMode = "direct" | "managed" | "own";

/** 三种方式的文案。顺序就是界面上的顺序 */
export const PROXY_MODES: {
  id: ProxyMode;
  zh: string;
  en: string;
  dzh: string;
  den: string;
}[] = [
  {
    id: "direct",
    zh: "直连",
    en: "Direct",
    dzh: "用这台电脑当前的网络，不经过任何代理",
    den: "This Mac's own network, no proxy at all",
  },
  {
    id: "managed",
    zh: "App 托管",
    en: "Managed by app",
    dzh: "自带内核，每个节点单开一个实例。不用改你的配置，也不用重启任何东西",
    den: "Bundled kernel, one instance per node. Nothing of yours to edit or restart",
  },
  {
    id: "own",
    zh: "你自己的代理",
    en: "Your own proxy",
    dzh: "复用你已经装好的代理软件，或者手填一个端口",
    den: "Reuse the proxy app you already have, or type a port",
  },
];

/**
 * 这个环境现在走哪种方式。
 *
 * 判据是“它指向的那个出口带不带 managed”，而不是只看 proxy 有没有值 ——
 * 后者会把托管出口也归到 own 里，界面上就会指错。
 */
export function proxyModeOf(account: Pick<Account, "exitId" | "proxy">, exits: Exit[]): ProxyMode {
  const ex = exits.find((e) => e.id === account.exitId);
  if (ex?.managed) return "managed";
  const p = account.proxy;
  if (p && p.protocol !== "none" && p.host) return "own";
  return "direct";
}

/** 身份（~/.claude.json 里的两个 64 位 hex） */
export interface Identity {
  userID: string | null;
  machineID: string | null;
  /** 下一次会话是否要轮换成新的 */
  rotateOnNextLaunch: boolean;
  /** 上次轮换时间 */
  rotatedAt?: number;
}

/** 环境画像：只读快照，用来发现两个账号是否长得太像 */
export interface EnvironmentProfile {
  platform: string;
  arch: string;
  osRelease: string;
  shell: string;
  terminal: string;
  /** 该账号下出现过的 git remote 哈希前缀（跨设备关联线之一） */
  repoHashes: string[];
  capturedAt: number;
}

/** 终端画像：这些会进 Claude Code 的 env 上报，能拉开环境差异 */
export interface TerminalProfile {
  /** TERM —— 终端类型，影响 env.terminal 上报 */
  term: string;
  /** LANG —— 语言/编码 */
  lang: string;
  /** TZ —— 时区 */
  tz: string;
}

export const TERM_OPTIONS = [
  "xterm-256color",
  "screen-256color",
  "tmux-256color",
  "xterm",
  "vt100",
] as const;

export const LANG_OPTIONS = [
  "en_US.UTF-8",
  "zh_CN.UTF-8",
  "ja_JP.UTF-8",
  "ko_KR.UTF-8",
  "en_GB.UTF-8",
] as const;

export const TZ_OPTIONS = [
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "America/Los_Angeles",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
] as const;

/**
 * 本机系统时区。
 *
 * 以前这里写死 "Asia/Shanghai"：用户把 macOS 时区改成洛杉矶，环境里报上去的
 * 仍然是上海，跟出口对不上 —— 用户以为改过了，其实改的是系统那一个。
 * 默认值跟着系统走，用户换地方就不用再改一遍。
 */
export function systemTz(): string {
  try {
    // 兜底给 UTC，不能退回上海 —— 这里再写死一次就等于修复没做，
    // 而「本机到底在哪」我们确实不知道时，UTC 是不撒谎的答案。
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const DEFAULT_TERMINAL: TerminalProfile = {
  term: "xterm-256color",
  lang: "en_US.UTF-8",
  get tz() {
    return systemTz();
  },
};

/** 一个账号 = 一间屋子 */
export interface Account {
  id: string;
  /** 显示名，例如 主力 / 工作 / 备用 */
  label: string;
  /** 相对 ~/ 的配置目录，必须以 .claude 开头 */
  configDir: string;
  /** 头像底色 */
  tint: string;

  /**
   * 这个环境提交 git 时用的作者身份。
   *
   * 不设时会用到用户全局的 ~/.gitconfig，于是两个号提交出来的 commit
   * 作者完全一样 —— 这是最难抹的关联痕迹，因为它永久留在仓库历史里。
   * 留空 = 不注入，git 用环境自己那份 config（也在环境目录里）。
   */
  gitName?: string;
  gitEmail?: string;

  /** 登录态（由主进程读回） */
  auth: AuthState;
  email?: string;
  accountUuid?: string;
  organizationUuid?: string;
  tier?: string;

  /** 网络出口 */
  proxy: ProxyConfig;
  /**
   * 这个环境用哪个出口（state.exits 里的 id）。
   *
   * 和 proxy 的关系：proxy 是实际生效的那份配置（启动进程要用），
   * exitId 是"它来自哪个可复用的出口"。改 exitId 时把 proxy 同步过去，
   * 保证两者永远一致。
   */
  exitId?: string;
  /** 要求必须先有可用出口才允许开会话 —— 没配就拦，不只是一个黄字提醒 */
  enforceProxy?: boolean;
  /**
     * 保留请求里的归属行（x-anthropic-billing-header）。
     *
     * 默认不带：那行会把 cc_project / cc_prev_req / 轮次序号串成一条请求链。
     * 只有要用 Message Threads 的环境才需要打开。
     */
    showAttribution?: boolean;
    /** 上次测到的出口 IP，用于发现 IP 跳变 */
    lastExitIp?: string;
  /** 上面那个 IP 是什么时候测的。没有它就无法判断这个值是不是过期了 */
  lastExitCheckedAt?: number;
  /** 会话里 Claude 说过「账号正在暂时风控」的时间；重新登录成功后清掉 */
  heldAt?: number;
  /** 这个环境登录时用哪个浏览器（browsersList 的 id），记住上次的选择 */
  loginBrowser?: string;

  /** 身份 */
  identity: Identity;
  /** 环境画像 */
  profile?: EnvironmentProfile;
  /** 终端画像 —— 每个环境可以不同，用来拉开 env 上报的差异 */
  terminal: TerminalProfile;

  /** 风险偏好：这个账号允许的权限上限 */
  maxPermission: PermissionMode;
  createdAt: number;
  lastUsedAt: number;
  /** 用户备注 */
  note?: string;
}

// ─────────────────────────────────────────── 会话

export interface ShellWindow {
  id: string;
  title: string;
  accountId: string;
  cwd: string;
  runsClaude: boolean;
  startedAt: number;
  lastActivityAt: number;
  branch?: string | null;
  /** 本窗口实际生效的出口（账号级或缺省直连） */
  exitIp?: string;
  /** 启动 Claude Code 时用的权限模式（建窗口时从首页的选择记下来，恢复会话时照旧） */
  permission?: PermissionMode;
  /**
   * 这个窗口绑定的 Claude Code 会话 id（UUID）。
   *
   * 起 claude 时用 --session-id 固定，jsonl 文件名就是它 —— 右栏的上下文用量
   * 靠它精确定位，不再退化成「这个目录最新的一份」。
   */
  sessionId?: string;
  /** 这个窗口是「接着某个历史会话」开的 —— 启动时走 --resume，不是新开 */
  resumeSessionId?: string;
  /**
   * 从磁盘恢复回来的窗口（而不是这次刚新建的）。
   *
   * 用来决定启动方式：恢复的窗口那个 sessionId 上次已经真实用过、jsonl 就在那儿，
   * 应该 --resume 接着它；刚新建的窗口 id 还是全新的，只能 --session-id。
   * 两者混淆会让「关掉应用再打开」变成一堆开不起来的窗口。
   */
  restored?: boolean;
  /**
   * 不经 claude，直接跑一条 shell 命令（跑完落到普通 shell）。
   * 「开终端测 IP」用它 —— 进去就看到结果，不用自己敲。
   */
  rawCommand?: string;
}

// ─────────────────────────────────────────── 全局状态

export interface BuddyState {
  accounts: Account[];
  /**
   * 这台机器上配置过的出口。
   *
   * 独立于环境存在：一个出口可以被多个环境共用，也可以暂时没人用。
   * 环境通过 exitId 指向其中一个。
   */
  exits: Exit[];
  windows: ShellWindow[];
  activeWindowId: string | null;
  activeAccountId: string | null;
  view: View;
  theme: ThemeMode;
  uiScale: number;
  onboarded: boolean;
  lastCwd: string | null;
  /**
   * 每个环境各自最后用过的目录。
   *
   * lastCwd 是全局一份，多个号同时用时，「在这个环境新建会话」会悄悄落到
   * 另一个号上次的目录里 —— 两个号的项目夹不一样，这基本每次都会错。
   * 所以按环境 id 分开记；lastCwd 留作没有记录时的兑底。
   */
  lastCwdByAccount?: Record<string, string>;
  permission: PermissionMode;

  /** 节奏看护 */
  rhythmGuard: boolean;
  rhythmThreshold: number;

  /** 终端外观 */
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  copyOnSelect: boolean;
  terminalFontSize: number;
  terminalFontFamily: string;
  /** 界面语言；没有就跟系统 */
  lang?: "zh" | "en";
  /** 终端配色：auto = 跟随应用明暗，其余见 termThemes */
  terminalTheme?: string;
  terminalLineHeight?: number;
  /** 终端四周留白：compact / normal / wide */
  terminalPadding?: "compact" | "normal" | "wide";
  /** 启动时把上次没关的会话重新拉起来 */
  restoreSessions: boolean;
  /** 侧栏是否展开 */
  sidebarOpen: boolean;

  bannerDismissed: boolean;
  /**
   * 已经把写死的 Asia/Shanghai 迁到本机时区了。
   *
   * 只在旧版本留下的默认值上迁一次：用户后来自己选回上海是有意的，
   * 每次启动都改就等于不让他选。
   */
  tzMigrated?: boolean;
    /** 引导完成到第几步（1 环境 / 2 登录 / 3 网络 / 4 完成） */
    onboardingStep: number;
    /**
     * 新建环境时默认用哪种代理方式。
     *
     * 只有"默认值"这一个作用 —— 环境建好之后各自独立，改这里不影响已有环境。
     * 不设的话按 managed：那是唯一不用用户先配好别的东西就能走通的。
     */
    defaultProxyMode?: ProxyMode;
  }

// ─────────────────────────────────────────── 运行期数据

/**
 * 账号的实时快照 —— 来自主进程 accountStatus()，不是本地缓存。
 * 界面上的"已登录 / 暂时风控"必须用这个，否则就是在骗人。
 */
export interface AccountStatusSnapshot {
  exists: boolean;
  auth: AuthState;
  configDir: string;
  email: string | null;
  accountUuid: string | null;
  orgUuid: string | null;
  tier: string | null;
  identity: { userID: string | null; machineID: string | null };
  profile?: EnvironmentProfile;
}

export interface RhythmStats {
  lastHour: number;
  perMinute: number;
  /** 间隔中位数（秒）；数据不够时是 null，界面上显示「—」而不是 0 */
  medianGap: number | null;
  sessionTotal: number;
  sessionSeconds: number;
  buckets: number[];
}

export type RiskLevel = "calm" | "watch" | "hot" | "critical";

export const RISK_LABEL: Record<RiskLevel, string> = {
  get calm() { return tr("空闲", "Idle"); },
  get watch() { return tr("正常", "Normal"); },
  get hot() { return tr("偏快", "Fast"); },
  get critical() { return tr("过快", "Too fast"); },
};

export const RISK_PILL: Record<RiskLevel, string> = {
  calm: "p-idle",
  watch: "p-ok",
  hot: "p-warn",
  critical: "p-bad",
};

/** 阈值来自对真实封号案例的逆向：112 次/小时、间隔中位数 6.7s、最短 0.5s */
export const RHYTHM_THRESHOLDS = {
  perMinuteWatch: 6,
  perMinuteHot: 12,
  gapHot: 10,
} as const;

/** hot = 用户在设置里调的阈值；watch 取它的一半 */
export function riskOf(stats: RhythmStats, hot: number = RHYTHM_THRESHOLDS.perMinuteHot): RiskLevel {
  if (stats.perMinute >= hot) return "critical";
  if (stats.perMinute >= Math.ceil(hot / 2)) return "hot";
  if (stats.perMinute > 0) return "watch";
  return "calm";
}

export interface RecentProject {
  cwd: string;
  name: string;
  accountId: string;
  configDir: string;
  lastActive: number;
  sessions: number;
}

export interface GitChange {
  path: string;
  add: number;
  del: number;
}

export interface GitInfo {
  branch: string | null;
  changes: GitChange[];
  totalAdd: number;
  totalDel: number;
  /** git remote 的 SHA-256 前 16 位 —— 跨设备关联线，界面要能看见 */
  remoteHash?: string | null;
}

// ─────────────────────────────────────────── 默认值与工厂

/**
 * 环境标识色。
 *
 * 原来四档全是墨灰，侧栏、页签上几个环境的标记长一个样，等于没标。
 * 换成六个低饱和、彼此拉得开的色相，深浅两种主题下都能一眼分清。
 */
export const ACCOUNT_TINTS = ["#3d3b36", "#c4704f", "#4f7fb0", "#4e9a86", "#b5873a", "#8466ae"] as const;

/** 旧版的墨灰色板 —— 读到这些就按顺序换成新色板里的颜色 */
export const LEGACY_TINTS = ["#141413", "#3d3b36", "#6b6862", "#9a968c"];

/** 挑一个还没被用掉的标识色 */
export function nextTint(used: string[]): string {
  const taken = new Set(used.map((t) => t.toLowerCase()));
  return ACCOUNT_TINTS.find((t) => !taken.has(t)) ?? ACCOUNT_TINTS[used.length % ACCOUNT_TINTS.length];
}

export const DIRECT_PROXY: ProxyConfig = { protocol: "none", host: "", port: 0 };

export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 目录名从 label 生成，只保留小写字母数字，避免任何路径歧义 */
export function configDirFor(label: string, taken: string[]): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  let dir = `.claude-${base || "acc"}`;
  let n = 2;
  while (taken.includes(dir)) {
    dir = `.claude-${base || "acc"}-${n++}`;
  }
  return dir;
}

export function createAccount(label: string, taken: string[], tint: string): Account {
  const now = Date.now();
  return {
    id: newId("acc"),
    label,
    configDir: configDirFor(label, taken),
    tint,
    /**
     * 刚建出来当然还没测过。以前这里写 "signedOut"，等于把一个猜测
     * 当成事实存进配置文件 —— 界面就会拿着“未登录”去让已经登录的人再登一次。
     * 真实登录态只能问 CLI，这里保持未知。
     */
    auth: "unknown",
    proxy: { ...DIRECT_PROXY },
    /**
     * 新环境默认要求走代理。
     *
     * undefined 在布尔位置上是假，于是以前新建的环境默认**直接走家里宽带** ——
     * 用户以为“用这个软件就安全了”，第一个会话却是国内 IP 直连。
     * 安全产品的默认值必须在安全那一边：没配出口就拦下来引导去配，
     * 而不是默默直连。真要直连的人可以自己关，那是明确的选择。
     */
    enforceProxy: true,
    identity: { userID: null, machineID: null, rotateOnNextLaunch: false },
    terminal: { ...DEFAULT_TERMINAL },
    maxPermission: "manual",
    createdAt: now,
    lastUsedAt: now,
  };
}

/**
 * 默认账号：接管用户已有的 ~/.claude，不新建目录。
 *
 * 字段默认值理由同 createAccount。
 */
export function defaultAccount(): Account {
  const now = Date.now();
  return {
    id: "default",
    label: "默认",
    configDir: ".claude",
    tint: "#3d3b36",
    auth: "unknown",
    proxy: { ...DIRECT_PROXY },
    enforceProxy: true,
    identity: { userID: null, machineID: null, rotateOnNextLaunch: false },
    terminal: { ...DEFAULT_TERMINAL },
    maxPermission: "manual",
    createdAt: now,
    lastUsedAt: now,
    note: "接管已有的 ~/.claude",
  };
}

export const AUTH_LABEL: Record<AuthState, string> = {
  get signedOut() { return tr("未登录", "Signed out"); },
  get signedIn() { return tr("已登录", "Signed in"); },
  get expired() { return tr("凭据失效", "Credentials expired"); },
  get suspended() { return tr("暂时风控", "Temporarily restricted"); },
  get unknown() { return tr("未知", "Unknown"); },
};

export const AUTH_PILL: Record<AuthState, string> = {
  signedOut: "p-idle",
  signedIn: "p-ok",
  expired: "p-warn",
  suspended: "p-bad",
  unknown: "p-idle",
};

// ─────────────────────────────────────────── 健康度

/** 绿 = 就绪，黄 = 有风险，红 = 账号级被风控 */
/**
 * 四种状态。区别的根在于「是没做，还是做错了」：
 *
 *   ok      一切就绪
 *   setup   还有没配的东西（出口没配、还没登录）—— 提醒，但不是风险
 *   risk    真出了问题（IP 撞了、设备码撞了、凭据失效）
 *   blocked 账号级风控，先解决这个
 *
 * 之前只有 ok / risk 两档，于是"还没配出口"也被算成风险 ——
 * 用户看到 9 项全绿却写着"有风险"，第一反应就是这评分坏了。
 */
export type HealthLevel = "ok" | "setup" | "risk" | "blocked";

export interface Health {
  score: number;
  level: HealthLevel;
  /**
   * 每一分为什么被扣掉。
   *
   * 不搞加权模型那套“看起来很科学”的东西：每扣一分都要能说出一条
   * 用户看得懂、也能去改的理由，否则分数就只是个装饰。
   */
  reasons: string[];
}

/**
 * 算一个环境的健康度。
 *
 * 红色只留给账号级状态（被风控 / 凭据失效）—— 那是我们自己改不了的。
 * 能改的（直连、没设备码、出口跟别人撞了）一律算黄色，配得上“去修一下就行”。
 */
export function healthOf(
  account: Account,
  status: AccountStatusSnapshot | undefined,
  exitIp: string | null | undefined,
  all: Account[],
  flags: { stunDetected?: boolean; desktopRunning?: boolean } = {},
): Health {
  const reasons: string[] = [];
  let score = 100;
  /** 真出问题的条数。只有它 > 0 才算「有风险」 */
  let problems = 0;
  /** 还没配的条数。只提醒，不扣分、不算风险 */
  let pending = 0;
  const others = all.filter((a) => a.id !== account.id);

  /** 没测过就是未知，不拿配置文件里那个旧值当事实 */
  const auth = status?.auth ?? "unknown";

  if (auth === "unknown") {
    /**
     * 还没问过 CLI：不下任何结论。
     *
     * 这条比“没登录”轻得多，但它会提醒你去跑一次体检 —— 而不是骗你
     * 去重新登录一个本来就好的账号。
     */
    score -= 5;
    pending += 1;
    reasons.push(tr("登录态还没确认", "Sign-in state not confirmed yet"));
  }

  /**
   * 风控看的是 heldAt，不是 auth。
   *
   * 账号级风控跟本地凭据是两件事：凭据没了不代表风控解除了，
   * 反过来也一样。以前绑在 auth 上，凭据一掉这条就跟着消失。
   */
  if (account.heldAt) {
    return {
      score: 0,
      level: "blocked",
      reasons: [tr("账号处于暂时风控", "Account is temporarily restricted")],
    };
  }

  if (auth === "expired") {
    score -= 70;
    problems += 1;
    reasons.push(tr("登录凭据已失效", "Sign-in expired"));
  } else if (auth === "signedOut") {
    score -= 40;
    pending += 1;
    reasons.push(tr("这个环境还没登录", "Not signed in"));
  }

  const proxied = Boolean(account.proxy && account.proxy.protocol !== "none" && account.proxy.host);
  if (!proxied) {
    /**
     * 直连不扣分。
     *
     * 它是"还没配"，不是"配错了"。刚建好环境、还没走到配出口那一步的
     * 时候扣 25 分并标成有风险，等于把流程里的正常状态报成故障。
     * 这件事由 pending 表达 —— 它不该和"IP 撞了"同权重。
     */
    pending += 1;
    reasons.push(tr("走直连，出口和本机一样", "Direct connection; exit matches this Mac"));
  }

  const ip = exitIp ?? account.lastExitIp;
  if (ip) {
    const same = others.filter((a) => a.lastExitIp === ip);
    if (same.length > 0) {
      score -= 35;
      problems += 1;
      reasons.push(
        tr(
          `出口 IP 和「${same.map((a) => a.label).join("、")}」相同`,
          `Exit IP is shared with ${same.map((a) => a.label).join(", ")}`,
        ),
      );
    }
  } else if (proxied) {
    score -= 5;
    pending += 1;
    reasons.push(tr("出口还没测过", "Exit has not been measured"));
  }

  /*
   * 设备码只能从 status 里读。
   *
   * account.identity 是配置文件里那份快照，第一次启动前是 null ——
   * 从它读会把“已经有设备码”的环境报成“还没生成”。
   */
  const ident = status?.identity ?? account.identity;
  const uid = ident?.userID ?? null;
  if (!uid) {
    score -= 10;
    pending += 1;
    reasons.push(tr("还没生成设备码", "No device ID yet"));
  } else {
    const same = others.filter((a) => a.identity?.userID === uid);
    if (same.length > 0) {
      score -= 30;
      problems += 1;
      reasons.push(
        tr(
          `设备码和「${same.map((a) => a.label).join("、")}」相同`,
          `Device ID is shared with ${same.map((a) => a.label).join(", ")}`,
        ),
      );
    }
  }

  if (flags.stunDetected) {
    score -= 40;
    problems += 1;
    reasons.push(tr("发现 STUN 流量，相关程序可能公开其出口 IP", "STUN traffic observed. The app may disclose its exit IP"));
  }
  if (flags.desktopRunning) {
    score -= 15;
    problems += 1;
    reasons.push(tr("Claude Desktop 正开着，它共用整机身份", "Claude Desktop is running and shares this machine's identity"));
  }

  score = Math.max(0, Math.min(100, score));
  /**
   * 分级只看"有没有真问题"，不看总分。
   *
   * 分数是给"风险"用的，未配置项不进分数 —— 所以不能用分数倒推状态：
   * 一个全绿但还没配出口的环境是 100 分，它该显示"待配置"而不是"就绪"。
   */
  const level: HealthLevel = problems > 0 ? "risk" : pending > 0 ? "setup" : "ok";
  return { score, level, reasons };
}

// ─────────────────────────────────────────── 代理

/** 把配置拼成 URL —— Claude Code 与 curl 都认这种形式 */
export function proxyUrl(p: ProxyConfig): string | null {
  if (p.protocol === "none" || !p.host || !p.port) return null;
  const auth = p.username || p.password
    ? `${encodeURIComponent(p.username ?? "")}:${encodeURIComponent(p.password ?? "")}@`
    : "";
  const host = p.host.includes(":") && !p.host.startsWith("[") ? `[${p.host}]` : p.host;
  return `${p.protocol}://${auth}${host}:${p.port}`;
}

/** 订阅档位的人话：default_claude_max_5x → Max 5x */
export function tierLabel(tier: string | null | undefined): string {
  if (!tier) return "";
  const t = tier.toLowerCase();
  const m = t.match(/max_(\d+x)/);
  if (m) return `Max ${m[1]}`;
  if (t.includes("max")) return "Max";
  if (t.includes("pro")) return "Pro";
  if (t.includes("team")) return "Team";
  if (t.includes("enterprise")) return "Enterprise";
  if (t.includes("free")) return "Free";
  return tier.replace(/^default_claude_/, "");
}

/** 界面上显示的短形式：socks5://127.0.0.1:1080 */
export function proxyLabel(p: ProxyConfig): string {
  return proxyUrl({ ...p, username: undefined, password: undefined }) ?? tr("直连", "Direct");
}

/** 一个出口的默认名字：有节点名就用节点名，否则用 host:port */
export function exitLabel(e: Exit): string {
  if (e.label) return e.label;
  if (e.node) return e.node;
  return `${e.proxy.host}:${e.proxy.port}`;
}

/** 出口的 key：同一个 host:port 就是同一个出口，用来去重 */
export function exitKey(p: ProxyConfig): string {
  if (p.protocol === "none" || !p.host) return "direct";
  return `${p.protocol}://${p.host}:${p.port}`;
}

/**
 * 老存档升级：把没人动过的默认时区换成机器所在时区。
 *
 * 旧版的默认画像写死 Asia/Shanghai，于是用户把 macOS 改成洛杉矶之后，
 * 环境上报的仍是上海 —— 跟出口对不上，一眼就看得出是套壳。
 *
 * 只改「还停在旧默认值」的那些，并且打完标记就不再跑：用户主动选回上海
 * 是合理需求（比如人真在国内），不能每次启动都给他改回去。
 */
export function migrateTimeZone(state: BuddyState): BuddyState {
  if (state.tzMigrated) return state;
  const sys = systemTz();
  const accounts = state.accounts.map((a) =>
    (a.terminal?.tz ?? "Asia/Shanghai") === "Asia/Shanghai"
      ? { ...a, terminal: { ...a.terminal, tz: sys } }
      : a,
  );
  return { ...state, accounts, tzMigrated: true };
}

/**
 * 老存档升级：把每个环境身上散着的 proxy 收成独立的出口条目。
 *
 * 规则：同一个 host:port 只建一条，多个环境指向它 —— 这正是"共用出口"
 * 该有的样子，也让界面第一次能如实显示"这两个环境走同一个出口"。
 * 直连不建条目（它就是"没有出口"）。
 */
export function migrateExits(state: BuddyState): BuddyState {
  if (Array.isArray(state.exits) && state.exits.length > 0) {
    // 已经有出口了，只补上还没关联的环境
    const byKey = new Map(state.exits.map((e) => [exitKey(e.proxy), e]));
    let changed = false;
    const accounts = state.accounts.map((a) => {
      if (a.exitId) return a;
      const k = exitKey(a.proxy);
      if (k === "direct") return a;
      const hit = byKey.get(k);
      if (!hit) return a;
      changed = true;
      return { ...a, exitId: hit.id };
    });
    return changed ? { ...state, accounts } : state;
  }

  const exits: Exit[] = [];
  const byKey = new Map<string, Exit>();
  const accounts = state.accounts.map((a) => {
    const k = exitKey(a.proxy);
    if (k === "direct") return a;
    let hit = byKey.get(k);
    if (!hit) {
      hit = {
        id: `x-${k.replace(/[^a-z0-9]+/gi, "-")}`,
        label: `${a.proxy.host}:${a.proxy.port}`,
        proxy: { ...a.proxy },
        /**
         * 刻意不继承 a.lastExitIp。
         *
         * 那个值是环境当时测到的，但它可能是环境走**别的线路**时测的 ——
         * 抄到出口上就等于凭空给这个出口编了个 IP，界面上会显示一个
         * 与实际不符的值。没实测过就留空，显示「未测」。
         */
      };
      byKey.set(k, hit);
      exits.push(hit);
    }
    return { ...a, exitId: hit.id };
  });

  return { ...state, accounts, exits };
}

// ─────────────────────────────────────────── 格式化

export function prettyName(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] || "~";
}

export function shortenHome(p: string): string {
  const m = p.match(/^\/Users\/[^/]+(\/.*)?$/);
  return m ? `~${m[1] ?? ""}` : p;
}

export function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return tr("刚刚", "Just now");
  if (min < 60) return tr(`${min} 分钟前`, `${min}m ago`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return tr(`${hr} 小时前`, `${hr}h ago`);
  const day = Math.floor(hr / 24);
  if (day === 1) return tr("昨天", "Yesterday");
  if (day < 7) return tr(`${day} 天前`, `${day}d ago`);
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function shortTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return tr("刚刚", "now");
  if (min < 60) return tr(`${min} 分`, `${min}m`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return tr(`${hr} 时`, `${hr}h`);
  const day = Math.floor(hr / 24);
  if (day === 1) return tr("昨天", "yesterday");
  if (day < 7) return tr(`${day} 天`, `${day}d`);
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${d.getDate()}`;
}

export function fmtDuration(sec: number): string {
  if (sec < 60) {
    const s = Math.max(0, Math.round(sec));
    return tr(`${s} 秒`, `${s}s`);
  }
  const m = Math.floor(sec / 60);
  if (m < 60) return tr(`${m} 分`, `${m}m`);
  const mm = String(m % 60).padStart(2, "0");
  return tr(`${Math.floor(m / 60)} 时 ${mm} 分`, `${Math.floor(m / 60)}h ${mm}m`);
}

export function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 5) return tr("夜深了", "Working late");
  if (h < 11) return tr("早上好", "Good morning");
  if (h < 13) return tr("中午好", "Good afternoon");
  if (h < 18) return tr("下午好", "Good afternoon");
  return tr("晚上好", "Good evening");
}

/* ─────────────────────────── 环境相似度 ─────────────────────────── */

/**
 * 一条关联线：名字、两边各自的值、能不能拉开。
 *
 * 分两类非常重要：
 *   · fixed  = 内核/架构/主机名，同一台机器上永远相同，改不掉
 *   · movable = 设备码/出口 IP/终端画像，这些是软件真正能拉开的
 *
 * 如果把 fixed 也算进"相似度"，任何两个环境的相似度都接近 100%，
 * 用户会被一个没有信息量的数字吓到或误导。
 */
export interface SimilarityAxis {
  key: string;
  label: string;
  a: string;
  b: string;
  /** true = 这一项换不掉 */
  fixed: boolean;
  /** 两边是否不同 */
  differs: boolean;
  /** 两边至少有一边量不出来 —— 界面上说「未知」，不说「相同」 */
  unknown?: boolean;
}

export interface SimilarityReport {
  axes: SimilarityAxis[];
  /** 能拉开的项里，真正拉开了几项 */
  movableTotal: number;
  movableDiffered: number;
  /** 有效隔离度 0-100：能拉开的部分实际拉开了多少 */
  isolationScore: number;
}

export function compareEnvironments(
  a: Account,
  b: Account,
  ipOf: (id: string) => string | null | undefined,
  /** 每个环境碰过的仓库指纹；不传就退回账号上的 profile */
  repoOf?: (id: string) => string[] | undefined,
): SimilarityReport {
  const short = (v?: string | null) => (v && v.length > 10 ? `${v.slice(0, 10)}…` : v || "—");

  /**
   * 仓库指纹：同一个 git remote 在两个环境里算出同一个哈希，
   * 所以「共用仓库」是一条真存在、且用户看不见的连线。
   * 两边都有数据才能下结论，只有一边有就说未知 —— 不猜。
   */
  const reposA = repoOf?.(a.id) ?? a.profile?.repoHashes ?? [];
  const reposB = repoOf?.(b.id) ?? b.profile?.repoHashes ?? [];
  const sharedRepos = reposA.filter((h) => reposB.includes(h)).length;
  const repoKnown = reposA.length > 0 && reposB.length > 0;

  const axes: SimilarityAxis[] = [
    // ── 换不掉：同一台机器上必然相同 ──
    {
      key: "platform",
      label: tr("系统内核", "OS kernel"),
      a: tr("同机", "Same machine"),
      b: tr("同机", "Same machine"),
      fixed: true,
      differs: false,
    },
    {
      key: "arch",
      label: tr("CPU 架构", "CPU architecture"),
      a: tr("同机", "Same machine"),
      b: tr("同机", "Same machine"),
      fixed: true,
      differs: false,
    },
    {
      key: "account",
      label: tr("账号 UUID", "Account UUID"),
      a: short(a.accountUuid),
      b: short(b.accountUuid),
      fixed: true,
      differs: Boolean(a.accountUuid && b.accountUuid && a.accountUuid !== b.accountUuid),
    },
    // ── 能拉开 ──
    {
      key: "device",
      label: tr("设备码", "Device ID"),
      a: short(a.identity.userID),
      b: short(b.identity.userID),
      fixed: false,
      differs: Boolean(a.identity.userID && b.identity.userID && a.identity.userID !== b.identity.userID),
    },
    {
      key: "ip",
      label: tr("出口 IP", "Exit IP"),
      a: ipOf(a.id) ?? a.lastExitIp ?? "—",
      b: ipOf(b.id) ?? b.lastExitIp ?? "—",
      fixed: false,
      differs: Boolean(
        (ipOf(a.id) ?? a.lastExitIp) &&
          (ipOf(b.id) ?? b.lastExitIp) &&
          (ipOf(a.id) ?? a.lastExitIp) !== (ipOf(b.id) ?? b.lastExitIp),
      ),
    },
    {
      key: "term",
      label: tr("终端类型", "Terminal type"),
      a: a.terminal?.term ?? "—",
      b: b.terminal?.term ?? "—",
      fixed: false,
      differs: (a.terminal?.term ?? "") !== (b.terminal?.term ?? ""),
    },
    {
      key: "lang",
      label: tr("语言环境", "Locale"),
      a: a.terminal?.lang ?? "—",
      b: b.terminal?.lang ?? "—",
      fixed: false,
      differs: (a.terminal?.lang ?? "") !== (b.terminal?.lang ?? ""),
    },
    {
      key: "tz",
      label: tr("时区", "Time zone"),
      a: a.terminal?.tz ?? "—",
      b: b.terminal?.tz ?? "—",
      fixed: false,
      differs: (a.terminal?.tz ?? "") !== (b.terminal?.tz ?? ""),
    },
    {
      key: "repo",
      label: tr("仓库哈希", "Repo hash"),
      a: reposA.length ? tr(`${reposA.length} 个仓库`, `${reposA.length} repos`) : "—",
      b: reposB.length ? tr(`${reposB.length} 个仓库`, `${reposB.length} repos`) : "—",
      fixed: false,
      unknown: !repoKnown,
      differs: repoKnown ? sharedRepos === 0 : false,
    },
  ];

  const movable = axes.filter((x) => !x.fixed);
  const differed = movable.filter((x) => x.differs).length;
  return {
    axes,
    movableTotal: movable.length,
    movableDiffered: differed,
    isolationScore: movable.length ? Math.round((differed / movable.length) * 100) : 0,
  };
}

/** 一键把 B 的可移动项改成和 A 不同（避免用户手动配） */
export function suggestDistinctTerminal(a: Account, used: TerminalProfile[]): TerminalProfile {
  const pick = <T extends string>(opts: readonly T[], current: T, taken: T[]): T => {
    const free = opts.filter((o) => o !== current && !taken.includes(o));
    return free[0] ?? opts.find((o) => o !== current) ?? current;
  };
  const base = a.terminal ?? DEFAULT_TERMINAL;
  return {
    term: pick(TERM_OPTIONS, base.term, used.map((u) => u.term as (typeof TERM_OPTIONS)[number])),
    lang: pick(LANG_OPTIONS, base.lang, used.map((u) => u.lang as (typeof LANG_OPTIONS)[number])),
    tz: pick(TZ_OPTIONS, base.tz, used.map((u) => u.tz as (typeof TZ_OPTIONS)[number])),
  };
}
