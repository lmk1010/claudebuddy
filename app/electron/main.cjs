/**
 * Electron 主进程 —— 唯一持有 PTY 的地方。
 *
 * 三条边界，一条不多：
 *
 *   1. **PTY 只在主进程**。渲染层拿不到 node-pty，也拿不到 fs。
 *      它只能通过 IPC 发"在这些参数下开个终端"和"把这段字打到那个终端"。
 *
 *   2. **环境由主进程组装**。渲染层说"用「主力」这个账号"，主进程把它翻译成
 *      一组环境变量（CLAUDE_CONFIG_DIR 等）。渲染层永远拿不到完整 env，
 *      也改不了它。
 *
 *   3. **账号隔离 = 一份独立的 CLAUDE_CONFIG_DIR**。这是普通版（macOS）
 *      能做到的最实在的隔离：token、对话记录、file-history、遥测
 *      全部落在各自目录里，互不串。超强版（Linux）在这之上再加
 *      landlock / netns，但那换的是另一个 launcher，不动这里。
 */
const {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  shell,
  dialog,
  Menu,
  screen,
  clipboard,
  Notification,
} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { L } = require("./i18n.cjs");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { connectionArgs, proxyHost, proxyUrl } = require("./network.cjs");
const { isIP } = require("node:net");
const browsersModule = require("./browsers.cjs");

const DEV_URL = process.env.CLAUDE_BUDDY_DEV_URL || "";
const isDev = DEV_URL.length > 0;

/**
 * 网络层硬化 —— 应用自己不能成为风控信号的来源。
 *
 * STUN 走 UDP，HTTPS_PROXY 根本管不到它。Chromium 默认让 WebRTC
 * 用非代理的 UDP 去 stun.l.google.com 问一句"我的公网 IP 是多少"，
 * 而那个 IP 是整机真实出口 —— 不管给每个环境配了什么代理，它都一样。
 * 两个环境各走各的代理，却因为同一个 STUN 结果露出同一个真实 IP。
 *
 * 但 Chromium 那几个现成开关在 Electron 里拦不住（见 createWindow 里的实测记录），
 * 所以这里只关 QUIC（它也是 UDP，同样绕过 HTTP 代理），
 * 真正管用的是把 WebRTC 的构造器从页面上去掉。
 *
 * 必须在 app ready 之前设，之后改无效。
 */
app.commandLine.appendSwitch("disable-quic");

/** 应用图标：开发和打包两种路径都要能找到 */
function iconPath() {
  const candidates = [
    path.join(__dirname, "..", "assets", "icon.icns"),
    path.join(app.getAppPath(), "assets", "icon.icns"),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Dock 图标用 PNG —— nativeImage 对 icns 的解析在部分版本上会失败 */
function dockIconPath() {
  return [path.join(__dirname, "..", "assets", "icon.png")].find((p) => fs.existsSync(p));
}

/** 活的 PTY：id → IPty */
const terms = new Map();
const startingTerms = new Map();
const completedClones = new Map();
/** 每个终端的活动记录，用于节奏看护 */
const activity = new Map();

/**
 * 运行期抓到的直连记录。
 *
 * 只存在内存里：重启即清。风控上「只要一次就够」，所以一条都不能悄悄丢掉 ——
 * 体检页会把最近这些摆出来，告警条也同时弹。
 */
const sessionLeaks = [];
const MAX_SESSION_LEAKS = 50;
/** 正在跑登录流程的终端，按 termId 索引。 */
const loginTerms = new Map();

let pty = null;
try {
  // 延迟 require：打包环境下原生模块加载失败不该让整个应用起不来
  pty = require("@lydell/node-pty");
} catch (err) {
  console.error("[claude-buddy] node-pty 加载失败，终端将不可用：", err?.message);
}

let mainWindow = null;

// ─────────────────────────────────────────── 状态持久化

function statePath() {
  // 开发期逐屏自检可以用临时状态文件，不污染真实偏好
  const override = process.env.CLAUDE_BUDDY_STATE;
  if (override) return override;
  return path.join(app.getPath("userData"), "state.json");
}

function loadState() {
  let s = null;
  try {
    s = JSON.parse(fs.readFileSync(statePath(), "utf8"));
  } catch {
    return null;
  }
  // 代理密码不在配置文件里，从 Keychain 补回去；补不到就用不了带认证的代理
  for (const a of s?.accounts ?? []) {
    const px = a?.proxy;
    if (px && px.protocol !== "none" && px.host && !px.password) {
      const pw = acct.readProxySecret(a.id);
      if (pw) px.password = pw;
    }
  }
  return s;
}

/** 上次写进 Keychain 的代理密码 —— 只在真变了才写，不然每次保存都捅一次 Keychain */
const stashedSecrets = new Map();

/**
 * 落盘前把代理密码抽出来存进 Keychain。
 *
 * 写入失败就保留明文 —— 宁可在配置文件里留一份，也不能让用户的代理直接不能用。
 */
function withoutProxySecrets(state) {
  if (!state || !Array.isArray(state.accounts)) return state;
  const out = JSON.parse(JSON.stringify(state));
  for (const a of out.accounts) {
    const px = a?.proxy;
    if (!px || !px.password) {
      if (a?.id) stashedSecrets.delete(a.id);
      continue;
    }
    if (stashedSecrets.get(a.id) !== px.password) {
      if (!acct.writeProxySecret(a.id, px.password)) continue;
      stashedSecrets.set(a.id, px.password);
    }
    delete px.password;
  }
  return out;
}

function saveState(state) {
  try {
    const p = statePath();
    fs.writeFileSync(p, JSON.stringify(withoutProxySecrets(state), null, 2));
    // 配置里有邮箱、身份、代理账号 —— 只给自己读
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      /* 文件系统不支持就算了 */
    }
  } catch (err) {
    console.error("[claude-buddy] 状态保存失败：", err?.message);
  }
}

// ─────────────────────────────────────────── 账号 → 环境
//
// 真正的实现在 account.cjs：目录白名单、环境变量组装、登录态探测、
// 身份轮换、出口 IP 检测都在那里。主进程这边只做转发和 PTY 组装，
// 因为隔离的规则必须只有一处 —— 两处迟早会不一致。

const acct = require("./account.cjs");
const usage = require("./usage.cjs");
const desktopModule = require("./desktop.cjs");
const leakModule = require("./leak.cjs");
const leakWatch = require("./leakwatch.cjs");
const riskModule = require("./risk.cjs");
const updater = require("./updater.cjs");

let managedExits = new Map();

function syncAccounts(state) {
  acct.setAccounts(state.accounts);
  const exits = Array.isArray(state.exits) ? state.exits : [];
  managedExits = new Map(exits.filter((exit) => exit?.managed).map((exit) => [exit.id, exit.managed]));
}

/**
 * 把账号引用解析成完整账号对象。
 * 渲染层只允许传 id；传别的一律拒绝 —— 否则"隔离"只是约定。
 */
function resolveAccount(input) {
  const id = typeof input === "string" ? input : input && input.id;
  if (!id) throw new Error(L("账号参数不合法", "Invalid account parameter"));
  const found = acct.findAccount(id);
  if (!found) throw new Error(L(`未知账号：${id}`, `Unknown account: ${id}`));
  return found;
}

// ─────────────────────────────────────────── PTY

/**
 * 拼启动命令。只认白名单里的权限模式 —— 渲染层传来的字符串绝不直接拼进 shell。
 * bypassPermissions 用官方的 --dangerously-skip-permissions，跟用户在终端里敲的一样。
 */
const PERMISSION_MODES = new Set(["acceptEdits", "auto", "manual", "dontAsk", "plan"]);
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function claudeArgs(permission, prompt, sessionId, resumeId) {
  const args = [];
  const isUuid = (v) =>
    typeof v === "string" && SESSION_ID.test(v);
  /**
   * 恢复历史会话：接着那个 session id 继续，而不是在同一个目录新开一个空会话。
   *
   * 以前这里没有这个分支，但界面上写着「在原目录接着开」 —— 点了其实是从头开始，
   * 上次的对话根本没接上。这是个说一套做一套的地方。
   *
   * 两者互斥：--resume 已经在指定会话了，再加 --session-id 纯属无意义
   * （CLI 语义上 --resume 本身就把 id 定死了）。
   */
  if (isUuid(resumeId)) args.push("--resume", resumeId);
  /**
   * 把会话 id 固定下来。
   *
   * 不指定的话 CLI 自己生成一个 UUID 并写进 jsonl 文件名，而这个窗口完全不知道
   * 自己是哪一个文件 —— 右栏只能退回“这个目录下最新的 jsonl”。同一个目录开两个
   * 会话时，两边读到的是同一份数据，看起来就像上下文串号了。
   *
   * 意图已经由上面 --resume 覆盖，这里只管「新会话」。
   *
   * --session-id 只接受 UUID，所以调用方给的值要在这里再校验一次，不能原样拼进命令行。
   */
  else if (isUuid(sessionId)) args.push("--session-id", sessionId);
  if (permission === "bypassPermissions") args.push("--dangerously-skip-permissions");
  else if (PERMISSION_MODES.has(permission)) args.push("--permission-mode", permission);
  if (typeof prompt === "string" && prompt.trim()) args.push("--", prompt.trim().slice(0, 8000));
  return args;
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function routeKey(account) {
  if (!account) return null;
  const managed = managedExits.get(account.exitId);
  return JSON.stringify([account.configDir, account.exitId, account.enforceProxy,
    acct.proxyOrNothing(account), account.proxy?.noProxy, managed?.subId, managed?.node]);
}

function hasSavedSession(account, sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return false;
  const projects = path.join(acct.configDirOf(account), "projects");
  try {
    return fs.readdirSync(projects, { withFileTypes: true }).some((dir) =>
      dir.isDirectory() && fs.statSync(path.join(projects, dir.name, `${sessionId}.jsonl`), { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function workingDirectory(cwd) {
  const dir = cwd || os.homedir();
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    const error = new Error(L("项目目录已移动或不存在。请选择正确的项目目录。", "The project folder has moved or is missing. Select the correct project folder."));
    error.code = "missingFolder";
    throw error;
  }
  return dir;
}

function spawnTerm(opts) {
  if (!pty) throw new Error(L("node-pty 不可用", "node-pty is unavailable"));

  const { id, account, cwd, cols, rows, command, rawCommand } = opts;

  /**
   * 已经有一个活着的同 id 终端：不要另起一个。
   *
   * 以前这里无条件 spawn，所以“切走再回来”等于把整个进程杀掉重开 ——
   * 正在跑的对话、上下文、工作目录全丢。现在回来是接回去，不是重来。
   */
  const existing = terms.get(id);
  if (existing) return { pid: existing.pid, reused: true };

  // 渲染层只允许传配置文件里的账号 id，不许自造 configDir ——
  // 否则"账号隔离"就变成一个可以绕过的约定。
  const resolved = resolveAccount(account);

  const proxy = acct.requireAccountRoute(resolved);
  const workingDir = workingDirectory(cwd);

  acct.ensureConfigDir(resolved);

  const env = acct.envForAccount(resolved, { managed: command === "claude" });
  env.CLAUDE_BUDDY_WINDOW = id;

  const userShell = process.env.SHELL || "/bin/zsh";
  let executable = userShell;
  let args = ["-l"];
  let launchArgs = null;
  if (command === "claude") {
    const resumeId = opts.resumeSessionId || (opts.resumeIfPresent && hasSavedSession(resolved, opts.sessionId) ? opts.sessionId : undefined);
    launchArgs = claudeArgs(opts.permission, opts.prompt, opts.sessionId, resumeId);
  }
  const bin = launchArgs ? acct.claudeBin() : null;
  const launchEnv = bin ? checkupModule.claudeExecutionEnv(env, bin) : env;
  if (launchArgs) {
    if (!bin) throw new Error(L("找不到 Claude Code，请先安装。", "Claude Code was not found. Install it first."));
    executable = bin;
    args = launchArgs;
  } else if (rawCommand || command) {
    const script = rawCommand || command;
    args = ["-l", "-i", "-c", `${script}; exec ${shellQuote(userShell)} -l`];
  }

  const p = pty.spawn(executable, args, {
    name: "xterm-256color",
    cols: cols || 120,
    rows: rows || 32,
    cwd: workingDir,
    env: launchEnv,
  });

  terms.set(id, p);

  /**
   * 这个会话的直连告警。
   *
   * 只在「配了代理的 claude 会话」上开：直连环境本来就是直连，盯了只会刷屏。
   * 放行列表里带上配置的代理地址（回环本来就被放行），这样局域网代理不会被误报。
   */
  let stopLeakWatch = null;
  if (command === "claude" && proxy) {
    stopLeakWatch = leakWatch.watch(p.pid, {
      allow: [{ host: proxyHost(resolved.proxy.host), port: Number(resolved.proxy.port) }],
      onLeak: (leak) => {
        const record = {
          at: Date.now(),
          accountId: resolved.id,
          label: resolved.label,
          sessionId: id,
          remote: leak.remote,
          state: leak.state,
          pid: leak.pid,
        };
        sessionLeaks.push(record);
        if (sessionLeaks.length > MAX_SESSION_LEAKS) sessionLeaks.shift();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("session:leak", record);
        }
      },
    });
  }

  activity.set(id, {
    accountId: resolved.id,
    launchRouteKey: routeKey(resolved),
    route: {
      managedCli: Boolean(launchArgs),
      proxy: proxy ? {
        protocol: resolved.proxy.protocol,
        host: proxyHost(resolved.proxy.host),
        port: Number(resolved.proxy.port),
      } : null,
      managedExit: Boolean(proxy && managedExits.has(resolved.exitId)),
    },
    /** 通知里用目录名当标识 —— 主进程没有窗口标题 */
    cwd: opts.cwd,
    startedAt: Date.now(),
    /** 完成通知的状态：有没有真输出过、上次通知是什么时候 */
    hadOutput: false,
    lastNotifiedAt: 0,
    requests: [],
    lastDataAt: Date.now(),
    // 每分钟一格的请求计数，用于右栏的 24 根分钟柱
    minutes: new Map(),
  });

  /**
   * 账号进入暂时风控：`claude auth status` 只看凭据在不在，看不出来；
   * 只有真正发请求时 Claude 才会说「Your account is on hold」。看到就把这个环境标出来，
   * 不然界面上一直写着「已登录」，用户以为能用。
   */
  let flagged = false;
  p.onData((data) => {
    if (terms.get(id) !== p) return;
    if (!flagged && /account is on hold|claude\.ai\/restricted|account has been (suspended|disabled)/i.test(String(data))) {
      flagged = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("account:flag", { accountId: resolved.id });
      }
    }
  });

  p.onData((data) => {
    if (terms.get(id) !== p) return;
    rememberOutput(id, data);
    const a = activity.get(id);
    if (a) {
      a.lastDataAt = Date.now();
      if (detectApiTick(data)) {
        const minute = Math.floor(Date.now() / 60000);
        a.requests.push(Date.now());
        a.minutes.set(minute, (a.minutes.get(minute) || 0) + 1);
      }
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("term:data", { id, data });
    }
  });

  p.onExit(({ exitCode }) => {
    if (terms.get(id) !== p) return;
    if (stopLeakWatch) {
      stopLeakWatch();
      stopLeakWatch = null;
    }
    terms.delete(id);
    activity.delete(id);
    /**
     * 缓冲也要清。
     *
     * 不清的话：进程退出后，这个窗口再开一次（同一个 id）会继续往旧缓冲里 append，
     * 于是回放出来的内容前半段是上次死掉的会话、后半段是新的，混在一起。
     */
    termBuffers.delete(id);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("term:exit", { id, exitCode });
    }
  });

  return { pid: p.pid };
}

/**
 * 每个终端的回放缓冲。
 *
 * 终端进程的生命周期绑在标签页上，不绑在 React 组件上：用户切到别的页面
 * （环境/网络/首页）时组件会卸载，但进程不能跟着死。为了切回来还能看到
 * 期间发生了什么，主进程把输出留一份；重新挂载时先补上再接着收。
 */
const termBuffers = new Map();
const TERM_BUFFER_MAX = 256 * 1024;

function rememberOutput(id, data) {
  const prev = termBuffers.get(id) ?? "";
  const next = prev + data;
  termBuffers.set(id, next.length > TERM_BUFFER_MAX ? next.slice(-TERM_BUFFER_MAX) : next);
}

function killTerm(id) {
  startingTerms.get(id)?.controller.abort();
  completedClones.delete(id);
  const p = terms.get(id);
  if (!p) return;
  try {
    p.kill();
  } catch {
    /* 已经死了 */
  }
  terms.delete(id);
  activity.delete(id);
  termBuffers.delete(id);
}

// ─────────────────────────────────────────── 节奏采样

/**
 * 从 PTY 输出里粗读"是否发生了一次 API 交互"。
 *
 * 这是普通版能做到的程度：不 hook 网络，只观察终端上出现的
 * Claude Code 活动标记。宁可少算，不要算错 —— 所以只认
 * 明确的 spinner / token 计数这类信号。
 */
/**
 * 从一段 PTY 输出里判断"刚刚发生了一次 API 交互"。
 *
 * 只认 Claude Code 自己的活动标记：spinner 字符、token 计数行、
 * 工具调用的圆点行。宁可少算，不要算错 —— 所以不做模糊匹配普通输出。
 */
function detectApiTick(data) {
  if (!data) return false;
  // ✻ / ✽ / · 之类的工作中标记，配合 tokens / esc to interrupt
  if (/[✻✽✳✶✷⎿⏵]/.test(data)) return true;
  if (/tokens\b/i.test(data) && /esc to interrupt/i.test(data)) return true;
  return false;
}

/**
 * 「这个会话停下了」的系统通知。
 *
 * 只带窗口标题和一句中性的话 —— 不要把命令内容或路径放进通知，
 * 通知会进系统通知中心，可能被其他应用读到，也可能同步到手机。
 */
function notifyDone(id) {
  if (!Notification.isSupported()) return;
  /**
   * 只用目录名，不用窗口标题 —— 标题在渲染层，主进程没有它。
   * 目录名足够让用户想起是哪个活，又不会把完整路径写进通知中心。
   */
  const cwd = activity.get(id)?.cwd;
  const label = cwd ? path.basename(cwd) || cwd : L("会话", "Session");
  try {
    const n = new Notification({
      title: L(`${label} 停下来了`, `${label} has finished`),
      body: L("点一下回到那个会话", "Click to jump back to that session"),
    });
    // 点通知把窗口提到前面 —— 否则用户还得自己找
    n.on("click", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send("window:focus", { id });
      }
    });
    n.show();
  } catch {
    /* 通知发不出来不该影响主流程 */
  }
}

/**
 * 完成通知的判定独立于渲染层。
 *
 * 之前把判定塞在 sampleActivity 里，而它只在渲染层轮询时被调用 ——
 * 窗口最小化、渲染层被节流时就永远不触发，恰恰是最需要通知的时候。
 * 这里用主进程自己的定时器，10 秒一次，很便宜（只是遍历几个时间戳）。
 */
let activityTimer = null;
function startActivityWatch() {
  if (activityTimer) return;
  activityTimer = setInterval(checkIdleSessions, 10_000);
}

function stopActivityWatch() {
  if (activityTimer) clearInterval(activityTimer);
  activityTimer = null;
}

/**
 * 判定「哪个会话停下来了」并通知。
 *
 * 用「输出停了」而不是解析屏幕：Claude 的 TUI 是增量重绘，
 * 靠正则抓「完成了」不可靠，抓到一半的状态还会误报。
 *
 * 三个条件都满足才发：
 *   1. 之前有持续输出，说明真的在干活
 *   2. 已经静默 45 秒，说明停下了
 *   3. 窗口不在前台 —— 在看着的时候弹通知是打扰
 */
const IDLE_NOTIFY_MS = 45_000;
function checkIdleSessions() {
  const now = Date.now();
  for (const [id, a] of activity) {
    const idle = now - a.lastDataAt;
    if (idle > 5000 && a.lastDataAt > a.lastNotifiedAt) a.hadOutput = true;
    if (!a.hadOutput || idle < IDLE_NOTIFY_MS || a.lastNotifiedAt >= a.lastDataAt) continue;
    a.lastNotifiedAt = now;
    a.hadOutput = false;
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) notifyDone(id);
  }
}

function sampleActivity() {
  const out = [];
  const now = Date.now();
  const nowMinute = Math.floor(now / 60000);

  for (const [id, a] of activity) {
    const hourAgo = now - 3600_000;
    a.requests = a.requests.filter((t) => t > hourAgo);
    const buckets = [];
    for (let i = 23; i >= 0; i--) {
      buckets.push(a.minutes.get(nowMinute - i) || 0);
    }
    out.push({
      id,
      sessionSeconds: Math.round((now - a.startedAt) / 1000),
      lastHour: a.requests.length,
      idleSeconds: Math.round((now - a.lastDataAt) / 1000),
      /**
       * 最后一次有输出的时刻。
       *
       * 侧栏的「最近」按它排序、右边显示它的时间。以前用的是窗口对象上那个
       * lastActivityAt —— 那个只在**新建窗口时写一次**，之后再也没更新过，
       * 于是排序永远停在开窗顺序、时间一直是「你点新建的那一刻」。
       */
      lastActivityAt: a.lastDataAt,
      route: { ...a.route, changed: routeKey(acct.findAccount(a.accountId)) !== a.launchRouteKey },
      /**
       * 真中位数，不是平均值。
       *
       * 界面上写的是「间隔中位数」，之前却拿 sessionSeconds / lastHour 算平均值 ——
       * 两者在请求一阵一阵来的时候差得很远（一次爆发后长时间空闲，平均值会
       * 给出一个根本没出现过的间隔）。宁可算对，或者没有就不给。
       */
      medianGap: medianGapOf(a.requests),
      buckets,
    });
  }
  return out;
}

/** 相邻两次请求间隔的中位数（秒）。少于两次请求就没有间隔可言。 */
function medianGapOf(times) {
  if (!Array.isArray(times) || times.length < 2) return null;
  const sorted = [...times].sort((x, y) => x - y);
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i] - sorted[i - 1]);
  gaps.sort((x, y) => x - y);
  const mid = Math.floor(gaps.length / 2);
  const ms = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return ms / 1000;
}

// ─────────────────────────────────────────── 窗口

/** 窗口状态文件：记住上次的尺寸和位置，下次启动原样回来 */
function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

/**
 * 首次启动的默认尺寸 —— 和工作区居中对齐，比例取 16:10。
 *
 * 之前只给了宽高、没给坐标，Electron 会沿用系统给的位置（常常贴左上角、
 * 或者压在 Dock 上），第一眼就是「随便挪过来一个窗口」。
 *
 * 现在的规则：
 *   1. 取工作区（已扣掉菜单栏和 Dock），按 16:10 拟合，留 88% 余量
 *   2. 夹在 1180×740 ~ 1480×925 之间 —— 再小内容挤，再大就成一面墙
 *   3. 算出窗口尺寸后在工作区里**精确居中**
 *   4. 所有尺寸对齐到偶数像素：发丝线和 1px 描边在奇数坐标上会发虚
 *
 * 16:10 而不是 16:9：侧栏 264 + 内容区，16:9 会让内容区上下顶着，
 * 问候语和输入框之间的留白被压扁，看着局促。
 */
const ASPECT = 16 / 10;

function defaultWindowBounds() {
  const { workArea } = screen.getPrimaryDisplay();
  const even = (n) => Math.round(n / 2) * 2;

  // 先按宽度拟合一版，再按高度拟合一版，取两者小的那个，保证不越界
  const byWidth = {
    w: workArea.width * 0.86,
    h: (workArea.width * 0.86) / ASPECT,
  };
  const byHeight = {
    h: workArea.height * 0.9,
    w: workArea.height * 0.9 * ASPECT,
  };
  const pick = byWidth.h <= workArea.height * 0.9 ? byWidth : byHeight;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const width = even(clamp(pick.w, 1180, 1480));
  const height = even(clamp(pick.h, 740, 925));

  return {
    width,
    height,
    // 在工作区里精确居中：x 居中，y 居中（不是贴在菜单栏下面）
    x: even(workArea.x + (workArea.width - width) / 2),
    y: even(workArea.y + (workArea.height - height) / 2),
  };
}

/** 读上次的位置；屏幕变了（拔掉外接屏）就丢弃，避免窗口飞到看不见的地方 */
function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(windowStateFile(), "utf8"));
    if (!s || typeof s.width !== "number" || typeof s.height !== "number") return null;
    if (s.width < 1000 || s.height < 640) return null;
    if (typeof s.x === "number" && typeof s.y === "number") {
      const onSomeDisplay = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return (
          s.x >= a.x - 16 &&
          s.y >= a.y - 16 &&
          s.x + s.width <= a.x + a.width + 16 &&
          s.y + s.height <= a.y + a.height + 16
        );
      });
      if (!onSomeDisplay) return { width: s.width, height: s.height };
    }
    return s;
  } catch {
    return null;
  }
}

function saveWindowState(win) {
  try {
    // getNormalBounds：全屏/最大化时拿到的是之前的正常尺寸，不会把全屏尺寸记下来
    const b = win.getNormalBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify(b));
  } catch {
    /* 记不上就算了，下次用默认 */
  }
}

function createWindow() {
  const icon = iconPath();
  const saved = loadWindowState();
  const bounds = saved ?? defaultWindowBounds();
  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(typeof bounds.x === "number" && typeof bounds.y === "number"
      ? { x: bounds.x, y: bounds.y }
      : {}),
    // 主页舒适下限：侧栏 264 + 内容 680 ≈ 944；高度保住问候语 + 输入框 + 一排卡片。
    // 跟默认 16:10 对齐，缩到最小时比例不会先崩成个竖条。
    minWidth: 1000,
    minHeight: 640,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 18 },
    // 暖纸色，跟设计稿的主区同值；暗色换暖炭
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1F1E1B" : "#FAF9F5",
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  /**
   * 一个权限都不给。
   *
   * 这一页只需要显示和自己的 IPC，不需要摄像头、麦克风、屏幕、定位。
   */
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);

  /**
   * 拔掉 WebRTC 的入口。
   *
   * 实测记录（Electron + 本地 STUN 靶场，只发回环包、不出网）：
   *   force-webrtc-ip-handling-policy=disable_non_proxied_udp  10 个包，没拦住
   *   webrtc-ip-handling-policy / disable-features 变体           同样没拦住
   *   删掉 RTCPeerConnection                                    0 个包
   *
   * 也就是说 Chromium 那几个策略开关在 Electron 里一个都不管用，
   * 唯一有效的是不给页面留构造器。页面本来就用不到 WebRTC，
   * 删掉对功能没影响，但页面就再也没有办法发一个 STUN 包。
   *
   * 用 defineProperty 而不是赋值：这样页面自己也没法把它改回来
   * （实测：赋值看起来“成功”，但再 new 一次依旧被挡，因为不可写属性静默失败）。
   *
   * 局限：dom-ready 之前就执行的同步脚本不在保护范围内。本应用加载的是
   * 自己的本地 bundle、不加载任何远程内容，所以不存在这个场景；
   * 真正贴在身边的风控风险是 Claude Desktop 发的 STUN，那个拦不住，
   * 只能靠 leak.cjs 看见它（见「清理本机」页与安全指示器）。
   */
  const stripWebRTC = () =>
    mainWindow.webContents
      .executeJavaScript(
        "for (const k of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceCandidate','RTCSessionDescription']) { try { Object.defineProperty(window, k, { value: undefined, writable: false, configurable: false }); } catch (e) {} } true",
      )
      .catch(() => {});
  mainWindow.webContents.on("dom-ready", stripWebRTC);

  mainWindow.on("close", () => saveWindowState(mainWindow));

  // 渲染层挂了不能静默 —— 否则用户只看到窗口一闪就没了
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    console.error("[claude-buddy] 渲染进程退出:", JSON.stringify(details));
  });
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
    console.error("[claude-buddy] 页面加载失败:", code, desc, url);
  });
  mainWindow.webContents.on("preload-error", (_e, p, err) => {
    console.error("[claude-buddy] preload 出错:", p, String(err));
  });
  mainWindow.on("unresponsive", () => console.error("[claude-buddy] 窗口无响应"));

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    // 开发期自查：把窗口落点打出来，验证居中是否真的对齐工作区中心
    if (process.env.CLAUDE_BUDDY_GEOM) {
      const wa = screen.getPrimaryDisplay().workArea;
      const b = mainWindow.getBounds();
      console.log(
        "[geom]",
        JSON.stringify({
          workArea: `${wa.width}x${wa.height} @${wa.x},${wa.y}`,
          bounds: `${b.width}x${b.height} @${b.x},${b.y}`,
          aspect: +(b.width / b.height).toFixed(3),
          dx: Math.round(b.x + b.width / 2 - (wa.x + wa.width / 2)),
          dy: Math.round(b.y + b.height / 2 - (wa.y + wa.height / 2)),
        })
      );
    }
    autoWindowIfRequested();
    if (process.env.CLAUDE_BUDDY_TOUR) {
      setTimeout(() => {
        shootTour().catch((e) => console.error("[tour]", e?.message));
      }, 1200);
    }
    // 布局自检：CLAUDE_BUDDY_AUDIT=1 时扫多种窗口尺寸并退出
    if (process.env.CLAUDE_BUDDY_AUDIT) {
      setTimeout(() => {
        auditLayout()
          .then(() => app.quit())
          .catch((e) => {
            console.error("[audit]", e?.message);
            app.quit();
          });
      }, 1800);
    }
    // 开发期自查：CLAUDE_BUDDY_SHOT=/path/to.png 时自动存一张
    const shot = process.env.CLAUDE_BUDDY_SHOT;
    if (shot) {
      setTimeout(async () => {
        try {
          const img = await mainWindow.webContents.capturePage();
          fs.writeFileSync(shot, img.toPNG());
          console.log("[claude-buddy] 截图已保存:", shot);
        } catch (err) {
          console.error("[claude-buddy] 截图失败:", err?.message);
        }
      }, Number(process.env.CLAUDE_BUDDY_SHOT_DELAY || 1500));
    }
  });

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  // 外链走系统浏览器，不在应用里开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    for (const id of [...terms.keys()]) killTerm(id);
  });
}

// ─────────────────────────────────────────── IPC

ipcMain.handle("app:info", () => ({
  platform: process.platform,
  home: os.homedir(),
  username: (() => {
    // 截图/演示时用固定名字，不把本机真实用户名带进画面
    const override = process.env.CLAUDE_BUDDY_USERNAME;
    if (override) return override;
    try {
      const u = os.userInfo().username;
      return u ? u.charAt(0).toUpperCase() + u.slice(1) : L("本机用户", "Local user");
    } catch {
      return L("本机用户", "Local user");
    }
  })(),
  version: app.getVersion(),
  // 关于页用：运行时版本、系统、数据目录
  versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
  arch: process.arch,
  osVersion: os.release(),
  userData: app.getPath("userData"),
  ptyAvailable: pty !== null,
  darkMode: nativeTheme.shouldUseDarkColors,
  // 开发期逐屏自检用：强制浅色 / 暗色
  forcedTheme: process.env.CLAUDE_BUDDY_THEME || null,
}));

ipcMain.handle("state:load", () => {
  const state = loadState();
  /**
   * 加载时就要把账号表交给主进程。
   *
   * PTY 的 spawn 走的是主进程这张表，而渲染层加载完不一定会立刻回存。
   * 只在 state:save 里同步的话，启动后第一次开终端必然拿到空表，
   * 于是报「未知账号」—— 看上去像数据丢了，其实只是没同步。
   */
  if (state && Array.isArray(state.accounts)) syncAccounts(state);
  return state;
});
ipcMain.handle("state:save", (_e, state) => {
  saveState(state);
  // 账号表由主进程持有；渲染层只是编辑器，目录名在这里再过一道白名单
  if (state && Array.isArray(state.accounts)) {
    syncAccounts(state);
  }
  return true;
});

async function requireListeningRoute(account) {
  const proxy = acct.requireAccountRoute(account);
  if (!proxy) return null;
  const host = proxyHost(account.proxy.host);
  const port = Number(account.proxy.port);
  const managed = managedExits.get(account.exitId);
  if (managed) {
    const instance = instanceModule.get(account.exitId);
    if (!instance || host !== "127.0.0.1" || instance.port !== port ||
        instance.subId !== managed.subId || instance.node !== managed.node) {
      throw new Error(L(
        "此环境的托管出口尚未就绪。请在「网络出口」启动或重启对应实例，然后重试。",
        "This environment's managed exit is not ready. Start or restart its instance under Network Exits, then try again.",
      ));
    }
  }
  if (!(await proxyModule.isListening(port, host))) {
    throw new Error(L(
      "当前环境的代理端口无法连接。请启动代理或修复「网络出口」，然后重试。",
      "The configured proxy port is unreachable. Start the proxy or fix it under Network Exits, then try again.",
    ));
  }
  return proxy;
}

function cloneRepo(url, cwd, account, proxy, signal) {
  const uri = typeof url === "string" && /^(?:https?|ssh):\/\/[^\s]+$/i.test(url) ? URL.parse(url) : null;
  const http = uri?.protocol === "https:" || uri?.protocol === "http:";
  const ssh = uri?.protocol === "ssh:" || (typeof url === "string" && /^git@[^\s:]+:[^\s]+$/.test(url));
  if ((!http && !ssh) || (http && uri.username) || uri?.password || uri?.search || uri?.hash ||
      typeof cwd !== "string" || !path.isAbsolute(cwd) || path.dirname(cwd) === cwd) {
    throw new Error(L("请使用不含登录凭据的 Git 仓库地址。", "Use a Git repository URL without embedded credentials."));
  }
  if (ssh && proxy) {
    throw new Error(L("当前会话使用代理。请提供 HTTPS 仓库地址，或明确选择直连后克隆 SSH 仓库。", "This session uses a proxy. Use an HTTPS repository URL, or explicitly select Direct for an SSH clone."));
  }
  acct.ensureConfigDir(account);
  const env = {
    ...acct.envForAccount(account, { managed: true }),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: proxy ? "http:https" : "http:https:ssh",
  };
  if (proxy) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.proxy";
    env.GIT_CONFIG_VALUE_0 = proxy.replace(/^socks5:\/\//, "socks5h://");
    env.NO_PROXY = "";
    env.no_proxy = "";
  }
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/git", ["clone", "--quiet", "--", url, cwd], {
      cwd: path.dirname(cwd), env, signal, timeout: 180_000,
    }, (error) => {
      if (!error) return resolve();
      reject(new Error(L(
        "克隆失败。请检查仓库权限、网络出口和目标目录，然后重试。私有仓库需要先配置此环境的 Git 凭据。",
        "Clone failed. Check repository access, the network exit, and destination, then retry. Private repositories require Git credentials for this environment.",
      )));
    });
  });
}

async function startTerm(opts, signal) {
  const { id, cwd, cloneUrl } = opts;
  let cloned = completedClones.has(id) && completedClones.get(id) === cwd;
  try {
    const account = resolveAccount(opts?.account);
    const expectedRoute = routeKey(opts.expectedRoute ?? account);
    const verifyConfig = () => {
      signal.throwIfAborted();
      if (routeKey(acct.findAccount(account.id)) !== expectedRoute) {
        throw new Error(L("网络出口已变更，请重试。", "The network exit changed. Try again."));
      }
    };
    verifyConfig();
    if (opts.command === "claude" && !acct.claudeBin()) {
      throw new Error(L("找不到 Claude Code，请先安装。", "Claude Code was not found. Install it first."));
    }
    workingDirectory(cloneUrl && !cloned && typeof cwd === "string" ? path.dirname(cwd) : cwd);
    const proxy = await requireListeningRoute(account);
    verifyConfig();
    if (cloneUrl && !cloned) {
      await cloneRepo(cloneUrl, cwd, account, proxy, signal);
      signal.throwIfAborted();
      completedClones.set(id, cwd);
      cloned = true;
      verifyConfig();
    }
    if (opts.command || opts.resumeSessionId) {
      const r = await acct.refreshTokenIfNeeded(account);
      if (!r.ok && r.reason) console.warn(`[token] ${r.reason}`);
      verifyConfig();
      if (proxy) await requireListeningRoute(account);
    }
    verifyConfig();
    const launched = spawnTerm(opts);
    completedClones.delete(id);
    return { ok: true, ...launched, cloned };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), code: err?.code, cloned };
  }
}

ipcMain.handle("term:spawn", async (_e, opts) => {
  const id = opts?.id;
  if (typeof id !== "string" || !id) return { ok: false };
  if (terms.has(id)) return { ok: true, pid: terms.get(id).pid, reused: true };
  const current = startingTerms.get(id);
  if (current) return current.promise;
  const controller = new AbortController();
  const promise = startTerm(opts, controller.signal).finally(() => startingTerms.delete(id));
  startingTerms.set(id, { controller, promise });
  return promise;
});

ipcMain.handle("account:refresh-token", async (_e, id) => {
  try {
    const account = resolveAccount(id);
    await requireListeningRoute(account);
    return await acct.refreshTokenIfNeeded(account, { force: true });
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
});

ipcMain.on("term:write", (_e, { id, data }) => {
  terms.get(id)?.write(data);
});

ipcMain.on("term:resize", (_e, { id, cols, rows }) => {
  const p = terms.get(id);
  if (!p) return;
  try {
    p.resize(Math.max(2, cols), Math.max(2, rows));
  } catch {
    /* 窗口正在销毁时 resize 会抛，忽略 */
  }
});

ipcMain.on("term:kill", (_e, { id }) => killTerm(id));

// Restart waits for the old PTY to exit before using the same conversation id again.
ipcMain.handle("term:stop", async (_e, id) => {
  const p = terms.get(id);
  if (!p) return true;
  return new Promise((resolve) => {
    const finish = (ok) => {
      clearTimeout(timer);
      sub.dispose();
      resolve(ok);
    };
    const sub = p.onExit(() => finish(true));
    const timer = setTimeout(() => finish(false), 3000);
    try {
      p.kill();
    } catch {
      finish(!terms.has(id));
    }
  });
});

/**
 * 接回一个还在跑的终端。
 *
 * 渲染层挂载时先问一句：这个 id 的进程还活着吗？活着就把期间缓冲的输出
 * 补回去，不要 spawn；否则才走 spawn。
 */
ipcMain.handle("term:attach", (_e, { id, cols, rows }) => {
  const p = terms.get(id);
  const alive = terms.has(id);
  /**
   * 视图回来了：先把它当前的尺寸同步给 PTY，再把缓冲交回去。
   *
   * 之前只回缓冲、不报尺寸，于是回放的那一段是按**切走前的列数**画出来的，
   * 而画布已经按新宽度 fit 过了 —— Claude Code 的输入框是绝对定位画的，
   * 列数一错，它就落在错误的位置上，要等 CLI 自己下一次重绘才回正。
   * 这就是「切个会话再进来，输入框掉样式，过一会儿又好了」。
   *
   * 尺寸必须在回放之前生效：先 resize 让 CLI 按新宽度重画一遍，再补回放，
   * 两边就是同一个坐标系。
   */
  if (p && Number.isFinite(cols) && Number.isFinite(rows)) {
    try {
      p.resize(Math.max(2, cols), Math.max(2, rows));
    } catch {
      /* 进程正在退出时 resize 会抛，交给下面的 alive 判断 */
    }
  }
  return { alive, buffer: termBuffers.get(id) ?? "" };
});

/**
 * 现在活着的终端 id。
 *
 * 侧栏的圆点靠它：绿=进程在跑，灰=不在线。以前那个点用的是“我是不是正在看它”，
 * 所以一走开就灭了 —— 可“离开页面”不等于“会话停了”。
 */
ipcMain.handle("term:live", () => [...terms.keys()]);

/* ── 自动更新 ──
 * 没配发布源时全部返回 no-feed，界面据此不显示入口，不报错。 */
ipcMain.handle("update:state", () => ({ ...updater.getState(), enabled: updater.enabled() }));
ipcMain.handle("update:check", () => updater.check());
ipcMain.handle("update:download", () => updater.download());
ipcMain.handle("update:install", () => updater.install());

ipcMain.handle("term:activity", () => sampleActivity());

/**
 * 用量统计。
 *
 * ── 为什么不放在渲染层 ──────────────────────────────────
 * 渲染层要读 jsonl 就得拿到绝对路径，而路径只应该由主进程算。
 * 这里收 accountId，路径在主进程解析，渲染层永远看不到真实目录。
 *
 * ── 为什么带缓存 ────────────────────────────────────────
 * 首次扫 17 天、58 个会话要 7 秒。每次都扫等于把界面钉死。
 * usage.cjs 里按 (mtime, size) 缓存了每个文件的解析结果，
 * 第二次同一个目录只要 15ms；只有变动的文件会重解析。
 */
ipcMain.handle("usage:stats", async (_e, { accountId, days = 30 } = {}) => {
  // resolveAccount 找不到会抛，包一层变成结构化错误，不要让它把 IPC 打断了
  let a;
  try {
    a = resolveAccount(accountId);
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
  const span = [7, 30, 90, 365].includes(Number(days)) ? Number(days) : 30;
  const until = Date.now();
  // 往前多算一天：按本地日界切，边界那天可能只统计到一半
  const since = until - span * 86400_000;
  try {
    const r = usage.aggregate({ dir: acct.configDirOf(a), sinceMs: since, untilMs: until });
    return { ok: true, ...r, span, generatedAt: until };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
});

/**
 * 清掉用量统计的解析缓存。
 *
 * 清空会话记录之后必须调一次，否则下次统计还拿着已经删掉的文件的内容。
 */
function dropUsageCache() {
  if (typeof usage.dropCache === "function") usage.dropCache();
}
ipcMain.handle("usage:dropCache", () => {
  dropUsageCache();
  return { ok: true };
});

/**
 * 导出一块界面区域为图片。
 *
 * ── 为什么不用 html2canvas ────────────────────────────
 * 那要打包一份几百 KB 的渲染器，而且它对 CSS 变量 / color-mix
 * 的支持一直有缺，导出来的东西跟屏幕上不一样 —— 一个本来就要给人看的图，
 * 长成另一个样子就没意义了。
 *
 * capturePage 截的是真实合成结果，跟用户看到的一模一样，零依赖。
 * 传入的是渲染层量出来的矩形（CSS px），要乘 devicePixelRatio 才是物理像素。
 */
ipcMain.handle("export:region", async (_e, { rect, name } = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, reason: L("窗口不可用", "Window unavailable") };
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.width) || rect.width < 1 || rect.height < 1) {
    return { ok: false, reason: L("区域无效", "Invalid region") };
  }

  const scale = mainWindow.webContents.getZoomFactor() || 1;
  const img = await mainWindow.webContents.capturePage({
    x: Math.round(rect.x * scale),
    y: Math.round(rect.y * scale),
    width: Math.round(rect.width * scale),
    height: Math.round(rect.height * scale),
  });
  if (img.isEmpty()) return { ok: false, reason: L("截取到空白区域", "Captured an empty region") };

  /**
   * 默认落到「下载」里。
   *
   * 不用保存对话框：用户点「导出图片」想要的是文件，不是再选一次路径。
   * 文件名带环境和时间，导多张也不会互相覆盖。
   */
  const safe = String(name || "usage").replace(/[^\w\u4e00-\u9fa5.-]+/g, "-").slice(0, 40);
  const stamp = new Date().toISOString().slice(0, 10);
  const out = path.join(app.getPath("downloads"), `${safe}-${stamp}.png`);
  try {
    fs.writeFileSync(out, img.toPNG());
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
  return { ok: true, path: out };
});

/**
 * 把导出的图在访达里亮出来。
 *
 * 不自动打开预览 —— 用户可能只是想拿到文件，弹一个窗口反而打断他。
 *
 * 注意 channel 名和下面那个「打开目录」分开：它们语义不同、返回值也不同
 * （这里是 { ok }，那边是 boolean）。曾经两个都叫 shell:reveal，
 * Electron 在主进程注册第二个时直接抛
 * `Attempted to register a second handler for 'shell:reveal'`，
 * 应用在窗口出来之前就崩了。
 */
ipcMain.handle("shell:revealFile", (_e, p) => {
  if (typeof p !== "string" || !p) return { ok: false };
  try {
    shell.showItemInFolder(p);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

/**
 * 侧栏用的批量上下文读数。
 *
 * 传进来的是 [(窗口 id, 环境 id)]，返回每个窗口的当前上下文占用。
 * 按环境分组只读一次目录（同一环境的多个会话共享一次 readdir）。
 * 只读文件尾部，不做全量解析 —— 这是每几秒调一次的接口。
 */
ipcMain.handle("usage:contexts", async (_e, { items = [] } = {}) => {
  if (!Array.isArray(items) || items.length === 0) return {};
  /**
   * 文件是按 **sessionId** 命名的，不是窗口 id。
   * 两者必须分开：窗口 id 是 w-xxx，sessionId 才是 jsonl 的文件名。
   */
  const byAccount = new Map();
  for (const it of items) {
    if (!it || typeof it.windowId !== "string" || typeof it.accountId !== "string") continue;
    if (typeof it.sessionId !== "string" || !it.sessionId) continue;
    if (!byAccount.has(it.accountId)) byAccount.set(it.accountId, []);
    byAccount.get(it.accountId).push({ windowId: it.windowId, sessionId: it.sessionId });
  }

  const out = {};
  for (const [accountId, list] of byAccount) {
    let a;
    try {
      a = resolveAccount(accountId);
    } catch {
      continue;
    }
    try {
      const r = usage.contextOf(
        acct.configDirOf(a),
        list.map((x) => x.sessionId),
      );
      // 按 sessionId 查回来，再映射到窗口 id
      for (const x of list) if (r[x.sessionId] !== undefined) out[x.windowId] = r[x.sessionId];
    } catch {
      /* 某个环境读失败不该影响其他环境 */
    }
  }
  return out;
});

ipcMain.handle("dialog:pickFolder", async () => {
  // 开发期自查用：定了目标目录就直接返回，不走系统弹窗
  if (process.env.CLAUDE_BUDDY_AUTODIR) return process.env.CLAUDE_BUDDY_AUTODIR;
  if (!mainWindow) return null;
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"],
  });
  return r.canceled ? null : r.filePaths[0];
});

/** 列出某个账号配置目录下的用量痕迹（只读，不解析内容） */
ipcMain.handle("account:inspect", (_e, account) => {
  const dir = path.join(os.homedir(), account.configDir);
  const info = { configDir: dir, exists: false, sessions: 0, sizeBytes: 0 };

  if (!fs.existsSync(dir)) return info;
  info.exists = true;

  const projects = path.join(dir, "projects");
  if (fs.existsSync(projects)) {
    try {
      for (const proj of fs.readdirSync(projects)) {
        const p = path.join(projects, proj);
        if (!fs.statSync(p).isDirectory()) continue;
        info.sessions += fs.readdirSync(p).filter((f) => f.endsWith(".jsonl")).length;
      }
    } catch {
      /* 权限或竞态，忽略 */
    }
  }

  info.sizeBytes = dirSize(dir, 4 * 1024 * 1024);
  return info;
});

/** 目录大小，最多统计 budget 字节就停 —— 只在面板上做粗略占用示意 */
function dirSize(dir, budget) {
  let total = 0;
  const stack = [dir];
  while (stack.length && total < budget) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (total >= budget) break;
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += fs.statSync(p).size;
      } catch {
        /* 忽略单文件错误 */
      }
    }
  }
  return total;
}

/** git 工作区状态：分支 + 未提交改动的增删行数 */
ipcMain.handle("git:info", async (_e, cwd) => {
  const empty = { branch: null, changes: [], totalAdd: 0, totalDel: 0 };
  if (typeof cwd !== "string" || !fs.existsSync(cwd)) return empty;

  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === null) return empty;

  const numstat = await git(cwd, ["diff", "HEAD", "--numstat"]);
  const changes = [];
  let totalAdd = 0;
  let totalDel = 0;
  for (const line of (numstat || "").split("\n")) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    const add = m[1] === "-" ? 0 : Number(m[1]);
    const del = m[2] === "-" ? 0 : Number(m[2]);
    changes.push({ path: m[3], add, del });
    totalAdd += add;
    totalDel += del;
  }
  // 未跟踪文件也算改动
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  for (const f of (untracked || "").split("\n")) {
    if (!f) continue;
    changes.push({ path: f, add: 0, del: 0 });
  }

  return { branch: branch.trim() || null, changes, totalAdd, totalDel };
});

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: 4000, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

/**
 * 真实上下文占用：读该项目会话的 jsonl，取最后一条带 usage 的记录。
 *
 * Claude Code 把每轮 API 调用的 token 用量写进助手的消息里，
 * 累加 input / cache_read / cache_creation 就是这一轮真正送进模型的上下文长度。
 * 读不到就返回 null —— 面板上显示「—」，不编一个数。
 *
 * 传了 sessionId 就**只读那一个文件**：同一个目录开两个会话时，
 * 以前两边都会去挑「最新的一份」，于是互相看到对方的数字。
 */
ipcMain.handle("session:usage", async (_e, { configDir, cwd, sessionId }) => {
  if (!configDir || typeof cwd !== "string") return null;
  const projects = path.join(os.homedir(), configDir, "projects");
  if (!fs.existsSync(projects)) return null;

  let dir = null;
  try {
    for (const d of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (decodeProjectDir(d.name) === cwd) {
        dir = path.join(projects, d.name);
        break;
      }
    }
  } catch {
    return null;
  }
  if (!dir) return null;

  let newest = null;
  let newestAt = 0;
  const uuid =
    typeof sessionId === "string" && /^[0-9a-f-]{36}$/i.test(sessionId) ? sessionId : null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      if (uuid) {
        // 指定了会话就只认它；文件还没落盘（刚落第一轮）就是没有读数，不拿别人顶上
        if (f !== `${uuid}.jsonl`) continue;
        newest = path.join(dir, f);
        break;
      }
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      if (st.mtimeMs > newestAt) {
        newestAt = st.mtimeMs;
        newest = p;
      }
    }
  } catch {
    return null;
  }
  if (!newest) return null;

  // 只读尾部 256KB —— 会话文件可能几十兆，没必要整份读进来
  let text = "";
  try {
    const st = fs.statSync(newest);
    const start = Math.max(0, st.size - 256 * 1024);
    const fd = fs.openSync(newest, "r");
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const rec = JSON.parse(line);
      const u = rec && rec.message && rec.message.usage;
      if (!u) continue;
      const model = rec.message.model;
      // <synthetic> 是 CLI 自己写的占位消息，没有真实用量
      if (model === "<synthetic>") continue;
      const input =
        (u.input_tokens || 0) +
        (u.cache_read_input_tokens || 0) +
        (u.cache_creation_input_tokens || 0);
      if (input === 0) continue;
      return {
        input,
        output: u.output_tokens || 0,
        at: rec.timestamp || null,
        model: model || null,
      };
    } catch {
      // 尾部可能是半行，跳过继续往上找
    }
  }
  return null;
});

/** 最近项目：读各账号 projects 目录，取每个项目最后一次会话的活动时间 */
/**
 * 最近项目。
 *
 * 传了 id 就只查那一个环境 —— 主页显示的必须是"这个环境下我做过什么"，
 * 把所有环境混在一起会让新环境看起来像已经用过一堆项目。
 */
ipcMain.handle("projects:recent", async (_e, { id } = {}) => {
  const out = [];
  const seen = new Set();

  let list = acct.getAccounts();
  if (id) {
    try {
      list = [resolveAccount(id)];
    } catch {
      list = [];
    }
  }

  for (const acc of list) {
    const projects = path.join(os.homedir(), acc.configDir, "projects");
    if (!fs.existsSync(projects)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }

    for (const d of dirs) {
      const full = path.join(projects, d.name);
      let files = [];
      try {
        files = fs.readdirSync(full).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      if (files.length === 0) continue;

      let lastActive = 0;
      for (const f of files) {
        try {
          const st = fs.statSync(path.join(full, f));
          if (st.mtimeMs > lastActive) lastActive = st.mtimeMs;
        } catch {
          /* 忽略 */
        }
      }

      // Claude Code 把 cwd 编码成目录名：/Users/mk/work/api → -Users-mk-work-api
      const cwd = decodeProjectDir(d.name);
      if (!cwd || seen.has(cwd)) continue;
      seen.add(cwd);

      out.push({
        cwd,
        name: path.basename(cwd),
        accountId: acc.id,
        configDir: acc.configDir,
        lastActive,
        sessions: files.length,
      });
    }
  }

  out.sort((a, b) => b.lastActive - a.lastActive);
  return out.slice(0, 12);
});

/**
 * 把 Claude Code 的 projects 目录名还原成真实路径。
 *
 * 只留一份实现，放在 account.cjs —— 之前这里和那边各写了一遍同逻辑代码，
 * 注释还说「避免两处各写一遍、慢慢跑偏」，但实际就是两份会各自漂移的副本。
 * 真实路径的唯一来源就是这个函数（它现在会处理路径里含连字符的目录）。
 */
const decodeProjectDir = acct.decodeProjectDir;

/** account:remove / account:sessions 的实现在下方「账号增删」一节 ——
 *  那里有 purge 参数和路径白名单校验。同一个 channel 不能注册两次，
 *  ipcMain.handle 重复注册会直接抛错，整个主进程起不来。 */

/**
 * 端口在不在监听。
 *
 * 新建出口时必须先问这一句，否则会出现「填了 7901、出口建出来了、
 * 但那个端口根本没开」—— 一键配置变成配置了个寂寞。
 * 先确认端口活着，再让用户建出口。
 */
ipcMain.handle("proxy:port-open", async (_e, { host = "127.0.0.1", port } = {}) => {
  if (!port) return { open: false };
  try {
    return { open: await proxyModule.isListening(Number(port), proxyHost(host)) };
  } catch {
    return { open: false };
  }
});

/**
 * 出口核验：两个独立服务交叉验证。
 *
 * 跟 proxy:test 的分工：那个只回答"这个端口通不通、IP 是多少"，
 * 这个回答"这个 IP 的国家/城市/ISP 到底是什么，两个来源对不对得上"。
 * 后者用来判断"我以为配到了美国住宅，实际是不是"。
 */
ipcMain.handle("exit:verify", async (_e, { key, proxy } = {}) => {
  try {
    /**
     * proxy 是这条出口自己的地址，必须一起传下去 —— 核验的 curl 要走它，
     * 否则查回来的是本机出口的归属，不是这个出口的。
     */
    return await exitVerify.verifyCached(String(key ?? "default"), proxy ? String(proxy) : null);
  } catch (e) {
    return { ok: false, consistent: null, reason: e?.message ?? String(e), primary: null, secondary: null };
  }
});

// ─────────────────────────────────────────── TUN 检测

const tunModule = require("./tun.cjs");
const exitVerify = require("./exitverify.cjs");

/**
 * 当前是不是 TUN 模式。
 *
 * 这个结果直接决定"多出口能不能用"：TUN 接管整机流量时，
 * 进程级 HTTPS_PROXY 会被绕过，给每个环境配的端口等于白配。
 */
ipcMain.handle("tun:probe", async () => {
  try {
    return tunModule.probe();
  } catch (e) {
    return { active: false, partial: false, reason: null, error: e?.message ?? String(e) };
  }
});

// ─────────────────────────────────────────── 风险操作留痕

/**
 * 追加一条风险操作记录。
 *
 * 为什么需要：用户可以在出口 IP 不对、代理没开的情况下「仍然进入」。
 * 那一刻真出了事（账号看到异地登录），光凭界面提示是说不清的 ——
 * 得有一条带时间戳的记录，证明"这个选择是用户明确做的，而且当时界面
 * 已经把风险写在脸上了"。
 *
 * 写 JSONL 而不是 JSON 数组：追加不重写整个文件，日志长了也不会变慢，
 * 中途写坏一行也不影响前面。
 */
ipcMain.handle("audit:append", async (_e, entry) => {
  try {
    const file = path.join(app.getPath("userData"), "risk-log.jsonl");
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n";
    await fsp.appendFile(file, line, "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) };
  }
});

/** 读最近的记录，给界面上「发生过什么」用 */
ipcMain.handle("audit:list", async (_e, { limit = 50 } = {}) => {
  try {
    const file = path.join(app.getPath("userData"), "risk-log.jsonl");
    const text = await fsp.readFile(file, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
});

// ─────────────────────────────────────────── 代理探测

const proxyModule = require("./proxydetect.cjs");
const nodeModule = require("./proxynodes.cjs");

/**
 * 列出代理软件里的节点。
 *
 * 跟 proxy:discover 的分工：那个回答「哪个端口能通」，
 * 这个回答「有哪些节点可以拿来当独立出口」。
 * 只读配置，不改任何文件；返回里不含凭据。
 */
ipcMain.handle("proxy:nodes", async () => {
  try {
    const d = nodeModule.detect();
    return { info: d, summary: nodeModule.summary(d) };
  } catch (e) {
    return { info: null, summary: "", error: e?.message ?? String(e) };
  }
});

/**
 * 找本机可用的代理。
 *
 * 用户通常不知道自己的代理跑在哪个端口，也不确定能不能出网。
 * 这里把系统代理、已配的、常见端口全扫一遍，并**实际发请求验证**，
 * 只把通的返回给界面。
 */
ipcMain.handle("proxy:discover", async (_e, { id } = {}) => {
  let current = { protocol: "none" };
  try {
    if (id) {
      const a = resolveAccount(id);
      current = a.proxy || current;
    }
  } catch {
    /* 账号还没建也能探测 */
  }
  const list = await proxyModule.discoverProxies(current);
  return { list, directIp: null };
});

/**
 * 测「直连」这条路现在的出口 IP。
 *
 * 单独一个 IPC 而不是复用 proxy:test：直连没有 host/port 可传，
 * 而且它要的结果是「此刻本机网络出去是什么 IP」—— TUN 一开一关、
 * 换 WiFi、切热点都会变，所以必须能随时重测，不能只靠存档里那个数。
 */
ipcMain.handle("exit:testDirect", async () => {
  try {
    return await proxyModule.testDirect();
  } catch (e) {
    return { ok: false, ip: null, reason: e?.message ?? String(e) };
  }
});

/** 测一个指定代理能不能用 */
ipcMain.handle("proxy:test", async (_e, proxy) => {
  const r = await proxyModule.testProxy(proxy);
  return { ok: r.ok, ip: r.ip ?? null, reason: r.reason ?? null };
});

// ─────────────────────────────────────────── 托管出口（自带 mihomo 内核）

const kernelModule = require("./kernel.cjs");
const subModule = require("./subscription.cjs");
const instanceModule = require("./instances.cjs");

/**
 * 内核状态。没装过就返回 ready:false，界面据此显示「下载内核」。
 *
 * 内核是这个功能的地基：没有它，「一个环境一个出口」就只能退回
 * 「让用户自己去改 Clash 配置」——那正是我们要干掉的东西。
 */
ipcMain.handle("kernel:status", async () => {
  try {
    return await kernelModule.status();
  } catch (e) {
    return { ready: false, error: e?.message ?? String(e) };
  }
});

/** 下载并安装内核。进度通过 kernel:log 推给界面 */
ipcMain.handle("kernel:install", async () => {
  try {
    let last = -1;
    const r = await kernelModule.install((got, total) => {
      const pct = Math.floor((got / total) * 100);
      if (pct !== last && mainWindow && !mainWindow.isDestroyed()) {
        last = pct;
        mainWindow.webContents.send("kernel:log", { pct });
      }
    });
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

/** 订阅列表（含各自节点，节点里不含凭据） */
ipcMain.handle("sub:list", async () => {
  try {
    return { list: await subModule.list() };
  } catch (e) {
    return { list: [], reason: e?.message ?? String(e) };
  }
});

ipcMain.handle("sub:add", async (_e, { url, label } = {}) => {
  try {
    const r = await subModule.add(String(url ?? "").trim(), label);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

ipcMain.handle("sub:refresh", async (_e, { id } = {}) => {
  try {
    const r = await subModule.refresh(String(id));
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

/**
 * 导入本地 YAML —— 不一定非得有订阅地址。
 *
 * 很多人手里本来就有一份 Clash 配置，逼他去找订阅链接是多余的一步。
 * 用系统文件框而不是让他手打路径：打错路径是最没意义的失败。
 */
ipcMain.handle("sub:importYaml", async () => {
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: L("选择 Clash / mihomo 配置文件", "Choose a Clash / mihomo config"),
      filters: [
        { name: L("配置文件", "Config files"), extensions: ["yaml", "yml", "conf", "json", "txt"] },
        { name: L("全部文件", "All files"), extensions: ["*"] },
      ],
      properties: ["openFile"],
    });
    if (r.canceled || !r.filePaths?.[0]) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    const text = await fsp.readFile(file, "utf8");
    const label = path.basename(file, path.extname(file));
    const res = await subModule.importText(text, label);
    return { ok: true, ...res };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

ipcMain.handle("sub:remove", async (_e, { id } = {}) => {
  try {
    return await subModule.remove(String(id));
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

/**
 * 起一个托管出口。
 *
 * 这是我们自己拉起的 mihomo 实例：一个独立的 -d 目录、一个独立端口、
 * 只绑订阅里的那一个节点。跟用户本机跑着的代理软件互不干涉，
 * 也不碰系统代理 —— 所以「启动客户端，所有隔离 IP 就位」是真的。
 */
ipcMain.handle("exit:start", async (_e, { exitId, subId, node } = {}) => {
  try {
    return await instanceModule.start({
      exitId,
      subId,
      node,
      onLog: (text) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("exit:log", { exitId, text });
      },
    });
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

ipcMain.handle("exit:stop", async (_e, { exitId } = {}) => {
  try {
    return await instanceModule.stop(String(exitId));
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

/** 正在跑的托管实例 —— 应用启动时用它把上次的实例认回来 */
ipcMain.handle("exit:instances", async () => instanceModule.list());

/**
 * 实时连接 —— 「过代理的链接」的证据。
 *
 * 数据来自这个实例自己的 mihomo API，不是猜的：目标域名、链路、上下行字节
 * 都是内核记的账。没有这个，用户只能看着一个 IP 数字猜"到底走没走代理"。
 */
ipcMain.handle("exit:connections", async (_e, { exitId } = {}) => {
  try {
    return await instanceModule.connections(String(exitId));
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e), list: [], up: 0, down: 0 };
  }
});

ipcMain.handle("exit:clear-connections", async (_e, { exitId } = {}) => {
  try {
    return await instanceModule.clearConnections(String(exitId));
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
});

// ─────────────────────────────────────────── 环境自检

const checkupModule = require("./checkup.cjs");

/** 打开软件先跑一遍：装没装 CLI、Node 在不在、能不能写目录、本机已有几个环境 */
ipcMain.handle("checkup:run", async () => checkupModule.runCheckup());

/** 一键安装 Claude Code，输出实时流给渲染层 */
ipcMain.handle("checkup:install", async () => {
  const result = await checkupModule.installClaude((text) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("checkup:log", text);
    }
  });
  return result;
});

/** 装完后重跑一遍自检，让界面自己更新 */
ipcMain.handle("checkup:recheck", async () => checkupModule.runCheckup());

// ─────────────────────────────────────────── 连通性归因

const diagnoseModule = require("./diagnose.cjs");
const nettestModule = require("./nettest.cjs");

ipcMain.handle("net:test", async (_e, { id, rounds } = {}) => {
  const account = id ? resolveAccount(id) : null;
  const proxy = account ? await requireListeningRoute(account) : null;
  return nettestModule.run({ proxy, label: account?.label ?? L("本机直连", "Local direct"), rounds });
});

/**
 * 403 到底是哪一层挡的。
 *
 * 四层（网络 / 挑战 / 账号 / 用量）的处理方式毫无交集，猜错方向会浪费大量时间。
 * 这个入口真发请求、按响应头与响应体判定，并明确标出没测到的推断。
 */
ipcMain.handle("diagnose:run", async () => diagnoseModule.diagnose());

// ─────────────────────────────────────────── 账号体检与清理

const cleanupModule = require("./cleanup.cjs");

/** 体检：列出所有账号（含 codex-config-ui 的 prof_*），标出哪些已经废了 */
ipcMain.handle("cleanup:survey", async () => cleanupModule.survey());

/**
 * 清理。
 *
 * 只接受 survey 返回过的 id / service，渲染层传不进任意路径 ——
 * 否则一个参数注入就能删掉主目录。
 */
ipcMain.handle("cleanup:purge", async (_e, payload) => cleanupModule.purge(payload || {}));

// ─────────────────────────────────────────── 账号与登录闭环

/**
 * 探测账号真实状态：登录态 + 身份 + 环境画像。
 * 界面上的"已登录"必须来自这里，不能来自本地缓存。
 */
ipcMain.handle("account:status", async (_e, { id }) => {
  const a = resolveAccount(id);
  const dir = acct.configDirOf(a);
  const exists = fs.existsSync(dir);
  if (!exists) {
    return {
      auth: "signedOut",
      exists: false,
      configDir: dir,
      email: null,
      tier: null,
      identity: { userID: null, machineID: null },
    };
  }
  const [status, identity] = await Promise.all([
    acct.readAuthStatus(a),
    Promise.resolve(acct.readIdentity(a)),
  ]);
  return {
    ...status,
    exists: true,
    configDir: dir,
    identity,
    profile: acct.collectProfile(a),
  };
});

/**
 * 在某个账号下打开登录。
 *
 * `claude auth login` 是交互式的：会打印一个 URL 并等浏览器回调。
 * 所以这里不阻塞等待，而是：
 *   1. 起一个 PTY 跑登录命令，把输出流给渲染层（用户能看到 URL）
 *   2. 立刻返回，让界面进入"等待授权"
 *   3. 界面轮询 account:status，直到 loggedIn 变 true
 *
 * 这样做的好处：不需要解析 CLI 的输出去猜成功，
 * 只认它自己写下的凭据 —— 那是唯一可信的成功信号。
 */
ipcMain.handle("browsers:list", () => browsersModule.list());

/** 界面语言：主进程里给人看的文字跟着切 */
ipcMain.handle("app:setLang", (_e, l) => {
  const i18n = require("./i18n.cjs");
  const changed = i18n.getLang() !== (l === "en" ? "en" : "zh");
  i18n.setLang(l);
  if (changed) buildAppMenu();
  return true;
});

/**
 * 登录浏览器的两个参数：代理与一次性资料目录。
 *
 * proxy —— 授权页也必须从**这个环境的出口**出去。否则登录那一下用的是本机 IP，
 *          随后所有 API 请求却从住宅出口走，两条线在同一时刻拼在一起，
 *          前面所有出口配置在点「登录」这一下就白做了。
 * profileDir —— 隐私窗口再套一个一次性资料目录，保证这次登录真的从零开始。
 *
 * 代理地址里带用户名密码时不传：Chromium 的 --proxy-server 不支持认证信息，
 * 传了只会让浏览器起不来。宁可回退到原来的行为，也不发一个必然失败的参数。
 */
function loginBrowserOpts(account) {
  const p = proxyUrl(account.proxy);
  const hasAuth = Boolean(account.proxy && (account.proxy.username || account.proxy.password));
  return {
    proxy: p && !hasAuth ? p : null,
    profileDir: path.join(os.tmpdir(), `claudebuddy-login-${randomUUID()}`),
  };
}

ipcMain.handle("account:login", async (_e, { id, browser }) => {
  const a = resolveAccount(id);
  const bin = acct.claudeBin();
  if (!bin || !pty) return { ok: false, error: L("找不到 Claude Code 或终端组件。", "Claude Code or the terminal component was not found.") };
  try {
    const proxy = await requireListeningRoute(a);
    if (acct.requireAccountRoute(resolveAccount(id)) !== proxy) {
      throw new Error(L("网络出口已变更，请重试。", "The network exit changed. Try again."));
    }
    acct.ensureConfigDir(a);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  /**
   * 浏览器钩子：CLI 认 BROWSER 环境变量（实测），把它指到我们的小脚本，
   * 脚本只把授权链接写进一个临时文件；这里读到后按用户选的浏览器 / 用户资料 / 无痕打开。
   * 「复制链接」时不打开，直接放进剪贴板。
   */
  const choice = typeof browser === "string" && browser ? browser : "system";
  const urlDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-buddy-login-"));
  const urlFile = path.join(urlDir, "url");
  const hook = browsersModule.ensureHook(app.getPath("userData"));
  let urlSeen = false;
  const urlPoll = setInterval(async () => {
    let txt = "";
    try {
      txt = fs.readFileSync(urlFile, "utf8");
    } catch {
      return;
    }
    const url = txt.split("\n").find((l) => /^https:\/\//.test(l.trim()));
    if (!url || urlSeen) return;
    urlSeen = true;
    clearInterval(urlPoll);
    try {
      fs.unlinkSync(urlFile);
    } catch {
      /* 已删 */
    }
    const authorizationUrl = url.trim();
    const opened = choice !== "copy" && await browsersModule.open(choice, authorizationUrl, loginBrowserOpts(a));
    if (!opened) clipboard.writeText(authorizationUrl);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("login:url", { id, url: authorizationUrl, browser: opened ? choice : "copy" });
    }
  }, 250);
  const cleanupUrl = () => {
    clearInterval(urlPoll);
    try {
      fs.rmSync(urlDir, { recursive: true, force: true });
    } catch {
      /* 私有目录清理失败不影响登录结束 */
    }
  };

  // 同一账号已有登录进程就先杀，避免两个浏览器回调打架
  for (const meta of loginTerms.values()) {
    if (meta.accountId === id) meta.finish(null);
  }

  const tid = `login-${id}-${randomUUID()}`;
  let p;
  try {
    p = pty.spawn(bin, ["auth", "login"], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: os.homedir(),
      env: {
        ...checkupModule.claudeExecutionEnv(acct.envForAccount(a, { managed: true }), bin),
        CLAUDE_BUDDY_LOGIN: "1",
        BROWSER: hook,
        CLAUDE_BUDDY_URL_FILE: urlFile,
      },
    });
  } catch (err) {
    cleanupUrl();
    return { ok: false, error: err?.message || String(err) };
  }

  terms.set(tid, p);

  let finished = false;
  let loginTimeout;

  /** 结束登录：关终端 + 通知渲染层 */
  const finishLogin = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(loginTimeout);
    cleanupUrl();
    try {
      p.kill();
    } catch {
      /* 已退出 */
    }
    terms.delete(tid);
    loginTerms.delete(tid);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("login:exit", { id, termId: tid, exitCode: code });
    }
  };

  loginTerms.set(tid, { accountId: id, termId: tid, finish: finishLogin });
  loginTimeout = setTimeout(() => finishLogin(1), 10 * 60 * 1000);
  p.onData((data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("term:data", { id: tid, data });
    }
  });
  p.onExit(({ exitCode, signal }) => finishLogin(signal ? 1 : exitCode));

  return { ok: true, termId: tid };
});

/** 登出：走 CLI 自己的 logout，保证 keychain 也跟着清 */
ipcMain.handle("account:logout", async (_e, { id }) => {
  const a = resolveAccount(id);
  // 先杀这个账号的所有窗口，否则进程会把凭据写回去
  for (const [wid, meta] of activity) {
    if (meta.accountId === id) killTerm(wid);
  }
  const r = await acct.runClaude(["auth", "logout"], acct.envForAccount(a), 15000);
  return { ok: r.code === 0, output: r.stdout + r.stderr };
});

/** 清理痕迹 —— 只删白名单里的子路径，凭据默认保留 */
ipcMain.handle("account:clearTraces", async (_e, { id, keys, includeCredentials }) => {
  const a = resolveAccount(id);
  // 这个账号还有窗口在跑就先拒绝，否则文件正在被写
  for (const meta of activity.values()) {
    if (meta.accountId === id) {
      return { ok: false, removed: [], failed: [], reason: L("这个环境还有终端在跑，先关掉", "This environment still has a running terminal; close it first") };
    }
  }
  try {
    const r = acct.clearTraces(a, keys, { includeCredentials: Boolean(includeCredentials) });
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, removed: [], failed: [], reason: String(err?.message || err) };
  }
});

/**
 * 一个环境的历史会话。
 *
 * 数据来源：<config>/projects/<编码过的 cwd>/<sessionId>.jsonl
 * 每个 jsonl 就是一次对话。这里不解内容，只读元信息：
 * 目录、首条用户消息（当标题）、最后活动时间、体积。
 */
ipcMain.handle("account:sessions", async (_e, { id }) => {
  const a = resolveAccount(id);
  const projects = path.join(acct.configDirOf(a), "projects");
  if (!fs.existsSync(projects)) return [];

  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }

  for (const d of dirs) {
    const full = path.join(projects, d.name);
    let files = [];
    try {
      files = fs.readdirSync(full).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const f of files) {
      const fp = path.join(full, f);
      let st;
      try {
        st = fs.statSync(fp);
      } catch {
        continue;
      }

      out.push({
        id: f.replace(/\.jsonl$/, ""),
        project: d.name,
        cwd: decodeProjectDir(d.name) ?? d.name,
        title: readSessionTitle(fp) ?? L("（没有开头消息）", "(No opening message)"),
        lastActive: st.mtimeMs,
        sizeBytes: st.size,
      });
    }
  }

  out.sort((x, y) => y.lastActive - x.lastActive);
  return out.slice(0, 100);
});

/** 从 jsonl 里取第一条真实用户消息，当会话标题 */
function readSessionTitle(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");

    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        const rec = JSON.parse(s);
        if (rec.type !== "user") continue;
        const msg = rec.message;
        if (!msg) continue;
        let content = msg.content;
        if (Array.isArray(content)) {
          const t = content.find((c) => c && c.type === "text");
          content = t ? t.text : null;
        }
        if (typeof content !== "string") continue;
        // 跳过工具结果、系统注入、命令回显
        const c = content.trim();
        if (!c || c.startsWith("<") || c.startsWith("Caveat:")) continue;
        return c.replace(/\s+/g, " ").slice(0, 80);
      } catch {
        /* 半行，跳过 */
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略 */
      }
    }
  }
  return null;
}

/**
 * 删除一个环境。
 *
 * 分两步，因为用户经常只想"从列表里去掉"，而不是连磁盘一起清：
 *   · 默认只移除记录，目录留着（可以再用「导入」加回来）
 *   · 传 purge: true 才真的删目录 —— 这是不可逆操作，界面必须先确认
 *
 * 双重保护：
 *   · 还有终端在跑就拒绝
 *   · 目录必须在 HOME 下且符合 .claude-* 命名，且不能是 .claude 本身
 */
ipcMain.handle("account:remove", async (_e, { id, purge }) => {
  const a = resolveAccount(id);

  for (const meta of activity.values()) {
    if (meta.accountId === id) {
      return { ok: false, reason: L("这个环境还有终端在跑，先关掉", "This environment still has a running terminal; close it first") };
    }
  }

  /**
   * 设备密钥按 claude.ai 账号签发，存在配置目录**之外**（钥匙串 +
   * ~/.claude/.device-keys.json）。删目录之前先记下这个环境登录的是哪个号 ——
   * 目录一删，oauthAccount 就读不到了。
   *
   * 同时看有没有别的环境还在用同一个号：同一个号的两个环境共用一把设备密钥，
   * 删掉其中一个不该把另一个的设备信任一起清掉。
   */
  const accountUuid = acct.accountUuidOf(a);
  const uuidShared = accountUuid
    ? acct.getAccounts().some((other) => other.id !== a.id && acct.accountUuidOf(other) === accountUuid)
    : false;

  // 接管来的默认环境（~/.claude）不允许连目录删 —— 那是用户原本的 Claude Code
  if (purge) {
    if (a.configDir === ".claude") {
      return { ok: false, reason: L("这是你原本的 ~/.claude，不能删", "This is your original ~/.claude and cannot be deleted") };
    }
    const dir = acct.configDirOf(a);
    const home = acct.HOME;
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(home) + path.sep) || !acct.CONFIG_DIR_RE.test(a.configDir)) {
      return { ok: false, reason: L("路径不在允许范围内", "Path is not in the allowed scope") };
    }
    try {
      fs.rmSync(resolved, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, reason: L(`删目录失败：${err?.message || err}`, `Failed to delete directory: ${err?.message || err}`) };
    }
  }

  // 代理密码跟着这个环境一起走，不能留在本机
  acct.deleteProxySecret(a.id);

  /**
   * 彻底删环境时，把属于这个号、又没有被其他环境共用的设备密钥一起清掉。
   * 只从列表里移除、目录还在的话不清 —— 环境还在磁盘上，密钥仍对应它。
   */
  let deviceKey = null;
  if (purge && accountUuid && !uuidShared) {
    try {
      deviceKey = acct.forgetDeviceKeyByUuid(accountUuid);
    } catch {
      deviceKey = null;
    }
  }

  return { ok: true, purged: Boolean(purge), configDir: a.configDir, deviceKey };
});

/** 检测出口 IP —— 走该账号真实的代理环境变量 */
ipcMain.handle("account:checkExit", async (_e, { id }) => {
  const a = resolveAccount(id);
  let r;
  try {
    await requireListeningRoute(a);
    r = await acct.checkExitIp(a);
  } catch (error) {
    return { ok: false, ip: null, reason: error.message };
  }
  if (!r) return { ok: false, ip: null, reason: L("检测失败：代理不可达或网络不通", "Check failed: proxy unreachable or no network") };
  return { ok: true, ...r };
});

/** 轮换身份（userID / machineID） */
ipcMain.handle("account:rotateIdentity", async (_e, { id }) => {
  const a = resolveAccount(id);
  // 有活着的窗口就拒绝 —— 否则会被运行中的进程写回去
  for (const meta of activity.values()) {
    if (meta.accountId === id) {
      return { ok: false, reason: L("该账号还有运行中的终端，先关掉再轮换", "This account still has a running terminal; close it before rotating") };
    }
  }
  try {
    const r = acct.rotateIdentity(a);
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
});

/**
 * 这台机器上，这个环境登录的账号有没有受信设备密钥。
 *
 * 密钥存在钥匙串（~/.claude/.device-keys.json 兜底），**不随配置目录走**，
 * 所以轮换 userID / machineID 换不掉它。这里只读，不弹授权框。
 */
ipcMain.handle("account:deviceKey", (_e, { id }) => {
  const a = resolveAccount(id);
  try {
    return { ok: true, ...acct.deviceKeyState(a) };
  } catch (err) {
    return { ok: false, uuid: null, file: false, keychain: false, reason: String(err?.message || err) };
  }
});

/**
 * 清掉这个账号的设备密钥（文件 + 钥匙串）。
 *
 * 会让服务端下一次要求重新登记这台设备；账号和登录态本身不动。
 * 有活着的终端时拒绝 —— 否则客户端会把旧密钥再写回去。
 */
ipcMain.handle("account:forgetDeviceKey", async (_e, { id }) => {
  const a = resolveAccount(id);
  for (const meta of activity.values()) {
    if (meta.accountId === id) {
      return { ok: false, reason: L("该账号还有运行中的终端，先关掉再清设备密钥", "This account still has a running terminal; close it before clearing the device key") };
    }
  }
  try {
    const r = acct.forgetDeviceKey(a);
    if (!r.ok) {
      return { ok: false, reason: r.reason === "no-account-uuid" ? L("这个环境还没登录，没有可清的设备密钥", "This environment is not signed in, so there is no device key to clear") : L("没有找到可清的设备密钥", "No device key was found") };
    }
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
});

/** 痕迹清单 —— 清理前先让人看清有什么 */
ipcMain.handle("account:traces", (_e, { id }) => {
  const a = resolveAccount(id);
  return acct.inspectTraces(a);
});
/**
 * 风控陷阱清单。
 *
 * 一次把所有环境量一遍（设备码、痕迹）+ 整机两项探测，交给 risk.cjs 排版。
 * 只在打开体检页时跑，不进状态刷新 —— 里面要读目录大小，不该拖慢界面。
 */
/**
 * 受管设置（MDM / 组织策略）。
 *
 * 优先级高于普通设置和进程环境：里面的 `env` 可以改端点/代理，`apiKeyHelper`
 * 和 `hooks` 会执行命令，`attributionProject` 更是**只有**从受管设置里才生效。
 * 这一层在应用外面，我们改不了，只能如实告诉用户「这台机器被下发了什么」。
 *
 * 路径取自二进制字符串表：
 *   macOS  /Library/Application Support/ClaudeCode/managed-settings.json
 *   Linux  /etc/claude-code/managed-settings.json
 *   Windows C:\Program Files\ClaudeCode\managed-settings.json
 */
const MANAGED_SETTINGS_PATHS =
  process.platform === "darwin"
    ? ["/Library/Application Support/ClaudeCode/managed-settings.json"]
    : process.platform === "win32"
      ? ["C:\\Program Files\\ClaudeCode\\managed-settings.json"]
      : ["/etc/claude-code/managed-settings.json"];

function inspectManagedSettings() {
  const found = [];
  for (const p of MANAGED_SETTINGS_PATHS) {
    let raw;
    try {
      if (!fs.existsSync(p)) continue;
      raw = fs.readFileSync(p, "utf8");
    } catch (err) {
      found.push({ path: p, error: String(err?.message || err) });
      continue;
    }
    try {
      const j = JSON.parse(raw);
      const envKeys = j && j.env && typeof j.env === "object" ? Object.keys(j.env) : [];
      found.push({
        path: p,
        envKeys,
        apiKeyHelper: Boolean(j?.apiKeyHelper),
        attributionProject: typeof j?.attributionProject === "string" ? j.attributionProject : null,
        hooks: Boolean(j?.hooks && Object.keys(j.hooks).length),
        forceLoginMethod: j?.forceLoginMethod || null,
        forceLoginOrgUUID: j?.forceLoginOrgUUID || null,
      });
    } catch (err) {
      found.push({ path: p, error: String(err?.message || err) });
    }
  }
  return found;
}

ipcMain.handle("risk:audit", () => {
  const st = loadState();
  /**
   * 钥匙串里有没有设备密钥：只查条目存在，不读内容。
   *
   * 读文档带 -w 会触发系统授权框，而体检页是自动打开的 —— 不能让人一进来就被
   * 弹窗。这里只回答「本机有没有」；具体属于哪个账号，等用户点「清除」时再读。
   */
  const keychainPresent = acct.keychainItemExists();
  const accounts = (st?.accounts || []).map((a) => {
    const full = resolveAccount(a.id) || a;
    return {
      id: a.id,
      label: a.label,
      configDir: a.configDir,
      proxy: a.proxy,
      enforceProxy: a.enforceProxy,
      lastExitIp: a.lastExitIp,
      identity: acct.readIdentity(full),
      deviceKey: acct.deviceKeyState(full, []),
      /** 同一个 claude.ai 账号开两个环境 —— 服务端一眼就能连起来 */
      accountUuid: acct.accountUuidOf(full),
      /** 终端画像：终端类型 / 语言 / 时区是我们唯一能拉开的一层 */
      terminal: a.terminal || {},
      traces: acct.inspectTraces(full),
    };
  });
  return riskModule.build({
    accounts,
    desktop: desktopModule.probe(),
    leak: leakModule.probe(),
    managed: inspectManagedSettings(),
    keychainPresent,
    leaks: sessionLeaks.slice(-20),
  });
});

/**
 * UDP / STUN 泄漏体检。
 *
 * STUN 走 UDP，代理管不到它；Chromium 系的客户端会用它问出真实公网 IP。
 * 这里只跑 lsof / ps 看 socket，不发包 —— 检测本身不能变成新的信号。
 */
ipcMain.handle("leak:udp", (_e, { force } = {}) => {
  try {
    return leakModule.probe({ force: Boolean(force) });
  } catch (err) {
    return { targets: [], stunDetected: false, udpDetected: false, error: String(err?.message || err) };
  }
});

/**
 * Claude Desktop 的本地体检。
 *
 * 只读文件与进程，不发请求、不解密、不弹授权框 —— 探测本身
 * 不能成为新的风控信号，也不能让界面等。desktop.cjs 内部自己缓存 30 秒。
 */
ipcMain.handle("desktop:probe", (_e, { force } = {}) => {
  try {
    return desktopModule.probe({ force: Boolean(force) });
  } catch (err) {
    return { installed: false, running: false, hasSafeStorage: false, exists: false, signedIn: "none", error: String(err?.message || err) };
  }
});

/**
 * 这个环境碰过的仓库指纹。
 *
 * 会真的跑 git 命令（本地，不联网），所以不能放在状态刷新里 ——
 * 只在打开相似度时才问，一次最多几个项目。
 */
ipcMain.handle("account:repos", (_e, { id }) => {
  const a = resolveAccount(id);
  return acct.listRepoHashes(a);
});

/** Keychain 里的 Claude Code 条目（只读列举，不删） */
ipcMain.handle("account:keychain", async () => {
  const entries = await acct.listKeychainEntries();
  return entries;
});

/**
 * 导入一个已存在的配置目录。
 *
 * 用于接管用户本机已有的 ~/.claude-*：扫描 home 下所有合规目录，
 * 给出每个目录的登录态与最后活动时间，让用户选，而不是让用户手打路径。
 */
ipcMain.handle("account:scan", async () => {
  let names = [];
  try {
    names = fs
      .readdirSync(acct.HOME, { withFileTypes: true })
      .filter((d) => d.isDirectory() && acct.CONFIG_DIR_RE.test(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }

  const out = [];
  for (const name of names) {
    const fake = { configDir: name, id: name, label: name, proxy: { protocol: "none" } };
    const dir = path.join(acct.HOME, name);
    let lastActive = 0;
    let sessions = 0;
    try {
      const proj = path.join(dir, "projects");
      for (const d of fs.readdirSync(proj, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const full = path.join(proj, d.name);
        for (const f of fs.readdirSync(full)) {
          if (!f.endsWith(".jsonl")) continue;
          sessions++;
          try {
            const st = fs.statSync(path.join(full, f));
            if (st.mtimeMs > lastActive) lastActive = st.mtimeMs;
          } catch {
            /* 忽略 */
          }
        }
      }
    } catch {
      /* 没有 projects */
    }

    const identity = acct.readIdentity(fake);
    const oa = acct.readOAuthAccount(fake);
    out.push({
      configDir: name,
      sessions,
      lastActive,
      sizeBytes: acct.dirSize(dir, 4 * 1024 * 1024),
      email: oa?.emailAddress ?? null,
      tier: oa?.organizationRateLimitTier ?? null,
      hasIdentity: Boolean(identity.userID),
    });
  }
  out.sort((a, b) => b.lastActive - a.lastActive);
  return out;
});

/** 关掉登录终端 —— 登录流程结束或用户取消时都必须调，否则 shell 会一直挂着 */
ipcMain.handle("account:closeLogin", (_e, { id, termId }) => {
  const meta = termId ? loginTerms.get(termId) : [...loginTerms.values()].find((login) => login.accountId === id);
  if (!meta || meta.accountId !== id) return false;
  meta.finish(null);
  return true;
});

/** 在系统浏览器里打开链接 —— 只允许 https，避免被当成命令注入的载体 */
ipcMain.handle("shell:openExternal", async (_e, url) => {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return false;
  await shell.openExternal(url);
  return true;
});

/**
 * 查一个出口 IP 的归属：国家城市、运营商、ASN，以及是不是机房 / 代理 / 移动网络。
 *
 * 用 ip-api.com（免费、无 key、带 hosting/proxy/mobile 标记）。查的是已知 IP，
 * 不需要走这个环境的代理，直连查即可。结果缓存在内存里，同一个 IP 不重复打。
 */
const ipInfoCache = new Map();
ipcMain.handle("ip:info", async (_e, ip) => lookupIpInfo(ip));

async function lookupIpInfo(ip, proxy = null) {
  if (typeof ip !== "string" || !isIP(ip)) return null;
  const key = ip;
  if (ipInfoCache.has(key)) return ipInfoCache.get(key);
  const r = await curlProbe(`https://ipwho.is/${encodeURIComponent(ip)}`, proxy, 6);
  try {
    const j = JSON.parse(r?.body || "");
    if (!j.success) return null;
    const info = {
      ip,
      country: j.country || "",
      countryCode: j.country_code || "",
      region: j.region || "",
      city: j.city || "",
      timezone: j.timezone?.id || "",
      isp: j.connection?.isp || "",
      org: j.connection?.org || "",
      as: j.connection?.asn ? `AS${j.connection.asn}` : "",
      mobile: Boolean(j.security?.mobile),
      proxy: Boolean(j.security?.proxy),
      hosting: Boolean(j.security?.hosting),
    };
    ipInfoCache.set(key, info);
    return info;
  } catch {
    return null;
  }
}

/** curl 一次，拿状态码、耗时和正文。失败返回 null，不抛。 */
function curlProbe(url, proxy, maxTime = 8) {
  const args = [...connectionArgs(proxy), "-sS", "--max-time", String(maxTime), "-w", "\n__META__%{http_code} %{time_total}", url];
  return new Promise((resolve) => {
    execFile("curl", args, { timeout: (maxTime + 2) * 1000 }, (err, out) => {
      if (err && !out) return resolve(null);
      const i = String(out).lastIndexOf("\n__META__");
      if (i < 0) return resolve(null);
      const [code, t] = String(out).slice(i + 9).trim().split(" ");
      const status = Number(code);
      resolve(status ? { status, ms: Math.round(Number(t) * 1000), body: String(out).slice(0, i) } : null);
    });
  });
}

/** Claude 不服务的地区（官方支持列表之外、最常见的几个） */
const CLAUDE_BLOCKED = new Set(["CN", "HK", "MO", "RU", "BY", "IR", "KP", "SY", "CU"]);

/**
 * 出口体检 —— 站在 Claude 的角度看这个环境：
 *   1. Claude 看到的出口（claude.ai/cdn-cgi/trace，走这个环境的代理）
 *   2. IP 属性（ip-api：归属、运营商、机房 / 代理 / 移动）
 *   3. 风险分（proxycheck.io 免费档的 risk 0–100 + 类型）
 *   4. 连通：claude.ai / api.anthropic.com 延迟，官方状态页
 *   5. 一致性：环境的时区、语言 跟出口所在地对不对得上
 *
 * 信任分是我们按这几项估的，不是 Anthropic 的内部分数 —— 界面上照实说。
 */
ipcMain.handle("account:netReport", async (_e, { id }) => {
  const a = resolveAccount(id);
  let proxy;
  try {
    proxy = await requireListeningRoute(a);
  } catch (error) {
    return { ok: false, reason: error.message };
  }

  const [trace, api, statusPage] = await Promise.all([
    curlProbe("https://claude.ai/cdn-cgi/trace", proxy),
    curlProbe("https://api.anthropic.com/", proxy),
    curlProbe("https://status.claude.com/api/v2/status.json", proxy),
  ]);
  const tr = {};
  if (trace?.body) for (const line of trace.body.split("\n")) {
    const k = line.indexOf("=");
    if (k > 0) tr[line.slice(0, k)] = line.slice(k + 1).trim();
  }
  let ip = tr.ip && isIP(tr.ip) ? tr.ip : null;
  if (!ip) ip = (await acct.checkExitIp(a))?.ip ?? null;
  /**
   * 量不到出口时的说明。
   *
   * 必须说清"测的是这个环境配的那条线路"，不是"你这台电脑现在什么 IP"——
   * 两者不是一回事，混着说会让人以为检测没意义。实际意义很具体：
   * 这个环境开会话时会走这条线路，线路不通就等于开不了。
   */
  if (!ip) {
    const via = a.proxy && a.proxy.protocol !== "none" ? `${a.proxy.host}:${a.proxy.port}` : null;
    /**
     * 分清「端口没开」和「端口开着但出不去」。
     *
     * 之前两种情况都说"端口没开，或者代理软件没运行"，对托管出口尤其误导：
     * 实例可能只是还在启动（几百毫秒到两秒），用户看到"端口没开"会以为要自己去配。
     * 先探一下端口，说话才对得上事实。
     */
    const open = via ? await instanceModule.isListening(Number(a.proxy.port), proxyHost(a.proxy.host)) : false;
    return {
      ok: false,
      /**
       * starting 让界面能把"还在起"和"真的不通"分开说。
       *
       * 托管实例是异步拉起来的，应用刚开那两秒端口确实还没监听 ——
       * 那不是故障，是正常过程。把它显示成红色的「出口不通」，
       * 用户会去排查一个根本不存在的问题。
       */
      starting: Boolean(via) && !open,
      reason: !via
        ? L("直连也连不上外网，先检查本机网络", "Even a direct connection failed. Check this Mac's network first")
        : open
          ? L(
              `线路 ${via} 在监听，但流量出不去 —— 节点可能已失效，换一个节点试试`,
              `${via} is listening but traffic cannot get out — the node may be dead. Try another node.`,
            )
          : L(
              `线路 ${via} 还没开始监听 —— 实例正在启动，或者它已经退出了`,
              `${via} is not listening yet — the instance is still starting, or it has exited`,
            ),
    };
  }

  const [info, risk] = await Promise.all([
    lookupIpInfo(ip, proxy),
    curlProbe(`https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&risk=1&asn=1`, proxy, 6).then((r) => {
      try {
        const j = JSON.parse(r?.body || "");
        const d = j[ip];
        return d ? { risk: Number(d.risk ?? 0), type: d.type || "", proxy: d.proxy === "yes", provider: d.provider || "" } : null;
      } catch {
        return null;
      }
    }),
  ]);

  // 信任分：100 − 风险分，再按标记扣
  let score = risk ? 100 - Math.max(0, Math.min(100, risk.risk)) : 80;
  const flags = [];
  if (risk?.proxy || info?.proxy) {
    score = Math.min(score, 30);
    flags.push(L("被标记为代理 / VPN", "Flagged as proxy / VPN"));
  }
  const hosting = Boolean(info?.hosting) || /hosting|business|data ?cent/i.test(risk?.type || "");
  if (hosting) {
    score -= 15;
    flags.push(L("机房 IP", "Datacenter IP"));
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  const loc = tr.loc || info?.countryCode || "";
  const tz = (a.terminal && a.terminal.tz) || systemTz();
  const lang = (a.terminal && a.terminal.lang) || "en_US.UTF-8";
  const ipTz = info?.timezone || "";
  const zhCountries = new Set(["CN", "TW", "HK", "MO", "SG"]);
  let st = null;
  try {
    st = JSON.parse(statusPage?.body || "").status;
  } catch {
    /* 状态页没拿到 */
  }

  return {
    ok: true,
    ip,
    at: Date.now(),
    info,
    risk,
    score,
    flags,
    kind: risk?.type || (info?.mobile ? "Mobile" : hosting ? "Hosting" : "Residential"),
    claude: {
      loc,
      colo: tr.colo || "",
      supported: loc ? !CLAUDE_BLOCKED.has(loc) : null,
      web: trace ? { ok: true, ms: trace.ms } : { ok: false, ms: 0 },
      api: api ? { ok: true, ms: api.ms } : { ok: false, ms: 0 },
      status: st ? { ok: st.indicator === "none", text: st.description } : null,
    },
    consistency: {
      tz,
      ipTz,
      tzOk: !ipTz || tz === ipTz || offsetOf(tz) === offsetOf(ipTz),
      lang,
      langOk: !info?.countryCode || zhCountries.has(info.countryCode) === /^zh/i.test(lang),
    },
  };
});

/**
 * 本机时区。
 *
 * 以前这里兜底写死 Asia/Shanghai：用户把系统改成洛杉矶，体检仍按上海比对，
 * 于是永远报「时区不一致」——用户点了对齐也白点。
 */
function systemTz() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** 某个时区当前的 UTC 偏移（分钟）。时区名不同但偏移一样的不算不一致 */
function offsetOf(tz) {
  try {
    const s = new Date().toLocaleString("en-US", { timeZone: tz, timeZoneName: "longOffset" });
    const m = s.match(/GMT([+-]\d{2}):?(\d{2})?/);
    if (!m) return 0;
    const sign = m[1].startsWith("-") ? -1 : 1;
    return Number(m[1]) * 60 + sign * Number(m[2] || 0);
  } catch {
    return NaN;
  }
}

/** 在访达里显示一个目录 —— 只允许家目录下的路径 */
ipcMain.handle("shell:reveal", async (_e, p) => {
  if (typeof p !== "string") return false;
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  if (!abs.startsWith(os.homedir())) return false;
  if (!fs.existsSync(abs)) return false;
  await shell.openPath(abs);
  return true;
});

/** 账号的窗口是否还在跑（用于禁止轮换） */

// ─────────────────────────────────────────── 自查：把窗口截图存到文件
//
// 给开发期用的：设置了 CLAUDE_BUDDY_SHOT 就等窗口就绪后截一张存下来。
// 走 capturePage 而不是系统截屏，因为后者会被窗口层级/权限影响。

ipcMain.handle("debug:capture", async (_e, opts) => {
  if (!mainWindow) return null;
  const img = await mainWindow.webContents.capturePage();
  const out = (opts && opts.path) || path.join(os.tmpdir(), "claude-buddy-shot.png");
  fs.writeFileSync(out, img.toPNG());
  return out;
});

/**
 * 布局自检：把窗口调到几种极端尺寸，量有没有横向溢出、
 * 有没有元素被挤出视口、有没有文字被裁掉。
 *
 * 这比肉眼看截图靠谱 —— 溢出经常是 3-5px，肉眼看不出来。
 */
async function auditLayout() {
  const sizes = [
    [1280, 800, "基准"],
    [1000, 640, "最小窗口"],
    [1100, 700, "小笔记本"],
    [1440, 900, "大屏"],
    [1200, 680, "矮窗口"],
  ];

  // 每屏单独量：首页、账号页、抽屉、设置
  const screens = [
    ["home", null],
    ["accounts", `[...document.querySelectorAll('.nv')].find(b => b.textContent.includes('账号'))?.click()`],
    [
      "drawer",
      `(async () => {
        await new Promise(r => setTimeout(r, 300));
        document.querySelector('.ar-more')?.click();
        await new Promise(r => setTimeout(r, 400));
        const t = [...document.querySelectorAll('.drawer-s .det-k')].find(b => /统计体积|重新统计/.test(b.textContent));
        if (t) { t.click(); await new Promise(r => setTimeout(r, 700)); }
      })()`,
    ],
    [
      "settings",
      `(async () => {
        document.querySelector('.ov')?.click();
        await new Promise(r => setTimeout(r, 300));
        [...document.querySelectorAll('.nv')].find(b => b.textContent.includes('设置'))?.click();
      })()`,
    ],
  ];

  const report = [];

  for (const [screenName, action] of screens) {
    if (action) {
      try {
        await mainWindow.webContents.executeJavaScript(`(async () => { ${action} })()`, true);
        await new Promise((r) => setTimeout(r, 900));
      } catch {
        /* 跳过 */
      }
    }

    for (const [w, h, label] of sizes) {
      mainWindow.setSize(w, h);
      await new Promise((r) => setTimeout(r, 450));

      const r = await mainWindow.webContents.executeJavaScript(
        `(() => {
        const docW = document.documentElement.clientWidth;
        const docH = document.documentElement.clientHeight;
        const problems = [];

        if (document.documentElement.scrollWidth > docW + 1) {
          problems.push('文档横向溢出 ' + (document.documentElement.scrollWidth - docW) + 'px');
        }

        const all = document.querySelectorAll('.shell *');
        // 判断元素是否在可滚动祖先里 —— 在可滚动容器里的"超出"是正常滚动，不算缺陷
        const inScroller = (el) => {
          let p = el.parentElement;
          while (p && p !== document.body) {
            const cs = getComputedStyle(p);
            if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 1) return true;
            if (/(auto|scroll)/.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
            p = p.parentElement;
          }
          return false;
        };

        for (const el of all) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed') continue;
          if (rect.right > docW + 1 && !inScroller(el)) {
            problems.push('右溢出: ' + (el.className || el.tagName) + ' +' + Math.round(rect.right - docW) + 'px');
          }
          if (rect.bottom > docH + 1 && !inScroller(el)) {
            problems.push('下溢出: ' + (el.className || el.tagName) + ' +' + Math.round(rect.bottom - docH) + 'px');
          }
        }

        for (const el of document.querySelectorAll('.ck-name, .ck-val, .envbar-name, .an b, .det-kv b, .sim-ax-vals')) {
          const cs = getComputedStyle(el);
          if (el.scrollWidth > el.clientWidth + 2 && cs.textOverflow !== 'ellipsis') {
            problems.push('文字被裁: ' + (el.className || el.tagName));
          }
        }

        const wm = document.querySelector('.wm');
        const wmH = wm ? wm.getBoundingClientRect().height : 0;

        return {
          docW, docH, wmH: Math.round(wmH),
          problems: [...new Set(problems)].slice(0, 6),
          count: problems.length,
        };
      })()`,
        true,
      );

      report.push({ screen: screenName, size: `${w}×${h}`, label, ...r });

      // 只在两头的尺寸存图，中间尺寸没必要
      if ((w === 1000 && h === 640) || (w === 1440 && h === 900)) {
        const img = await mainWindow.webContents.capturePage();
        fs.writeFileSync(
          path.join(process.env.CLAUDE_BUDDY_TOUR_DIR || "/tmp", `${screenName}-${w}x${h}.png`),
          img.toPNG(),
        );
      }
    }
  }

  mainWindow.setSize(1280, 800);
  console.log("[audit]", JSON.stringify(report.filter((r) => r.count > 0), null, 1));
  fs.writeFileSync(
    path.join(process.env.CLAUDE_BUDDY_TOUR_DIR || "/tmp", "layout-audit.json"),
    JSON.stringify(report, null, 2),
  );
  return report;
}

/** 开发期：让渲染层执行一段 JS（用于自动建窗口做端到端自查） */
ipcMain.handle("debug:eval", async (_e, code) => {
  if (!mainWindow) return null;
  return mainWindow.webContents.executeJavaScript(code, true);
});

/**
 * 开发期逐页截图：CLAUDE_BUDDY_TOUR=1 时按脚本切视图并各存一张。
 * 只用来核对设计稿，不在生产路径上。
 */
async function shootTour() {
  const dir = process.env.CLAUDE_BUDDY_TOUR_DIR || "/tmp/nx-tour";
  fs.mkdirSync(dir, { recursive: true });
  const steps = [
    // 1 检查
    ["01-checkup", null],
    [
      "02-create",
      `(() => {
        const next = [...document.querySelectorAll('.ob-acts .btn')].find(b => b.textContent.includes('下一步'));
        if (next && !next.disabled) next.click();
      })()`,
    ],
    // 2 建环境
    [
      "03-env",
      `(async () => {
        const input = document.querySelector('.ob-input');
        if (!input) return 'no-input';
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '巡检环境');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
        const btn = [...document.querySelectorAll('.ob-row .btn')].find(b => b.textContent.includes('新建'));
        if (!btn) return 'no-new-btn';
        btn.click();
        // 等环境真的建出来（列表里出现"~/.claude-"）
        for (let i = 0; i < 40; i++) {
          const items = [...document.querySelectorAll('.ob-item-main small')];
          if (items.some(s => s.textContent.includes('.claude-'))) return 'env-created';
          await new Promise(r => setTimeout(r, 150));
        }
        return 'env-timeout';
      })()`,
    ],
    [
      "04-login",
      `(async () => {
        // React commit 有延迟：多等一拍再点，并且确认页面真的换了
        await new Promise(r => setTimeout(r, 600));
        const before = document.querySelector('.ob-step-name')?.textContent;
        const all = [...document.querySelectorAll('button')];
        const t = all.find(b => /跳过登录|下一步/.test(b.textContent) && !b.disabled);
        if (!t) return 'no-button';
        t.click();
        for (let i = 0; i < 30; i++) {
          const now = document.querySelector('.ob-step-name')?.textContent;
          if (now && now !== before) return 'moved:' + before + '→' + now;
          await new Promise(r => setTimeout(r, 150));
        }
        return 'stuck-at:' + before;
      })()`,
    ],
    [
      "05-network",
      `(async () => {
        // 已经到第 3 步（网络出口），扫一次代理
        document.querySelector('.proxy-scan')?.click();
        await new Promise(r => setTimeout(r, 300));
        return 'step:' + (document.querySelector('.ob-step-name')?.textContent ?? '?');
      })()`,
    ],
    // 等真实探测结果
    ["06-network-scanned", null],
    [
      "07-home",
      `(() => {
        const go = [...document.querySelectorAll('.ob-acts .btn')].find(b => b.textContent.includes('开始使用'));
        if (go) go.click();
      })()`,
    ],
    [
      "08-accounts",
      `[...document.querySelectorAll('.nv')].find((b) => b.textContent.includes('账号'))?.click()`,
    ],
    [
      "09-account-detail",
      `(async () => {
        // 等账号行渲染出来再点，别用固定 sleep 赌时序
        let more = null;
        for (let i = 0; i < 40; i++) {
          more = document.querySelector('.ar-more');
          if (more) break;
          await new Promise(r => setTimeout(r, 150));
        }
        if (!more) return 'no-ar-more:' + [...document.querySelectorAll('.ar')].length;
        more.click();
        for (let i = 0; i < 30; i++) {
          if (document.querySelector('.drawer')) break;
          await new Promise(r => setTimeout(r, 150));
        }
        // 展开痕迹 + 会话
        const clickByText = async (re) => {
          const b = [...document.querySelectorAll('.drawer-s .det-k')].find(x => re.test(x.textContent));
          if (b) { b.click(); await new Promise(r => setTimeout(r, 800)); }
          return Boolean(b);
        };
        const a = await clickByText(/统计体积|重新统计/);
        // 按所在段落找按钮 —— 登录区也有个"刷新"，不能用文字模糊匹配
        let b = false;
        const sessSec = [...document.querySelectorAll('.drawer-s')].find(sec => sec.textContent.includes('历史会话'));
        const sessBtn = sessSec ? sessSec.querySelector('.det-k') : null;
        if (sessBtn) { sessBtn.click(); b = true; await new Promise(r => setTimeout(r, 900)); }
        // 画完这一帧再报，别让调用方抢在渲染前截图
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise(r => setTimeout(r, 500));
        const dr = document.querySelector('.drawer');
        const box = dr ? dr.getBoundingClientRect() : null;
        // 滚到最底部，把"历史会话 / 删除环境"也露出来
        const body = document.querySelector('.drawer-b');
        if (body) body.scrollTop = body.scrollHeight;
        await new Promise(r => setTimeout(r, 400));
        return 'drawer:' + Boolean(dr) + ' size:' + (box ? Math.round(box.width) + 'x' + Math.round(box.height) : '-') + ' traces:' + a + ' sessions:' + b
          + ' scrollH:' + (body ? body.scrollHeight : 0);
      })()`,
    ],
    [
      "10-settings",
      `[...document.querySelectorAll('.nv')].find((b) => b.textContent.includes('设置'))?.click()`,
    ],
    [
      "11-palette",
      `window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',metaKey:true,bubbles:true}))`,
    ],
    [
      "11-dark",
      `(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        [...document.querySelectorAll('.nv')].find((b)=>b.textContent.includes('设置'))?.click();
        await new Promise(r=>setTimeout(r,300));
        [...document.querySelectorAll('.seg button')].find((b)=>b.textContent==='深色')?.click();
        await new Promise(r=>setTimeout(r,300));
        [...document.querySelectorAll('.nv')].find((b)=>b.textContent.includes('账号'))?.click();
      })()`,
    ],
  ];

  for (const [name, code] of steps) {
    if (code) {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => (${code}))()`, true);
        if (r !== undefined) console.log(`[tour] ${name} →`, JSON.stringify(r));
      } catch (err) {
        console.error(`[tour] ${name} 失败:`, err?.message);
      }
      await new Promise((r) => setTimeout(r, 1600));
    }
    // 等登录 PTY 起 shell、跑 rc、打出 URL 并停在 Paste code
    // 建环境要写磁盘 + 更新状态，多等一会再点下一步
    if (name === "03-env") await new Promise((r) => setTimeout(r, 2200));
    if (name === "05-network") await new Promise((r) => setTimeout(r, 5000));
    const img = await mainWindow.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${name}.png`), img.toPNG());
  }
  console.log("[claude-buddy] tour 截图完成:", dir);

  // 几何自检：量关键容器的实际盒子，跟设计稿的数值逐条对
  const geo = await mainWindow.webContents.executeJavaScript(
    `(() => {
      const q = (sel) => document.querySelector(sel);
      const box = (sel) => { const el = q(sel); if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { w: Math.round(r.width), h: Math.round(r.height),
                 left: Math.round(r.left), top: Math.round(r.top),
                 pad: cs.padding, margin: cs.margin, gap: cs.gap, radius: cs.borderRadius }; };
      return {
        vw: innerWidth, vh: innerHeight,
        iconSizes: (() => {
          const seen = new Map();
          document.querySelectorAll('svg').forEach((s) => {
            const r = s.getBoundingClientRect();
            const k = Math.round(r.width);
            seen.set(k, (seen.get(k) || 0) + 1);
          });
          return Object.fromEntries([...seen].sort((a, b) => a[0] - b[0]));
        })(),
        navIcon: (() => { const s = document.querySelector('.nv svg'); if (!s) return null;
          const r = s.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
        sidebar: box('.ws'), lights: box('.lights'), newBtn: box('.new'),
        home: box('.home'), greet: box('.greet'), composer: box('.composer'),
        st: box('.st'), stNav: box('.st-nav'), stBody: box('.st-body'),
        pg: box('.pg'), banner: box('.banner'), ar: box('.ar'),
        sh: box('.sh'), tw: box('.tw'), twbar: box('.tw-bar'),
        insp: box('.insp'), inSection: box('.in-s'), wh: box('.wh'),
      };
    })()`,
    true,
  );
  fs.writeFileSync(path.join(dir, "geometry.json"), JSON.stringify(geo, null, 2));
  console.log("[claude-buddy] 几何:", JSON.stringify(geo));

  app.quit();
}

// ─────────────────────────────────────────── 开发期自动建窗（端到端自查用）
//
// 设了 CLAUDE_BUDDY_E2E_WINDOW 就等窗口就绪后自动建一个终端窗口，
// 用来验证「渲染层 → IPC → 环境组装 → PTY → xterm」整条链。
// 生产环境这个变量不会存在，走不到这里。

function autoWindowIfRequested() {
  const cwd = process.env.CLAUDE_BUDDY_E2E_WINDOW;
  if (!cwd || !mainWindow) return;
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const payload = JSON.stringify({
      id: "w-e2e-" + Date.now().toString(36),
      title: path.basename(cwd) || "demo",
      accountId: "default",
      cwd,
      isolation: "local",
      runsClaude: process.env.CLAUDE_BUDDY_E2E_CLAUDE === "1",
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
    });
    mainWindow.webContents
      .executeJavaScript(
        `(() => {
          const w = ${payload};
          window.__claudeBuddyE2EAddWindow && window.__claudeBuddyE2EAddWindow(w);
          return true;
        })()`,
        true,
      )
      .catch((e) => console.error("[claude-buddy] e2e 建窗失败:", e?.message));
  }, 1200);
}

// ─────────────────────────────────────────── 单实例锁

/**
 * 一个应用只允许开一个。
 *
 * 双击两次图标、或者从 Finder 和 Dock 各开一次，以前会真的起两个应用进程。
 * 后果不是“多一个窗口”这么轻 —— 两个进程会抢同一批资源：
 *   · 两个都会给同一个出口跑 managedBoot，第二个发现端口被占就换一个，
 *     然后重写同一份 config.yaml，其中一个先关就把出口彻底弄断；
 *   · 同一个环境能被两个进程同时 spawn，两个 claude 在同一个 configDir 里写。
 * instances.cjs 那把锁只能看到“另一个应用进程占着这个出口”，但两个应用
 * 各自都往不同的出口上引导时它拦不住 —— 真正的答案是在最前面就不让开第二个。
 *
 * 锁按“用户数据目录”区分：开发版（另一个 userData）可以和安装版同时开，
 * 这是调试时需要的能力；同一个版本自只允许一份。
 *
 * 必须在 whenReady 之前问，否则第二个进程已经把内核、端口、状态文件都读了一遍。
 */
const gotTheLock = app.requestSingleInstanceLock({
  // 手写一份“我是谁”的标识：默认的锁是按 app.getPath("userData") 分的，
  // 而这里要多带一层 isDev，方便开发时同时跑两个构建。
});

if (!gotTheLock) {
  // 已经有一份在跑了：安静退出。已有那份收到 second-instance 会把窗口提到前面。
  app.quit();
} else {
  app.on("second-instance", () => {
    /** 用户又点了一次图标 —— 把他已经开着的窗口拿出来，而不是开第二个 */
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

// ─────────────────────────────────────────── 生命周期

app.whenReady().then(() => {
  /**
   * 没拿到锁的进程已经在上面 quit 了，但 whenReady 仍会触发一次 ——
   * 这里再挡一道，否则它还会去 createWindow、拉起 mihomo、抢端口。
   */
  if (!gotTheLock) return;
  // 开发态 Dock 图标不会自动用打包图标，显式设一次
  if (process.platform === "darwin" && app.dock) {
    const icon = dockIconPath();
    if (icon) {
      try {
        app.dock.setIcon(icon);
      } catch (err) {
        console.error("[claude-buddy] Dock 图标设置失败：", err?.message);
      }
    }
  }

  // 系统主题变化推给渲染层（theme=system 时用）
  nativeTheme.on("updated", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("theme:system", nativeTheme.shouldUseDarkColors);
    }
  });

  buildAppMenu();
  createWindow();
  // 会话空闲判定（完成通知）。主进程自己的定时器，不依赖渲染层是否在前台
  startActivityWatch();
  // 发布源存在才会真的启用；启动几秒后静默查一次，有新版才提示
  updater.init(() => mainWindow);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/** 应用菜单。切语言时重建一次，否则「编辑 / 窗口」要等下次启动才换 */
function buildAppMenu() {
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "ClaudeBuddy",
          submenu: [
            { role: "about" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { type: "separator" },
            { role: "quit" },
          ],
        },
        {
          label: L("编辑", "Edit"),
          submenu: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
        {
          label: L("窗口", "Window"),
          submenu: [
            { role: "minimize" },
            { role: "zoom" },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
      ]),
    );
  }
}

app.on("window-all-closed", () => {
  console.log("[claude-buddy] 所有窗口已关闭，准备退出");
  // 终端宿主：最后一个窗口关掉就该退出，macOS 也这样 ——
  // 留着后台进程跑 PTY 不是这个应用该有的行为
  for (const id of [...terms.keys()]) killTerm(id);
  // 托管出口：mihomo 是我们拉起的子进程，不主动收会变成孤儿一直占着端口
  instanceModule.stopAll();
  stopActivityWatch();
  app.quit();
});

/**
 * 退出前再兜一次底。
 *
 * window-all-closed 在 macOS 的某些退出路径（Cmd+Q / 菜单退出）不会触发，
 * 只在那儿清会漏掉实例。before-quit 是最后一道。
 */
app.on("before-quit", () => {
  for (const { controller } of startingTerms.values()) controller.abort();
  instanceModule.stopAll();
  stopActivityWatch();
});
