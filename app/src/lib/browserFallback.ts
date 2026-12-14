/**
 * 浏览器降级桥 —— 只在 Electron 之外（直接开 vite dev）生效。
 *
 * 它不是安全边界，也不模拟 PTY 与 CLI：终端会显示提示，
 * 登录/登出这类需要真实进程的操作会明确失败，而不是假装成功。
 */

import type { ClaudeBuddyBridge } from "./bridge";

export function installBrowserFallback(): void {
  if (typeof window === "undefined") return;
  if (window.claudeBuddy) return;

  const unsupported = "浏览器预览模式没有主进程，请用 npm run app 启动 Electron";

  /* 预览模式给一份“用过一阵子”的存档：直接落在主页，而不是每次从引导屏开始。
     只影响浏览器直开 vite 的场景，Electron 里这段根本不会执行。 */
  const now = Date.now();
  const previewAccounts = [
    {
      id: "default",
      label: "个人",
      configDir: ".claude",
      tint: "#141413",
      auth: "signedIn" as const,
      email: "mk@personal.dev",
      proxy: { protocol: "none" as const, host: "", port: 0 },
      enforceProxy: false,
      identity: { userID: "u-preview", machineID: "m-preview", rotateOnNextLaunch: false },
      terminal: { env: {}, shell: "" },
      createdAt: now - 90 * 86400_000,
      lastUsedAt: now - 120_000,
    },
    {
      id: "acc-main",
      label: "工作",
      configDir: ".claude-main",
      tint: "#3d3b36",
      auth: "signedIn" as const,
      email: "mk@company.com",
      proxy: { protocol: "http" as const, host: "127.0.0.1", port: 7890 },
      identity: { userID: "u-preview-2", machineID: "m-preview-2", rotateOnNextLaunch: false },
      terminal: { env: {}, shell: "" },
      createdAt: now - 30 * 86400_000,
      lastUsedAt: now - 3600_000,
    },
  ];
  /**
   * 预览用的会话。
   *
   * 空的预览看不出侧栏的分组、上下文条、运行状态 —— 那些正是要看的东西。
   * 两个环境各两条，时间错开，其中一条带长标题，用来验证截断。
   */
  const previewWindows = [
    {
      id: "w-p1",
      accountId: "default",
      title: "重构支付回调",
      cwd: "/Users/mk/code/payments",
      runsClaude: true,
      permission: "manual" as const,
      sessionId: "11111111-1111-4111-8111-111111111111",
      createdAt: now - 7200_000,
      lastActivityAt: now - 60_000,
    },
    {
      id: "w-p2",
      accountId: "default",
      title: "排查登录态丢失（只在生产环境复现）",
      cwd: "/Users/mk/code/auth",
      runsClaude: true,
      permission: "manual" as const,
      sessionId: "22222222-2222-4222-8222-222222222222",
      createdAt: now - 86400_000,
      lastActivityAt: now - 3 * 3600_000,
    },
    {
      id: "w-p3",
      accountId: "acc-main",
      title: "给客户出的数据看板",
      cwd: "/Users/mk/work/dashboard",
      runsClaude: true,
      permission: "manual" as const,
      sessionId: "33333333-3333-4333-8333-333333333333",
      createdAt: now - 3600_000,
      lastActivityAt: now - 20 * 60_000,
    },
    {
      id: "w-p4",
      accountId: "acc-main",
      title: "迁移脚本",
      cwd: "/Users/mk/work/migrate",
      runsClaude: true,
      permission: "manual" as const,
      sessionId: "44444444-4444-4444-8444-444444444444",
      createdAt: now - 5 * 86400_000,
      lastActivityAt: now - 26 * 3600_000,
    },
  ];
  const previewState = {
    accounts: previewAccounts,
    windows: previewWindows.map((w) => ({ ...w, startedAt: w.createdAt })),
    activeWindowId: null,
    activeAccountId: "default",
    view: (
      // 只在浏览器预览里生效：?view=usage 之类直接落在某个页面，方便逐页看布局。
      // Electron 里这段代码根本不会执行，所以对真实应用零影响。
      ["home", "sessions", "accounts", "network", "settings", "clean", "usage"].includes(
        new URLSearchParams(typeof location === "undefined" ? "" : location.search).get("view") ?? "",
      )
        ? (new URLSearchParams(location.search).get("view") as "home")
        : "home"
    ) as "home",
    theme: "system" as const,
    uiScale: 1,
    onboarded: true,
    lastCwd: "/Users/you/work/api-server",
    permission: "acceptEdits" as const,
    rhythmGuard: true,
    rhythmThreshold: 12,
    cursorStyle: "bar" as const,
    cursorBlink: true,
    copyOnSelect: false,
    terminalFontSize: 13,
    terminalFontFamily: "JetBrains Mono",
    restoreSessions: true,
    sidebarOpen: true,
    bannerDismissed: false,
    onboardingStep: 1,
  };
  const previewRecent = [
    {
      cwd: "/Users/you/work/api-server",
      name: "api-server",
      accountId: "default",
      configDir: ".claude",
      sessions: 14,
      lastActive: now - 120_000,
    },
    {
      cwd: "/Users/you/work/migrate-db",
      name: "migrate-db",
      accountId: "acc-main",
      configDir: ".claude-main",
      sessions: 6,
      lastActive: now - 3600_000,
    },
    {
      cwd: "/Users/you/AI/neox-shell",
      name: "neox-shell",
      accountId: "default",
      configDir: ".claude",
      sessions: 9,
      lastActive: now - 86400_000,
    },
  ];

  const bridge: ClaudeBuddyBridge = {
    info: async () => ({
      platform: "browser",
      home: "/Users/you",
      username: "Alex",
      version: "preview",
      ptyAvailable: false,
      darkMode: false,
      forcedTheme: null,
    }),
    loadState: async () => previewState,
    saveState: async () => true,

    spawnTerm: async () => ({ ok: false, error: unsupported }),
    stopTerm: async () => false,
    writeTerm: () => {},
    resizeTerm: () => {},
    killTerm: () => {},
    attachTerm: async () => ({ alive: false, buffer: "" }),
    // 预览里前两条当作"正在跑"，这样侧栏绿点、上下文条都有机会显示
    liveTerms: async () => ["w-p1", "w-p3"],
    // 浏览器预览没有发布源，但界面得能看 —— 给一个"已是最新"的静止态。
    // 只有 latest 这一个分支可达：available/downloading 永远不会出现，不存在假下载。
    updateState: async () => ({ state: "latest", current: "0.2.3", latest: "0.2.3", percent: 0, error: null, enabled: true }),
    updateCheck: async () => ({ ok: false, reason: "no-feed" }),
    updateDownload: async () => ({ ok: false, reason: "no-feed" }),
    updateInstall: async () => false,
    onUpdateState: () => () => {},
    onTermData: () => () => {},
    onTermExit: () => () => {},
    activity: async () => previewWindows.filter(({ id }) => id === "w-p1" || id === "w-p3").map((w) => ({
      id: w.id,
      route: {
        managedCli: true,
        managedExit: false,
        proxy: w.accountId === "acc-main" ? { protocol: "http", host: "2001:db8::12", port: 7889 } : null,
        changed: w.accountId === "acc-main",
      },
      sessionSeconds: (now - w.createdAt) / 1000,
      lastActivityAt: w.lastActivityAt,
      lastHour: 0,
      idleSeconds: (now - w.lastActivityAt) / 1000,
      medianGap: null,
      buckets: [],
    })),

    /* 代理探测：浏览器里没有本机网络能力 */
    proxyDiscover: async () => ({ list: [], directIp: null }),
    proxyNodes: async () => ({ info: null, summary: "", error: "browser preview" }),
    tunProbe: async () => ({ active: false, partial: false, reason: null, error: "browser preview" }),
    portOpen: async () => ({ open: false }),
    exitVerify: async () => ({ ok: false, consistent: null, reason: "browser preview", primary: null, secondary: null }),
    /** 浏览器预览里没有本机网络可测 —— 给一个明确失败，不给假 IP */
    exitTestDirect: async () => ({ ok: false, ip: null, reason: "browser preview" }),
    auditAppend: async () => ({ ok: true }),
    auditList: async () => [],
    proxyTest: async () => ({ ok: false, ip: null, reason: unsupported }),

        /* 托管出口：内核和订阅都归主进程管，浏览器预览里没有这些能力 */
        kernelStatus: async () => ({ ready: false, path: "", version: null, asset: "", error: unsupported }),
        kernelInstall: async () => ({ ok: false, reason: unsupported }),
        onKernelLog: () => () => {},
        subList: async () => ({ list: [], reason: unsupported }),
        subAdd: async () => ({ ok: false, reason: unsupported }),
            subImportYaml: async () => ({ ok: false, reason: unsupported }),
        subRefresh: async () => ({ ok: false, reason: unsupported }),
        subRemove: async () => ({ ok: false, reason: unsupported }),
        exitStart: async () => ({ ok: false, reason: unsupported }),
        exitStop: async () => ({ ok: false, reason: unsupported }),
        exitInstances: async () => [],
            exitConnections: async () => ({ ok: false, reason: unsupported, list: [], up: 0, down: 0 }),
            exitClearConnections: async () => ({ ok: false, reason: unsupported }),
        onExitLog: () => () => {},

    /* 环境自检：浏览器里查不了真实环境，全部标成未知 */
    checkupRun: async () => ({
      ok: false,
      items: [
        {
          key: "claude",
          label: "Claude Code",
          status: "warn" as const,
          title: "无法检测",
          detail: "浏览器预览模式查不到本机环境",
          fix: "用 npm run app 启动 Electron",
          action: null,
        },
      ],
      claudePath: null,
      blocking: [],
    }),
    checkupInstall: async () => ({ ok: false, code: -1, error: unsupported }),
    checkupRecheck: async () => ({
      ok: false,
      items: [],
      claudePath: null,
      blocking: [],
    }),
    onCheckupLog: () => () => {},

    /* 浏览器里没有主进程，发不了探测请求 —— 如实返回"没测"，不要编结果。 */
    diagnoseRun: async () => ({
      ok: false,
      checkedAt: new Date().toISOString(),
      exitIp: null,
      layers: [],
      blocker: null,
      uaVerdict: {
        tested: false,
        uaDecidesResult: false,
        browser: null,
        cli: null,
        summary: unsupported,
      },
      headline: unsupported,
      unverified: [],
    }),

    /* 体检与清理都依赖主进程读磁盘和 Keychain，浏览器里没有 —— 如实返回未支持。 */
    cleanupSurvey: async () => ({
      ok: false,
      checkedAt: new Date().toISOString(),
      accounts: [],
      orphans: [],
      suggested: { accountIds: [], services: [], reason: unsupported },
    }),
    cleanupPurge: async () => ({
      ok: false,
      moved: [],
      keychainDeleted: [],
      unregistered: [],
      failed: [{ reason: unsupported }],
      trashRoot: "",
    }),

    accountStatus: async (id) => ({
      exists: true,
      auth: "signedIn",
      configDir: `~/.claude-${id}`,
      email: "mk@personal.dev",
      accountUuid: `u-${id}`,
      orgUuid: null,
      tier: "Max",
      // 设备码必须按环境区分，否则预览里每个环境都会“和别的环境相同”
      identity: { userID: `u-${id}`, machineID: `m-${id}` },
    }),
    accountLogin: async () => ({ ok: false, termId: undefined }),
    browsersList: async () => [
      { id: "system", label: "系统默认浏览器", sub: "", group: "default" },
      { id: "chrome:Profile 2", label: "Chrome · 工作", sub: "work@gmail.com", group: "browser" },
      { id: "chrome:Profile 5", label: "Chrome · 实验室", sub: "lab@example.com", group: "browser" },
      { id: "edge:Default", label: "Edge", sub: "", group: "browser" },
      { id: "safari", label: "Safari", sub: "", group: "browser" },
      { id: "chrome:private", label: "Chrome 无痕窗口", sub: "不带任何已登录的账号", group: "private", private: true },
      { id: "copy", label: "复制登录链接", sub: "自己粘到任意浏览器", group: "copy" },
    ],
    onLoginUrl: () => () => {},
    setLang: async () => true,
    accountCloseLogin: async () => false,
    accountLogout: async () => ({ ok: false, output: unsupported }),
    accountCheckExit: async () => ({ ok: false, ip: null, reason: unsupported }),
    accountRotateIdentity: async () => ({ ok: false, reason: unsupported }),
        accountDeviceKey: async () => ({ ok: false, uuid: null, file: false, keychain: false }),
        accountForgetDeviceKey: async () => ({ ok: false, reason: unsupported }),
        accountTraces: async () => [],
    accountRepos: async () => [],
    desktopProbe: async () => ({ installed: false, running: false, hasSafeStorage: false, exists: false, signedIn: "none" as const }),
    leakProbe: async () => ({ targets: [], stunDetected: false, udpDetected: false }),
    riskAudit: async () => ({ items: [], danger: 0, warn: 0, unfixable: 0 }),
    accountClearTraces: async () => ({
      ok: false,
      removed: [],
      failed: [],
      reason: unsupported,
    }),
    accountKeychain: async () => [],
    accountScan: async () => [],
    accountSessions: async () => [],
    accountRemove: async () => ({ ok: false, reason: unsupported }),
    onLoginExit: () => () => {},
    onAccountFlag: () => () => {},
    onSessionLeak: () => () => {},

    pickFolder: async () => "/Users/you/projects/demo",
    openExternal: async (url) => {
      window.open(url, "_blank");
      return true;
    },
    reveal: async () => false,
    ipInfo: async (ip) => ({
      ip,
      country: "美国",
      countryCode: "US",
      region: "加利福尼亚",
      city: "洛杉矶",
      isp: "Preview Networks",
      org: "",
      as: "AS00000 Preview",
      mobile: false,
      proxy: false,
      hosting: true,
    }),
    netTest: async (id) => {
      await new Promise((r) => setTimeout(r, 900));
      const account = previewAccounts.find((candidate) => candidate.id === id);
      const proxied = account?.proxy.protocol === "http";
      const T = (tid: string, host: string, role: string, d: number, c: number, t: number, f: number, j: number, code: number, err?: string) => ({
        id: tid, host, url: `https://${host}/`, role, rounds: 4, okCount: err ? 0 : 4, loss: err ? 100 : 0,
        dns: d, tcp: c, tls: t, ttfb: f, total: d + c + t + f, min: d + c + t + f - j, max: d + c + t + f + j, jitter: j,
        code: err ? 0 : code, remoteIp: "160.79.104.10", tlsOk: err ? null : true, http: "2", error: err ?? null,
      });
      return {
        ok: true, at: Date.now(), tookMs: 14020, route: { label: account?.label ?? "本机直连", proxy: proxied ? "127.0.0.1:7890" : null }, rounds: 4,
        targets: [
          T("api", "api.anthropic.com", "模型 API（对话、补全都走这里）", 2, 1, 704, 306, 229, 404),
          T("web", "claude.ai", "登录授权、网页", 2, 0, 584, 303, 146, 200),
          T("console", "console.anthropic.com", "OAuth 回调、账号", 2, 0, 781, 403, 582, 301),
          T("dist", "storage.googleapis.com", "Claude Code 安装包 / 自动更新", 3, 1, 410, 220, 90, 400),
          T("status", "status.claude.com", "官方状态页", 68, 1, 842, 560, 682, 200),
        ],
        dns: [
          { host: "api.anthropic.com", sys: ["160.79.104.10", "2607:6bc0::10"], doh: ["160.79.104.10"], dohVia: "Google", fake: false, bogus: false, mismatch: false },
          { host: "claude.ai", sys: ["160.79.104.10"], doh: ["160.79.104.10"], dohVia: "Google", fake: false, bogus: false, mismatch: false },
          { host: "console.anthropic.com", sys: ["160.79.104.10"], doh: ["160.79.104.10"], dohVia: "Google", fake: false, bogus: false, mismatch: false },
        ],
        local: { systemProxy: [{ kind: "HTTPS", addr: "127.0.0.1:7890" }], tunLikely: !proxied, fakeIp: false },
        exits: { ipv4: "203.0.113.42", ipv6: proxied ? null : "2001:db8::42" },
      };
    },
    netReport: async () => ({
      ok: true,
      ip: "185.186.60.71",
      at: Date.now(),
      info: {
        ip: "185.186.60.71",
        country: "美国",
        countryCode: "US",
        region: "加利福尼亚",
        city: "洛杉矶",
        isp: "Guidance Hosting Inc",
        org: "Atlantis Broadband LLC",
        as: "AS6282 Fiber Optical Network LLC",
        mobile: false,
        proxy: false,
        hosting: false,
        timezone: "America/Los_Angeles",
      },
      risk: { risk: 0, type: "Residential", proxy: false, provider: "Fiber Optical Network LLC" },
      score: 100,
      flags: [],
      kind: "Residential",
      claude: {
        loc: "US",
        colo: "LAX",
        supported: true,
        web: { ok: true, ms: 312 },
        api: { ok: true, ms: 790 },
        status: { ok: true, text: "All Systems Operational" },
      },
      consistency: { tz: "Asia/Shanghai", ipTz: "America/Los_Angeles", tzOk: false, lang: "en_US.UTF-8", langOk: true },
    }),
    gitInfo: async () => ({ branch: "main", changes: [], totalAdd: 0, totalDel: 0 }),
    recentProjects: async () => previewRecent,
    sessionUsage: async () => null,

    /**
     * 浏览器预览没有主进程，读不到 jsonl。
     *
     * 这里造一组形状正确、数值明显是假的样例 —— 它是给设计预览用的，
     * 不能返回空，否则整个统计页在预览里永远是“没有数据”。
     * 数字刻意用整齐的阶梯，一眼能看出不是真实数据。
     */
    usageStats: async ({ days = 30 }: { accountId: string; days?: number } = { accountId: "default" }) => {
      const out = [];
      const now = new Date();
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const p = (n: number) => String(n).padStart(2, "0");
        const wave = Math.sin(i / 3) * 0.4 + 1;
        const tokens = Math.round(120e6 * wave);
        out.push({
          day: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
          tokens,
          usd: Number(((tokens / 1e6) * 1.74).toFixed(2)),
          messages: Math.round(tokens / 40000),
          requests: Math.round(tokens / 40000),
          input: 4000,
          output: Math.round(tokens * 0.002),
          cacheRead: Math.round(tokens * 0.96),
          cacheWrite: Math.round(tokens * 0.03),
          sessions: 2 + (i % 3),
          tps: 210 + (i % 40),
        });
      }
      const totals = out.reduce(
        (a, d) => ({
          tokens: a.tokens + d.tokens,
          usd: a.usd + d.usd,
          messages: a.messages + d.messages,
          requests: a.requests + d.requests,
          input: a.input + d.input,
          output: a.output + d.output,
          cacheRead: a.cacheRead + d.cacheRead,
          cacheWrite: a.cacheWrite + d.cacheWrite,
        }),
        { tokens: 0, usd: 0, messages: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      );
      return {
        ok: true,
        days: out,
        totals,
        cacheHitRate: 96.4,
        models: [{ model: "claude-opus-5-5 (preview)", tokens: totals.tokens, usd: totals.usd, messages: totals.messages }],
        sessions: 12,
        span: days,
        generatedAt: Date.now(),
      };
    },
    usageDropCache: async () => ({ ok: true }),

    /**
     * 侧栏的上下文条。
     *
     * 返回一组递增的假值，让预览里能看出「快满了」的三种颜色都在。
     * 真实应用里这是读本地 jsonl 尾部的，浏览器里读不到。
     */
    usageContexts: async ({ items }: { items: { windowId: string }[] }) => {
      const out: Record<string, { input: number; model: string | null } | null> = {};
      items.forEach((it, i) => {
        const pct = [18, 55, 76, 93][i % 4];
        out[it.windowId] = { input: Math.round(1_000_000 * (pct / 100)), model: "claude-opus-5-5" };
      });
      return out;
    },

    /*
      导出在浏览器预览里没有意义 —— 没有主进程，也就没有 capturePage。
      明确返回失败并说明原因，而不是假装成功让用户去「下载」目录找一个不存在的文件。
    */
    exportRegion: async () => ({ ok: false, reason: "浏览器预览模式无法导出，请在应用里使用" }),
    revealFile: async () => ({ ok: false }),

    onSystemTheme: () => () => {},
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).claudeBuddy = bridge;
}
