import { useState } from "react";
import { tr } from "../lib/i18n";

export type GuideTarget = "home" | "sessions" | "accounts" | "editNet" | "editLogin" | "clean" | "net" | "keys" | "general";
export type GuideTopic = "direct" | "proxy" | "ipv6" | "health" | "browser" | "start" | "clone" | "retry" | "clean";

type Article = {
  id: GuideTopic;
  group: "network" | "workflow";
  title: string;
  aliases: string[];
  answer: string;
  steps: string[];
  go: [label: string, target: GuideTarget];
};

function articles(): Article[] {
  return [
    {
      id: "direct",
      group: "network",
      title: tr("本机直连会暴露 IPv6 吗？", "Can a direct session expose my IPv6?"),
      aliases: ["直连", "默认环境", "真实ip", "暴露ipv6", "direct", "system route", "public ip"],
      answer: tr(
        "会有这个可能。直连使用 Mac 的系统路由。如果目的地可走 IPv6，服务端可以看到那条路由的公网 IPv6。整机 VPN 或 TUN 仍可能改变实际出口。",
        "Yes, it can. Direct uses your Mac’s system route. If the destination is reached over IPv6, the service can see that route’s public IPv6 address. A system VPN or TUN can change the actual exit.",
      ),
      steps: [
        tr("引导里选「使用直连并继续」。已有环境可到「环境 → 编辑 → 网络出口」切换直连。", "In setup, choose Direct and continue. For an existing environment, open Environments → Edit → Network Exit."),
        tr("在左栏「网络」选择「本机直连」或明确配置了直连的环境。开始前确认愿意让诊断站看到这条线路的公网 IP。", "Under Network, select Direct from this Mac or an environment explicitly set to Direct. Confirm that you are comfortable sharing that route’s public IP with the test sites."),
        tr("如果需要独立线路，请给环境配置代理，开启「没配出口就不允许开会话」，再测试所选环境。", "If you want a separate route, configure a proxy, turn on No exit, no session, then test that environment."),
      ],
      go: [tr("打开环境的网络出口", "Open environment network settings"), "editNet"],
    },
    {
      id: "proxy",
      group: "network",
      title: tr("配了代理就够了吗？", "Is setting a proxy enough?"),
      aliases: ["代理", "反向代理", "托管", "节点", "端口", "7950", "澳大利亚", "proxy", "managed exit", "require proxy", "no_proxy"],
      answer: tr(
        "应用会把所选代理配置交给它启动的 Claude Code。「没配出口就不允许开会话」会在缺少所需代理时拦下受管理的启动。浏览器授权、插件和自行联网的子进程可能采用自己的网络设置。",
        "The app passes the chosen proxy configuration to Claude Code sessions it launches. No exit, no session blocks a managed launch when its required proxy is missing. Browser authorization, plugins and subprocesses that make their own connections can use different network settings.",
      ),
      steps: [
        tr("自定义代理先核对协议、地址和端口。若代理软件提供本地 HTTP 入口，就按其设置填写，例如 HTTP 127.0.0.1:7950。托管代理要先启动对应出口。", "For a custom proxy, confirm its protocol, address and port. If the proxy app provides a local HTTP listener, enter its settings, for example HTTP 127.0.0.1:7950. For a managed proxy, start that exit first."),
        tr("保存后去「网络」选这个环境测试。节点名只是标签，实际出口由代理节点和分流规则决定。", "Save, then test this environment under Network. The node name is a label. The actual exit depends on the proxy server and routing rules."),
        tr("换代理后查看会话顶部。如果还显示启动时的配置，点「按当前配置重启」，再续接已保存的对话。", "After changing the proxy, check the session header. If the session still uses the old configuration, choose Restart with current settings to resume its saved conversation."),
      ],
      go: [tr("打开网络测试", "Open Network Test"), "net"],
    },
    {
      id: "ipv6",
      group: "network",
      title: tr("为什么 IPv4 和 IPv6 显示不同的地方？", "Why do IPv4 and IPv6 show different locations?"),
      aliases: ["ipv6", "ipv4", "ip隔离", "泄露", "泄漏", "漏ip", "武汉", "波士顿", "未验证", "不同地方", "ipv6 leak", "unverified", "different locations"],
      answer: tr(
        "早期版本可能把代理测得的 IPv4 和本机直连测得的 IPv6 放在一起比较。新版对所选线路分别测试 IPv4 和 IPv6。显示「未验证」表示本次没测到 IPv6 地址，实际会话和其他程序仍需按各自的线路判断。",
        "Older versions could compare IPv4 measured through the proxy with IPv6 measured directly from the Mac. The new version tests both families on the selected route. Unverified means this test observed no IPv6 address. Actual sessions and other programs still need separate checks.",
      ),
      steps: [
        tr("先选有问题的环境，记录这条线路的 IPv4、IPv6 和代理地址。只测这个环境时，应用不会附带本机直连测试。", "Test the environment in question and record its IPv4, IPv6 and proxy address. Testing an environment does not also start a direct test."),
        tr("如果愿意用系统出口发检测请求，再单独测「本机直连」。如果两次测得的 IPv6 完全一样，说明两次探测看到了相同公网出口，原因可能是共享上游、TUN 或代理规则。不同的城市定位本身不足以确认泄露。", "If you are comfortable sending test traffic over the system route, test Direct from this Mac separately. The same IPv6 address means the two probes observed the same public exit. A shared upstream, TUN or proxy rules could explain it. Different location labels alone do not establish a leak."),
        tr("如果测得的地址或地区与预期不符，先暂停发送，检查代理软件的节点、IPv6 和分流规则。修正后先复测该环境，再重启旧会话。", "If the address or location is unexpected, pause requests and check the proxy app’s node, IPv6 settings and routing rules. Retest the environment before restarting the old session."),
      ],
      go: [tr("打开网络测试", "Open Network Test"), "net"],
    },
    {
      id: "health",
      group: "network",
      title: tr("健康评分是绿的，为什么还有告警？", "Why are there warnings when the health score is green?"),
      aliases: ["健康", "评分", "绿勾", "m4", "芯片", "apple silicon", "health", "score", "green check", "chip"],
      answer: tr(
        "绿色出口条目表示健康评分有可显示的出口记录。IPv6、另外的应用和整机流量需要单独核对。IPv4 与 IPv6 显示不同地点时，先看检测选的是哪条线路，截图本身不足以判断芯片相关性。",
        "A green exit row means the health check has an exit result to show. IPv6, other apps and system traffic need separate checks. If IPv4 and IPv6 show different locations, start with the selected test route. The screenshot alone does not link this to the Mac’s chip.",
      ),
      steps: [
        tr("在左栏「网络」选择同一个环境。查看本次测得的 IPv4、IPv6，以及该环境是否使用预期代理。", "In Network, select the same environment. Review this run’s IPv4, IPv6 and whether the expected proxy is configured."),
        tr("发现问题时，反馈应用版本、选择的线路和检测状态。分享截图前遮住公网 IP 和账号信息。", "When reporting a problem, include the app version, chosen route and test status. Redact public IPs and account details from screenshots."),
      ],
      go: [tr("打开网络测试", "Open Network Test"), "net"],
    },
    {
      id: "browser",
      group: "network",
      title: tr("登录、Claude Desktop 和终端工具也走这个代理吗？", "Do login, Claude Desktop and terminal tools use this proxy?"),
      aliases: ["登录", "授权", "浏览器", "claude desktop", "mcp", "插件", "dns", "403", "oauth", "browser", "sign in", "login"],
      answer: tr(
        "应用里的环境代理用于它管理的 Claude Code 启动与检测。外部浏览器打开的授权页、独立运行的 Claude Desktop 和自行联网的工具要各自核对。应用内的地址检测也只覆盖该次探测。",
        "The environment proxy applies to managed Claude Code launches and diagnostics. Check browser authorization, a separately running Claude Desktop and tools that open their own connections independently. An in-app address check covers that probe only.",
      ),
      steps: [
        tr("需要登录时，在环境里点击「登录」，确认打开的浏览器使用你预期的线路，再完成授权。", "To sign in, click Sign in in the environment, confirm the browser uses the intended route, then authorize."),
        tr("遇到 403 时，先用「网络」页面测试同一环境，并查看下面的「本机诊断」。报告中区分浏览器授权错误和 CLI 会话错误。", "For a 403, test the same environment in Network and check Local diagnosis below. Specify whether the failure was in browser authorization or in the CLI session."),
      ],
      go: [tr("打开登录设置", "Open sign-in settings"), "editLogin"],
    },
    {
      id: "start",
      group: "workflow",
      title: tr("怎样开始或接回一个会话？", "How do I start or resume a session?"),
      aliases: ["开始", "新建", "会话", "恢复", "接回", "session", "start", "resume", "terminal"],
      answer: tr("新会话使用首页选定的环境和目录。在侧栏点旧会话，可以接回运行中的终端或续接已保存的对话。", "New sessions use the environment and folder selected on Home. Select an old session in the sidebar to reattach to a running terminal or resume the saved conversation."),
      steps: [
        tr("在首页选择环境和项目目录，输入第一条消息并回车。", "On Home, select an environment and project folder, then type your first message and press Enter."),
        tr("打开旧会话时，核对提示里的线路。会话上方可查看启动时的代理配置。", "When reopening a session, review any route prompt. The session header shows the proxy settings used at launch."),
      ],
      go: [tr("打开首页", "Open Home"), "home"],
    },
    {
      id: "clone",
      group: "workflow",
      title: tr("从 Git 克隆失败怎么办？", "What if cloning from Git fails?"),
      aliases: ["git", "克隆", "仓库", "https", "ssh", "clone", "repository"],
      answer: tr("在代理环境里用 HTTPS 仓库地址。私有仓库需要提前能使用的 Git 凭据。", "Use an HTTPS repository URL in a proxied environment. Private repositories need working Git credentials configured ahead of time."),
      steps: [
        tr("首页点「从 Git 克隆」，粘贴地址，选择仓库所在的上一级目录。", "On Home, choose Clone from Git, paste the URL, then pick the parent directory."),
        tr("会话提示克隆失败时，检查仓库地址、凭据和代理，再点「重试启动」。", "If the session reports a clone failure, check the URL, credentials and proxy, then choose Retry launch."),
      ],
      go: [tr("打开首页", "Open Home"), "home"],
    },
    {
      id: "retry",
      group: "workflow",
      title: tr("终端启动失败、退出或不能输入怎么办？", "What if the terminal fails to start, exits or won’t accept input?"),
      aliases: ["失败", "退出", "点不了", "不可点", "不能输入", "没反应", "卡住", "重试", "retry", "stuck", "disabled", "can't type"],
      answer: tr("「正在准备终端」或「正在克隆仓库」期间，终端要等进程就绪才接受输入。失败后会显示原因和可用操作。", "While the terminal is preparing or cloning, input waits until the process is ready. A failure shows its reason and available actions."),
      steps: [
        tr("线路故障先检查出口再重试。目录失效时返回首页重新选目录。", "For route problems, check the exit before retrying. If the folder is missing, select a different one on Home."),
        tr("进程已退出时，可以按当前配置重试 Claude Code，也可以另开一个普通终端。", "If the process has exited, retry Claude Code with the current settings or open a separate regular terminal."),
      ],
      go: [tr("打开会话列表", "Open sessions"), "sessions"],
    },
    {
      id: "clean",
      group: "workflow",
      title: tr("怎样清理本机记录？", "How do I clean up local records?"),
      aliases: ["清理", "痕迹", "历史", "钥匙串", "clean", "keychain", "history"],
      answer: tr("在「设置 → 本机 → 清理本机」选择要处理的项目。确认框会列出影响。", "Under Settings → This Mac → Clean up this Mac, select the items you want to remove. The confirmation describes the impact."),
      steps: [
        tr("先看项目所属环境。保留还要用的会话记录和登录凭据。", "Check which environment owns each item. Keep any conversations and sign-in credentials you still need."),
        tr("移到回收目录的文件可以恢复。删除的钥匙串凭据需要重新授权。", "Files moved to the trash folder can be recovered. Removing Keychain credentials requires signing in again."),
      ],
      go: [tr("打开清理本机", "Open Clean up this Mac"), "clean"],
    },
  ];
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function rank(article: Article, question: string) {
  const title = normalize(article.title);
  if (question === title) return 100;
  if (question.length >= 2 && title.includes(question)) return 50;
  return Math.max(0, ...article.aliases.map((alias) => {
    const key = normalize(alias);
    return question.includes(key) ? key.length : 0;
  }));
}

const GROUPS = ["network", "workflow"] as const;

export default function Guide({ onGo, initialTopic = "direct" }: { onGo: (to: GuideTarget) => void; initialTopic?: GuideTopic }) {
  const [topic, setTopic] = useState<GuideTopic | null>(initialTopic);
  const [query, setQuery] = useState("");
  const clearSearch = () => {
    setQuery("");
    setTopic(initialTopic);
  };
  const all = articles();
  const question = normalize(query);
  const searching = question.length > 0;
  const matches = searching
    ? all.map((article) => ({ article, score: rank(article, question) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ article }) => article)
    : all;
  const selected = matches.find((article) => article.id === topic) ?? matches[0];
  const topicButton = (article: Article) => (
    <button
      key={article.id}
      className="gd-topic"
      type="button"
      aria-current={article.id === selected?.id ? "page" : undefined}
      onClick={() => setTopic(article.id)}
    >
      {article.title}
    </button>
  );

  return (
    <main className="gd">
      <div className="gd-page">
        <header className="gd-header">
          <h1>{tr("使用指南", "User guide")}</h1>
          <label htmlFor="guide-search">{tr("输入问题或关键词", "Search by question or keyword")}</label>
          <div className="gd-search">
            <input
              id="guide-search"
              type="search"
              value={query}
              placeholder={tr("例如：直连会暴露 IPv6 吗？", "For example: Can a direct session expose my IPv6?")}
              onChange={(event) => {
                setQuery(event.target.value);
                setTopic(event.target.value ? null : initialTopic);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  clearSearch();
                }
              }}
            />
            {query && <button type="button" className="btn ghost sm" onClick={clearSearch}>{tr("清空", "Clear")}</button>}
          </div>
        </header>
        <div className="gd-layout">
          <nav className="gd-menu" aria-label={tr("指南目录", "Guide topics")}>
            {searching ? (
              <section>
                <h2 aria-live="polite">{tr(`搜索结果（${matches.length}）`, `Search results (${matches.length})`)}</h2>
                {matches.map(topicButton)}
              </section>
            ) : GROUPS.map((group) => (
              <section key={group}>
                <h2>{group === "network" ? tr("网络与隐私", "Network and privacy") : tr("日常操作", "Everyday workflows")}</h2>
                {all.filter((article) => article.group === group).map(topicButton)}
              </section>
            ))}
          </nav>
          {selected ? (
            <article className="gd-article" aria-labelledby="guide-answer">
              <h2 id="guide-answer">{selected.title}</h2>
              <p>{selected.answer}</p>
              <ol>
                {selected.steps.map((step) => <li key={step}>{step}</li>)}
              </ol>
              <button type="button" className="btn pri" onClick={() => onGo(selected.go[1])}>{selected.go[0]}</button>
            </article>
          ) : (
            <article className="gd-article">
              <h2>{tr("没有找到匹配的问题", "No matching questions")}</h2>
              <p>{tr("试试「IPv6」「代理」「登录」或「克隆」。", "Try IPv6, proxy, sign in or clone.")}</p>
              <button type="button" className="btn ghost" onClick={clearSearch}>{tr("浏览全部问题", "Browse all questions")}</button>
            </article>
          )}
        </div>
      </div>
    </main>
  );
}
