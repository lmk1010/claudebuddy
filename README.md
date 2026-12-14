<p align="center">
  <img src="docs/assets/app-icon.png" width="120" alt="ClaudeBuddy">
</p>

<h1 align="center">ClaudeBuddy</h1>

<p align="center">
  给 [CC] 一个隔离、可控、不用反复配置的家
</p>

<p align="center">
  <a href="#安装"><img src="https://img.shields.io/badge/platform-macOS%20ARM64-lightgrey" alt="Platform"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License"></a>
  <img src="https://img.shields.io/badge/Electron-44-47848F?logo=electron&logoColor=white" alt="Electron">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React">
  <a href="https://github.com/lmk1010/claudebuddy/releases"><img src="https://img.shields.io/badge/version-0.2.11-cc785c" alt="Version"></a>
</p>

<p align="center">
  <img src="docs/assets/shot-home-v0211.png" width="880" alt="首页">
</p>

---

## 它解决什么问题

同一台机器上跑多个 Claude Code 账号，事情会变得很别扭：

- 凭据在 Keychain，条目名是 `Claude Code-credentials-<配置目录哈希前8位>`，记不住哪个是哪个
- 配置目录散落在 `~/.claude*` 和 `~/.codex-config-ui/prof_*`，删号时容易漏
- 想彻底清掉一个废号，得同时处理目录、Keychain、登记文件三处
- 出了问题分不清是账号被限制、网络被拦、还是额度用完——三种处理方式完全不同

ClaudeBuddy 把这些收进一个窗口，一个账号一个环境。

## 功能

**环境隔离**

每个账号一个独立的 `CLAUDE_CONFIG_DIR`，独立的 Keychain 凭据，独立的出口代理。切换账号不用再手打环境变量，也不会因为一个号出问题把另一个号带下水。

**出口绑定**

每个环境绑定自己的出口。出口不可用时请求直接失败，不会回退直连；会话运行中巡检 Claude 主进程的 TCP 连接，发现绕过代理的连接立刻提示，并记进体检。

**终端**

内嵌 xterm，直接跑 Claude Code。会话状态在侧栏一目了然——绿点是进程在跑，灰点是不在线。

**体检与清理**

打开就自动查，不需要点按钮。扫描三类配置目录，标出每个环境的状态（正常 / 掉登录 / 空壳），一键清理。目录移到回收站可捞回，Keychain 条目直接删除。

**连通归因**

请求失败时，判断是网络层、Cloudflare 挑战层、账号层还是额度层——四层的处理方式毫无交集，猜是猜不出来的。模块真发请求、按响应头与响应体判定，并明确标出哪些是推断、哪些是实测。

**节奏看护**

请求节奏可视化，避免无意识的密集调用；用量看板。

## 界面

**首页** —— 问候、切换环境、直接开新会话

<img src="docs/assets/shot-home-v0211.png" width="100%" alt="首页">

**首次启动**依次检查电脑、选择环境、设置网络出口，最后登录 Claude。登录可稍后完成。

<table>
  <tr>
    <td width="33%"><img src="docs/assets/shot-onboard-1.png" alt="检查电脑"></td>
    <td width="33%"><img src="docs/assets/shot-onboard-2.png" alt="选择环境"></td>
    <td width="33%"><img src="docs/assets/shot-onboard-3.png" alt="网络出口"></td>
  </tr>
  <tr>
    <td align="center"><sub>1 · 检查电脑</sub></td>
    <td align="center"><sub>2 · 选择环境</sub></td>
    <td align="center"><sub>3 · 网络出口</sub></td>
  </tr>
</table>

#### 直连、代理与 IPv6 自查

在「设置 → 使用教程」可以直接搜索问题，例如「IPv6」「代理」或「M4」。也可以从「网络」打开「直连与 IPv6 指南」。搜索只匹配应用内的问答。

1. **直连**　选择「使用直连并继续」，然后登录 Claude 或稍后进入应用。直连使用系统路由，整机 VPN 或 TUN 仍可能接管流量。
2. **自有代理**　先启动代理软件。在引导里检测本机代理，或填写软件设置里显示的 HTTP 地址和端口。端口连接失败时，核对设置后在原步骤重试。
3. **App 托管**　选节点并创建出口，实例就绪后继续。添加和刷新远程订阅使用系统路由，也可以导入本地 YAML。如果此环境的托管出口停止，可到「网络出口」重启对应实例，再返回会话点「重试启动」。
4. **IPv6**　在「网络测试」选中要检查的环境并确认检测。结果显示这条线路本次观测到的 IPv4、IPv6 地址。若要和系统路由比较，再单独选择「本机直连」跑一次。IPv6 显示「未验证」时，只能确认本次没有测到地址。
5. **会话中切换出口**　会话顶部会保留启动时的线路。保存出口设置后，可点「按当前配置重启」续接已经保存的对话。

早期版本可能把代理跑出的 IPv4 和本机直连跑出的 IPv6 放在一起。请用新版重新选择对应的代理环境测试。健康评分里的出口记录只反映已有测量，IPv6 请在「网络测试」单独核对。

选了代理的环境会用自己的出口发起 App 内的续期和检测。登录授权页在 Chromium 系浏览器里会带上同一条出口（隐私窗口使用一次性资料目录）；Firefox、Safari 和系统默认浏览器没有等价的命令行开关。终端里读代理变量的程序会走环境出口（Node 已注入 `NODE_USE_ENV_PROXY`），`ssh`、`ping`、`dig` 这类不读代理的仍走系统网络。

从 Git 克隆时，代理环境请使用 HTTPS 仓库地址。私有仓库应先配置当前环境的 Git 凭据。Claude Code 退出后，可从会话页打开单独的普通终端。

**环境** —— 一个账号一个目录、一套凭据、一条出口

<table>
  <tr>
    <td width="50%"><img src="docs/assets/shot-accounts-v0211.png" alt="环境"></td>
    <td width="50%"><img src="docs/assets/shot-sessions.png" alt="会话"></td>
  </tr>
  <tr>
    <td align="center"><sub>环境：状态、登录情况、出口一览</sub></td>
    <td align="center"><sub>会话：运行中的终端在这里</sub></td>
  </tr>
</table>

**设备指纹** —— 每个环境一套身份、画像与设备密钥

<img src="docs/assets/shot-fingerprint.png" width="100%" alt="设备指纹">

`userID` / `machineID` 独立且可轮换；终端类型、终端版本、语言、时区按环境配置；受信设备密钥可查看并按账号清除。请求里的归属行默认关闭，需要 Message Threads 时可在「请求画像」单独打开。

**网络** —— 真发请求，按层判定 403 卡在哪

<img src="docs/assets/shot-network.png" width="100%" alt="网络测试">

**出口** —— 每个环境一条线，失败了直接停

<img src="docs/assets/shot-network-exit.png" width="100%" alt="出口配置">

出口不可用时请求直接失败，不会悄悄回退直连。会话运行中还有直连告警：发现没走环境出口的连接会立刻提示。

**设置** —— 语言、外观、终端、快捷键

<table>
  <tr>
    <td width="50%"><img src="docs/assets/shot-settings.png" alt="设置 · 通用"></td>
    <td width="50%"><img src="docs/assets/shot-settings-appearance.png" alt="设置 · 外观"></td>
  </tr>
  <tr>
    <td align="center"><sub>通用：语言、恢复会话、新手引导</sub></td>
    <td align="center"><sub>外观：主题、字号</sub></td>
  </tr>
</table>

## 安装


**下载**

打开 [Releases](https://github.com/lmk1010/claudebuddy/releases)，选择最新版本发布说明中的 Apple Silicon 安装包。下载 DMG 后打开磁盘映像，将应用拖入「应用程序」。下载 ZIP 后先解压，再将 `ClaudeBuddy.app` 拖入「应用程序」。

已安装的客户端可以在「设置 → 更新」点「检查更新」。客户端通过 [应用更新清单](https://dl.mkstore.life/claudebuddy/latest-mac.yml) 获取版本，用同一版本的 ZIP 安装更新。

> 未做 Apple 公证，首次打开需要右键 → 打开，或到「系统设置 → 隐私与安全性」放行。

**从源码**

```bash
git clone https://github.com/lmk1010/claudebuddy.git
cd claudebuddy/app
npm install
npm run app      # 完整应用
```

`npm run dev` 是浏览器预览，没有主进程，PTY、终端、登录不可用。

**打包**

```bash
cd app
npm run dmg      # 产出 release/*.dmg
```

发布时，将同一份签名后的 DMG 和 ZIP 上传 GitHub Release。通过 `scripts/publish-r2.sh` 将当次的安装包、更新包和清单发布到应用更新源。传给脚本的目录只应包含本次出包的产物。

## 设计上的几个决定

**清理不等于删除。** 目录移到 `~/.claude-buddy-trash/`，删错了能捞回来。Keychain 条目是直接删的——那本来就是要清的东西。

**「掉了登录」不清理。** 一个 600MB、26 段对话的目录，重新登录就能接着用。按「没凭据」就删，是在毁资料。只有真正的空壳才建议清。

**不判断账号是否被封。** 那需要联网，本地看不出来。所以必须由用户自己点清理——这一点没有自动化，也不该自动化。

**诊断靠控制变量，不靠清单。** 判断「什么在挡我」，唯一可靠的办法是固定其他条件只改一项。

## 项目结构

```
app/
  electron/          主进程
    main.cjs         窗口、IPC、进程管理
    account.cjs      账号与配置目录
    cleanup.cjs      体检与清理
    diagnose.cjs     连通归因（按层判定）
    checkup.cjs      环境自检
    proxydetect.cjs  代理探测
  src/               渲染进程（React + Vite）
    components/      界面
    lib/bridge.ts    IPC 类型契约
    styles/          设计 token 与样式
docs/                实现说明与设计稿
DESIGN.md            设计系统
```

## 已知边界

- 只在 macOS ARM64 上验证过
- 未做 Apple 公证，首次打开可能需要手动放行
- Firefox / Safari / 系统默认浏览器的登录授权页无法强制走环境出口
- 账号是否被限制不在本地判断，见上文

## 社区

本项目参与并支持 [linux.do](https://linux.do) 社区。

This project actively participates in and supports the [linux.do](https://linux.do) community. Stars, trials, issues and pull requests about environment isolation, per-account exit IP verification, request rhythm, 403 layer attribution and terminal UX are all welcome.

## 许可

MIT，见 [LICENSE](LICENSE)。
