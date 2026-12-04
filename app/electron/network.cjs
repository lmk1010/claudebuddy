const { isIP } = require("node:net");

const protocols = new Set(["http", "https", "socks5", "socks5h"]);

function proxyHost(host) {
  return typeof host === "string" ? host.trim().replace(/^\[(.*)\]$/, "$1") : "";
}

function proxyUrl(proxy) {
  if (!proxy || !protocols.has(proxy.protocol)) return null;
  const host = proxyHost(proxy.host);
  const port = Number(proxy.port);
  if ((!isIP(host) && !/^[a-z0-9_][a-z0-9_.-]*$/i.test(host)) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const address = isIP(host) === 6 ? `[${host}]` : host;
  const auth = proxy.username || proxy.password
    ? `${encodeURIComponent(proxy.username || "")}:${encodeURIComponent(proxy.password || "")}@`
    : "";
  return `${proxy.protocol}://${auth}${address}:${port}`;
}

function connectionArgs(proxy) {
  // Curl reads .curlrc unless -q is its first argument. NO_PROXY can override even --proxy.
  if (!proxy) return ["-q", "--noproxy", "*"];
  // Resolve destination names at the SOCKS proxy, not with the system resolver.
  return ["-q", "--noproxy", "", "--proxy", proxy.replace(/^socks5:\/\//, "socks5h://")];
}

module.exports = { connectionArgs, proxyHost, proxyUrl };
