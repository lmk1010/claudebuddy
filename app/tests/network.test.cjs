const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { spawnSync, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { test } = require("node:test");
const { connectionArgs, proxyUrl } = require("../electron/network.cjs");

const exec = promisify(execFile);

function mockedModule(name, overrides) {
  const filename = path.join(__dirname, "../electron", name);
  const requireFromFile = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    require: (id) => overrides[id] ?? requireFromFile(id),
    module,
    process,
    URL,
    Buffer,
  }, { filename });
  return module.exports;
}

function loopback(t, handler) {
  const server = http.createServer(handler);
  t.after(() => server.close());
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

test("curl cannot bypass the chosen proxy through NO_PROXY or a user curl config", async (t) => {
  if (spawnSync("curl", ["--version"]).status !== 0) return t.skip("curl unavailable");
  const direct = await loopback(t, (_req, res) => res.end("explicit direct"));
  const proxy = await loopback(t, (_req, res) => res.end("explicit proxy"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "neox-test-curl-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, ".curlrc"), 'noproxy = "*"\n');
  const io = { env: { ...process.env, CURL_HOME: home, NO_PROXY: "*", no_proxy: "*", http_proxy: proxy } };

  const curl = (via) => exec("curl", [...connectionArgs(via), "-fsS", "--max-time", "2", direct], io);
  assert.equal((await curl(proxy)).stdout, "explicit proxy");
  assert.equal((await curl(null)).stdout, "explicit direct");
  await assert.rejects(curl("http://127.0.0.1:0"));
});

test("IPv6 proxy host and authentication are encoded, with remote DNS for SOCKS", () => {
  const url = proxyUrl({ protocol: "socks5", host: "::1", port: 1080, username: "u@x", password: "p:/@" });
  assert.equal(url, "socks5://u%40x:p%3A%2F%40@[::1]:1080");
  assert.deepEqual(connectionArgs(url), ["-q", "--noproxy", "", "--proxy", url.replace("socks5:", "socks5h:")]);
  assert.equal(proxyUrl({ protocol: "http", host: "127.0.0.1", port: 65536 }), null);
});

test("a proxy network test sends both IP probes through the selected proxy and skips local DNS", async () => {
  const seen = [];
  let dnsCalls = 0;
  const { run } = mockedModule("nettest.cjs", {
    "node:dns": { lookup: (_host, _opts, callback) => { dnsCalls++; callback(null, []); } },
    "node:child_process": {
      execFile: (bin, args, _opts, callback) => {
        if (bin === "scutil") return callback(null, "");
        seen.push(args);
        const url = args.at(-1);
        if (url === "https://api6.ipify.org") return callback(null, "203.0.113.21");
        if (url === "https://api.ipify.org") return callback(null, "203.0.113.20");
        if (url.includes("/resolve?")) return callback(null, '{"Answer":[]}');
        return callback(null, "0.01 0.02 0.03 0.04 0.05 200 203.0.113.2 0 2");
      },
    },
  });
  const route = await run({ proxy: "http://u:secret@127.0.0.1:9090", label: "Proxy", rounds: 2 });
  assert.equal(route.route.proxy, "127.0.0.1:9090");
  assert.equal(route.exits.ipv4, "203.0.113.20");
  assert.equal(route.exits.ipv6, null);
  assert.equal(dnsCalls, 0);
  assert.ok(seen.length > 2 && seen.every((args) => args[4] === "http://u:secret@127.0.0.1:9090"));
  assert.ok(seen.some((args) => args.at(-1) === "https://api6.ipify.org" && !args.includes("-6")));

  seen.length = 0;
  await run({ proxy: null, label: "Direct", rounds: 2 });
  assert.equal(dnsCalls, 3);
  assert.ok(seen.every((args) => args[1] === "--noproxy" && args[2] === "*" && !args.includes("--proxy")));
});

test("OAuth refresh uses the chosen proxy and never falls back or duplicates refresh", async () => {
  const requests = [];
  let writes = 0;
  const { refreshTokenIfNeeded, requireAccountRoute } = mockedModule("account.cjs", {
    "node:child_process": {
      spawnSync: (_bin, args) => {
        if (args[0] === "add-generic-password") writes++;
        return { status: 0, stdout: '{"claudeAiOauth":{"refreshToken":"test-refresh-token"}}' };
      },
      execFile: (_bin, args, _opts, callback) => {
        const request = { args, body: "" };
        requests.push(request);
        return { stdin: {
          on() {},
          end(body) {
            request.body = body;
            queueMicrotask(() => callback(null, '{"access_token":"updated","refresh_token":"rotated"}'));
          },
        } };
      },
    },
  });

  const strict = { configDir: ".claude-test", enforceProxy: true, proxy: { protocol: "none" } };
  await assert.rejects(refreshTokenIfNeeded(strict));
  assert.equal(requests.length, 0);
  assert.equal(requireAccountRoute({ ...strict, enforceProxy: false }), null);
  assert.throws(() => requireAccountRoute({ ...strict, enforceProxy: false, proxy: { protocol: "http" } }));

  const proxied = { ...strict, proxy: { protocol: "http", host: "127.0.0.1", port: 8123 } };
  const result = await Promise.all([refreshTokenIfNeeded(proxied), refreshTokenIfNeeded(proxied, { force: true })]);
  assert.equal(requests.length, 1);
  assert.equal(writes, 1);
  assert.ok(result.every((entry) => entry.ok && entry.refreshed));
  assert.equal(requests[0].args[4], "http://127.0.0.1:8123");
  assert.ok(!requests[0].args.join(" ").includes("test-refresh-token"));
  assert.equal(JSON.parse(requests[0].body).refresh_token, "test-refresh-token");
});
