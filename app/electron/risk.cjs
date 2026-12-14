/**
 * 风控陷阱清单。
 *
 * 这份清单回答一个问题：这台机器上，有哪些东西会把几个环境连成一条线。
 * 每一条都对应一次实测或一次二进制扫描的结论，不是泛泛的"注意安全"。
 *
 * 分三种处置能力，界面必须分开显示，不能混：
 *   · 能改   —— 我们有按钮，点了就生效（配出口、轮换设备码、清痕迹）
 *   · 只能看 —— 不是我们的进程或不是我们的范围（Claude Desktop、结构性的内核画像）
 *   · 已堵上 —— 已经在 env 里关掉或清掉的（非必要流量、云凭据、终端画像）
 *
 * 为什么要有"只能看"这一档：把管不了的东西也标成红色、不给任何出路，
 * 只会让人以为这个软件在骗他。说清楚边界比堆警报有用。
 */

const { L } = require("./i18n.cjs");

/** 清单条目 */
function item(o) {
  return {
    key: o.key,
    group: o.group,
    level: o.level, // danger | warn | info | ok
    status: o.status, // risk | ok | unfixable | info
    title: o.title,
    why: o.why,
    detail: o.detail || null,
    /** 能点的动作；null = 只能看 */
    fix: o.fix || null,
  };
}

/**
 * 生成清单。
 *
 * 全部输入都是外面已经量好的事实（账号列表、Desktop 探测、UDP 探测），
 * 这个函数自己不做 IO —— 这样它能被直接测，也不会因为多问一次就变慢。
 */
function build({ accounts = [], desktop = null, leak = null, managed = [], leaks = [], keychainPresent = false } = {}) {
  const items = [];
  const label = (a) => a.label || a.configDir || a.id;
  const proxied = (a) => Boolean(a.proxy && a.proxy.protocol !== "none" && a.proxy.host);

  // ── 出口 ────────────────────────────────────────────────────────
  const direct = accounts.filter((a) => !proxied(a));
  if (direct.length > 0) {
    items.push(
      item({
        key: "exit-direct",
        group: "出口",
        level: direct.some((a) => a.enforceProxy) ? "danger" : "warn",
        status: "risk",
        title: L(
          `${direct.length} 个环境在走直连`,
          `${direct.length} environments go direct`,
        ),
        why: L(
          "直连就是这台机器家里那条宽带。几个环境一起直连，服务端看到的是同一个出口 IP —— 这是最容易被连起来的一条线，而且跟你怎么起名、怎么轮换设备码无关。",
          "Going direct means your home connection. Several environments sharing it look like one exit IP to the server — the easiest link to spot, regardless of naming or device-ID rotation.",
        ),
        detail: direct.map(label).join("、"),
        fix: { kind: "open-network", accountId: direct[0].id },
      }),
    );
  }

  /** 同一个出口 IP 被多个环境用过 */
  const byIp = new Map();
  for (const a of accounts) {
    if (!a.lastExitIp) continue;
    if (!byIp.has(a.lastExitIp)) byIp.set(a.lastExitIp, []);
    byIp.get(a.lastExitIp).push(a);
  }
  for (const [ip, group] of byIp) {
    if (group.length < 2) continue;
    items.push(
      item({
        key: `exit-shared-${ip}`,
        group: "出口",
        level: "danger",
        status: "risk",
        title: L(`出口 IP ${ip} 被 ${group.length} 个环境共用`, `Exit IP ${ip} is shared by ${group.length} environments`),
        why: L(
          "两个环境走同一个出口，等于把两个身份钉在同一台机器上。要么换成不同的线路，要么就承认它们是一伙的。",
          "Two environments on one exit pin two identities to the same machine. Either give them different routes or accept that they are linked.",
        ),
        detail: group.map(label).join("、"),
        fix: { kind: "open-network", accountId: group[1].id },
      }),
    );
  }

  // ── 设备身份 ────────────────────────────────────────────────────
  /**
   * 多个环境共用同一个 userID / machineID。
   *
   * 这是最隐蔽的一条：deviceId 在遥测事件里和 accountUuid 一起上报，
   * 而 deviceId 是从 userID 派生的。两个环境 userID 一样，
   * 服务端不需要看任何别的东西就知道它们是同一台设备。
   */
  const withId = accounts.filter((a) => a.identity && a.identity.userID);
  const byUserId = new Map();
  for (const a of withId) {
    if (!byUserId.has(a.identity.userID)) byUserId.set(a.identity.userID, []);
    byUserId.get(a.identity.userID).push(a);
  }
  for (const [, group] of byUserId) {
    if (group.length < 2) continue;
    items.push(
      item({
        key: `device-shared-${group[0].identity.userID.slice(0, 8)}`,
        group: "设备身份",
        level: "danger",
        status: "risk",
        title: L(`${group.length} 个环境的设备码相同`, `${group.length} environments share one device ID`),
        why: L(
          "deviceId 是从 userID 派生的，而它和 accountUuid 出现在同一条遥测里。设备码相同，等于直接告诉服务端这几个号在同一台机器上。",
          "deviceId derives from userID and is reported alongside accountUuid. An identical device ID tells the server outright that these accounts share a machine.",
        ),
        detail: group.map(label).join("、"),
        fix: { kind: "rotate-identity", accountId: group[1].id },
      }),
    );
  }

  const noId = accounts.filter((a) => !a.identity || !a.identity.userID);
  if (noId.length > 0) {
    items.push(
      item({
        key: "device-missing",
        group: "设备身份",
        level: "info",
        status: "info",
        title: L(`${noId.length} 个环境还没生成设备码`, `${noId.length} environments have no device ID yet`),
        why: L(
          "第一次启动时由 CLI 生成。生成之前没有可轮换的东西，也不用紧张。",
          "The CLI generates it on first launch. Nothing to rotate before that.",
        ),
        detail: noId.map(label).join("、"),
      }),
    );
  }

  /**
   * 受信设备密钥。
   *
   * 文件那份按账号存，能精确到环境；钥匙串里是**整机一份** JSON 文档
   * （{keys:{<账号 UUID>:…}}），只查「本机有没有」，读内容会触发系统授权框。
   * 两处都不随 CLAUDE_CONFIG_DIR 走：轮换 userID / machineID 换不掉它。
   */
  const fileKeys = accounts.filter((a) => a.deviceKey && a.deviceKey.file);
  if (fileKeys.length > 0 || keychainPresent) {
    const detail = [
      fileKeys.length ? fileKeys.map((a) => `${label(a)}（~/.claude/.device-keys.json）`).join("、") : null,
      keychainPresent ? L("本机登录钥匙串里有一条记录（整机一份，按账号存放）", "one item in the login keychain (machine-wide, stored per account)") : null,
    ]
      .filter(Boolean)
      .join("；");
    items.push(
      item({
        key: "device-key",
        group: "设备身份",
        level: "warn",
        status: "risk",
        title: fileKeys.length
          ? L(`${fileKeys.length} 个环境的文件里留着受信设备密钥`, `${fileKeys.length} environments keep a trusted-device key on disk`)
          : L("本机钥匙串里有受信设备密钥记录", "The login keychain holds a trusted-device key"),
        why: L(
          "设备密钥按 claude.ai 账号签发，存在钥匙串（Claude Code-device-keys）和 ~/.claude/.device-keys.json，都不在配置目录里 —— 轮换 userID / machineID 换不掉它。密钥本身不含硬件信息，但它是「这台机器已经登记过」的稳定凭证：账号被重新登录、环境被重建，它都还在。要彻底重置，就在环境详情里把它一起清掉。",
          "The device key is issued per claude.ai account and lives in the login keychain (Claude Code-device-keys) and ~/.claude/.device-keys.json, outside the config folder — rotating userID / machineID does not replace it. It holds no hardware data, but it is a stable proof that this machine was enrolled, and it survives re-login and environment rebuilds. Clear it in the environment panel for a full reset.",
        ),
        detail,
        fix:
          fileKeys.length > 0
            ? { kind: "open-fingerprint", accountId: fileKeys[0].id }
            : { kind: "open-general", accountId: accounts[0]?.id },
      }),
    );
  }

  /**
   * 同一个 claude.ai 账号开在两个环境里。
   *
   * 设备码、出口、终端画像全都换过也没用：accountUuid 是账号主键，
   * 服务端看到的是「同一个号又在另一台设备/另一条线路上用」。
   * 而且用量、限流、风控都是按号算的，两个环境加起来更快撞上限。
   */
  const byAccount = new Map();
  for (const a of accounts) {
    if (!a.accountUuid) continue;
    if (!byAccount.has(a.accountUuid)) byAccount.set(a.accountUuid, []);
    byAccount.get(a.accountUuid).push(a);
  }
  for (const [, group] of byAccount) {
    if (group.length < 2) continue;
    items.push(
      item({
        key: `account-shared-${group[0].accountUuid.slice(0, 8)}`,
        group: "账号",
        level: "danger",
        status: "risk",
        title: L(`${group.length} 个环境登录的是同一个 Claude 账号`, `${group.length} environments use the same Claude account`),
        why: L(
          "accountUuid 是账号主键，换设备码、换出口、换终端画像都盖不住它。服务端看到的就是同一个号在多个环境里用 —— 用量、限流、风控也全按这一个号算。一个环境放一个号，这条线才不存在。",
          "accountUuid is the account key; device IDs, exits and terminal profiles do not hide it. The server sees one account used in several environments, and usage, rate limits and risk checks all apply to that one account. One account per environment removes this line.",
        ),
        detail: group.map(label).join("、"),
        fix: { kind: "open-general", accountId: group[1].id },
      }),
    );
  }

  /**
   * 终端画像撞车。
   *
   * 内核、架构、用户名换不掉（都写进「改不了」那一档了），
   * 但 TERM / TERM_PROGRAM / LANG / TZ 是每个环境可以各自配的。
   * 几个环境配成一模一样，等于这一层白做 —— 上报里还是同一个终端。
   */
  const profileOf = (a) => {
    const t = a.terminal || {};
    return [t.term || "xterm-256color", t.termProgram || "Apple_Terminal", t.lang || "en_US.UTF-8", t.tz || "system"].join(" · ");
  };
  const byProfile = new Map();
  for (const a of accounts) {
    const k = profileOf(a);
    if (!byProfile.has(k)) byProfile.set(k, []);
    byProfile.get(k).push(a);
  }
  for (const [profile, group] of byProfile) {
    if (group.length < 2) continue;
    items.push(
      item({
        key: `terminal-shared-${group[0].id}`,
        group: "终端画像",
        level: "warn",
        status: "risk",
        title: L(`${group.length} 个环境的终端画像相同`, `${group.length} environments share one terminal profile`),
        why: L(
          `这几个环境的 TERM / TERM_PROGRAM / LANG / TZ 完全一样（${profile}）。内核和架构换不掉，但终端类型、语言、时区是能拉开差距的一层；撞在一起，上报里就还是同一个终端。`,
          `These environments have identical TERM / TERM_PROGRAM / LANG / TZ (${profile}). Kernel and architecture cannot be changed, but terminal type, language and timezone can; when they match, telemetry still shows one terminal.`,
        ),
        detail: group.map(label).join("、"),
        fix: { kind: "open-fingerprint", accountId: group[1].id },
      }),
    );
  }

  /**
   * 环境自己的 settings.json。
   *
   * Claude Code 会把 settings.env 合进进程环境，优先级高于继承来的值：
   * 我们清掉的 ANTHROPIC_BASE_URL / 代理 / CLAUDE_CODE_*，写在环境自己的
   * settings.json 里就会被重新设上。apiKeyHelper 与 hooks 还会执行命令。
   * 软件不替用户改设置 —— 这里只把「哪个环境、哪几个键」摆出来。
   */
  const settingsRisky = accounts.filter(
    (a) => a.settings && (a.settings.envKeys.length > 0 || a.settings.apiKeyHelper || a.settings.hooks),
  );
  if (settingsRisky.length > 0) {
    const endpointish = /^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|API_KEY)|HTTPS?_PROXY$|ALL_PROXY$|OTEL_)/i;
    const dangerous = settingsRisky.some(
      (a) => a.settings.apiKeyHelper || a.settings.envKeys.some((k) => endpointish.test(k)),
    );
    items.push(
      item({
        key: "settings-env",
        group: "只能看",
        level: dangerous ? "danger" : "warn",
        status: "unfixable",
        title: L(
          `${settingsRisky.length} 个环境的 settings.json 会覆盖被清掉的变量`,
          `${settingsRisky.length} environments set variables back from settings.json`,
        ),
        why: L(
          "Claude Code 会把 settings.env 合进进程环境，优先级高于我们注入的那一份 —— 环境里写着 ANTHROPIC_BASE_URL、代理或 CLAUDE_CODE_*，清掉也会被设回来；apiKeyHelper 和 hooks 还会执行命令。这一层软件不替你改，先看清是哪个环境、哪几个键。",
          "Claude Code merges settings.env into the process environment and it outranks what we inject: ANTHROPIC_BASE_URL, proxies or CLAUDE_CODE_* written there come back after we clear them, and apiKeyHelper / hooks run commands. We do not edit your settings; check which environment and which keys.",
        ),
        detail: settingsRisky
          .map((a) => {
            const bits = [];
            if (a.settings.envKeys.length) bits.push(`env: ${a.settings.envKeys.join(", ")}`);
            if (a.settings.apiKeyHelper) bits.push("apiKeyHelper");
            if (a.settings.hooks) bits.push("hooks");
            return `${label(a)} · ${a.settings.file}（${bits.join(" · ")}）`;
          })
          .join("；"),
      }),
    );
  }

  /**
   * 接管来的默认环境（~/.claude）。
   *
   * 它不是隔离环境：和你手敲的 claude 共用同一份凭据、设备码和对话历史。
   * 这不是「能修」的问题 —— 默认环境的意义就是接管，说清楚边界即可。
   */
  const takenOver = accounts.filter((a) => a.configDir === ".claude");
  if (takenOver.length > 0) {
    items.push(
      item({
        key: "default-env",
        group: "只能看",
        level: "info",
        status: "unfixable",
        title: L("默认环境就是你原本的 ~/.claude", "The default environment is your own ~/.claude"),
        why: L(
          "它和你在终端里手敲的 claude 共用同一份配置、设备码和对话历史 —— 不是隔离环境。需要隔离的号请另建环境，别在这里跑；这里的身份换掉，等于把你真实的那份也换掉。",
          "It shares config, device ID and transcripts with the claude you run in a terminal — it is not isolated. Create a separate environment for accounts that need isolation; rotating identity here would also rotate your real one.",
        ),
        detail: takenOver.map(label).join("、"),
      }),
    );
  }

  /**
   * 受管设置（MDM / 组织策略）。
   *
   * 这一层在应用外面：优先级高于普通设置和进程环境，`env` 能改端点/代理，
   * `apiKeyHelper` / `hooks` 会执行命令，`attributionProject` 更是只有它能设。
   * 我们清环境变量、关归属行，都盖不住 MDM 下发的东西 —— 只能如实说出来。
   */
  if (managed.length > 0) {
    const parts = [];
    let risky = false;
    for (const m of managed) {
      if (m.error) {
        parts.push(`${m.path}（读取失败）`);
        continue;
      }
      const bits = [];
      if (m.envKeys && m.envKeys.length) {
        bits.push(`env: ${m.envKeys.join(", ")}`);
        risky = true;
      }
      if (m.apiKeyHelper) {
        bits.push("apiKeyHelper");
        risky = true;
      }
      if (m.hooks) {
        bits.push("hooks");
        risky = true;
      }
      if (m.attributionProject) {
        bits.push("attributionProject");
        risky = true;
      }
      if (m.forceLoginMethod) {
        bits.push(`forceLoginMethod: ${m.forceLoginMethod}`);
        risky = true;
      }
      if (m.forceLoginOrgUUID) {
        bits.push("forceLoginOrgUUID");
        risky = true;
      }
      parts.push(`${m.path}${bits.length ? `（${bits.join(" · ")}）` : ""}`);
    }
    items.push(
      item({
        key: "managed-settings",
        group: "只能看",
        level: risky ? "danger" : "info",
        status: "unfixable",
        title: L("这台机器有受管设置", "This machine has managed settings"),
        why: L(
          "受管设置由 MDM / 组织策略下发，优先级高于普通设置和进程环境。它能改端点与代理、执行 apiKeyHelper 和 hooks；attributionProject 也只有它能设。我们在环境变量层做的一切，都盖不住这一层 —— 只能在机器策略层面移除，或者换一台机器。",
          "Managed settings come from MDM / organization policy and outrank ordinary settings and the process environment. They can change endpoints and proxies, run apiKeyHelper and hooks, and are the only source that can set attributionProject. Nothing we do at the environment-variable layer overrides them — remove the policy or use another machine.",
        ),
        detail: parts.join("；"),
      }),
    );
  }

  /**
   * 运行期直连。
   *
   * 环境隔离的前提是「进程愿意遵守代理变量」，不是系统级强制。任何一条不走
   * 回环代理、直接连出去的 TCP，都带着外层 IP。风控上只要一次就够，
   * 所以这里按 danger 处理，不做「偶尔一次没关系」的假设。
   */
  if (leaks.length > 0) {
    const recent = leaks.slice(-5).reverse();
    items.push(
      item({
        key: "session-leak",
        group: "网络出口",
        level: "danger",
        status: "risk",
        title: L(`抓到 ${leaks.length} 次直连（没走环境出口）`, `${leaks.length} direct connections bypassed the exit`),
        why: L(
          "这些连接的目标不是本机代理端口，说明请求带着外层 IP 直接出去了。风控上只要一次就足够，别当成统计数字 —— 看到就停掉对应会话，检查是哪个工具绕过了代理（Node 脚本、MCP server、或者新版本换了传输方式）。",
          "These connections did not target the local proxy port, so requests left with the outer IP. One is enough for risk control — stop that session and find which tool bypassed the proxy (Node scripts, MCP servers, or a new transport in a newer build).",
        ),
        detail: recent
          .map((l) => `${new Date(l.at).toLocaleTimeString()} ${l.label || l.accountId} → ${l.remote}（${l.state}）`)
          .join("；"),
        fix: { kind: "open-network", accountId: leaks[leaks.length - 1].accountId },
      }),
    );
  }

  // ── UDP / STUN ─────────────────────────────────────────────────
  if (leak) {
    for (const t of leak.targets || []) {
      if (!t.stun || t.stun.length === 0) continue;
      const isSelf = t.key === "self";
      items.push(
        item({
          key: `stun-${t.key}`,
          group: "UDP 泄漏",
          level: "danger",
          status: isSelf ? "risk" : "unfixable",
          title: L(`${t.label} 正在发 STUN`, `${t.label} is sending STUN`),
          why: L(
            "STUN 走 UDP，代理只盖 TCP，盖不住它。它问出来的是整机真实公网 IP —— 不管你给每个环境配了什么代理，拿到的都是同一个。",
            "STUN uses UDP, which proxies do not cover. It reveals the machine's real public IP — the same one for every environment, whatever proxy you set.",
          ),
          detail: t.stun.map((f) => `${f.command} → ${f.remote}`).join("；"),
          fix: isSelf ? { kind: "open-clean" } : null,
        }),
      );
    }
  }

  // ── Claude Desktop（不在我们管辖内）──────────────────────────────
  if (desktop) {
    if (desktop.running) {
      items.push(
        item({
          key: "desktop-running",
          group: "Claude Desktop",
          level: "danger",
          status: "unfixable",
          title: L("Claude Desktop 正开着", "Claude Desktop is running"),
          why: L(
            "它不归任何环境管：Cookies、IndexedDB、Safe Storage 都是整机一份。只要它登录着，这台机器在服务端就永远有第二个身份，环境隔离在这条线上不成立。",
            "It sits outside every environment: cookies, IndexedDB and Safe Storage are machine-wide. While it is signed in, this machine always has a second identity.",
          ),
          detail: desktop.supportDir || null,
          fix: null,
        }),
      );
    } else if (desktop.hasSafeStorage) {
      items.push(
        item({
          key: "desktop-signed-in",
          group: "Claude Desktop",
          level: "warn",
          status: "unfixable",
          title: L("Claude Desktop 还留着登录痕迹", "Claude Desktop still holds sign-in traces"),
          why: L(
            "它没在跑，但 Keychain 里有 Safe Storage 密钥、目录里有 Cookies —— 说明登录态还在。做隔离测试前先在 Desktop 里退出登录。",
            "It is not running, but the Safe Storage key and cookies are still there. Sign out in Desktop before testing isolation.",
          ),
          detail: desktop.lastActiveAt
            ? L(`最后活动：${new Date(desktop.lastActiveAt).toLocaleDateString("zh-CN")}`, `Last active: ${new Date(desktop.lastActiveAt).toLocaleDateString("en-US")}`)
            : null,
          fix: null,
        }),
      );
    }
  }

  // ── 痕迹 ────────────────────────────────────────────────────────
  const dirty = accounts.filter(
    (a) => a.traces && a.traces.some((t) => t.exists && t.critical && !t.machineWide),
  );
  if (dirty.length > 0) {
    items.push(
      item({
        key: "traces-in-env",
        group: "痕迹",
        level: "warn",
        status: "risk",
        title: L(`${dirty.length} 个环境里还留着对话记录/遥测`, `${dirty.length} environments still hold history or telemetry`),
        why: L(
          "这些是跨环境关联时最先被翻的东西：聊过的项目、跑过的命令、文件的路径。不用的环境该清掉。",
          "This is what gets lined up first: projects discussed, commands run, file paths. Clean the environments you no longer use.",
        ),
        detail: dirty.map(label).join("、"),
        fix: { kind: "open-clean" },
      }),
    );
  }

  const machineTrace = (accounts[0]?.traces || []).filter((t) => t.machineWide && t.exists && t.size > 0);
  if (machineTrace.length > 0) {
    items.push(
      item({
        key: "traces-machine",
        group: "痕迹",
        level: "warn",
        status: "risk",
        title: L("整机还有 MCP 日志和客户端日志", "Machine-wide MCP and client logs remain"),
        why: L(
          "这两项不按环境分，是所有环境共用的。里面记着你跑过哪些项目、哪些 MCP 服务 —— 清任何一个环境时会连带清掉它们。",
          "These are not per-environment; every environment shares them, and they record the projects and MCP servers you ran. Cleaning any environment clears them too.",
        ),
        detail: machineTrace.map((t) => `${t.label} ${Math.round(t.size / 1024)} KB`).join("；"),
        fix: { kind: "open-clean" },
      }),
    );
  }

  // ── 已堵上的（显示出来，让人知道做了什么）────────────────────────
  items.push(
    item({
      key: "env-hardened",
      group: "已加固",
      level: "ok",
      status: "ok",
      title: L("每个会话都关掉了非必要流量", "Non-essential traffic is off in every session"),
      why: L(
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1。否则错误上报（Sentry）和产品遥测会带着 deviceId 一起出去，而那两个端点是写死在客户端白名单里的。",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1. Otherwise Sentry and product telemetry leave with the deviceId attached.",
      ),
    }),
    item({
      key: "env-attribution",
      group: "已加固",
      level: "ok",
      status: "ok",
      title: L("每次请求的归属行已关掉", "The per-request attribution line is off"),
      why: L(
        "CLAUDE_CODE_ATTRIBUTION_HEADER=0。不关的话，每个请求的 system prompt 头上都会带一行 x-anthropic-billing-header：版本、入口、cc_prompt_id、cc_prev_req、轮次序号，以及 claude.ai 的 cc_project —— 把同一账号的请求按顺序串成一条链。代价是 Message Threads 不可用；确实要用就在那个环境上打开「保留归属行」。",
        "CLAUDE_CODE_ATTRIBUTION_HEADER=0. Otherwise every request carries an x-anthropic-billing-header line in its system prompt: version, entrypoint, cc_prompt_id, cc_prev_req, turn indexes and the claude.ai cc_project — chaining one account's requests in order. The cost is Message Threads; turn on “keep the attribution line” per environment if you need it.",
      ),
    }),
    item({
      key: "env-clean-creds",
      group: "已加固",
      level: "ok",
      status: "ok",
      title: L("云凭据和自定义 header 不会跟着继承", "Cloud credentials and custom headers are not inherited"),
      why: L(
        "AWS_* / GOOGLE_APPLICATION_CREDENTIALS / OTEL_* / git 配置注入都清掉了，CLAUDE_* 和 ANTHROPIC_* 也按前缀整族清 —— 包括 CLAUDE_TRUSTED_DEVICE_TOKEN：它一旦从父进程继承进来，客户端会跳过设备注册、直接拿别的账号的设备令牌当自己的。",
        "AWS_*, GOOGLE_APPLICATION_CREDENTIALS, OTEL_* and injected git config are cleared, and CLAUDE_* / ANTHROPIC_* are purged by prefix — including CLAUDE_TRUSTED_DEVICE_TOKEN, which would otherwise let the client skip enrollment and adopt another account's device token.",
      ),
    }),
    item({
      key: "stun-self-blocked",
      group: "已加固",
      level: "ok",
      status: "ok",
      title: L("本应用发不出 STUN", "This app cannot send STUN"),
      why: L(
        "WebRTC 的构造器在页面加载时就被取掉了（Chromium 那几个策略开关实测在 Electron 里一个都不管用，只有删构造器是 0 包）。",
        "The WebRTC constructor is removed at load. Chromium's policy switches were measured to do nothing in Electron; removing the constructor gave 0 packets.",
      ),
    }),
  );

  // ── 改不了的（说清楚，不制造幻觉）────────────────────────────────
  items.push(
    item({
      key: "kernel-shared",
      group: "改不了",
      level: "info",
      status: "unfixable",
      title: L("内核版本、架构、用户名、家目录是共用的", "Kernel, architecture, user name and home are shared"),
      why: L(
        "macOS 没有网络命名空间，靠应用层换不掉 uname -r、USER、HOME。要连这些都不同，只有真虚拟机（Apple Virtualization.framework / Firecracker）一条路。说清楚比假装做到了有用。",
        "macOS has no network namespaces; an app cannot change uname -r, USER or HOME. Only a real VM can. Saying so is more useful than pretending.",
      ),
    }),
  );

  const count = (level) => items.filter((i) => i.level === level && i.status !== "ok").length;
  return {
    items,
    danger: count("danger"),
    warn: count("warn"),
    unfixable: items.filter((i) => i.status === "unfixable").length,
    checkedAt: Date.now(),
  };
}

module.exports = { build };