/**
 * 登录用的浏览器：探测本机装了哪些、各有哪些用户资料，并按用户的选择打开授权链接。
 *
 * 为什么要选：Claude 的网页授权会用浏览器里「已经登着的那个号」。
 * Chrome 里常常同时有好几个谷歌账号的用户资料，或者用户只想在无痕窗口里登 ——
 * 交给系统默认浏览器就只能碰运气。
 *
 * 渲染层只拿到选项 id 和显示文字，真正的命令行参数只在这里拼，不从外面收。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { L } = require("./i18n.cjs");

const SUPPORT = path.join(os.homedir(), "Library", "Application Support");

/** Chromium 系：数据目录里的 Local State 记着全部用户资料 */
const CHROMIUM = [
  { key: "chrome", name: "Chrome", app: "Google Chrome", data: "Google/Chrome", privFlag: "--incognito", get privName() { return L("无痕窗口", "Incognito window"); } },
  { key: "edge", name: "Edge", app: "Microsoft Edge", data: "Microsoft Edge", privFlag: "--inprivate", get privName() { return L("InPrivate 窗口", "InPrivate window"); } },
  { key: "brave", name: "Brave", app: "Brave Browser", data: "BraveSoftware/Brave-Browser", privFlag: "--incognito", get privName() { return L("无痕窗口", "Incognito window"); } },
  { key: "chromium", name: "Chromium", app: "Chromium", data: "Chromium", privFlag: "--incognito", get privName() { return L("无痕窗口", "Incognito window"); } },
];

function appInstalled(app) {
  return [path.join("/Applications", `${app}.app`), path.join(os.homedir(), "Applications", `${app}.app`)].some((p) =>
    fs.existsSync(p),
  );
}

function chromiumProfiles(b) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(SUPPORT, b.data, "Local State"), "utf8"));
    const cache = st?.profile?.info_cache || {};
    const order = st?.profile?.profiles_order || Object.keys(cache);
    return order
      .filter((dir) => cache[dir])
      .map((dir) => ({ dir, name: cache[dir].name || dir, email: cache[dir].user_name || "" }));
  } catch {
    return [];
  }
}

/**
 * 默认的登录浏览器。
 *
 * 不能用“系统默认浏览器”。
 *
 * 那是拿用户日常在用的那个窗口去开 OAuth：里面躺着 Gmail、Claude 网页版、
 * 各种已经登着的账号。一次授权就把“这个人平时的身份”和“这个刚建出来的环境”
 * 绑到一起 —— 服务端看到的不是新机器，是一个老用户又开了一个号。
 * 多环境隔离花的那一大堆功夫，在点“登录”这一下就被抹平了。
 *
 * 首选隐私窗口（不带任何已登录账号），没有就退到“复制链接”让用户自己选。
 */
function defaultLoginBrowser() {
  // 任选一条可用的隐私窗口即可 —— 不需要挑牌子，只要不带已有登录态
  for (const b of CHROMIUM) {
    if (appInstalled(b.app)) return `${b.key}:private`;
  }
  if (appInstalled("Firefox")) return "firefox:private";
  // 一个 Chromium 系都没有：让用户自己粘到他认为干净的地方
  return "copy";
}

/**
 * 全部可选项。分组：隐私窗口（推荐）→ 系统默认 → 各浏览器的用户资料 → 兜底（复制链接）。
 * @returns {{ id: string, label: string, sub: string, group: string, private?: boolean }[]}
 */
function list() {
  const out = [{ id: "system", label: L("系统默认浏览器", "System default browser"), sub: L("带着你平时登录的账号，不推荐", "Carries your usual signed-in accounts, not recommended"), group: "default" }];
  const privs = [];
  for (const b of CHROMIUM) {
    if (!appInstalled(b.app)) continue;
    const profiles = chromiumProfiles(b);
    if (profiles.length <= 1) {
      out.push({ id: `${b.key}:${profiles[0]?.dir ?? "Default"}`, label: b.name, sub: profiles[0]?.email ?? "", group: "browser" });
    } else {
      for (const p of profiles) out.push({ id: `${b.key}:${p.dir}`, label: `${b.name} · ${p.name}`, sub: p.email, group: "browser" });
    }
    privs.push({ id: `${b.key}:private`, label: `${b.name} ${b.privName}`, sub: L("不带任何已登录的账号", "No signed-in accounts"), group: "private", private: true });
  }
  if (appInstalled("Firefox")) {
    out.push({ id: "firefox", label: "Firefox", sub: "", group: "browser" });
    privs.push({ id: "firefox:private", label: L("Firefox 隐私窗口", "Firefox private window"), sub: L("不带任何已登录的账号", "No signed-in accounts"), group: "private", private: true });
  }
  if (appInstalled("Arc")) out.push({ id: "arc", label: "Arc", sub: "", group: "browser" });
  if (fs.existsSync("/Applications/Safari.app")) out.push({ id: "safari", label: "Safari", sub: "", group: "browser" });
  out.push(...privs);
  out.push({ id: "copy", label: L("复制登录链接", "Copy sign-in link"), sub: L("自己粘到任意浏览器", "Paste it into any browser yourself"), group: "copy" });
  /**
   * 隐私窗口提到数组最前面。
   *
   * 这个顺序就是推荐顺序：第一项是它，就是让用户默认看到“干净的那个”。
   * 系统默认浏览器排在它后面，并且明说了它带着已有账号。
   */
  const privStart = out.findIndex((x) => x.group === "private");
  if (privStart > 0) {
    const privs2 = out.filter((x) => x.group === "private");
    const rest = out.filter((x) => x.group !== "private");
    return [...privs2, ...rest];
  }
  return out;
}

/**
 * 浏览器允许接收的代理地址。
 *
 * Chromium 的 --proxy-server **不支持** URL 里的用户名密码：带 @ 的地址会被
 * 当成畸形参数。所以有认证的代理直接不传，宁可不改，也不要传一个必然失败的参数。
 * 同时把字符集卡死，避免把外来字符串拼进命令行参数。
 */
function safeProxy(proxy) {
  const s = String(proxy || "").trim();
  if (!/^(https?|socks5):\/\/[a-z0-9._:[\]-]+$/i.test(s)) return null;
  return s;
}

/** 传进来的资料目录只允许它是个绝对路径，别无脑信任 */
function safeDir(dir) {
  const s = String(dir || "");
  return path.isAbsolute(s) && !s.includes("\n") && !s.includes("\0") ? s : null;
}

/**
 * 把选项 id 翻成 `open` 的参数。认不出的 id 一律当系统默认，绝不拼外来字符串。
 *
 * opts.proxy / opts.profileDir 是给登录用的：
 *   · proxy —— 让授权页也从**这个环境的出口**出去。不然登录那一下用的是本机
 *     IP，API 请求却从住宅出口走，服务端看到的是两条线在同一时刻拼起来。
 *   · profileDir —— 隐私窗口再套一个一次性资料目录，保证这次登录真的从零开始
 *     （同一个 Chrome 实例里点 --incognito 也可能带上已有会话的痕迹）。
 * 两者都只有 Chromium 系支持；Firefox / Safari 没有等价的命令行开关，保持原样。
 */
function openArgs(id, url, opts = {}) {
  if (id === "safari") return ["-a", "Safari", url];
  if (id === "arc") return ["-a", "Arc", url];
  if (id === "firefox") return ["-a", "Firefox", url];
  if (id === "firefox:private") return ["-na", "Firefox", "--args", "-private-window", url];
  const [key, rest] = String(id).split(":");
  const b = CHROMIUM.find((x) => x.key === key);
  if (b && rest) {
    const proxy = safeProxy(opts.proxy);
    const flags = proxy ? [`--proxy-server=${proxy}`] : [];
    if (rest === "private") {
      const dir = safeDir(opts.profileDir);
      return ["-na", b.app, "--args", b.privFlag, ...(dir ? [`--user-data-dir=${dir}`] : []), ...flags, url];
    }
    // 资料目录名只认 Local State 里真实存在的，防止被塞进奇怪的参数
    if (chromiumProfiles(b).some((p) => p.dir === rest)) return ["-na", b.app, "--args", `--profile-directory=${rest}`, ...flags, url];
  }
  return [url];
}

function open(id, url, opts = {}) {
  return new Promise((resolve) => {
    execFile("open", openArgs(id, url, opts), { timeout: 8000 }, (err) => resolve(!err));
  });
}

/**
 * 给 CLI 用的 BROWSER 钩子：CLI 想开浏览器时调用它，它只把链接写进文件，
 * 由主进程读到后按用户选的浏览器打开。脚本放在应用数据目录，每次启动覆盖一遍。
 */
function ensureHook(userData) {
  const p = path.join(userData, "login-browser-hook.sh");
  const body = '#!/bin/sh\n# ClaudeBuddy：把登录链接交给应用，由应用按你选的浏览器打开\nprintf \'%s\\n\' "$1" >> "$CLAUDE_BUDDY_URL_FILE"\n';
  try {
    if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== body) fs.writeFileSync(p, body, { mode: 0o755 });
    fs.chmodSync(p, 0o755);
  } catch {
    /* 写不了就退回系统默认浏览器 */
  }
  return p;
}

module.exports = { list, open, openArgs, ensureHook, defaultLoginBrowser };
