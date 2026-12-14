# ClaudeBuddy 隔离模型

> 依据：对客户端遥测行为的实测（含 331 条字段实证），以及 macOS seatbelt profile 的对照。
> 本文只写"软件真的做了什么"，以及"为什么做不到的就不假装做到"。

---

## 一、风控到底靠什么认人

报告里最有决定性的一条：**`userID` 就是遥测上报的 `device_id`，331/331 实测相等。**

但这不等于"换掉 userID 就安全"。真正把两个账号关联起来的线有四条：

| 关联线 | 能不能换 | 依据 |
|---|---|---|
| 账号 UUID / 邮箱 / orgUuid | **换不掉** | 存在 `oauthAccount` 里，风控支点；`account_on_hold` 在 API 请求、OAuth 回调、Token 刷新三处判定 |
| `userID` / `machineID` | **能换** | `crypto.randomBytes(32).toString("hex")`，纯软件随机，与硬件无关 |
| 出口 IP / `cf_ray` | **能换** | Claude Code 读 `HTTPS_PROXY`，遥测里上报 `https_proxy` |
| uname 画像（OS/内核/arch/shell/终端） | **换不掉** | 客户端主动跑 `uname -s/-r/-m` 采集 |
| git remote 的 SHA-256 前 16 位 | **能变，但变了也没用** | 同一仓库在不同机器得到同一哈希，跨设备可关联 |

结论：**本软件能控的是后三条里的两条（身份、出口）**，账号 UUID 和 uname 画像不是客户端能解决的。
所以界面上不写"已完全隔离"，只写每一层各自做到了什么。

### 命名：叫「暂时风控」，不叫「封号」

客户端能看到的只有一个事实：请求被 `account_on_hold` 拒了。它看不到这个状态是临时的还是永久的，
也看不到风控因为什么判的。所以界面上的标签是**暂时风控**：描述看到的状态，
不替服务端下「这个号死了」的结论。用户因此不会因为一句「已封号」就提前把还能救的号清掉。

---

## 二、四层隔离，逐层对应实现

### 1. 配置隔离（硬隔离，100% 有效）

一个账号 = 一个 `CLAUDE_CONFIG_DIR`。Claude Code 认这个变量，凭据、projects、
file-history、telemetry、stats、uploads 全在目录里。

实现位置：`electron/account.cjs` → `envForAccount()`

```js
env.CLAUDE_CONFIG_DIR = path.join(HOME, account.configDir)
```

**路径只由主进程产生。** 渲染层传进来的是账号 id，不是路径；
主进程再用 `/^\.claude(-[a-z0-9-]+)?$/` 白名单卡一道。
这样即使 UI 有 bug 或注入，也不可能把两个账号指到同一个目录。

同时清掉所有会破坏隔离的继承变量：

```js
delete env.ANTHROPIC_API_KEY       // 父进程带的 key 会把账号指错
delete env.ANTHROPIC_AUTH_TOKEN
delete env.CLAUDE_CODE_OAUTH_TOKEN
delete env.HTTPS_PROXY             // 上一层的代理不能漏进来
```

### 2. 网络隔离（有效，取决于代理质量）

`HTTPS_PROXY` 和 `https_proxy` 都设 —— 源码里两种写法都读。

```js
env.HTTPS_PROXY = env.https_proxy = url
env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1"
```

**一个账号固定一个出口。** 出口 IP 频繁跳变本身就是信号，
所以界面会记住"上次测到的 IP"，变了就明确告警：

> IP 跳变了：1.2.3.4 → 5.6.7.8。同一个账号频繁换出口本身就是信号。

出口检测走**和 Claude Code 完全相同的代理环境变量**，
否则测出来的数没有意义，比不测更糟。测不到就显示 `—`，不填假数。

### 3. 身份隔离（有效，但有边界）

轮换 `~/.claude.json` 里的 `userID` 和 `machineID`：

- 只改这两个，**不动 `oauthAccount`** —— 那是账号身份，删了等于掉登录
- 顺手删掉 `summonSidKey` / `remoteControlMachineId`，让它们按需重新生成
- 改前自动备份 `.bak-<时间戳>`
- **账号还有活着的终端时拒绝轮换** —— 否则运行中的进程会把旧值写回去

界面上写清楚它解决什么：

> 轮换它能重置"这台机器"的画像，但换不掉账号 UUID、uname 画像、仓库哈希和 IP —— 那四条线还在。

#### 3.1 请求里到底带了什么（2.1.322 → 2.1.346 逆向核对）

把两个版本的二进制都抽了字符串表、对关键函数做了源码级阅读，请求里的身份分三层：

| 层 | 字段 | 能不能动 |
|---|---|---|
| `metadata.user_id`（每个请求的 body） | `device_id`（就是配置里的 `userID`）、`account_uuid`、`session_id`、`parent_session_id`、`tk` | `device_id` 能轮换；`account_uuid` 换不掉 |
| 归属行（拼在 system prompt 头上，不是 HTTP 头） | `cc_version`（版本 + 首条消息的 3 位哈希）、`cc_entrypoint`、`cc_prompt_id`、`cc_prev_req`、`cc_prev_msg`、`cc_turn_index`、`cc_project`、`cc_workload`、`cc_is_subagent` | 官方开关 `CLAUDE_CODE_ATTRIBUTION_HEADER=0` 整行关掉 |
| HTTP 头 | `claude-cli/<版本>`、`x-app: cli`、`x-stainless-os/arch/runtime`、`X-Trusted-Device-Token` | 前几项改不了；最后一项只有登记过设备才带 |

2.1.346 相对 2.1.322 的实际变化（changelog + 二进制双向核对）：

- `cc_entrypoint` 也进了 `metadata.user_id`（走 LLM gateway 时）；
- 新增 `CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS`，只影响入口标签；
- 新增 `OTEL_RESOURCE_INCLUDE_HOST`，默认关，打开才带 `host.name` / `host.id`。

也就是说：**没有一个"全新"的设备指纹通道**，升级是在既有三层上补字段。
软件的处理：`CLAUDE_*` 按前缀整族清、归属行默认关（要用 Message Threads 的环境可以单独打开）。

#### 3.2 受信设备密钥：轮换换不掉的那一把

二进制里读出来的事实：

- 钥匙串服务固定为 `Claude Code-device-keys`，条目里存的是**整机一份** JSON 文档
  `{keys: {<账号 UUID>: {privateKeyPkcs8B64, rowPk?}}}`；条目的 `-a` 是 macOS 账号名，
  不是 claude.ai 的 UUID（源码级核对，不能按 `-a` 删账号）；
- 文件兜底 `~/.claude/.device-keys.json`，结构相同；
- 两处**都不随 `CLAUDE_CONFIG_DIR` 走** —— 同一个账号在哪个环境里用，都是同一把钥匙；
- 环境变量 `CLAUDE_TRUSTED_DEVICE_TOKEN` 优先级最高：只要它在，客户端直接跳过登记
  （`env var takes precedence`）。

所以它不含硬件信息，却是"这台机器登记过"的稳定凭证：轮换 `userID` / `machineID`、
重建环境、重新登录都换不掉它。软件的处理：

- 环境变量按 `CLAUDE_*` 前缀清，别的账号的令牌漏不进来；
- 环境详情 →「设备身份」里显示这把钥匙在不在：文件按账号精确判断；钥匙串只查
  「本机有没有」（读内容会弹系统授权框），用户点「清除」时才读文档；
- 清除只删文档里当前账号那一条，其他账号原样写回；文档空了才删整个条目；
- 它只按账号区分：同一个 claude.ai 账号的多个环境共用一把，这是预期行为。

#### 3.3 继承环境里的宿主痕迹

Claude Code 会读终端相关的环境变量（2.1.346 字符串表里核对得到的：
`TERM_PROGRAM_VERSION`、`TERM_SESSION_ID`、`ITERM_SESSION_ID`、`LC_TERMINAL`、
`COLORFGBG`、`TMUX_PANE`、`SSH_CONNECTION`）。这些不是它自己设的，而是从启动它的
终端继承来的 —— 应用从 iTerm / VS Code / tmux 里启动时，所有环境都带着同一个宿主指纹。

所以 `envForAccount` 在每个环境里：

- 清掉宿主终端标记：`TERM_SESSION_ID` / `TERM_PROGRAM_VERSION` / `ITERM_*` /
  `LC_TERMINAL*` / `TMUX*` / `STY` / `WT_*` / `VSCODE_*` / `WARP_*` / `WEZTERM_*` /
  `KITTY_*` / `ALACRITTY_*` / `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`；
- 由环境自己设 `TERM` / `TERM_PROGRAM` / `TERM_PROGRAM_VERSION` / `LANG` / `TZ`
  （版本号按终端类型配对，避免「Apple_Terminal + iTerm 版本」这种假组合）；
- 清掉通用注入口：`NODE_OPTIONS`（可 `--require` 任意脚本）、`NODE_EXTRA_CA_CERTS` /
  `SSL_CERT_FILE` / `CURL_CA_BUNDLE`（可替换 TLS 信任链）、`GIT_SSL_CAINFO`。

#### 3.4 出口层的第二道闸

环境变量能关掉绝大部分上报（`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，
并单独钉死 `DISABLE_ERROR_REPORTING=1` 与 `DISABLE_AUTOUPDATER=1` —— 总开关的
语义由上游定义，明细开关留着才不怕它哪天改口径），但那一层的前提是
「客户端愿意遵守」：版本升级、开关改名、继承漏一项，都能让它失效。

托管出口是我们自己的 mihomo 实例，规则写死在生成配置里：

```
DOMAIN-SUFFIX,sentry.io,REJECT
DOMAIN-SUFFIX,ingest.us.sentry.io,REJECT
DOMAIN-SUFFIX,growthbook.io,REJECT
DOMAIN-SUFFIX,statsig.com,REJECT
DOMAIN-SUFFIX,statsigapi.net,REJECT
MATCH,<节点>
```

域名是从两个版本的字符串表里核对过的：Sentry 是 `o1158394.ingest.us.sentry.io`，
GrowthBook 是 `cdn.growthbook.io`。事件日志与 RUM 走 `api.anthropic.com` 自己的路径，
不能按域名拦（会连模型请求一起打断），那部分只能靠环境变量。

边界：这条只对「App 托管出口」生效；用户自己填的代理不受我们控制。

#### 3.5 登录那一下也走环境出口

原实现是 `open` 系统浏览器直接打开授权页 —— 那一下用的是本机 IP，
随后 API 请求却从环境出口走，两条线在同一时刻拼在一起。

现在（Chromium 系）：

- `--proxy-server=<环境出口>`，授权页也从同一个出口出去；
- 隐私窗口再套一个一次性 `--user-data-dir`，保证这次登录真的从零开始；
- 代理地址带用户名密码时不传（Chromium 的 `--proxy-server` 不支持认证信息），回退原行为；
- Firefox / Safari / 系统默认没有等价开关，保持原样。

#### 3.6 内部终端的覆盖范围（实测）

「终端里所有程序都走环境出口」这句话不成立 —— 只有读代理环境变量的程序才走。
2026-12-13 在外层 IP 为 `203.10.96.139` 时实测（环境出口 `185.186.60.71`）：

| 程序 | 实际出口 |
|---|---|
| `curl` / `wget` | 185.186.60.71 |
| `git`（HTTPS） | 185.186.60.71（`CONNECT github.com:443` 到 7950） |
| `npm` | 185.186.60.71（`npm_config_*` 指向 7950） |
| `python3` urllib | 185.186.60.71 |
| `node` 自带 `fetch` | **默认走外层 203.10.96.139** |
| `ssh` / `scp` | 外层（不走 HTTP 代理） |
| `ping` / `dig` / `nc` | 外层（ICMP / DNS / 原始 TCP） |

Node 这一条是真实漏洞：MCP server 和用户脚本大量用 Node 的 `fetch`。
`envForAccount` 现在同时注入 `NODE_USE_ENV_PROXY=1`（Node 24 支持），
打开后 `node -e "fetch(...)"` 也回到 185.186.60.71；旧版 Node 忽略该变量，无害。

另外，出口不可用时是**直接失败**而不是回退直连：停掉 7950 后 `curl` 返回
`exit 7 / http 000`。这一点比「走了哪个 IP」更关键 —— 它保证不会悄悄漏出去。

#### 3.7 运行期直连告警

环境隔离是「进程愿意遵守代理变量」，不是系统级强制。任何一条没走代理、直接连出去的
TCP，都带着外层 IP —— 风控上「一次就够」。所以 ClaudeBuddy 不再假设客户端一定守规矩：

- 每个「配了代理的 claude 会话」启动时，跟着起一个只看该进程的巡检（约 0.7 秒一次）；
- 回环（`127.0.0.1` / `::1`）和配置的代理地址放行 —— 正常流量本来就先进本机代理端口；
- 其余任何 `ESTABLISHED` / `SYN_SENT` 的 TCP 连接，立刻弹出告警并记进体检；
- 同一条远端一分钟内只报一次，避免一个连接刷屏；会话结束自动停。

它**不阻断**连接（阻断需要防火墙），只保证第一时间让人知道。也不监控 DNS：
macOS 上解析由 mDNSResponder 代发，且 DNS 查询不携带账号内容。

边界：只盯 App 启动的 claude 主进程。它派生出来的 Bash 命令（`ssh` / `ping`）不看——
那是用户自己发起的；在 shell 标签里手敲 `claude` 也不在监控内（环境变量仍然生效，
但巡检只跟着 App 启动的会话走）。采样是秒级的，短于一次采样的连接可能漏掉；
正常 API 请求（TLS 握手 + 等响应）都长于这个间隔。

### 4. 环境画像（只读，改不掉）

`uname` 三连 + shell + 终端类型。报告说得很清楚这是换不掉的，
所以软件**只采集、只展示，不假装能改**。

---

## 三、登录闭环（实测行为，不是猜的）

`claude auth login` 的真实行为（本机 2.1.308 实测）：

1. 打印一个 OAuth URL（`https://claude.com/cai/oauth/authorize?...`）
2. 停在 `Paste code here if prompted >` 等输入
3. 用户贴码后才写凭据

所以只"显示输出"是不够的 —— 用户拿到的码没地方贴，流程就断在最后一步。
`components/LoginConsole.tsx` 解决的就是这个：

- 从输出里认出 URL，提供"在浏览器中打开授权页"
- 认出 `Paste code` 提示，弹出输入框，回车写进同一个 PTY
- 登录成功与否**只认 `claude auth status --json`**，不解析输出去猜

成功判据是 CLI 自己写下的凭据，不是我们看到的某行文字。

### 终端不会永远挂着

`claude` 退出后 shell 会回到提示符而不是结束 —— 这意味着
"等 PTY 退出"永远等不到。所以：

- 盯 CLI 输出，看到成功/失败关键词就立刻收掉终端
- 10 分钟兜底超时
- 成功登出、取消登录、窗口卸载，都会显式关掉登录终端

以前这里有个真实 bug：登录终端永不关闭，界面一直显示"等待 CLI 输出"。
现在三个出口都堵上了。

---

## 四、退出与痕迹

### 登出

走 `claude auth logout`，保证 Keychain 也跟着清，不在本地猜。

### Keychain 的坑

报告里的关键发现：**主条目 + 每个配置目录一个 8 位 hex 后缀条目**。
所以清理必须按前缀枚举，硬编码服务名会漏掉旧 token。

```js
svce.startsWith("Claude Code-credentials")   // 不是 ===
```

界面提供只读列举，让人先看清有什么，再决定清不清。

### 痕迹清单

按报告里的"清理工具目标面"逐项 stat，不是估算：

对话记录 / 文件历史 / 输入历史 / 遥测 / 行为画像 / 身份文件 / 登录凭据 /
上传文件 / 粘贴缓存 / 配置备份 / shell 快照 / 插件

每条都有真实体积，标出哪几条是 critical。

删环境（连目录删）时，还有一样东西在配置目录之外：**受信设备密钥**。它按 claude.ai
账号签发，存在钥匙串和 `~/.claude/.device-keys.json` 里。删除流程会在删目录**之前**
记下账号 UUID，并且只有确认没有别的环境还在用同一个号时，才把它一起清掉 ——
同号共用一把钥匙的场景不该被误伤。

---

## 五、"每个窗口用什么环境"是怎么保证的

会话创建时，渲染层只传 `{ accountId, cwd }`。
主进程 `term:spawn` 里：

```js
const resolved = resolveAccount(account)   // id → 完整账号
acct.ensureConfigDir(resolved)
const env = acct.envForAccount(resolved)   // 目录 + 代理全在这
pty.spawn(shell, args, { env })
```

所以一个窗口用哪个目录、哪个出口、哪个身份，**在进程启动那一刻就固定了**，
中途不可能改。右栏会把这些如实展示出来：

- 账号（邮箱）
- 出口（代理地址）
- 目录
- 分支

---

## 六、已知边界（不装）

| 做不到 | 原因 |
|---|---|
| 换掉账号 UUID | 服务端主键，客户端无法改 |
| 改 uname 画像 | 客户端主动采集真实内核信息 |
| 内核级隔离 | 未使用容器/虚拟机；文件系统仍是同一个用户 |
| 绕过 `account_on_hold` | 服务端在三个环节判定，本地凭据无效 |
| 保证代理真的换了 IP | 取决于代理本身；软件只能如实检测并告警 |
| 拦截用户自填代理上的遥测域名 | 规则只写进 App 托管出口；别人的代理我们改不了 |
| 覆盖 MDM / 受管设置 | 优先级高于进程环境，只能在机器策略层移除（体检里只读展示） |
| 非 Chromium 浏览器的登录代理 | Firefox / Safari 没有等价的命令行代理开关，授权页沿用系统网络 |
| 仓库里的 `.claude/settings.json` | 项目级设置属于用户内容，软件不读取也不改；它有 `env` / `hooks` 时会在该仓库的会话里生效，开工前自己看一眼 |
| 系统提示词里的 cwd / git remote | 请求里必然带工作目录和仓库信息；多个号在同一仓库工作，这条线只能靠不同工作副本拉开 |
| 归属行关闭后仍要用 Message Threads | 官方开关的固定代价；环境详情里可以单独打开 |

这些全部写在界面上对应的位置，而不是藏在文档里。

---

## 七、改动这一块时必须守住的三条

1. **路径只从主进程出**。渲染层永远只传 id。
2. **状态只从 CLI 读**。登录态、身份、凭据有效性与否，一律问 CLI 或读它写的文件，不在渲染层缓存结论。
3. **做不到的就写 `—`**。测不到 IP、读不到用量、未登录没有邮箱 —— 显示空缺，不填看起来合理的数。
