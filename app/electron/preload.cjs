/**
 * 渲染层与主进程之间唯一的通道。
 *
 * 安全约定：
 *   · 渲染层拿不到 fs / child_process / env —— 只有下面这些具名方法。
 *   · 账号一律用 id 引用，目录与环境由主进程组装。
 *   · 所有返回值都是纯数据，不含函数与路径逃逸能力。
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("claudeBuddy", {
  /* ── 应用信息 ── */
  info: () => ipcRenderer.invoke("app:info"),

  /* ── 状态持久化 ── */
  loadState: () => ipcRenderer.invoke("state:load"),
  saveState: (state) => ipcRenderer.invoke("state:save", state),

  /* ── 用量统计 ── */
  /** 按环境统计本地 jsonl 的用量。只读本地文件，不联网 */
  usageStats: (opts) => ipcRenderer.invoke("usage:stats", opts),
  /** 删掉会话记录之后清一次解析缓存，否则下次统计还拿着旧内容 */
  usageDropCache: () => ipcRenderer.invoke("usage:dropCache"),
  /** 侧栏用：批量读每个会话当前的上下文占用（只读文件尾部） */
  usageContexts: (opts) => ipcRenderer.invoke("usage:contexts", opts),
  /** 把一块界面区域导成 PNG（落在「下载」目录） */
  exportRegion: (opts) => ipcRenderer.invoke("export:region", opts),
  /** 在访达里亮出刚导出的文件 */
  revealFile: (p) => ipcRenderer.invoke("shell:revealFile", p),

  /* ── 终端 ── */
  spawnTerm: (opts) => ipcRenderer.invoke("term:spawn", opts),
  stopTerm: (id) => ipcRenderer.invoke("term:stop", id),
  writeTerm: (id, data) => ipcRenderer.send("term:write", { id, data }),
  resizeTerm: (id, cols, rows) => ipcRenderer.send("term:resize", { id, cols, rows }),
  killTerm: (id) => ipcRenderer.send("term:kill", { id }),
  attachTerm: (id, cols, rows) => ipcRenderer.invoke("term:attach", { id, cols, rows }),
  liveTerms: () => ipcRenderer.invoke("term:live"),
  onTermData: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("term:data", h);
    return () => ipcRenderer.off("term:data", h);
  },
  onTermExit: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("term:exit", h);
    return () => ipcRenderer.off("term:exit", h);
  },

  /* ── 节奏采样 ── */
  activity: () => ipcRenderer.invoke("term:activity"),

  /* ── 代理 ── */
  proxyDiscover: (id) => ipcRenderer.invoke("proxy:discover", { id }),
  proxyNodes: () => ipcRenderer.invoke("proxy:nodes"),
  tunProbe: () => ipcRenderer.invoke("tun:probe"),
  portOpen: (p) => ipcRenderer.invoke("proxy:port-open", p),
  exitVerify: (key, proxy) => ipcRenderer.invoke("exit:verify", { key, proxy }),
  /** 测直连这条路此刻的出口 —— 没有 host/port，单独一个入口 */
  exitTestDirect: () => ipcRenderer.invoke("exit:testDirect"),
  auditAppend: (entry) => ipcRenderer.invoke("audit:append", entry),
  auditList: (limit) => ipcRenderer.invoke("audit:list", { limit }),
  proxyTest: (proxy) => ipcRenderer.invoke("proxy:test", proxy),

    /* ── 托管出口（自带 mihomo 内核）── */
    kernelStatus: () => ipcRenderer.invoke("kernel:status"),
    kernelInstall: () => ipcRenderer.invoke("kernel:install"),
    onKernelLog: (cb) => {
      const h = (_e, p) => cb(p);
      ipcRenderer.on("kernel:log", h);
      return () => ipcRenderer.off("kernel:log", h);
    },
    subList: () => ipcRenderer.invoke("sub:list"),
    subAdd: (p) => ipcRenderer.invoke("sub:add", p),
      /** 导入本地 YAML：开系统文件框，不用用户手打路径 */
      subImportYaml: () => ipcRenderer.invoke("sub:importYaml"),
    subRefresh: (p) => ipcRenderer.invoke("sub:refresh", p),
    subRemove: (p) => ipcRenderer.invoke("sub:remove", p),
    exitStart: (p) => ipcRenderer.invoke("exit:start", p),
    exitStop: (p) => ipcRenderer.invoke("exit:stop", p),
    exitInstances: () => ipcRenderer.invoke("exit:instances"),
      exitConnections: (p) => ipcRenderer.invoke("exit:connections", p),
      exitClearConnections: (p) => ipcRenderer.invoke("exit:clear-connections", p),
    onExitLog: (cb) => {
      const h = (_e, p) => cb(p);
      ipcRenderer.on("exit:log", h);
      return () => ipcRenderer.off("exit:log", h);
    },

  /* ── 环境自检 ── */
  checkupRun: () => ipcRenderer.invoke("checkup:run"),
  checkupInstall: () => ipcRenderer.invoke("checkup:install"),
  checkupRecheck: () => ipcRenderer.invoke("checkup:recheck"),
  onCheckupLog: (cb) => {
    const h = (_e, text) => cb(text);
    ipcRenderer.on("checkup:log", h);
    return () => ipcRenderer.off("checkup:log", h);
  },

  /* ── 连通性归因：403 是哪一层挡的 ── */
  diagnoseRun: () => ipcRenderer.invoke("diagnose:run"),

  /* ── 账号体检与清理 ── */
  cleanupSurvey: () => ipcRenderer.invoke("cleanup:survey"),
  cleanupPurge: (payload) => ipcRenderer.invoke("cleanup:purge", payload),

  /* ── 账号：登录闭环 ── */
  accountStatus: (id) => ipcRenderer.invoke("account:status", { id }),
  accountLogin: (id, browser) => ipcRenderer.invoke("account:login", { id, browser }),
  browsersList: () => ipcRenderer.invoke("browsers:list"),
  setLang: (l) => ipcRenderer.invoke("app:setLang", l),
  onLoginUrl: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("login:url", h);
    return () => ipcRenderer.removeListener("login:url", h);
  },
  accountCloseLogin: (id, termId) => ipcRenderer.invoke("account:closeLogin", { id, termId }),
  accountLogout: (id) => ipcRenderer.invoke("account:logout", { id }),
  accountCheckExit: (id) => ipcRenderer.invoke("account:checkExit", { id }),
  accountRotateIdentity: (id) => ipcRenderer.invoke("account:rotateIdentity", { id }),
    accountDeviceKey: (id) => ipcRenderer.invoke("account:deviceKey", { id }),
    accountForgetDeviceKey: (id) => ipcRenderer.invoke("account:forgetDeviceKey", { id }),
    accountTraces: (id) => ipcRenderer.invoke("account:traces", { id }),
  accountRepos: (id) => ipcRenderer.invoke("account:repos", { id }),
  desktopProbe: (force) => ipcRenderer.invoke("desktop:probe", { force }),
  leakProbe: (force) => ipcRenderer.invoke("leak:udp", { force }),
  riskAudit: () => ipcRenderer.invoke("risk:audit"),
  accountClearTraces: (id, keys, includeCredentials) =>
    ipcRenderer.invoke("account:clearTraces", { id, keys, includeCredentials }),
  accountKeychain: () => ipcRenderer.invoke("account:keychain"),
  accountScan: () => ipcRenderer.invoke("account:scan"),
  accountRemove: (id, purge) => ipcRenderer.invoke("account:remove", { id, purge }),
  accountSessions: (id) => ipcRenderer.invoke("account:sessions", { id }),
  onLoginExit: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("login:exit", h);
    return () => ipcRenderer.off("login:exit", h);
  },
  onAccountFlag: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("account:flag", h);
    return () => ipcRenderer.off("account:flag", h);
  },

  /**
   * 会话里抓到没走环境出口的直连。
   *
   * 这是一次性的「已经出去了」告警，不是预测 —— 弹出来就说明外层 IP 暴露过了。
   */
  onSessionLeak: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on("session:leak", h);
    return () => ipcRenderer.off("session:leak", h);
  },

  /* ── 系统 ── */
  openExternal: (url) => ipcRenderer.invoke("shell:openExternal", url),
  reveal: (p) => ipcRenderer.invoke("shell:reveal", p),
  ipInfo: (ip) => ipcRenderer.invoke("ip:info", ip),
  netReport: (id) => ipcRenderer.invoke("account:netReport", { id }),
  netTest: (id, rounds) => ipcRenderer.invoke("net:test", { id, rounds }),

  /* ── 项目与工作区 ── */
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),
  gitInfo: (cwd) => ipcRenderer.invoke("git:info", cwd),
  recentProjects: (id) => ipcRenderer.invoke("projects:recent", { id }),
  sessionUsage: (opts) => ipcRenderer.invoke("session:usage", opts),

  /* ── 自动更新 ── */
  updateState: () => ipcRenderer.invoke("update:state"),
  updateCheck: () => ipcRenderer.invoke("update:check"),
  updateDownload: () => ipcRenderer.invoke("update:download"),
  updateInstall: () => ipcRenderer.invoke("update:install"),
  onUpdateState: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on("update:state", h);
    return () => ipcRenderer.off("update:state", h);
  },

  /* ── 系统主题 ── */
  onSystemTheme: (cb) => {
    const h = (_e, dark) => cb(dark);
    ipcRenderer.on("theme:system", h);
    return () => ipcRenderer.off("theme:system", h);
  },
});
