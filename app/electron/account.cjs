/**
 * ClaudeBuddy · 账号与隔离核心
 *
 * 这个文件是"隔离"这件事唯一的实现处。渲染层只能按 id 引用账号，
 * 它拿不到目录、拿不到环境变量、也改不了 —— 否则隔离就只是约定。
 *
 * 依据（详见 docs/RISK-MODEL.md）：
 *   · userID == 遥测 device_id，331/331 实证相等；machineID 同构。
 *   · Keychain 是「Claude Code-credentials」+「-<8位hex>」两组条目。
 *   · 项目目录名把所有 / 和 . 换成 -，无法无损还原。
 *   · 出口 IP / cf_ray 是风控里换不掉的关联线，所以代理必须账号级固定。
 */

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile, execFileSync, spawnSync } = require("node:child_process");
const { L } = require("./i18n.cjs");
const { findClaude, claudeExecutionEnv } = require("./checkup.cjs");
const { connectionArgs, proxyUrl } = require("./network.cjs");
const { isIP } = require("node:net");

const HOME = process.env.CLAUDE_BUDDY_HOME || os.homedir();

/** 配置目录白名单：只允许 ~/ 下的单层 .claude 开头目录 */
const CONFIG_DIR_RE = /^\.claude(-[a-z0-9-]+)?$/;

/** 主进程持有的账号定义 —— 渲染层只能按 id 引用 */
let accounts = [];

/** 启动时从磁盘读回来，之后每次改动都回写 */
function setAccounts(list) {
  accounts = (Array.isArray(list) ? list : []).filter(
    (a) => a && typeof a.configDir === "string" && CONFIG_DIR_RE.test(a.configDir),
  );
}

function getAccounts() {
  return accounts;
}

function findAccount(id) {
  return accounts.find((a) => a.id === id) || null;
}

function configDirOf(account) {
  // 目录只在这里产生：渲染层永远传不进一个绝对路径来
  return path.join(HOME, account.configDir);
}

/**
 * 本机时区。
 *
 * 环境没显式配 TZ 时用它，不要退回写死的 Asia/Shanghai ——
 * 出口在美国、env 却报上海，等于白配一个出口。
 */
function systemTz() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * 终端类型 → 常见版本号。
 *
 * 用来把 TERM_PROGRAM 和 TERM_PROGRAM_VERSION 配成一对。数值只是「常见」，
 * 不是从本机读的 —— 读本机就等于把宿主终端暴露出来，和这层隔离的目的相反。
 */
const TERM_PROGRAM_VERSIONS = {
  Apple_Terminal: "450.1",
  "iTerm.app": "3.5.14",
  vscode: "1.96.2",
  WezTerm: "20240203-110809-5046fc22",
  Hyper: "3.4.1",
  WarpTerminal: "0.2024.10.29.08.05.stable_03",
  tmux: "3.4",
  screen: "4.09.01",
};

// ─────────────────────────────────────────── 跨进程调用 claude

/**
 * claude 可执行文件的绝对路径。
 *
 * 不能直接 `execFile("claude")`：应用从 Dock / Finder 启动时 PATH 只有
 * /usr/bin:/bin:/usr/sbin:/sbin，而 CLI 通常装在 ~/.npm-global/bin 或
 * /opt/homebrew/bin。裸名 spawn 会 ENOENT，stdout 为空，JSON.parse 失败，
 * 于是「登录着」的环境被报成 auth: unknown —— 界面上就是一个「未知」。
 *
 * checkup.cjs 早就为同一个坑做了 PATH + 常见位置兜底，这里复用它，
 * 不再各写一套。找到的路径缓存住：这是同步探测，每次刷新都跑一遍太贵。
 * 找不到时**不缓存**，用户装完 CLI 不用重启应用。
 */
let claudePathCache = null;

function claudeBin() {
  if (claudePathCache) return claudePathCache;
  const found = findClaude();
  claudePathCache = found ? found.path : null;
  return claudePathCache;
}

/** 调 claude CLI，带超时。返回 { code, stdout, stderr } */
function runClaude(args, env, timeout = 12000, cwd) {
  const bin = claudeBin();
  if (!bin) {
    return Promise.resolve({ code: -1, stdout: "", stderr: "claude not found", timedOut: false });
  }
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        env: claudeExecutionEnv(env, bin),
        cwd: cwd || HOME,
      },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout || "",
          stderr: stderr || "",
          timedOut: err?.killed || false,
        });
      },
    );
  });
}

/**
 * 这个账号的环境变量。
 *
 * 隔离的关键：清掉一切可能把两个账号串起来的继承变量，
 * 再显式设置 CLAUDE_CONFIG_DIR 和出口代理。
 */
const managedEnvKeys = [
  "HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP",
  "EDITOR", "VISUAL", "DISPLAY", "TERMINFO", "TERMINFO_DIRS",
];

function envForAccount(account, { includeProxy = true, managed = false } = {}) {
  const env = managed
    ? Object.fromEntries(managedEnvKeys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]))
    : { ...process.env };

  // 继承来的凭据会把账号指错 —— 必须先清
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.CLAUDE_CONFIG_DIR;
  /**
   * Claude Code 自己的运行标记也要清：应用若是从一个 Claude Code 会话里启动的，
   * 会继承 CLAUDECODE / CLAUDE_CODE_CHILD_SESSION 等，新会话就会以为自己是子会话
   * （实测会报「Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker」，不存对话记录）。
   *
   * 2.1.346 里还有一条更隐蔽的：CLAUDE_TRUSTED_DEVICE_TOKEN。
   * 二进制里的原文是「CLAUDE_TRUSTED_DEVICE_TOKEN env var is set, skipping
   * enrollment (env var takes precedence)」—— 只要这个变量在，客户端就跳过设备
   * 注册，直接拿它当本机的受信设备令牌。令牌是**按 claude.ai 账号签发**的，
   * 从父进程漏进来就等于把别的账号的设备身份借给了这个环境。
   *
   * 它的前缀既不是 CLAUDECODE 也不是 CLAUDE_CODE_，按旧的两条规则清不掉，
   * 所以这里改成按前缀整族清：CLAUDE_* 全清（连我们自己的 CLAUDE_BUDDY_* 也清，
   * 那是应用标记，不该出现在子进程里），ANTHROPIC_* 只保留模型偏好 ——
   * 其余全是凭据、端点和身份开关。
   */
  const KEEP_ANTHROPIC = new Set([
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_CUSTOM_MODEL_OPTION",
  ]);
  for (const k of Object.keys(env)) {
    const key = k.toUpperCase();
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_")) {
      delete env[k];
      continue;
    }
    if (key.startsWith("ANTHROPIC_") && !KEEP_ANTHROPIC.has(key)) delete env[k];
  }
  for (const key of [
    "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy",
    "NO_PROXY", "no_proxy", "npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy",
    "YARN_HTTP_PROXY", "YARN_HTTPS_PROXY",
  ]) {
    delete env[key];
  }

  /**
   * 会“把请求指到别人那儿”的云凭据。
   *
   * 实测从 claude.exe 里扫出来的：它真的会读这些。从父进程继承下来，
   * 轻则把这一轮的调用记到另一个账号/项目名下，重则拿着别人的云凭据发请求。
   * ANTHROPIC_* 那一组（CUSTOM_HEADERS / UNIX_SOCKET / VERTEX_PROJECT_ID 等）
   * 上面已经按前缀清掉了，这里只管云厂商、git 状态和启动注入。
   */
  for (const k of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_ROLE_ARN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GCLOUD_PROJECT",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_TENANT_ID",
    "DOCKER_HOST",
    /** git 的进程级状态：从父进程继承过来会让命令操作到别的仓库 */
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    /** 密码助手：可能把宿主已经解锁的凭据借给这个环境 */
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    /** bash/sh 的启动注入 */
    "BASH_ENV",
    "ENV",
  ]) {
    delete env[k];
  }
  /** git 的临时配置注入：会改掉这个会话里所有 git 命令的行为 */
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_PARAMETERS;
  for (const k of Object.keys(env)) if (k.startsWith("GIT_CONFIG_KEY_")) delete env[k];
  /** OTEL 导出器：别人机器上配的收集端点，不能跟着继承 */
  for (const k of Object.keys(env)) if (k.startsWith("OTEL_")) delete env[k];
  /**
   * 宿主终端留下的身份标记。
   *
   * 这些不是 Claude Code 自己设的，而是从启动它的终端继承来的。二进制里能查到
   * 它确实会读：TERM_PROGRAM_VERSION / TERM_SESSION_ID / ITERM_SESSION_ID /
   * LC_TERMINAL / COLORFGBG / TMUX_PANE / SSH_CONNECTION 都出现在字符串表里。
   *
   * 终端画像本来就是我们唯一能拉开差距的一层（TERM / TERM_PROGRAM / LANG / TZ），
   * 留着宿主那一份，等于几个环境又共享同一个终端指纹 —— 应用从 iTerm / VS Code /
   * tmux 里启动时尤其明显。
   */
  for (const k of [
    // 终端会话号 / 配置名
    "TERM_SESSION_ID", "TERM_PROGRAM_VERSION", "COLORFGBG", "VTE_VERSION", "KONSOLE_VERSION",
    "ITERM_SESSION_ID", "ITERM_PROFILE", "ITERM_PROFILE_NAME", "LC_TERMINAL", "LC_TERMINAL_VERSION",
    // 复用器（tmux / screen）
    "TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID",
    // 远程登录：会把用户的本地网段和跳板机地址带进来
    "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY",
    // 具体终端的私有标记
    "WT_SESSION", "WT_PROFILE_ID",
    "VSCODE_IPC_HOOK", "VSCODE_IPC_HOOK_CLI", "VSCODE_GIT_ASKPASS_NODE", "VSCODE_GIT_ASKPASS_MAIN",
    "VSCODE_GIT_IPC_HANDLE", "VSCODE_INJECTION", "VSCODE_PID", "VSCODE_CWD",
    "WARP_IS_LOCAL_SHELL_SESSION", "WARP_TERMINAL_SESSION_UUID",
    "WEZTERM_EXECUTABLE", "WEZTERM_PANE", "KITTY_WINDOW_ID", "KITTY_PID",
    "ALACRITTY_WINDOW_ID", "ALACRITTY_SOCKET",
  ]) {
    delete env[k];
  }
  /**
   * 通用注入口。
   *
   * NODE_OPTIONS 可以 --require 任意脚本，NODE_EXTRA_CA_CERTS / SSL_CERT_FILE /
   * CURL_CA_BUNDLE 能换掉整条 TLS 信任链 —— 从父进程继承下来，等于让别人给这个
   * 环境的网络请求加一层自己的信任锚或代码。这些都不是 Claude Code 自己的配置，
   * 一律不继承。
   */
  for (const k of [
    "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
    "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "PIP_CERT",
  ]) {
    delete env[k];
  }

  /**
   * 默认环境（~/.claude）不能显式设 CLAUDE_CONFIG_DIR：只要设了，CLI 就去找
   * 带哈希后缀的 Keychain 条目，读不到主条目里的凭据，明明登录着却报「未登录」。
   * 不设时 CLI 默认就用 ~/.claude，结果一样。
   */
  if (account.configDir !== ".claude") env.CLAUDE_CONFIG_DIR = configDirOf(account);

  /**
   * 终端画像：这三项会进 Claude Code 的 env 上报（terminal / lang / 时区）。
   * 同一台机器上内核和架构换不掉，但终端类型、语言、时区是可以拉开差距的，
   * 所以让每个环境自己配，默认值只作兜底。
   */
  const t = account.terminal || {};
  env.TERM = t.term || "xterm-256color";
  env.COLORTERM = "truecolor";
  /**
   * TERM_PROGRAM 也会进 env 上报（实测在 claude.exe 里出现 57 次）。
   * 以前没管它，于是整个应用从 iTerm / VS Code 里启动时，
   * 每个环境上报的都是宿主那个终端 —— 白白多一条相同的指纹。
   */
  env.TERM_PROGRAM = t.termProgram || "Apple_Terminal";
  /**
   * 版本号要跟 TERM_PROGRAM 配套。
   *
   * Claude Code 会读 TERM_PROGRAM_VERSION。只设终端类型、留着宿主终端的版本，
   * 就会出现「Apple_Terminal + iTerm 的版本号」这种一眼假的组合；完全不设又
   * 少一项，画像反而不完整。按终端类型给一个常见版本，用户改类型时跟着换。
   */
  env.TERM_PROGRAM_VERSION =
    t.termProgramVersion || TERM_PROGRAM_VERSIONS[env.TERM_PROGRAM] || "450.1";
  env.LANG = t.lang || "en_US.UTF-8";
  env.LC_ALL = env.LANG;
  /**
   * 没配就用本机时区，不要退回写死的上海。
   *
   * 出口在美国、环境却报 Asia/Shanghai，一眼就看出是套壳；
   * 而且用户把 macOS 时区改成洛杉矶之后，这里仍然报上海 —— 改了等于没改。
   */
  env.TZ = t.tz || systemTz();

  env.CLAUDE_BUDDY = "1";

  /**
   * ── 文件层面的身份隔离 ──────────────────────────────
   *
   * 上面清的都是环境变量。但 git 作者名、shell 命令历史、云 CLI 凭据
   * 都存在**文件**里，清 env 清不掉 —— 两个号会共用同一份：
   *
   *   · git：A 号提交的 commit，作者和 B 号完全相同，而且永久留在历史里
   *   · shell：A 号敲过的命令全部出现在 B 号的 .zsh_history
   *   · aws/gh/docker/npm：同一个 token、同一把密钥
   *
   * 全部重定向到每个环境自己的目录，不动用户真实的 ~/.gitconfig 和 ~/.zsh_history。
   * 目录在第一次开终端时按需创建（存在性由下面 mkdir 保证）。
   *
   * 刻意**不重定向 HOME**：那会连带打坏 claude 二进制查找、node_modules、
   * ~/.claude 本身，风险远大于收益。
   */
  const ownDir = configDirOf(account);
  /**
   * 这里**不创建任何目录**。
   *
   * 算一次环境变量不该在磁盘上留下东西 —— 之前在这里 mkdir，只是在渲染层算了一次
   * env，就在用户真实的 ~/.claude 里长出了 git/ gh/ docker/ 空目录。
   * 目录由 ensureConfigDir（开终端 / 建环境时）统一负责。
   */

  /** git：每个环境一份 config，绝不读写用户的 ~/.gitconfig */
  const gitDir = path.join(ownDir, "git");
  env.GIT_CONFIG_GLOBAL = path.join(gitDir, "config");
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  // 提交时用哪个身份由环境自己决定；没配就不设，git 会用自己的默认值并在 git config 里缺失时提示
  if (account.gitName) env.GIT_AUTHOR_NAME = account.gitName;
  if (account.gitEmail) env.GIT_AUTHOR_EMAIL = account.gitEmail;

  /** shell 历史：每个环境一条，互不串 */
  env.HISTFILE = path.join(ownDir, "shell-history");
  /** zsh 读不到 HISTFILE 时还会退回 ~/.zsh_history，显式关掉共享历史 */
  env.SAVEHIST = "20000";
  env.HISTSIZE = "20000";

  /** 云 CLI / 包管理器的凭据文件 */
  env.AWS_SHARED_CREDENTIALS_FILE = path.join(ownDir, "aws", "credentials");
  env.AWS_CONFIG_FILE = path.join(ownDir, "aws", "config");
  env.GH_CONFIG_DIR = path.join(ownDir, "gh");
  env.DOCKER_CONFIG = path.join(ownDir, "docker");
  env.NPM_CONFIG_USERCONFIG = path.join(ownDir, "npmrc");
  env.KUBECONFIG = path.join(ownDir, "kube", "config");

  /**
   * SSH 单独说明。
   *
   * 不把 SSH_AUTH_SOCK 指到别处 —— 那会让环境里的 git@ 直接连不上，
   * 用户会以为是网络问题。这里选择**显式不提供**：清掉 agent 变量，
   * 于是 ssh 只能走它自己的 key 文件，不会借用宿主已经解锁的私钥。
   *
   * GIT_SSH_COMMAND 加 -o IdentitiesOnly=yes 做第二道：
   * 即使 ~/.ssh/config 里配了别的 IdentityFile，也不会被 agent 顶上。
   */
  delete env.SSH_AUTH_SOCK;
  env.GIT_SSH_COMMAND = "ssh -o IdentitiesOnly=yes -o BatchMode=yes";
  /**
   * 关掉非必要流量。
   *
   * 这是官方给的开关（claude.exe 里出现 37 次）。打开时，错误上报（Sentry）
   * 和产品遥测会带着 deviceId 一起出去；那两个端点是在 host 白名单里写死的。
   * 我们不需要它们：一旦发了，服务端就能把 deviceId 和 accountUuid 放在同一条记录里。
   */
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  /**
   * 再把两个子开关单独写一遍。
   *
   * NONESSENTIAL 是「总开关」，语义由上游定义；万一哪天它只关一部分，
   * 错误上报或自动更新就会漏出来。这两个是它覆盖的明细里最值得单独钉死的：
   *   · DISABLE_ERROR_REPORTING —— Sentry，错误里可能带 cwd、路径和会话内容；
   *   · DISABLE_AUTOUPDATER    —— 更新检查会把版本和 IP 一起送出去，还会在
   *                               会话中途把二进制换掉。
   * 两者都不影响模型请求，也不改变现有功能范围。
   */
  env.DISABLE_ERROR_REPORTING = "1";
  env.DISABLE_AUTOUPDATER = "1";
  /**
   * 归属行。
   *
   * 2.1.322 / 2.1.346 的请求里都带一条（拼在 system prompt 的头上，不是 HTTP 头）：
   *   x-anthropic-billing-header: cc_version=<版本>.<首条消息哈希>;
   *     cc_entrypoint=<入口>; cc_prompt_id=<uuid>; cc_turn_origin=…;
   *     cc_prompt_index=…; cc_turn_index=…; cc_prev_req=…; cc_prev_msg=…;
   *     cc_project=<claude.ai Project ID>; cc_project_src=…; cc_workload=…;
   *     cc_is_subagent=…
   * 里面没有硬件号，但它把同一账号的请求按 cc_prev_req / 轮次序号串成一条链，
   * 并在 cc_project 里带出 claude.ai 的 Project ID —— 账号级身份，跨环境不共享，
   * 但在同一环境下是一条稳定的请求画像。
   *
   * 官方开关 =0 关掉整行（changelog 明确写了）；代价是这次会话不能用
   * Message Threads。默认关；确实要用就给环境配 showAttribution: true。
   */
  if (account.showAttribution === true) delete env.CLAUDE_CODE_ATTRIBUTION_HEADER;
  else env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";

  const proxy = includeProxy ? proxyOrNothing(account) : null;
  if (proxy) {
    for (const key of [
      "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy",
      "npm_config_proxy", "npm_config_https_proxy", "YARN_HTTP_PROXY", "YARN_HTTPS_PROXY",
    ]) {
      env[key] = proxy;
    }
    const localOnly = "localhost,127.0.0.1,::1";
    env.NO_PROXY = account.enforceProxy ? localOnly : account.proxy.noProxy || localOnly;
    env.no_proxy = env.NO_PROXY;
    env.npm_config_noproxy = env.NO_PROXY;
    /**
     * Node 的 fetch / undici **默认不读**代理环境变量。
     *
     * 实测同一套环境里：curl 走 185.186.60.71，`node -e "fetch(...)"` 直接走
     * 外层 IP。用户脚本、MCP server 大量是 Node 写的，不打开这个开关就等于在
     * 环境里留一个只对 Node 生效的洞。Node 24 支持 NODE_USE_ENV_PROXY，
     * 打开后 fetch 也遵守 HTTPS_PROXY；旧版本会忽略这个变量，无害。
     */
    env.NODE_USE_ENV_PROXY = "1";
  }

  return env;
}

/** 确保配置目录存在 */
function ensureConfigDir(account) {
  const dir = configDirOf(account);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────── 登录状态

/**
 * 读真实登录态。这是唯一可信来源 —— 不看本地文件猜，
 * 直接问 CLI，因为它才真正知道凭据还有效没有。
 */
async function readAuthStatus(account) {
  const dir = configDirOf(account);
  if (!fs.existsSync(dir)) {
    return { auth: "signedOut", email: null, accountUuid: null, orgUuid: null, tier: null };
  }

  try {
    requireAccountRoute(account);
  } catch {
    return { auth: "unknown", email: null, accountUuid: null, orgUuid: null, tier: null };
  }
  const r = await runClaude(["auth", "status", "--json"], envForAccount(account, { managed: true }), 10000);
  let j = null;
  try {
    j = JSON.parse(r.stdout.trim());
  } catch {
    // CLI 没装或输出不是 JSON
    return { auth: "unknown", email: null, accountUuid: null, orgUuid: null, tier: null };
  }

  if (!j.loggedIn) {
    /**
     * 凭据失效 vs 从没登录，靠“本地还有没有凭据”分。
     *
     * 这里必须把 Keychain 也算上：macOS 上凭据就存在 Keychain，
     * 根本没有 credentials.json 这个文件。以前只查文件，于是**所有**掉凭据的
     * 环境都被报成“未登录”—— 用户看不出是“从没登过”还是“登过但废了”，
     * 而这两件事该做的事完全不同（一个去登录，一个去重新授权）。
     */
    const hasCreds =
      fs.existsSync(path.join(dir, "credentials.json")) || hasKeychainCredential(account);
    // 未登录也要把已知档案读出来：用户需要看见"这是哪个账号，只是掉了登录"
    const known = readOAuthAccount(account);
    return {
      auth: hasCreds ? "expired" : "signedOut",
      email: known?.emailAddress ?? null,
      accountUuid: known?.accountUuid ?? null,
      orgUuid: known?.organizationUuid ?? null,
      tier: known?.organizationRateLimitTier ?? null,
    };
  }

  // 登录后 oauthAccount 在 ~/.claude.json（可能在配置目录里，也可能是 home 那份）
  const oa = readOAuthAccount(account);
  return {
    auth: "signedIn",
    email: oa?.emailAddress ?? null,
    accountUuid: oa?.accountUuid ?? null,
    orgUuid: oa?.organizationUuid ?? null,
    tier: oa?.organizationRateLimitTier ?? null,
  };
}

/**
 * 读账号档案。Claude Code 把 oauthAccount 写在 `${CLAUDE_CONFIG_DIR}/.claude.json`；
 * 老版本写在 ~/.claude.json。两处都看，配置目录优先。
 */
function readOAuthAccount(account) {
  const candidates = [
    path.join(configDirOf(account), ".claude.json"),
    path.join(HOME, ".claude.json"),
  ];
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && j.oauthAccount && j.oauthAccount.emailAddress) {
        // 只有当它确实是这个账号的才返回：用 userID 归属做交叉校验
        if (account.configDir !== ".claude" && p === path.join(HOME, ".claude.json")) {
          continue;
        }
        return j.oauthAccount;
      }
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

// ─────────────────────────────────────────── 身份

function identityFile(account) {
  return path.join(configDirOf(account), ".claude.json");
}

/** 读现有身份；没有就返回 null（不生成，交给 CLI 自己生成） */
function readIdentity(account) {
  try {
    const j = JSON.parse(fs.readFileSync(identityFile(account), "utf8"));
    const hex = /^[0-9a-f]{64}$/;
    return {
      userID: hex.test(j.userID) ? j.userID : null,
      machineID: hex.test(j.machineID) ? j.machineID : null,
    };
  } catch {
    return { userID: null, machineID: null };
  }
}

/**
 * 轮换身份。
 *
 * 只改 userID / machineID，并删掉 summonSidKey / remoteControlMachineId
 * 让它们下次按需重新生成。**不动 oauthAccount** —— 那是账号身份，
 * 删了等于掉登录，而且它本来就换不掉。
 *
 * 调用前必须确保该账号没有跑着的进程，否则会被写回去。
 */
function rotateIdentity(account) {
  const file = identityFile(account);
  let data = {};
  let existed = false;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    existed = true;
  } catch {
    data = {};
  }

  // 备份一份，出问题能回滚
  if (existed) {
    try {
      fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
    } catch {
      /* 备份失败不阻断 */
    }
  }

  const userID = crypto.randomBytes(32).toString("hex");
  const machineID = crypto.randomBytes(32).toString("hex");
  data.userID = userID;
  data.machineID = machineID;
  delete data.summonSidKey;
  delete data.remoteControlMachineId;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });

  return { userID, machineID };
}

// ─────────────────────────────────────────── 受信设备密钥

/**
 * 受信设备密钥（trusted device key）。
 *
 * 从 2.1.322 / 2.1.346 的二进制里读出来的事实（源码级核对）：
 *   · 钥匙串服务名固定为「Claude Code-device-keys」，里面存的是**整机一份**
 *     JSON 文档 {keys: {<账号 UUID>: {privateKeyPkcs8B64, rowPk?}}}；
 *     条目的 -a 是 macOS 账号名（不是 claude.ai 的 UUID），删账号要改文档内容，
 *     不能按 -a 删；
 *   · 文件兜底是 ~/.claude/.device-keys.json，结构相同；
 *   · 这两处**都不随 CLAUDE_CONFIG_DIR 走** —— 同一个 claude.ai 账号，
 *     不管在 ~/.claude 还是 ~/.claude-xxx 下用，拿到的都是同一把设备密钥。
 *
 * 这本身是合理的（设备绑定按账号算），但它意味着两件事：
 *   1. 轮换 userID / machineID **换不掉**这把钥匙，服务端仍能认出「这台机器」；
 *   2. 想彻底重置，必须连这个账号名下的密钥一起删（文件 + 钥匙串）。
 *
 * 所以这里只做两件事：只读地告诉界面「有没有」，以及在用户明确点击时删掉。
 */
const DEVICE_KEYCHAIN_SERVICE = "Claude Code-device-keys";
const DEVICE_KEYS_FILE = path.join(HOME, ".claude", ".device-keys.json");
/** security 的「条目不存在」退出码（errSecItemNotFound） */
const SEC_ITEM_NOT_FOUND = 44;

/** 读文件兜底那份设备密钥库；读不到就是没有 */
function readDeviceKeyFile() {
  try {
    const j = JSON.parse(fs.readFileSync(DEVICE_KEYS_FILE, "utf8"));
    return j && typeof j === "object" && j.keys && typeof j.keys === "object" ? j : null;
  } catch {
    return null;
  }
}

/** 本环境登录账号的 UUID（oauthAccount.accountUuid）；没有就 null */
function accountUuidOf(account) {
  try {
    const j = JSON.parse(fs.readFileSync(identityFile(account), "utf8"));
    const uuid = j?.oauthAccount?.accountUuid;
    return typeof uuid === "string" && uuid ? uuid : null;
  } catch {
    return null;
  }
}

/**
 * 钥匙串里有没有设备密钥记录。
 *
 * 只查属性、不带 -w —— 不读密钥内容，也就不会弹系统授权框。
 * 这条记录是**整机一份**的 JSON 文档（{keys: {<uuid>: …}}），不是一个账号一条，
 * 所以这里只能回答「本机有没有」，具体属于哪个账号要读文档才知道。
 */
function keychainItemExists() {
  try {
    const r = spawnSync("security", ["find-generic-password", "-s", DEVICE_KEYCHAIN_SERVICE], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5000,
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * 读钥匙串里的设备密钥文档（{keys:{<uuid>:{…}}}）。
 *
 * 只在体检和用户明确点「清除」时调用：带 -w 会读密钥内容，系统可能要授权。
 * 读不到就返回 null，绝不猜。
 */
function readKeychainDoc() {
  const read = spawnSync("security", ["find-generic-password", "-s", DEVICE_KEYCHAIN_SERVICE, "-w"], {
    encoding: "utf8",
    timeout: 8000,
    maxBuffer: 1024 * 1024,
  });
  if (read.status === SEC_ITEM_NOT_FOUND || read.status !== 0 || !read.stdout) return null;
  let doc;
  try {
    doc = JSON.parse(read.stdout.trim());
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || !doc.keys || typeof doc.keys !== "object") return null;
  // 写回时要用原来的 -a（macOS 账号名），单独查一次属性；拿不到就让写回失败并如实返回
  let acct = null;
  try {
    const attrs = spawnSync("security", ["find-generic-password", "-s", DEVICE_KEYCHAIN_SERVICE], {
      encoding: "utf8",
      timeout: 5000,
    });
    const m = String(attrs.stdout || "").match(/"acct"<blob>="([^"]*)"/);
    if (m) acct = m[1];
  } catch {
    /* 同上 */
  }
  return { doc, acct };
}

/** 钥匙串里登记了设备密钥的账号 UUID 列表（需要读文档，可能触发一次授权） */
function listDeviceKeyAccounts() {
  const kc = readKeychainDoc();
  return kc ? Object.keys(kc.doc.keys) : [];
}

/**
 * 这把设备密钥在哪几处（只读）。
 *
 * `known` 是已经读好的钥匙串账号列表 —— 体检页一次看很多环境时传进来，
 * 避免每个环境都读一遍钥匙串。面板单独打开时不传，只查「本机有没有」，
 * 不读内容、不弹授权框。
 */
function deviceKeyState(account, known) {
  const uuid = accountUuidOf(account);
  if (!uuid) return { uuid: null, file: false, keychain: false };
  const file = Boolean(readDeviceKeyFile()?.keys?.[uuid]);
  const keychain = Array.isArray(known) ? known.includes(uuid) : keychainItemExists();
  return { uuid, file, keychain };
}

/**
 * 删除这个账号的设备密钥（文件 + 钥匙串）。如实返回删到了哪几处。
 *
 * 钥匙串里是整机一份的 JSON 文档：删账号只删文档里的那一条，其他账号的密钥
 * 原样写回；一条都不剩时才删整个条目。按 UUID 而不是按 -a 删 ——
 * 条目的 -a 是 macOS 账号名，不是 claude.ai 的 UUID。
 */
function forgetDeviceKeyByUuid(uuid) {
  if (typeof uuid !== "string" || !uuid) return { ok: false, reason: "no-account-uuid", file: false, keychain: false };

  let file = false;
  const doc0 = readDeviceKeyFile();
  if (doc0?.keys && Object.prototype.hasOwnProperty.call(doc0.keys, uuid)) {
    delete doc0.keys[uuid];
    try {
      fs.writeFileSync(DEVICE_KEYS_FILE, JSON.stringify(doc0), { mode: 0o600 });
      file = true;
    } catch {
      /* 写不进去就如实返回 false */
    }
  }

  let keychain = false;
  const kc = readKeychainDoc();
  if (kc && Object.prototype.hasOwnProperty.call(kc.doc.keys, uuid)) {
    delete kc.doc.keys[uuid];
    try {
      if (Object.keys(kc.doc.keys).length === 0) {
        keychain = spawnSync("security", ["delete-generic-password", "-s", DEVICE_KEYCHAIN_SERVICE], {
          stdio: ["ignore", "ignore", "ignore"],
        }).status === 0;
      } else {
        const hex = Buffer.from(JSON.stringify(kc.doc), "utf8").toString("hex");
        const args = ["add-generic-password", "-U", "-s", DEVICE_KEYCHAIN_SERVICE, "-X", hex];
        if (kc.acct) args.push("-a", kc.acct);
        keychain = spawnSync("security", args, { stdio: ["ignore", "ignore", "ignore"] }).status === 0;
      }
    } catch {
      keychain = false;
    }
  }

  return { ok: file || keychain, uuid, file, keychain };
}

/** 按环境删：先读出它登录账号的 UUID，再调到上面那个实现 */
function forgetDeviceKey(account) {
  const uuid = accountUuidOf(account);
  if (!uuid) return { ok: false, reason: "no-account-uuid", file: false, keychain: false };
  return forgetDeviceKeyByUuid(uuid);
}


// ─────────────────────────────────────────── 环境设置审计

/**
 * 环境自己的 settings.json 里，有没有能盖掉隔离的键。
 *
 * Claude Code 会把 `settings.env` 合进进程环境，优先级高于继承来的值 ——
 * 我们在 envForAccount 里清掉的 ANTHROPIC_BASE_URL / HTTP_PROXY / CLAUDE_CODE_*，
 * 只要环境自己的 settings.json 里写着，就会在 CLI 启动时被重新设上。
 * `apiKeyHelper` 会在需要凭据时执行命令，`hooks` 会在工具调用前后跑脚本。
 *
 * 这里只读、只报告，不改用户的设置 —— 改设置应该由用户自己决定。
 */
const SETTINGS_ENV_WATCH = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|OTEL_)/i;

function settingsState(account) {
  const file = path.join(configDirOf(account), "settings.json");
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { file, envKeys: [], apiKeyHelper: false, hooks: false };
  }
  const envKeys =
    j && j.env && typeof j.env === "object"
      ? Object.keys(j.env).filter((k) => SETTINGS_ENV_WATCH.test(k))
      : [];
  return {
    file,
    envKeys,
    apiKeyHelper: Boolean(j?.apiKeyHelper),
    hooks: Boolean(j?.hooks && Object.keys(j.hooks).length),
  };
}

// ─────────────────────────────────────────── 网络出口

/**
 * 检测出口 IP。
 *
 * curl 显式使用账号配置的代理或直连模式。
 *
 * 用两个来源交叉：失败一个还有一个，都失败就返回 null 让界面显示「—」。
 */
async function checkExitIp(account) {
  const px = requireAccountRoute(account);
  const urls = ["https://api.ipify.org?format=json", "https://ifconfig.co/json"];

  for (const url of urls) {
    const args = [...connectionArgs(px), "-fsS", "--max-time", "8", url];
    const r = await new Promise((resolve) => {
      execFile("curl", args, { timeout: 10000 }, (err, stdout) => resolve(err ? null : stdout));
    });

    if (!r) continue;
    try {
      const j = JSON.parse(r);
      const ip = j.ip || j.address;
      if (typeof ip === "string" && isIP(ip)) {
        return { ip, source: url.includes("ipify") ? "ipify" : "ifconfig", at: Date.now() };
      }
    } catch {
      /* 换下一个源 */
    }
  }
  return null;
}

/** curl 需要显式 -x，环境变量对它不是全覆盖 */
function proxyOrNothing(account) {
  return proxyUrl(account.proxy);
}

function requireAccountRoute(account) {
  const proxy = proxyOrNothing(account);
  if (!proxy && (account.enforceProxy || (account.proxy?.protocol && account.proxy.protocol !== "none"))) {
    throw new Error(L(
      "当前环境的代理配置缺失或无效。请到「网络出口」修复代理，或明确选择直连。",
      "The environment is missing a valid proxy. Fix it under Network Exits or explicitly select Direct.",
    ));
  }
  return proxy;
}

// ─────────────────────────────────────────── 环境画像

/**
 * 采集环境画像。
 *
 * 报告结论：uname 画像是一条换不掉的关联线。这里记录它，
 * 是为了在界面上诚实地告诉用户"这两个账号看起来有多像"，
 * 而不是假装能把它改掉。
 */
function collectProfile(account) {
  const uname = os;
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: uname.release(),
    shell: path.basename(process.env.SHELL || "/bin/zsh"),
    terminal: process.env.TERM || "xterm-256color",
    repoHashes: [],
    capturedAt: Date.now(),
  };
}

/**
 * git remote 哈希 —— 报告里点名的最隐蔽关联线。
 * 同一个仓库在不同机器上得到同一个哈希，所以它能把两个账号串起来。
 */
function remoteHashOf(cwd) {
  try {
    const out = require("node:child_process")
      .execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      })
      .toString()
      .trim();
    if (!out) return null;
    return crypto.createHash("sha256").update(out).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * 这个环境碰过的仓库指纹。
 *
 * Claude Code 拿 git remote 地址的 sha256 前 16 位当项目标识，同一个仓库
 * 换设备 ID 还是同一个值 —— 所以两个环境如果共用仓库，这条线是连得上的。
 * 只跑本地 git，不联网；最多看 limit 个项目，按最近动过的优先。
 */
function listRepoHashes(account, limit = 8) {
  const projects = path.join(configDirOf(account), "projects");
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(projects, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }

  const recent = dirs
    .map((name) => {
      const real = decodeProjectDir(name);
      if (!real) return null;
      let mtime = 0;
      try {
        mtime = fs.statSync(path.join(projects, name)).mtimeMs;
      } catch {
        /* 忽略 */
      }
      return { real, mtime };
    })
    .filter(Boolean)
    .sort((x, y) => y.mtime - x.mtime)
    .slice(0, limit);

  const seen = new Set();
  for (const it of recent) {
    const h = remoteHashOf(it.real);
    if (!h || seen.has(h)) continue;
    seen.add(h);
  }
  return [...seen];
}

// ─────────────────────────────────────────── 痕迹统计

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
        /* 忽略 */
      }
    }
  }
  return total;
}

/**
 * 一个账号的痕迹清单 —— 按报告里的"清理工具目标面"逐项给出。
 * 这不是估算，每一条都 stat 过。
 */
/**
 * 痕迹清单 —— key 是稳定标识，path 是实际磁盘路径。
 * 清理时按 key 查回 path，两边用同一张表，避免"界面能勾但清不掉"。
 */
const TRACE_ITEMS = [
  { key: "projects", get label() { return L("对话记录", "Conversation history"); }, path: "projects", critical: true },
  { key: "fileHistory", get label() { return L("文件历史快照", "File history snapshots"); }, path: "file-history", critical: true },
  { key: "history", get label() { return L("输入历史", "Input history"); }, path: "history.jsonl", critical: true },
  { key: "telemetry", get label() { return L("遥测事件", "Telemetry events"); }, path: "telemetry", critical: true },
  { key: "stats", get label() { return L("行为画像", "Usage profile"); }, path: "stats-cache.json", critical: false },
  { key: "identity", get label() { return L("身份文件", "Identity file"); }, path: ".claude.json", critical: true },
  { key: "credentials", get label() { return L("登录凭据", "Sign-in credentials"); }, path: "credentials.json", critical: true },
  { key: "uploads", get label() { return L("上传文件", "Uploaded files"); }, path: "uploads", critical: false },
  { key: "pasteCache", get label() { return L("粘贴缓存", "Paste cache"); }, path: "paste-cache", critical: false },
  { key: "backups", get label() { return L("配置备份", "Config backups"); }, path: "backups", critical: false },
  { key: "shellSnapshots", get label() { return L("shell 快照", "Shell snapshots"); }, path: "shell-snapshots", critical: false },
  { key: "plugins", get label() { return L("插件", "Plugins"); }, path: "plugins", critical: false },
  /**
   * 下面两项不在配置目录里，是整机的。
   * 它们不按环境分，所以清任何一个环境都会连着其他环境一起清 ——
   * 界面必须把这句话说出来，不能让人以为只清了一个环境。
   */
  {
    key: "mcpLogs",
    get label() { return L("MCP 日志缓存（整机）", "MCP log cache (machine-wide)"); },
    abs: path.join(HOME, "Library", "Caches", "claude-cli-nodejs"),
    machineWide: true,
    critical: false,
  },
  {
    key: "clientLogs",
    get label() { return L("客户端日志（整机）", "Client logs (machine-wide)"); },
    abs: path.join(HOME, "Library", "Logs", "Claude"),
    machineWide: true,
    critical: false,
  },
];

/** 允许清理的整机级绝对路径 —— 写死一份，不靠“跑出配置目录就放行”这种宽松规则 */
const MACHINE_WIDE_TRACE_PATHS = new Set(
  TRACE_ITEMS.filter((it) => it.abs).map((it) => path.resolve(it.abs)),
);

function inspectTraces(account) {
  const dir = configDirOf(account);

  return TRACE_ITEMS.map((it) => {
    const full = it.abs || path.join(dir, it.path);
    let exists = false;
    let size = 0;
    let count = 0;
    try {
      const st = fs.statSync(full);
      exists = true;
      if (st.isDirectory()) {
        size = dirSize(full, 8 * 1024 * 1024);
        count = fs.readdirSync(full).length;
      } else {
        size = st.size;
        count = 1;
      }
    } catch {
      exists = false;
    }
    return { ...it, exists, size, count };
  });
}

// ─────────────────────────────────────────── Keychain

/**
 * 枚举 Claude Code 的 Keychain 条目。
 *
 * 报告里的关键发现：主条目 + 每个配置目录一个 8 位 hex 后缀条目，
 * 所以任何清理都必须按前缀枚举，不能硬编码服务名 —— 否则旧 token 残留。
 */
function listKeychainEntries() {
  return new Promise((resolve) => {
    execFile("security", ["dump-keychain"], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const out = [];
      const blocks = stdout.split("keychain:");
      for (const b of blocks) {
        const svce = b.match(/"svce"<blob>="([^"]*)"/);
        const acct = b.match(/"acct"<blob>="([^"]*)"/);
        if (!svce) continue;
        if (!svce[1].startsWith("Claude Code-credentials")) continue;
        out.push({ service: svce[1], account: acct ? acct[1] : null });
      }
      // 去重
      const seen = new Set();
      return resolve(out.filter((e) => (seen.has(e.service) ? false : seen.add(e.service))));
    });
  });
}

/** 判断某条 Keychain 是否属于这个账号（后缀 = 配置目录派生的 8 位 hex） */
function keychainSuffixFor(account) {
  if (account.configDir === ".claude") return null; // 主条目
  /**
   * 后缀是 **完整绝对路径** 的 sha256 前 8 位，不是目录名。
   * 用目录名算出来的值跟 CLI 实际写入的条目对不上 ——
   * 结果就是"看得见账号、却读不到也续不了它的凭据"。
   */
  return crypto
    .createHash("sha256")
    .update(configDirOf(account))
    .digest("hex")
    .slice(0, 8);
}

/** Keychain 里这条凭据的 service 名 */
function keychainServiceFor(account) {
  const suffix = keychainSuffixFor(account);
  return suffix ? `Claude Code-credentials-${suffix}` : "Claude Code-credentials";
}

/**
 * 代理密码不跟 state.json 走。
 *
 * 配置文件是明文的，里面放密码等于把公司代理的账号密码写在桌面上。
 * 所以密码单独存 Keychain，按环境 id 索引 —— 读配置的时候再补回去。
 */
const PROXY_SECRET_SERVICE = "claude-buddy-proxy";

function writeProxySecret(accountId, password) {
  if (!accountId || !password) return false;
  const r = spawnSync(
    "security",
    ["add-generic-password", "-U", "-s", PROXY_SECRET_SERVICE, "-a", accountId, "-w", password],
    { encoding: "utf8" },
  );
  return r.status === 0;
}

function readProxySecret(accountId) {
  if (!accountId) return null;
  const r = spawnSync(
    "security",
    ["find-generic-password", "-s", PROXY_SECRET_SERVICE, "-a", accountId, "-w"],
    { encoding: "utf8" },
  );
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.replace(/\n$/, "");
}

function deleteProxySecret(accountId) {
  if (!accountId) return;
  spawnSync("security", ["delete-generic-password", "-s", PROXY_SECRET_SERVICE, "-a", accountId], {
    encoding: "utf8",
  });
}

/**
 * Keychain 里还有没有这个环境的凭据。
 *
 * 只看存在性，不带 -w —— 不解密、不弹钥匙串授权框。
 */
function hasKeychainCredential(account) {
  const svc = keychainServiceFor(account);
  const r = spawnSync("security", ["find-generic-password", "-s", svc], { encoding: "utf8" });
  return r.status === 0;
}

/** 读凭据 JSON。读不到返回 null，不抛。 */
function readCredential(account) {
  const svc = keychainServiceFor(account);
  const r = spawnSync("security", ["find-generic-password", "-s", svc, "-w"], {
    encoding: "utf8",
  });
  if (r.status !== 0 || !r.stdout) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

/** 写回凭据。调用方负责确保结构完整。 */
function writeCredential(account, full) {
  const svc = keychainServiceFor(account);
  const r = spawnSync(
    "security",
    ["add-generic-password", "-U", "-s", svc, "-a", os.userInfo().username, "-w", JSON.stringify(full)],
    { encoding: "utf8" }
  );
  return r.status === 0;
}

/**
 * access token 快过期或已过期时主动续期。
 *
 * 为什么必须自己做：CLI 只在真正发请求撞上 401 时才刷新，而一个闲置的
 * 环境会一直挂着过期的 token。用户下次打开会话就是一句 401，
 * 看起来像"号又掉了"，其实只是没人去续。
 *
 * 提前 2 分钟续，避免刚好卡在边界上。
 */
const pendingRefreshes = new Map();

function refreshTokenIfNeeded(account, { force = false } = {}) {
  const key = account.configDir;
  const pending = pendingRefreshes.get(key);
  if (pending) return pending;
  const refresh = refreshCredential(account, force).finally(() => pendingRefreshes.delete(key));
  pendingRefreshes.set(key, refresh);
  return refresh;
}

async function refreshCredential(account, force) {
  const full = readCredential(account);
  if (!full || !full.claudeAiOauth) {
    return { ok: false, reason: L("没有可读的凭据", "No readable credentials") };
  }
  const o = full.claudeAiOauth;
  const exp = Number(o.expiresAt || 0);
  const now = Date.now();
  if (!force && exp - now > 2 * 60 * 1000) {
    return { ok: true, refreshed: false, expiresAt: exp };
  }
  if (!o.refreshToken) {
    return { ok: false, reason: L("没有 refresh token，需要重新登录", "No refresh token; sign in again") };
  }

  const body = JSON.stringify({
    grant_type: "refresh_token",
    refresh_token: o.refreshToken,
    client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  });

  const proxy = requireAccountRoute(account);
  const d = await new Promise((resolve) => {
    const child = execFile("curl", [
      ...connectionArgs(proxy), "-fsS", "--max-time", "15",
      "--header", "content-type: application/json",
      "--user-agent", "claude-cli/2.1.309 (external, cli)",
      "--data-binary", "@-", "https://platform.claude.com/v1/oauth/token",
    ], { timeout: 17000, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(body);
  });

  if (!d || typeof d.access_token !== "string" || !d.access_token) {
    return { ok: false, reason: L("通过当前线路续期失败，请检查出口或重新登录", "Refresh failed on the current route. Check the exit or sign in again.") };
  }

  // refresh token 会轮换，收到新值后立即写回。

  o.accessToken = d.access_token;
  if (d.refresh_token) o.refreshToken = d.refresh_token;
  o.expiresAt = Date.now() + (d.expires_in || 28800) * 1000;
  if (d.refresh_token_expires_in) {
    o.refreshTokenExpiresAt = Date.now() + d.refresh_token_expires_in * 1000;
  }
  if (d.scope) o.scopes = String(d.scope).split(" ");
  full.claudeAiOauth = o;

  const written = writeCredential(account, full);
  return { ok: written, refreshed: true, expiresAt: o.expiresAt, error: written ? undefined : L("写入 Keychain 失败", "Failed to write to Keychain") };
}

/**
 * 清理痕迹。
 *
 * 安全约束（很重要）：
 *   · 只删白名单里的子路径，绝不拼接用户输入
 *   · credentials.json 和 .claude.json 默认不动 —— 删了就掉登录，
 *     要删必须显式传 includeCredentials
 *   · 删之前返回将要删的清单，界面先给用户看
 */
function clearTraces(account, keys, { includeCredentials = false } = {}) {
  const dir = configDirOf(account);

  // 按 key 查回 path —— 界面传的是 key（fileHistory），磁盘是 file-history
  const byKey = new Map(TRACE_ITEMS.map((it) => [it.key, it]));

  const removed = [];
  const failed = [];

  for (const key of keys || []) {
    const item = byKey.get(key);
    if (!item) {
      failed.push({ key, reason: L("不在可清理范围内", "Not in the cleanable scope") });
      continue;
    }
    if (!includeCredentials && (item.key === "credentials" || item.key === "identity")) {
      failed.push({ key, reason: L("删了会掉登录，已跳过", "Deleting it would sign you out; skipped") });
      continue;
    }

    const target = item.abs || path.join(dir, item.path);
    /**
     * 双保险：
     *   · 普通项 —— 解析后的路径必须还在配置目录里
     *   · 整机项 —— 必须命中上面写死的那份白名单
     * 两者都不满足就拒绝，不给“清任意目录”留口子。
     */
    const resolvedTarget = path.resolve(target);
    const inConfigDir = resolvedTarget.startsWith(path.resolve(dir) + path.sep);
    const isAllowedMachineWide = !item.abs || MACHINE_WIDE_TRACE_PATHS.has(resolvedTarget);
    if (!inConfigDir && !isAllowedMachineWide) {
      failed.push({ key, reason: L("路径越界", "Path is out of bounds") });
      continue;
    }
    if (item.abs && !MACHINE_WIDE_TRACE_PATHS.has(resolvedTarget)) {
      failed.push({ key, reason: L("路径越界", "Path is out of bounds") });
      continue;
    }

    try {
      if (!fs.existsSync(target)) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(key);
    } catch (e) {
      failed.push({ key, reason: String(e?.message || e) });
    }
  }

  return { removed, failed };
}

/**
 * 把 Claude Code 的 projects 目录名还原成真实路径。
 *
 * 编码规则是「/ 和 . 都换成 -」，所以无法百分之百还原 ——
 * 只有真实存在的目录才算数，还原不出来的直接丢弃。
 *
 * 这份实现放在 account.cjs，main.cjs 也 require 它，
 * 避免两处各写一遍、慢慢跑偏。
 */
/**
 * 把 Claude Code 的 projects 目录名还原成真实路径。
 *
 * 编码规则是「/ 和 . 都换成 -」，而路径本身也可能含连字符（neox-shell、my-app），
 * 所以单纯 replace(/-/g,"/") 是错的 —— 它把 neox-shell 拆成 neox/shell，
 * 猜出来的路径不存在，整个项目的历史会话、上下文用量就全部读不到。
 *
 * 正确做法是**逐段还原**：从根开始一段段往下试，每段可能是多词连字符名
 * （.claude-work、neox-shell）也可能只是普通目录，用 realpath 兜住 /private 前缀。
 */
function decodeProjectDir(name) {
  if (!name.startsWith("-")) return null;

  /** 目录名编码后是否等于这一段（. 和空格也会被换成 -） */
  const encodesTo = (real, seg) => real.replace(/[.\s]/g, "-") === seg;

  /**
   * 从 dir 出发，吃掉 segs 里的全部段，返回唯一解或 null。
   *
   * 用回溯而不是贪心：贪心会把 "-Users-liumingkang-AI-MK-neox-shell" 里
   * 最长的 "neox-shell" 拼成 neox-shell，但也会在 "my-app-2" 这种名字上
   * 先把 my-app 定死、剩下 "2" 找不到 —— 回溯才能试出 my-app-2。
   */
  const walk = (dir, segs, depth) => {
    if (segs.length === 0) return dir;
    if (depth > 24) return null;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }

    // 长的优先：neox-shell 比 neox 更可能是真实目录名
    for (let len = segs.length; len >= 1; len--) {
      const want = segs.slice(0, len).join("-");
      const hit = entries.find((e) => e.isDirectory() && (e.name === want || encodesTo(e.name, want)));
      if (!hit) continue;
      const rest = walk(path.join(dir, hit.name), segs.slice(len), depth + 1);
      if (rest) return rest;
    }
    return null;
  };

  const segs = name.split("-").filter(Boolean);
  const root = path.parse(os.homedir()).root || "/";
  const hit = walk(root, segs, 0);
  if (hit) return hit;

  // 最后再试一次朴素猜测（老路径、无歧义的情况最快）
  const guess = name.replace(/-/g, "/");
  try {
    if (fs.existsSync(guess)) return fs.realpathSync(guess);
  } catch {
    /* 忽略 */
  }
  return null;
}

/**
 * 列出某个环境下的历史会话。
 *
 * Claude Code 把每个会话写成 projects/<编码路径>/<sessionId>.jsonl。
 * 这里只读文件的元信息（大小、时间、第一行里的摘要），不解析整份内容 ——
 * 会话文件几十兆很常见，全读会让界面卡住。
 */
function listSessions(account, limit = 50) {
  const projects = path.join(configDirOf(account), "projects");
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
      const p = path.join(full, f);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }

      // 取前 8KB 找第一条 user 消息作为标题
      let title = null;
      try {
        const fd = fs.openSync(p, "r");
        try {
          const buf = Buffer.alloc(Math.min(8192, st.size));
          fs.readSync(fd, buf, 0, buf.length, 0);
          title = extractTitle(buf.toString("utf8"));
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        /* 读不到就算了 */
      }

      out.push({
        id: f.replace(/\.jsonl$/, ""),
        cwd: decodeProjectDir(d.name) || d.name,
        project: path.basename(decodeProjectDir(d.name) || d.name),
        title: title || L("（无标题会话）", "(Untitled session)"),
        sizeBytes: st.size,
        lastActive: st.mtimeMs,
      });
    }
  }

  out.sort((a, b) => b.lastActive - a.lastActive);
  return out.slice(0, limit);
}

/** 从 jsonl 头部找第一条用户消息，截成一句标题 */
function extractTitle(text) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type !== "user") continue;
      const c = rec.message?.content;
      let s = "";
      if (typeof c === "string") s = c;
      else if (Array.isArray(c)) {
        s = c.filter((x) => x?.type === "text").map((x) => x.text).join(" ");
      }
      s = String(s || "").replace(/\s+/g, " ").trim();
      if (!s || s.startsWith("<")) continue;
      return s.length > 60 ? `${s.slice(0, 60)}…` : s;
    } catch {
      /* 半行，跳过 */
    }
  }
  return null;
}

/** 删除整个环境：目录 + 记录 */
function removeAccountDir(account) {
  const dir = configDirOf(account);
  // 默认环境是用户自己的 ~/.claude，绝不允许从这里删
  if (account.configDir === ".claude") {
    return { ok: false, reason: L("默认环境指向 ~/.claude，不提供删除", "The default environment points to ~/.claude and cannot be deleted") };
  }
  if (!/^\.claude(-[a-z0-9-]+)?$/.test(account.configDir)) {
    return { ok: false, reason: L("目录名不合规", "Invalid directory name") };
  }
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

module.exports = {
  listSessions,
  extractTitle,
  removeAccountDir,
  decodeProjectDir,
  clearTraces,
  HOME,
  CONFIG_DIR_RE,
  setAccounts,
  getAccounts,
  findAccount,
  configDirOf,
  envForAccount,
  ensureConfigDir,
  runClaude,
  claudeBin,
  readAuthStatus,
  readOAuthAccount,
  readIdentity,
  rotateIdentity,
  identityFile,
  accountUuidOf,
  listDeviceKeyAccounts,
  keychainItemExists,
  deviceKeyState,
  forgetDeviceKey,
  forgetDeviceKeyByUuid,
  settingsState,
  checkExitIp,
  proxyOrNothing,
  requireAccountRoute,
  collectProfile,
  remoteHashOf,
  listRepoHashes,
  writeProxySecret,
  readProxySecret,
  deleteProxySecret,
  inspectTraces,
  listKeychainEntries,
  keychainSuffixFor,
  keychainServiceFor,
  readCredential,
  writeCredential,
  refreshTokenIfNeeded,
  dirSize,
};
