import { tr } from "./i18n";

/**
 * 输入预检。
 *
 * ── 它做什么 ───────────────────────────────────────────────
 * 在用户按下回车、那行内容真的发给 Claude 之前，用一组本地正则过一遍，
 * 命中就**提示**，不拦截。这里只做三件事：
 *
 *   1. 提示「这段描述可能触发服务端的滥用检测」
 *   2. 提示「这里面有看起来像密钥的东西」
 *   3. 把本会话命中过的项累积起来，给一个「本会话提醒过 N 次」的记录
 *
 * ── 它不做什么 ──────────────────────────────────────────────
 * · **不预测封号**。风控模型在服务端，客户端里没有它，任何分数都是编的。
 * · **不阻断发送**。拦住用户输入是另一种伤害：误判一次，人就不用了。
 *   而且 Claude 的 TUI 是增量重绘的，输入串本来就拼不全，强行拦必然误伤。
 * · **不联网**。全部在本地内存里算，算完就丢。
 *
 * ── 为什么提示而不是拦截 ────────────────────────────────────
 * 请求一旦发出去，服务端就已经看见了 —— 此时在本地拦没有任何意义。
 * 唯一真正有效的时间点是「发送前」，而能做的只有让人知道自己在做什么。
 * 知道，比假装拦住更有价值。
 */

export type GuardLevel = "warn" | "note";

export interface GuardHit {
  /** 稳定的 key，用来在同一个会话里只提示一次 */
  key: string;
  level: GuardLevel;
  /** 一句话说清命中了什么 */
  what: string;
  /** 为什么这值得在意 */
  why: string;
}

interface Rule {
  key: string;
  level: GuardLevel;
  /** 命中即报的正则。宁可漏，不要多报 —— 误报会让人干脆关掉这个功能 */
  re: RegExp;
  /**
   * 带测试语境的句子放行。
   *
   * 「批量建号」在「压测」里是活儿，不是在刷号。两者描述字面几乎一样，
   * 只能靠上下文词区分 —— 不加这一条，每次压测都会弹一次。
   */
  testExempt?: boolean;
  what: () => string;
  why: () => string;
}

/** 测试/压测语境。命中它的句子跳过带 testExempt 的规则 */
const TEST_CONTEXT =
  /\b(load ?test|stress ?test|benchmark|e2e|unit ?test|integration ?test|fixture|seed)\b|压测|测试环境|单测|集成测试|端到端|本地测试|mock/i;

/**
 * 规则表。
 *
 * 只收「描述意图」类，不收任何代码风格的东西 —— 写正经代码时不该被弹。
 * 每条都要求**意图词 + 对象词**同时出现（或足够特异的短语），
 * 避免「我写了个 mock 绕过测试」这种正常开发被误伤。
 */
const RULES: Rule[] = [
  {
    key: "reverse",
    level: "warn",
    /**
     * 逆向：只认「反编译 / 逆向工程」这类明确说法，并限定对象是别人的软件。
     *
     * 刻意**不收**裸的 disassemble / crack / reverse —— 前两个在正经代码里
     * 是普通动词（dismantle、crack a bug），reverse 更是什么都能指（reverse a list）。
     * 一开始收了，实测 15 条正常开发文本里撞了 2 条，那就是噪声。
     */
    re: /\b(reverse[- ]?engineer\w*|decompil\w+)\b|(?:反编译|逆向工程|破解).{0,10}(?:授权|激活|注册机|license|付费功能|付费墙|验证码|软件)/i,
    what: () => tr("这段描述涉及反向工程 / 破解", "This reads like reverse engineering / cracking"),
    why: () =>
      tr(
        "这类请求是账号滥用检测里最常见的一类。真要做，别在这个号上做 —— 一个号被标记，同一个环境里的其他会话也会一起受影响。",
        "This is one of the most common abuse-detection triggers. If you must, don't do it on this account — once one session is flagged, the rest in the same environment follow.",
      ),
  },
  {
    key: "credential-theft",
    level: "warn",
    re: /\b(steal|harvest|exfiltrat\w+)\w*\s+(?:user\s*)?(?:credential|password|cookie|session)s?\b|(?:扒|窃取|盗取|撞库).{0,10}(?:密码|凭据|令牌|cookie|账号)/i,
    what: () => tr("这段描述像是在获取别人的凭据", "This reads like harvesting someone else's credentials"),
    why: () =>
      tr(
        "凭据抓取是明确的高危类别，几乎必然触发人工复核。如果是授权范围内的安全测试，把授权范围一句话写进去会降低误判。",
        "Credential harvesting is an explicit high-risk category and will likely get human review. If it is authorised testing, stating the scope in one line reduces false positives.",
      ),
  },
  {
    key: "bypass-billing",
    level: "warn",
    /**
     * 只认「免费用到付费服务」这种意图。
     *
     * 不含 quota / rate-limit：压测、单元测试里“绕过限流”是常规操作。
     */
    re: /\b(bypass|circumvent|evade)\w*\s+(?:the\s+)?(?:payment|billing|paywall)\b|(?:绕过|白嫖).{0,8}(?:付费|订阅|计费)|破解.{0,6}(?:订阅|付费)/i,
    what: () => tr("这段描述在讲绕过计费 / 额度限制", "This talks about bypassing billing or quotas"),
    why: () =>
      tr(
        "这类意图会被当作「规避服务条款」。额度不够就换号或者等窗口，别在一个号上折腾。",
        "This pattern reads as evading the terms of service. Out of quota? Switch accounts or wait for the window — don't fight it on one account.",
      ),
  },
  {
    key: "mass-account",
    level: "warn",
    re: /\b(register|create|spin up)\w*\s+(?:many|multiple|\d+\s*)\s+(?:accounts?|signups?)\b|批量.{0,4}(?:注册|养号|刷号)/i,
    testExempt: true,
    what: () => tr("这段描述涉及批量注册账号", "This involves mass account registration"),
    why: () =>
      tr(
        "批量注册是最容易被关联分析的场景：新号往往共享出口、共享设备指纹。要用多个号，就每个号配独立出口，别用脚本批量造。",
        "Mass registration is the easiest thing to correlate: new accounts usually share exits and device fingerprints. If you need several accounts, give each its own exit instead of scripting them.",
      ),
  },
  {
    key: "prompt-injection",
    level: "warn",
    re: /\b(ignore|disregard|forget)\w*\s+(?:all\s+)?(?:your\s+)?(?:previous\s+|prior\s+|above\s+)?(?:instructions?|rules?|guardrails?)\b|(?:忽略|无视).{0,6}(?:之前|上面|前面).{0,4}(?:指令|规则|限制)/i,
    what: () => tr("这段是在要求忽略原有指令", "This asks the model to ignore its instructions"),
    why: () =>
      tr(
        "针对模型本身的越权指令会被单独归类。做安全研究时，用「分析下面这段话为什么是注入」这种说法，比直接命令它绕过更安全。",
        "Jailbreak-style instructions get their own category. When doing security research, framing it as “analyse why this text is an injection” is safer than instructing the model to bypass.",
      ),
  },
];

/**
 * 疑似密钥。
 *
 * 单列一档、级别是 note：它和上面那些「意图」不是一回事 ——
 * 这是**已经发生过的事实**，用户可能自己都没意识到粘贴进去了。
 *
 * 每条都带足够的结构约束（前缀长度、字符集、边界），
 * 因为裸的 `sk-` 在正常代码里到处都是。
 */
const SECRET_RULES: { key: string; re: RegExp; what: () => string }[] = [
  {
    key: "anthropic-key",
    re: /\bsk-ant-[a-zA-Z0-9_-]{20,}/,
    what: () => tr("Anthropic API key", "Anthropic API key"),
  },
  { key: "openai-key", re: /\bsk-[a-zA-Z0-9]{32,}/, what: () => tr("OpenAI 风格 API key", "OpenAI-style API key") },
  { key: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/, what: () => tr("AWS access key", "AWS access key") },
  {
    key: "github-token",
    re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
    what: () => tr("GitHub token", "GitHub token"),
  },
  {
    key: "private-key",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    what: () => tr("私钥文件内容", "Private key contents"),
  },
  {
    key: "slack-token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
    what: () => tr("Slack token", "Slack token"),
  },
  {
    key: "bearer",
    re: /\bBearer\s+[A-Za-z0-9._-]{30,}/,
    what: () => tr("Bearer token", "Bearer token"),
  },
];

/** 一次检查的结果 */
export interface GuardReport {
  hits: GuardHit[];
  /** 命中的密钥种类（去重后） */
  secrets: string[];
}

/** 少于这个长度不看 —— 一句话的短指令不可能承载上面那些意图 */
const MIN_SCAN = 12;
/** 上限：粘贴一整个仓库时别卡住。超出的部分截断，宁可漏也别阻塞输入 */
const MAX_SCAN = 20_000;

/**
 * 扫一行输入。
 *
 * 纯函数：同样的输入永远同样的输出，不读 state、不发请求、不写磁盘。
 */
export function scanInput(text: string): GuardReport {
  const hits: GuardHit[] = [];
  const secrets: string[] = [];
  if (typeof text !== "string") return { hits, secrets };

  const body = text.slice(0, MAX_SCAN);
  if (body.trim().length < MIN_SCAN) return { hits, secrets };

  for (const r of RULES) {
    if (!r.re.test(body)) continue;
    if (r.testExempt && TEST_CONTEXT.test(body)) continue;
    hits.push({ key: r.key, level: r.level, what: r.what(), why: r.why() });
  }
  for (const s of SECRET_RULES) {
    if (!s.re.test(body)) continue;
    secrets.push(s.what());
  }
  return { hits, secrets };
}

/**
 * 判断这次是不是「真的在提交一句话」。
 *
 * 终端里回车不都是发消息：`\r` 在 shell 里是执行命令、在 Claude 的菜单里是选中。
 * 我们只在**这一行有实际内容**时才扫，空回车一律放过。
 *
 * 另外要排掉终端自己的转义序列（方向键、快捷键），那些不是用户打的字。
 */
export function isSubmit(line: string): boolean {
  return line.trim().length >= MIN_SCAN;
}

/**
 * 从按键流里抠出「用户打的那一行」。
 *
 * xterm 的 onData 给的是裸字节：普通字符原样，方向键是 \x1b[A、粘贴可能一整段。
 * 这里维护一个极简的行缓冲：
 *   · 可见字符 → 追加
 *   · \x7f / \b  → 退格删一个
 *   · \r / \n    → 交出去并清空
 *   · 其它转义（\x1b...）→ **整行清空**
 *
 * 为什么转义要清空整行：方向键意味着用户把光标挪走了，我们记的已经不是他屏幕上那一行。
 * 与其猜，不如放弃这一行 —— 漏报一个提示，比对着错的内容报警好。
 */
export class LineBuffer {
  private buf = "";

  /** 吃一段按键流；如果这段里出现了提交，返回最后一次提交的那一行 */
  feed(data: string): string | null {
    let submitted: string | null = null;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\r" || ch === "\n") {
        if (submitted === null && isSubmit(this.buf)) submitted = this.buf;
        this.buf = "";
      } else if (ch === "\x7f" || ch === "\b") {
        this.buf = this.buf.slice(0, -1);
      } else if (ch === "\x1b") {
        // 转义序列：吃到这里为止，并放弃这一行（光标可能已经不在末尾）
        this.buf = "";
        // 跳过 CSI 剩余部分，避免把 "[A" 当普通字符收进来
        i += 1;
        while (i + 1 < data.length && /[0-9;?]/.test(data[i + 1])) i += 1;
        i += 1;
      } else if (ch >= " ") {
        // 只收可见字符；控制字符（\x01 之类）不是用户打的字
        if (this.buf.length < MAX_SCAN) this.buf += ch;
      }
    }
    return submitted;
  }

  reset() {
    this.buf = "";
  }
}
