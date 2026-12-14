/** 主进程 ↔ 渲染层的类型契约。实现见 electron/preload.cjs。 */

import type { Account, AuthState, GitInfo, RecentProject } from "./model";

export interface AppInfo {
  platform: string;
  home: string;
  username: string;
  version: string;
  versions?: { electron: string; chrome: string; node: string };
  arch?: string;
  /** Darwin 内核版本，如 24.6.0 */
  osVersion?: string;
  userData?: string;
  ptyAvailable: boolean;
  darkMode: boolean;
  forcedTheme: "light" | "dark" | null;
}

export interface SpawnOpts {
  id: string;
  account: string;
  cwd: string;
  cols: number;
  rows: number;
  expectedRoute?: ApprovedSessionRoute;
  command?: string;
  /** 不经 claude，直接跑一条 shell 命令，跑完落到普通 shell */
  rawCommand?: string;
  cloneUrl?: string;
  /** 启动 claude 时的权限模式；主进程只认白名单 */
  permission?: string;
  /** 第一句话，作为 claude 的启动参数（主进程负责转义） */
  prompt?: string;
  /**
   * 固定会话 id（UUID）。
   *
   * 传了就用 `claude --session-id <uuid>` 起，于是这个窗口能确切知道自己是哪个
   * jsonl —— 上下文读数不再靠「目录里最新那一个」去猜。
   */
  sessionId?: string;
  /** 恢复一个已有的会话（`claude --resume <id>`），不是在同一目录新开一个 */
  resumeSessionId?: string;
  resumeIfPresent?: boolean;
}

export type ApprovedSessionRoute = Pick<Account, "configDir" | "exitId" | "enforceProxy" | "proxy">;

export interface SessionRoute {
  managedCli: boolean;
  managedExit: boolean;
  proxy: { protocol: string; host: string; port: number } | null;
  changed: boolean;
}

export interface AccountStatus {
  exists: boolean;
  auth: AuthState;
  configDir: string;
  email: string | null;
  accountUuid: string | null;
  orgUuid: string | null;
  tier: string | null;
  identity: { userID: string | null; machineID: string | null };
  profile?: {
    platform: string;
    arch: string;
    osRelease: string;
    shell: string;
    terminal: string;
    capturedAt: number;
  };
}

export interface LoginHandle {
  ok: boolean;
  error?: string;
  termId?: string;
}

export interface ExitCheck {
  ok: boolean;
  ip: string | null;
  reason?: string;
  source?: string;
  at?: number;
}

export interface RotateResult {
  ok: boolean;
  reason?: string;
  userID?: string;
  machineID?: string;
}

/**
 * 受信设备密钥的状态。
 *
 * 密钥按 claude.ai 账号签发，存在登录钥匙串（服务名 `Claude Code-device-keys`，
 * 整机一份 JSON 文档、按账号存放），文件兜底是 ~/.claude/.device-keys.json ——
 * 都不随 CLAUDE_CONFIG_DIR 走。
 */
export interface DeviceKeyState {
  ok?: boolean;
  /** 登录账号的 UUID；没登录就是 null */
  uuid: string | null;
  /** ~/.claude/.device-keys.json 里有这个账号的键 */
  file: boolean;
  /** 登录钥匙串里有设备密钥记录（体检传入账号列表时才是本账号；面板单独查询时是「本机有」） */
  keychain: boolean;
}

/**
 * Claude Desktop 的本地体检结果。
 *
 * 桌面端不归任何环境管：Cookies、IndexedDB、Safe Storage 都是整机一份，
 * 所以它在服务端就是同一台机器上的另一个身份。这里只报告看到了什么。
 */
export interface DesktopProbe {
  installed: boolean;
  appPath?: string | null;
  running: boolean;
  hasSafeStorage: boolean;
  supportDir?: string;
  exists: boolean;
  sizeBytes?: number;
  lastActiveAt?: number;
  /** none / maybe / stale / likely / running-no-key / running */
  signedIn: "none" | "maybe" | "stale" | "likely" | "running-no-key" | "running";
  checkedAt?: number;
  error?: string;
}

/** 一个进程当前的一条 UDP 外连 */
export interface UdpFlow {
  command: string;
  pid: number;
  local: string;
  remote: string;
  /** 命中 STUN 端口：有人在问「我的公网 IP 是多少」 */
  stun: boolean;
  external: boolean;
}

/** 某个应用（本应用 / Claude Desktop）的 UDP 泄漏面 */
export interface LeakTarget {
  key: string;
  label: string;
  running: boolean;
  pids: number[];
  flows: UdpFlow[];
  stun: UdpFlow[];
}

/**
 * UDP / STUN 泄漏体检。
 *
 * STUN 走 UDP，代理管不到它 —— Chromium 系的客户端会用它问出真实公网 IP，
 * 那个 IP 是整机出口，不管每个环境配了什么代理都一样。
 */
export interface LeakReport {
  targets: LeakTarget[];
  stunDetected: boolean;
  udpDetected: boolean;
  checkedAt?: number;
  error?: string;
}

/**
 * 自动更新状态。
 *
 * enabled=false 表示这个包没配发布源（开发态 / 内测包），界面不显示入口。
 */
export interface UpdateState {
  state: "idle" | "checking" | "available" | "latest" | "downloading" | "ready" | "error";
  current: string;
  latest: string | null;
  percent: number;
  /** 已下字节 / 总字节 —— 下载时显示 45% · 56 MB / 125 MB */
  transferred?: number;
  total?: number;
  error: string | null;
  enabled: boolean;
}

/**
 * 风控陷阱清单的一条。
 *
 * status 决定界面怎么画，不能混：
 *   risk      我们能改，给按钮
 *   unfixable 不在我们管辖内，只解释原因
 *   ok        已经堵上了
 *   info      中性信息
 */
export interface RiskItem {
  key: string;
  group: string;
  level: "danger" | "warn" | "info" | "ok";
  status: "risk" | "ok" | "unfixable" | "info";
  title: string;
  why: string;
  detail?: string | null;
  /** 能点的动作；null = 只能看 */
  fix?: { kind: "open-network" | "open-clean" | "open-fingerprint" | "open-general" | "rotate-identity"; accountId?: string } | null;
}

export interface RiskReport {
  items: RiskItem[];
  danger: number;
  warn: number;
  unfixable: number;
  checkedAt?: number;
}

export interface TraceItem {
  key: string;
  label: string;
  path: string;
  critical: boolean;
  exists: boolean;
  size: number;
  count: number;
  /** 不在配置目录里、所有环境共用的一项（如 MCP 日志缓存、客户端日志） */
  machineWide?: boolean;
}

export interface ClearResult {
  ok: boolean;
  removed: string[];
  failed: { key: string; reason: string }[];
  reason?: string;
}

export interface KeychainEntry {
  service: string;
  account: string | null;
}

export interface ScannedDir {
  configDir: string;
  sessions: number;
  lastActive: number;
  sizeBytes: number;
  email: string | null;
  tier: string | null;
  hasIdentity: boolean;
}

/** 一个环境里的一次历史会话 */
export interface SessionSummary {
  id: string;
  /** 编码过的项目目录名 */
  project: string;
  /** 还原出来的工作目录 */
  cwd: string;
  /** 首条用户消息，当标题 */
  title: string;
  lastActive: number;
  sizeBytes: number;
}

/* ── 环境自检 ── */

export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckItem {
  key: string;
  label: string;
  status: CheckStatus;
  /** 一句话结论，例如「已安装 2.1.309」「没装」 */
  title: string;
  detail: string;
  /** 怎么修 */
  fix: string | null;
  /** 需要界面给什么按钮 */
  action: "install" | null;
}

export interface CheckupResult {
  /** 没有 fail 项才为 true */
  ok: boolean;
  items: CheckItem[];
  claudePath: string | null;
  blocking: string[];
}

/* ── 连通性归因 ── */

/**
 * 一次归因的结论。
 *
 * 四层各自独立判定，`blocker` 只指向最该先处理的那一层 ——
 * 其余层即使有问题也先放着，否则会同时改好几样，测不出是哪样起的作用。
 */
export interface DiagnoseLayer {
  id: "network" | "challenge" | "account" | "quota";
  label: string;
  status: "ok" | "warn" | "fail" | "unknown";
  /** 实测到的原样数据 */
  detail: string;
  /** 这一层意味着什么、该做什么 */
  note: string;
}

export interface DiagnoseResult {
  ok: boolean;
  checkedAt: string;
  exitIp: { ip: string; asn: string; isp: string; city: string; hosting: boolean } | null;
  layers: DiagnoseLayer[];
  blocker: DiagnoseLayer["id"] | null;
  /** UA 对照实验：同一请求换 UA 结果是否不同 */
  uaVerdict: {
    tested: boolean;
    uaDecidesResult: boolean;
    browser: number | null;
    cli: number | null;
    summary: string;
  };
  headline: string;
  /** 没有测到的东西，避免把推断当结论 */
  unverified: string[];
}

/* ── 账号体检与清理 ── */

export interface CleanupAccount {
  id: string;
  kind: "default" | "claude-dir" | "codex-profile";
  name: string;
  path: string;
  keychainService: string;
  hasKeychain: boolean;
  hasCredentials: boolean;
  email: string | null;
  tier: string | null;
  sizeBytes: number;
  lastActive: number;
  sessions: number;
  /**
   * ok 正常 · signed-out 掉了登录但目录里有东西（重登可救回）
   * · empty 真正的空壳（没凭据、没对话记录）
   */
  state: "ok" | "signed-out" | "empty";
  /**
   * 默认 profile 的配置文件在目录外面（家目录的 `~/.claude.json`）。
   * 只报目录大小会让用户以为"就这么多"，实际还有一份带账号记录的配置。
   */
  configPath?: string;
  configSize?: number;
}

export interface CleanupSurvey {
  ok: boolean;
  checkedAt: string;
  accounts: CleanupAccount[];
  orphans: { service: string; reason: string }[];
  suggested: { accountIds: string[]; services: string[]; reason: string };
}

export interface CleanupResult {
  ok: boolean;
  moved: { id: string; dest: string }[];
  keychainDeleted: string[];
  unregistered: string[];
  failed: { id?: string; service?: string; reason: string }[];
  trashRoot: string;
}

/* ── 代理探测 ── */

/** ip-api.com 查到的出口 IP 归属 */
export interface IpInfo {
  ip: string;
  country: string;
  countryCode: string;
  region: string;
  city: string;
  isp: string;
  org: string;
  as: string;
  /** 移动网络 */
  mobile: boolean;
  /** 被标记为代理 / VPN / Tor 出口 */
  proxy: boolean;
  /** 机房 / 云服务器 IP */
  hosting: boolean;
  /** IP 所在时区，如 America/Los_Angeles */
  timezone?: string;
}

/** 登录用的浏览器选项 */
export interface BrowserOption {
  id: string;
  label: string;
  /** 用户资料登着的谷歌账号，或一句说明 */
  sub: string;
  group: "default" | "browser" | "private" | "copy";
  private?: boolean;
}

/** 网络测试：一个目标的分阶段计时（毫秒，均为多次的平均） */
export interface NetTarget {
  id: string;
  host: string;
  url: string;
  role: string;
  rounds: number;
  okCount: number;
  /** 失败率 % */
  loss: number;
  dns: number;
  tcp: number;
  tls: number;
  ttfb: number;
  total: number;
  min: number;
  max: number;
  jitter: number;
  code: number;
  remoteIp: string;
  tlsOk: boolean | null;
  http: string;
  error: string | null;
}

export interface NetTest {
  ok: boolean;
  at: number;
  tookMs: number;
  route: { label: string; proxy: string | null };
  rounds: number;
  targets: NetTarget[];
  dns: { host: string; sys: string[]; doh: string[] | null; dohVia: string | null; fake: boolean; bogus: boolean; mismatch: boolean }[];
  local: {
    systemProxy: { kind: string; addr: string }[] | null;
    tunLikely: boolean;
    fakeIp: boolean;
  };
  exits: { ipv4: string | null; ipv6: string | null };
}

/** 出口体检：站在 Claude 的角度看一个环境的出口 */
export interface NetReport {
  ok: boolean;
  reason?: string;
  /** 端口还没开始监听（托管实例正在起）—— 不是故障，不要报成「不通」 */
  starting?: boolean;
  /** 用户取消了这次检测。不是错误，也不代表线路有问题 */
  blocked?: boolean;
  ip?: string;
  at?: number;
  info?: IpInfo | null;
  /** proxycheck.io：risk 0–100，越低越干净 */
  risk?: { risk: number; type: string; proxy: boolean; provider: string } | null;
  /** 我们估的信任分 0–100 */
  score?: number;
  flags?: string[];
  kind?: string;
  claude?: {
    loc: string;
    colo: string;
    supported: boolean | null;
    web: { ok: boolean; ms: number };
    api: { ok: boolean; ms: number };
    status: { ok: boolean; text: string } | null;
  };
  consistency?: { tz: string; ipTz: string; tzOk: boolean; lang: string; langOk: boolean };
}

export interface ProxyCandidate {
  host: string;
  port: number;
  protocol: "http" | "socks5";
  label: string;
  /** system = 系统代理，scan = 端口扫描，current = 已配置的 */
  from: "system" | "scan" | "current";
  ok: boolean;
  /** 实测出口 IP */
  ip: string | null;
  reason: string | null;
}

export interface ProxyDiscovery {
  list: ProxyCandidate[];
  directIp: string | null;
}

/** 代理软件里的一个节点。**不含凭据** —— 主进程只取 name/type/server。 */
export interface ProxyNode {
  name: string;
  /** hysteria2 / vless / ss / vmess … */
  type: string;
  /** 服务器地址（域名或 IP），用于区分同名节点 */
  server: string;
  /** 按名字推断的类别，判不出来就是 other */
  kind: "residential" | "datacenter" | "chained" | "other";
}

/** 已存在的独立入口（mihomo 的 listeners），一个入口就是一个出口 */
export interface ProxyListener {
  name: string;
  port: number;
  proxy?: string;
  type?: string;
}

export interface ProxyNodeInfo {
  /** Sparkle / Clash Verge … */
  app: string;
  appId: string;
  /** 生效配置的绝对路径 */
  configPath: string;
  profileName: string;
  nodes: ProxyNode[];
  listeners: ProxyListener[];
  /** 当前开了哪几个入口；mixed 是主力端口 */
  ports: { mixed: number; http: number; socks: number };
}

export interface ProxyNodesResult {
  info: ProxyNodeInfo | null;
  summary: string;
  error?: string;
}

/** mihomo 内核的状态。没装过就 ready:false，界面显示「下载内核」 */
export interface KernelStatus {
  ready: boolean;
  path: string;
  version: string | null;
  /** 本机该下的资源名，例如 mihomo-darwin-arm64-v1.19.33.gz */
  asset: string;
  url?: string;
  error?: string;
}

/** 订阅元数据。**地址算敏感信息**，只在主进程留存，这里只给标签和统计 */
export interface SubscriptionMeta {
  id: string;
  label: string;
  /** 订阅地址的主机名。完整地址带 token，不出主进程 */
  host?: string;
  /** sub = 从订阅地址拉的；file = 导入的本地 YAML（不能刷新，要重新导入） */
  source?: "sub" | "file";
  addedAt: number;
  updatedAt: number;
  count: number;
}

/** 订阅 + 它解析出来的节点（节点不含凭据） */
export interface Subscription extends SubscriptionMeta {
  nodes: ProxyNode[];
}

/** 一个跑起来的托管实例 */
export interface ManagedExit {
  exitId: string;
  port: number;
  pid: number;
  node: string;
  subId: string;
}

export interface ManagedExitResult {
  ok: boolean;
  exitId?: string;
  port?: number;
  pid?: number;
  host?: string;
  node?: string;
  reason?: string;
}

/** 一条经过代理的连接。字段都是 mihomo 内核自己记的账，不是猜的 */
export interface ExitConnection {
  id: string;
  /** 目标域名；拿不到域名时是 IP */
  host: string;
  type: string;
  network: string;
  destIp: string;
  destPort: string;
  source: string;
  /** 走的节点链，例如 ["HY2-VPS-443-稳健"] */
  chains: string[];
  rule: string;
  rulePayload: string;
  up: number;
  down: number;
  start: string;
}

export interface ExitConnections {
  ok: boolean;
  reason?: string;
  list: ExitConnection[];
  /** 实例启动以来的累计字节 */
  up: number;
  down: number;
  count?: number;
}

/** 一个出口的核验结果 */
export interface ExitVerifySide {
  ip: string;
  country: string;
  city: string;
  isp: string;
}

/**
 * 出口核验结论。
 *
 * consistent 是核心：
 *   true  —— 两个服务都对上，可以信
 *   false —— 对不上，线路可能在切换，或者某个来源是旧的
 *   null  —— 只拿到一个来源（或都没拿到），无法交叉验证
 *
 * 后两种都不该显示成“配好了”，界面必须如实呈现。
 */
export interface ExitVerify {
  ok: boolean;
  consistent: boolean | null;
  reason: string | null;
  primary: ExitVerifySide | null;
  secondary: ExitVerifySide | null;
}

/**
 * TUN 模式检测结果。
 *
 * active 为 true 时，给每个环境注入的 HTTPS_PROXY 会被整机透明代理绕过，
 * 界面上不能再显示“这个环境走 7901”这种假象。
 */
export interface TunProbe {
  active: boolean;
  /** utun0 之类 */
  iface?: string | null;
  /** fake-ip 地址，如 198.18.0.1 */
  ip?: string | null;
  /** 去公网实际走哪个接口 */
  publicRoute?: string | null;
  /** 挂在 utun 上的分片路由条数 */
  shards?: number;
  /** 有 utun 但流量没走它 —— 可能只是 VPN */
  partial?: boolean;
  reason?: string | null;
  error?: string;
}

/**
 * 一条风险操作记录。
 *
 * 只记"用户明知风险还是做了"的选择，不记日常操作 ——
 * 记太细就没人看，记关键的才在真出事时能对上号。
 */
export interface RiskLogEntry {
  at?: string;
  /** 动作：force-enter / same-exit 等 */
  kind: string;
  accountId: string;
  accountLabel: string;
  /** 当时期望的出口 */
  expected?: string | null;
  /** 当时实际量到的出口 */
  actual?: string | null;
  /** 人话说明，直接展示 */
  note?: string;
}

export interface ActivityRow {
  id: string;
  route?: SessionRoute;
  sessionSeconds: number;
  lastHour: number;
  idleSeconds: number;
  /** 相邻请求间隔的真中位数（秒）；少于两次请求为 null */
  medianGap: number | null;
  /** 最后一次有终端输出 / 请求的毫秒时间戳（侧栏排序用） */
  lastActivityAt: number;
  buckets: number[];
}

export interface SessionUsage {
  input: number;
  output: number;
  at: string | null;
  model: string | null;
}

/* ── 用量统计 ── */

/** 一天的用量。token 是四项之和：未缓存输入 + 输出 + 读缓存 + 写缓存 */
export interface UsageDay {
  day: string;
  tokens: number;
  usd: number;
  messages: number;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  sessions: number;
  /** 思考阶段的速度（输出 token / 思考耗时）；没有样本时为 null，不编数字 */
  tps: number | null;
}

export interface UsageTotals {
  tokens: number;
  usd: number;
  messages: number;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageStatsResult {
  ok: boolean;
  reason?: string;
  days?: UsageDay[];
  totals?: UsageTotals;
  /** 缓存命中率（%）：读缓存 /（读 + 写 + 未缓存输入） */
  cacheHitRate?: number | null;
  models?: { model: string; tokens: number; usd: number; messages: number }[];
  /** 统计窗口内有记录的独立会话数 */
  sessions?: number;
  span?: number;
  generatedAt?: number;
}

export interface ClaudeBuddyBridge {
  info(): Promise<AppInfo>;
  loadState(): Promise<unknown>;
  saveState(state: unknown): Promise<boolean>;

  spawnTerm(opts: SpawnOpts): Promise<{ ok: boolean; error?: string; code?: string; pid?: number; cloned?: boolean }>;
  stopTerm(id: string): Promise<boolean>;
  writeTerm(id: string, data: string): void;
  resizeTerm(id: string, cols: number, rows: number): void;
  killTerm(id: string): void;
  /** 接回一个还在跑的终端：返回它是否活着，以及切走期间缓冲的输出 */
  /** cols/rows 一并传：重建视图时先让 PTY 按当前宽度重排，再拿回放缓冲 */
  attachTerm(id: string, cols?: number, rows?: number): Promise<{ alive: boolean; buffer: string }>;
  /** 现在活着的终端 id —— 侧栏圆点用它判“在跑 / 不在线” */
  liveTerms(): Promise<string[]>;

  /* ── 自动更新 ── */
  updateState(): Promise<UpdateState>;
  updateCheck(): Promise<{ ok: boolean; reason?: string }>;
  updateDownload(): Promise<{ ok: boolean; reason?: string }>;
  updateInstall(): Promise<boolean>;
  onUpdateState(cb: (s: UpdateState) => void): () => void;
  onTermData(cb: (p: { id: string; data: string }) => void): () => void;
  onTermExit(cb: (p: { id: string; exitCode: number }) => void): () => void;

  activity(): Promise<ActivityRow[]>;

  accountStatus(id: string): Promise<AccountStatus>;

  /* 环境自检 */
  checkupRun(): Promise<CheckupResult>;
  checkupInstall(): Promise<{ ok: boolean; code: number; error?: string }>;
  checkupRecheck(): Promise<CheckupResult>;
  onCheckupLog(cb: (text: string) => void): () => void;

  /** 连通性归因：403 是哪一层挡的 */
  diagnoseRun(): Promise<DiagnoseResult>;

  /** 账号体检：列出所有账号并标出可清理项 */
  cleanupSurvey(): Promise<CleanupSurvey>;
  /** 执行清理：移到回收站 + 删 Keychain 条目 */
  cleanupPurge(payload: {
    accountIds?: string[];
    services?: string[];
    allowMainKeychain?: boolean;
    /** 默认 profile（~/.claude）也能清，但必须显式打开 */
    allowDefault?: boolean;
  }): Promise<CleanupResult>;

  /* 代理探测 */
  proxyDiscover(id?: string): Promise<ProxyDiscovery>;
  /** 列出代理软件里的节点（只读，不含凭据） */
  proxyNodes(): Promise<ProxyNodesResult>;
  /** 当前是否 TUN 模式 —— 为 true 时进程级代理变量不生效 */
  tunProbe(): Promise<TunProbe>;
  /** 端口在不在监听 —— 新建出口前必须问，否则会建出连不上的出口 */
  portOpen(p: { host: string; port: number }): Promise<{ open: boolean }>;
  /**
   * 出口核验：两个独立服务交叉验证，不一致就是不一致。
   *
   * `proxy` 是这条出口自己的地址（`http://host:port` / `socks5://host:port`）。
   * 必须传 —— 不传的话核验的 curl 走的是本机网络，查回来的是本机出口的
   * 归属，跟这个出口没关系。直连时传 null。
   */
  exitVerify(key: string, proxy?: string | null): Promise<ExitVerify>;
  /**
   * 测「直连」这条路此刻的出口 IP。
   *
   * 直连没有 host/port，所以不能复用 proxyTest。而且它必须能随时重测：
   * 本机 TUN 一开一关、换 WiFi、切热点，出口就变了 —— 只靠存档里
   * 那个缓存值，界面会一直显示几天前的 IP。
   */
  exitTestDirect(): Promise<{ ok: boolean; ip: string | null; reason: string | null }>;
  /** 追加一条风险操作记录（用户明确选择“仍然进入”之类） */
  auditAppend(entry: RiskLogEntry): Promise<{ ok: boolean; reason?: string }>;
  /** 读最近的风险记录，新的在前 */
  auditList(limit?: number): Promise<RiskLogEntry[]>;
  proxyTest(proxy: {
      host: string;
      port: number;
      protocol: "http" | "socks5";
    }): Promise<{ ok: boolean; ip: string | null; reason: string | null }>;

    /* 托管出口：我们自己拉起的 mihomo 实例，一个环境一个出口 */
    /** 内核是否就绪；未就绪时给下载地址与目标文件名 */
    kernelStatus(): Promise<KernelStatus>;
    /** 下载并安装内核（几十 MB，首次较慢） */
    kernelInstall(): Promise<{ ok: boolean; path?: string; version?: string; reason?: string }>;
    onKernelLog(cb: (p: { pct: number }) => void): () => void;
    subList(): Promise<{ list: Subscription[]; reason?: string }>;
    subAdd(p: { url: string; label?: string }): Promise<{ ok: boolean; sub?: SubscriptionMeta; nodes?: ProxyNode[]; reason?: string }>;
    /** 导入本地 Clash / mihomo 的 YAML 文件（开系统文件框） */
    subImportYaml(): Promise<{ ok: boolean; canceled?: boolean; sub?: SubscriptionMeta; nodes?: ProxyNode[]; reason?: string }>;
    subRefresh(p: { id: string }): Promise<{ ok: boolean; sub?: SubscriptionMeta; nodes?: ProxyNode[]; reason?: string }>;
    subRemove(p: { id: string }): Promise<{ ok: boolean; reason?: string }>;
    /** 起一个托管出口：一个独立 mihomo 实例 + 独立端口，只绑这个节点 */
    exitStart(p: { exitId: string; subId: string; node: string }): Promise<ManagedExitResult>;
    exitStop(p: { exitId: string }): Promise<{ ok: boolean; reason?: string }>;
    /** 正在跑的托管实例 */
    exitInstances(): Promise<ManagedExit[]>;
    /** 这个出口的实时连接 + 累计流量（来自实例自己的 mihomo API） */
    exitConnections(p: { exitId: string }): Promise<ExitConnections>;
    exitClearConnections(p: { exitId: string }): Promise<{ ok: boolean; reason?: string }>;
    onExitLog(cb: (p: { exitId: string; text: string }) => void): () => void;
  /** browser：登录用哪个浏览器（browsersList 里的 id），不给就用系统默认 */
  accountLogin(id: string, browser?: string): Promise<LoginHandle>;
  /** 本机能用来登录的浏览器、用户资料、隐私窗口 */
  browsersList(): Promise<BrowserOption[]>;
  /** 界面语言同步给主进程 */
  setLang(lang: "zh" | "en"): Promise<boolean>;
  /** CLI 交出授权链接时触发（已经按选择打开 / 复制） */
  onLoginUrl(cb: (p: { id: string; url: string; browser: string }) => void): () => void;
  accountCloseLogin(id: string, termId?: string): Promise<boolean>;
  accountLogout(id: string): Promise<{ ok: boolean; output: string }>;
  accountCheckExit(id: string): Promise<ExitCheck>;
  accountRotateIdentity(id: string): Promise<RotateResult>;
    /** 本环境登录账号的受信设备密钥（钥匙串 / 文件兜底）在不在。只读，不弹授权框 */
    accountDeviceKey(id: string): Promise<DeviceKeyState>;
    /** 清掉这个账号的设备密钥（文件 + 钥匙串）。登录态不动 */
    accountForgetDeviceKey(id: string): Promise<{ ok: boolean; reason?: string; file?: boolean; keychain?: boolean }>;
    accountTraces(id: string): Promise<TraceItem[]>;
  /** 这个环境碰过的仓库指纹（git remote 的 sha256 前 16 位） */
  accountRepos(id: string): Promise<string[]>;
  /** Claude Desktop 的本地体检：不联网、不解密，只读文件与进程 */
  desktopProbe(force?: boolean): Promise<DesktopProbe>;
  /** UDP / STUN 泄漏体检：只跑 lsof / ps 看 socket，不发包 */
  leakProbe(force?: boolean): Promise<LeakReport>;
  /** 风控陷阱清单：一次把设备码、出口、Desktop、痕迹全量一遍 */
  riskAudit(): Promise<RiskReport>;
  accountClearTraces(
    id: string,
    keys: string[],
    includeCredentials?: boolean,
  ): Promise<ClearResult>;
  accountKeychain(): Promise<KeychainEntry[]>;
  accountScan(): Promise<ScannedDir[]>;
  /** 移除环境记录；purge 为 true 时连磁盘目录一起删（主进程会二次校验路径） */
  accountSessions(id: string): Promise<SessionSummary[]>;
  accountRemove(
    id: string,
    purge?: boolean,
  ): Promise<{ ok: boolean; purged?: boolean; configDir?: string; reason?: string }>;
  onLoginExit(cb: (p: { id: string; termId: string; exitCode: number | null }) => void): () => void;
  /** 会话里看到 Claude 说「账号在暂时风控」时，主进程把这个环境标出来 */
  onAccountFlag(cb: (p: { accountId: string }) => void): () => void;

  /** 抓到一次没走环境出口的直连（已经发生，不是预测） */
  onSessionLeak(
    cb: (p: { at: number; accountId: string; label?: string; sessionId: string; remote: string; state: string; pid: number }) => void,
  ): () => void;

  pickFolder(): Promise<string | null>;
  /** 在系统浏览器里打开链接（登录授权用） */
  openExternal(url: string): Promise<boolean>;
  /** 在访达里打开目录（只限家目录下） */
  reveal(path: string): Promise<boolean>;
  /** 出口 IP 的归属与类型；查不到返回 null */
  ipInfo(ip: string): Promise<IpInfo | null>;
  /** 出口体检（走这个环境的代理） */
  netReport(id: string): Promise<NetReport>;
  /** 网络测试；id 为 null = 本机直连 */
  netTest(id: string | null, rounds?: number): Promise<NetTest>;
  gitInfo(cwd: string): Promise<GitInfo>;
  recentProjects(id?: string): Promise<RecentProject[]>;
  /**
   * 上下文用量。
   *
   * 传了 sessionId 就只读那一个会话文件；没传才是「这个目录最近的一份」
   * （老窗口没有 id，只能这样退让）。
   */
  sessionUsage(opts: { configDir: string; cwd: string; sessionId?: string }): Promise<SessionUsage | null>;

  /**
   * 按环境统计用量（本地 jsonl，不联网）。
   *
   * 只传 accountId —— 目录由主进程解析，渲染层拿不到路径。
   */
  usageStats(opts: { accountId: string; days?: number }): Promise<UsageStatsResult>;
  /** 删会话记录之后调一次，避免统计读到已经删掉的文件 */
  usageDropCache(): Promise<{ ok: boolean }>;

  /**
   * 批量读会话当前上下文占用（侧栏用）。
   *
   * 只读文件尾部 256KB，几毫秒级 —— 可以每几秒调一次。
   * 读不到就是 null，不要用 0 顶上（0 会被画成“空的”，那是假信息）。
   */
  usageContexts(opts: {
    items: { windowId: string; sessionId: string; accountId: string }[];
  }): Promise<Record<string, { input: number; model: string | null } | null>>;

  /**
   * 把一块界面区域导成 PNG。
   *
   * rect 是渲染层量出来的 CSS 像素矩形，主进程负责按缩放比换算。
   */
  exportRegion(opts: {
    rect: { x: number; y: number; width: number; height: number };
    name?: string;
  }): Promise<{ ok: boolean; path?: string; reason?: string }>;
  /** 在访达里亮出文件 */
  revealFile(path: string): Promise<{ ok: boolean }>;

  onSystemTheme(cb: (dark: boolean) => void): () => void;
}

declare global {
  interface Window {
    claudeBuddy: ClaudeBuddyBridge;
  }
}

/** 供组件取账号快照用的辅助类型 */
export type AccountSnapshot = Account;
