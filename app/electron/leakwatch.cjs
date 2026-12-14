/**
 * 运行期直连告警。
 *
 * 环境隔离靠的是「进程愿意遵守 HTTPS_PROXY」：curl、git、python、node（打开
 * NODE_USE_ENV_PROXY 后）都遵守，但这不是操作系统层面的强制。只要客户端某条
 * 路径没走代理、直接连了 api.anthropic.com，那一次请求就带着本机外层 IP 出去了 ——
 * 风控上「一次就够」。所以这里不假设它一定守规矩，而是盯着它的 TCP 连接：
 *
 *   · 回环（127.0.0.1 / ::1）是正常流量 —— 所有请求都先进本机代理端口；
 *   · 配置的代理地址（局域网代理）也算正常；
 *   · 其余任何已建立 / 正在建立的 TCP 连接都是「没走出口」，立刻报出来。
 *
 * 只读不改：这里不阻断连接（那需要防火墙），只保证第一时间让人知道。
 * 也不做 DNS 监控 —— DNS 查询不带账号内容，且 macOS 上由 mDNSResponder 代发。
 */
const { execFile } = require("node:child_process");

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * lsof 的绝对路径。
 *
 * Electron 从 Finder 启动时拿到的 PATH 不一定包含 /usr/sbin；用名字去找，
 * 找不到就静默失败 —— 告警等于没有。macOS 上钉死绝对路径，其他平台退回 PATH。
 */
const DEFAULT_LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/i, "")
    .toLowerCase();
}

/**
 * 从 lsof 输出里挑出「非回环、也不是配置代理」的 TCP 连接。
 *
 * lsof -nP 的远端字段形如 `127.0.0.1:7950`、`160.79.104.10:443`、
 * `[2001:db8::1]:443`；没有 `->` 的是监听/本地套接字，不算。
 * 导出出来是为了能离线用假输出测试，不需要真的发请求。
 */
function directConnections(text, allow = []) {
  const allowed = new Set(
    (allow || []).map((a) => `${normalizeHost(a.host)}:${Number(a.port)}`),
  );
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/TCP\s+\S+->(\[[^\]]+\]|[^\s:]+):(\d+)\s+\(([A-Z_]+)\)/);
    if (!m) continue;
    const host = normalizeHost(m[1]);
    const port = Number(m[2]);
    const state = m[3];
    if (!host || LOOPBACK.has(host)) continue;
    if (allowed.has(`${host}:${port}`)) continue;
    out.push({ host, port, remote: `${host}:${port}`, state });
  }
  return out;
}

/**
 * 盯住一个进程。
 *
 * @param {number} pid
 * @param {{
 *   allow?: {host: string, port: number}[],
 *   onLeak?: (leak: {host: string, port: number, remote: string, state: string, pid: number}) => void,
 *   interval?: number,
 *   lsofBin?: string,
 * }} opts
 * @returns {() => void} 停止函数
 */
function watch(pid, opts = {}) {
  const { allow = [], onLeak = () => {}, interval = 700, lsofBin = DEFAULT_LSOF } = opts;
  if (!pid) return () => {};

  let stopped = false;
  let timer = null;
  /** 同一条远端一分钟内只报一次，避免一个连接刷屏 */
  const lastAlert = new Map();

  const check = () => {
    if (stopped) return;
    execFile(
      lsofBin,
      ["-nP", "-a", "-p", String(pid), "-iTCP"],
      { timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (stopped) return;
        // lsof 没匹配到会以 1 退出，stdout 为空 —— 正常情况，不当错误
        const leaks = directConnections(stdout || "", allow);
        const now = Date.now();
        for (const leak of leaks) {
          const prev = lastAlert.get(leak.remote) || 0;
          if (now - prev < 60000) continue;
          lastAlert.set(leak.remote, now);
          onLeak({ ...leak, pid });
        }
      },
    );
  };

  timer = setInterval(check, interval);
  // 启动后先看一眼：连接可能比第一次轮询还短
  const first = setTimeout(check, 500);

  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    clearTimeout(first);
  };
}

module.exports = { watch, directConnections, normalizeHost };