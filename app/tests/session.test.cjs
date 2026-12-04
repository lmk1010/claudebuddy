const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const network = require("../electron/network.cjs");

const sessionId = "bb2f7e31-1f9e-493d-819b-3d4e50f33a21";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-session-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fakeCli = path.join(home, "fake-cli");
  fs.writeFileSync(fakeCli, '#!/bin/sh\nprintf "%s|%s|%s|%s" "$CLAUDE_CONFIG_DIR" "$HTTPS_PROXY" "$GH_TOKEN" "$NPM_TOKEN"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(home, ".zshrc"), 'export CLAUDE_CONFIG_DIR=/wrong\nexport HTTPS_PROXY=http://wrong.invalid:1234\n');
  const process = {
    env: {
      HOME: home, CLAUDE_BUDDY_HOME: home, ZDOTDIR: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh",
      CLAUDE_CONFIG_DIR: "/wrong", HTTPS_PROXY: "http://wrong.invalid:1234", GH_TOKEN: "fake-gh", NPM_TOKEN: "fake-npm",
    },
    platform: os.platform(),
  };
  const homeModule = { ...os, homedir: () => home };
  const l = (zh, en) => en;
  const empty = () => {};
  const commands = [];
  const gitClones = [];
  const authChecks = [];
  const checks = [];
  const handlers = new Map();
  let cloneCallback = null;
  let pid = 100;
  const subprocesses = {
    execFile(file, args, opts, cb) {
      if (file === fakeCli) {
        assert.deepEqual(Array.from(args), ["auth", "status", "--json"]);
        authChecks.push(opts.env);
        cb(null, '{"loggedIn":true}', "");
        return;
      }
      assert.equal(file, "/usr/bin/git", "unexpected subprocess");
      assert.equal(args[0], "clone");
      assert.equal(cloneCallback, null, "only one clone should be in flight");
      gitClones.push({ args, opts });
      cloneCallback = cb;
      opts.signal.addEventListener("abort", () => {
        if (cloneCallback !== cb) return;
        cloneCallback = null;
        cb(new Error("cancelled"));
      }, { once: true });
    },
    spawnSync() {
      throw new Error("system credential tools must not run in this test");
    },
  };
  const electron = {
    app: {
      commandLine: { appendSwitch: empty },
      getPath: () => home,
      requestSingleInstanceLock: () => true,
      on: empty,
      whenReady: () => ({ then: empty }),
    },
    ipcMain: {
      handle: (name, fn) => handlers.set(name, fn),
      on: (name, fn) => handlers.set(name, fn),
    },
  };
  function load(name, overrides) {
    const filename = path.join(__dirname, "../electron", name);
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module, process, __dirname: path.dirname(filename), URL, AbortController, Buffer,
      setTimeout, clearTimeout, console,
      require(id) {
        if (Object.hasOwn(overrides, id)) return overrides[id];
        if (id === "node:os") return homeModule;
        if (id === "node:child_process") return subprocesses;
        if (id.startsWith("node:")) return require(id);
        if (id === "./network.cjs") return network;
        if (id === "./i18n.cjs") return { L: l };
        if (id.startsWith("./")) return {};
        throw new Error(`unexpected module ${id}`);
      },
    }, { filename });
    return module.exports;
  }
  const checkup = { findClaude: () => ({ path: fakeCli }), claudeExecutionEnv: (env) => env };
  const accountModule = load("account.cjs", { "./checkup.cjs": checkup });
  accountModule.refreshTokenIfNeeded = async () => ({ ok: true });
  load("main.cjs", {
    electron,
    "./account.cjs": accountModule,
    "./checkup.cjs": checkup,
    "./proxydetect.cjs": { isListening: async (port, host) => { checks.push({ port, host }); return true; } },
    "@lydell/node-pty": {
      spawn(file, args, options) {
        assert.equal(file, fakeCli, "only the fixture CLI may be launched");
        commands.push({ file, args, options });
        const listeners = new Set();
        return {
          pid: ++pid,
          onData: empty,
          onExit(cb) { listeners.add(cb); return { dispose: () => listeners.delete(cb) }; },
          kill() { for (const cb of listeners) cb({ exitCode: 0 }); },
        };
      },
    },
  });
  const invoke = (name, ...args) => handlers.get(name)(null, ...args);
  const direct = { protocol: "none", host: "", port: 0 };
  const account = { id: "fixture", configDir: ".claude-fixture", proxy: direct };
  const setAccount = (patch = {}) => invoke("state:save", { accounts: [{ ...account, ...patch }], exits: [] });
  setAccount();
  const spawn = (opts = {}) => invoke("term:spawn", {
    id: "window-one", account: account.id, cwd: home, cols: 80, rows: 24, command: "claude", sessionId, ...opts,
  });
  return {
    home, account, invoke, setAccount, spawn, commands, gitClones, checks, authChecks,
    finishClone(error) {
      const cb = cloneCallback;
      cloneCallback = null;
      cb(error);
    },
  };
}

test("direct and proxied Claude start the fixture executable with a filtered environment", async (t) => {
  const f = fixture(t);
  assert.equal((await f.spawn()).ok, true);
  f.setAccount({ proxy: { protocol: "http", host: "127.0.0.1", port: 8123 }, enforceProxy: true });
  assert.equal((await f.spawn({ id: "window-two" })).ok, true);
  assert.deepEqual(f.checks, [{ port: 8123, host: "127.0.0.1" }, { port: 8123, host: "127.0.0.1" }]);
  const outputs = f.commands.map(({ file, args, options }) => {
    const result = spawnSync(file, args, { ...options, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  });
  const config = path.join(f.home, f.account.configDir);
  assert.deepEqual(outputs, [`${config}|||`, `${config}|http://127.0.0.1:8123||`]);
  assert.equal(f.commands[0].options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(f.commands[0].options.env.ZDOTDIR, undefined);
});

test("route display follows the launched process, and restart can resume the same saved conversation", async (t) => {
  const f = fixture(t);
  f.setAccount({ proxy: { protocol: "http", host: "::1", port: 8123 } });
  assert.equal((await f.spawn()).ok, true);
  f.setAccount({ proxy: { protocol: "http", host: "::1", port: 8124 } });
  let [row] = f.invoke("term:activity");
  assert.equal(row.route.changed, true);
  assert.equal(row.route.proxy.host, "::1");
  assert.equal(row.route.proxy.port, 8123);
  assert.equal(await f.invoke("term:stop", "window-one"), true);
  const projects = path.join(f.home, f.account.configDir, "projects", "fixture-project");
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, `${sessionId}.jsonl`), "{}\n");
  assert.equal((await f.spawn({ resumeIfPresent: true })).ok, true);
  assert.deepEqual(Array.from(f.commands[1].args), ["--resume", sessionId]);
  [row] = f.invoke("term:activity");
  assert.equal(row.route.changed, false);
  assert.equal(row.route.proxy.port, 8124);
});

test("a switch after route confirmation cannot start the CLI or use the new route for probing", async (t) => {
  const f = fixture(t);
  f.setAccount({ proxy: { protocol: "http", host: "127.0.0.1", port: 8123 } });
  const result = await f.spawn({ expectedRoute: f.account });
  assert.equal(result.ok, false);
  assert.match(result.error, /exit changed/i);
  assert.equal(f.commands.length, 0);
  assert.equal(f.checks.length, 0);
});

test("a missing project folder does not silently launch in the home folder", async (t) => {
  const f = fixture(t);
  f.setAccount({ proxy: { protocol: "http", host: "127.0.0.1", port: 8123 } });
  const result = await f.spawn({ cwd: path.join(f.home, "missing") });
  assert.equal(result.code, "missingFolder");
  assert.equal(f.commands.length, 0);
  assert.equal(f.checks.length, 0);
});

test("a session login check receives the configured proxy and skips an invalid route", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, f.account.configDir));
  f.setAccount({ proxy: { protocol: "http", host: "127.0.0.1", port: 8123 }, enforceProxy: true });
  assert.equal((await f.invoke("account:status", { id: f.account.id })).auth, "signedIn");
  assert.equal(f.authChecks[0].HTTPS_PROXY, "http://127.0.0.1:8123");
  assert.equal(f.authChecks[0].GH_TOKEN, undefined);
  f.setAccount({ enforceProxy: true });
  assert.equal((await f.invoke("account:status", { id: f.account.id })).auth, "unknown");
  assert.equal(f.authChecks.length, 1);
});

test("a clone belongs to one window and a route change does not repeat a completed clone", async (t) => {
  const f = fixture(t);
  const cwd = path.join(f.home, "fixture-repo");
  const options = { cwd, cloneUrl: "https://repo.invalid/fixture-repo.git" };
  const first = f.spawn(options);
  const duplicate = f.spawn(options);
  await new Promise(setImmediate);
  assert.equal(f.gitClones.length, 1);
  assert.equal(f.commands.length, 0);
  assert.deepEqual(Array.from(f.gitClones[0].args), ["clone", "--quiet", "--", options.cloneUrl, cwd]);
  f.setAccount({ proxy: { protocol: "http", host: "127.0.0.1", port: 8123 } });
  fs.mkdirSync(cwd);
  f.finishClone(null);
  const results = await Promise.all([first, duplicate]);
  assert.ok(results.every((r) => !r.ok && r.cloned));
  assert.equal(f.commands.length, 0);
  assert.equal((await f.spawn(options)).ok, true);
  assert.equal(f.gitClones.length, 1);
  assert.equal(f.commands[0].options.cwd, cwd);
  assert.deepEqual(Array.from(f.commands[0].args), ["--session-id", sessionId]);
});

test("failed clone is retryable without opening Claude or exposing Git diagnostics", async (t) => {
  const f = fixture(t);
  const cwd = path.join(f.home, "fixture-repo");
  const options = { cwd, cloneUrl: "https://repo.invalid/fixture-repo.git" };
  f.setAccount({ proxy: { protocol: "socks5", host: "::1", port: 8123 }, enforceProxy: true });
  const failure = f.spawn(options);
  await new Promise(setImmediate);
  assert.equal(f.gitClones[0].opts.env.GIT_CONFIG_VALUE_0, "socks5h://[::1]:8123");
  assert.equal(f.gitClones[0].opts.env.NO_PROXY, "");
  f.finishClone(new Error("private diagnostic"));
  const result = await failure;
  assert.equal(result.ok, false);
  assert.match(result.error, /Clone failed/);
  assert.doesNotMatch(result.error, /private diagnostic/);
  assert.equal(f.commands.length, 0);
  const retry = f.spawn(options);
  await new Promise(setImmediate);
  fs.mkdirSync(cwd);
  f.finishClone(null);
  assert.equal((await retry).ok, true);
  assert.equal(f.gitClones.length, 2);
});

test("closing a cloning tab cancels the subprocess and prevents Claude startup", async (t) => {
  const f = fixture(t);
  const cwd = path.join(f.home, "fixture-repo");
  const start = f.spawn({ cwd, cloneUrl: "https://repo.invalid/fixture-repo.git" });
  await new Promise(setImmediate);
  assert.equal(f.gitClones.length, 1);
  f.invoke("term:kill", { id: "window-one" });
  const result = await start;
  assert.equal(result.ok, false);
  assert.equal(f.gitClones[0].opts.signal.aborted, true);
  assert.equal(f.commands.length, 0);
});
