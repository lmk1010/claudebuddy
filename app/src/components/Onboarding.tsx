import { useEffect, useState } from "react";
import type { Account, AccountStatusSnapshot, Exit, ProxyMode } from "../lib/model";
import { PROXY_MODES } from "../lib/model";
import type { CheckupResult, ProxyCandidate, ScannedDir } from "../lib/bridge";
import LoginConsole from "./LoginConsole";
import LoginButton from "./LoginButton";
import Art from "./Art";
import IpBadge from "./IpBadge";
import ExitSubscribe from "./ExitSubscribe";
import { IconCheck, IconCopy, IconRefresh } from "./iconAliases";
import { tr } from "../lib/i18n";

const TITLE: Record<number, string> = {
  get 1() {
    return tr("先检查一下", "Quick check");
  },
  get 2() {
    return tr("选择或创建环境", "Choose or create an environment");
  },
  get 3() {
    return tr("设置网络出口", "Set up network exit");
  },
  get 4() {
    return tr("登录 Claude", "Sign in to Claude");
  },
};

const STEP_NAME: Record<number, string> = {
  get 1() {
    return tr("检查电脑", "Check your Mac");
  },
  get 2() {
    return tr("环境", "Environment");
  },
  get 3() {
    return tr("网络出口", "Network exit");
  },
  get 4() {
    return tr("登录 Claude", "Sign in to Claude");
  },
};

interface Props {
  checkup: CheckupResult | null;
  checkingUp: boolean;
  installLog: string;
  installing: boolean;
  accounts: Account[];
  status: Record<string, AccountStatusSnapshot>;
  activeAccount: Account | null;
  exits: Exit[];
  loginTermId: string | null;
  busy: boolean;
  proxyCandidates: ProxyCandidate[] | null;
  scanningProxy: boolean;
  exitIp: Record<string, string | null>;
  onRunCheckup: () => void;
  onInstall: () => void;
  onCopyCmd: (cmd: string) => void;
  onOpenFolderScan: () => Promise<ScannedDir[]>;
  onImportDir: (configDir: string, label: string) => void;
  onCreateAccount: (label: string) => Account;
  onSelectAccount: (id: string) => void;
  onLogin: (id: string, browser?: string) => void;
  onCancelLogin: (id: string) => void;
  onScanProxy: () => void;
  onSetProxy: (id: string, proxy: Account["proxy"]) => void;
  onCheckExit: (id: string) => void;
  /** 在引导里直接建一个托管出口（App 托管那条路） */
  onCreateExit: (exit: Omit<Exit, "id"> & { id?: string }) => void;
  onFinish: () => void;
  /** 有值时显示「返回应用」—— 重新进引导的老用户用 */
  onExit?: () => void;
}

export default function Onboarding(p: Props) {
  const [step, setStep] = useState(1);
  const [showInstall, setShowInstall] = useState(false);
  const [showManualProxy, setShowManualProxy] = useState(false);
  const [scanned, setScanned] = useState<ScannedDir[] | null>(null);
  const [openScan, setOpenScan] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [newLabel, setNewLabel] = useState("");
  const [manual, setManual] = useState({ host: "", port: "" });
  const [obMode, setObMode] = useState<ProxyMode>("direct");
  const [subPick, setSubPick] = useState<{ subId: string; node: string; label: string } | null>(null);
  const [obErr, setObErr] = useState<string | null>(null);
  const [obStarting, setObStarting] = useState(false);
  const [checkingRoute, setCheckingRoute] = useState(false);

  const st = p.activeAccount ? p.status[p.activeAccount.id] : undefined;
  const loggedIn = st?.auth === "signedIn";
  const px = p.activeAccount?.proxy;
  const hasProxy = Boolean(px && px.protocol !== "none" && px.host && px.port);
  const managed = hasProxy && p.exits.some((exit) => exit.id === p.activeAccount?.exitId && exit.managed);
  const currentMode = managed ? "managed" : hasProxy ? "own" : "direct";
  const routeReady = obMode === "direct" || currentMode === obMode;
  const ip = p.activeAccount ? p.exitIp[p.activeAccount.id] : null;
  const blocked = !p.checkup?.ok;

  /**
   * 在引导里建一个托管出口。
   *
   * 和新建出口弹窗里是同一套顺序：先起实例拿到真端口，再记进环境。
   * 引导里也必须这样做 —— 否则用户"完成引导"之后拿到的是一个指向
   * 不存在端口的出口，第一次开会话就失败。
   */
  const createManagedInOb = async () => {
    const acc = p.activeAccount;
    if (!subPick || !acc) return;
    setObStarting(true);
    setObErr(null);
    const exitId = `x-${Date.now().toString(36)}`;
    try {
      const r = await window.claudeBuddy.exitStart({ exitId, subId: subPick.subId, node: subPick.node });
      if (!r.ok || !r.port) {
        setObErr(r.reason ?? tr("实例启动失败", "Failed to start the instance"));
        return;
      }
      p.onCreateExit({
        id: exitId,
        label: subPick.label,
        node: subPick.node,
        proxy: { protocol: "http", host: r.host ?? "127.0.0.1", port: r.port, noProxy: "localhost,127.0.0.1,::1" },
        managed: { subId: subPick.subId, node: subPick.node },
      });
      setSubPick(null);
    } catch (error) {
      setObErr(String(error));
    } finally {
      setObStarting(false);
    }
  };

  // 装好之后自动回到检查屏
  useEffect(() => {
    if (showInstall && !blocked && p.checkup) setShowInstall(false);
  }, [showInstall, blocked, p.checkup]);

  const continueWithRoute = async () => {
    const account = p.activeAccount;
    if (!account || !routeReady) return;
    setObErr(null);
    if (obMode === "direct") {
      if (hasProxy || account.enforceProxy) p.onSetProxy(account.id, { protocol: "none", host: "", port: 0 });
      setStep(4);
      return;
    }
    setCheckingRoute(true);
    try {
      const { open } = await window.claudeBuddy.portOpen({ host: account.proxy.host, port: account.proxy.port });
      if (!open) {
        setObErr(tr("代理端口无法连接。请启动代理或检查地址和端口，再重试。", "The proxy port is unreachable. Start the proxy or check the address and port, then try again."));
        return;
      }
      setStep(4);
    } catch (error) {
      setObErr(String(error));
    } finally {
      setCheckingRoute(false);
    }
  };

  // ── 安装屏（只讲安装） ──
  if (showInstall) {
    return (
      <div className="ob">
        <div className="ob-copy ob-alone">
          <button className="ob-back" onClick={() => setShowInstall(false)}>
            {tr("← 返回检查", "← Back to check")}
          </button>
          <h1 style={{ fontSize: 30 }}>{tr("安装 Claude Code", "Install Claude Code")}</h1>
          <p>{tr("装好这一样，剩下的都在这里点。", "Install this one thing and do the rest right here.")}</p>

          <div className="inst-opts">
            <div className="inst-opt">
              <div className="inst-opt-t">
                <b>{tr("让我来装", "Install it for me")}</b>
                <span className="inst-tag">{tr("推荐", "Recommended")}</span>
              </div>
              <small>{tr("运行官方命令，不用开终端", "Runs the official command, no Terminal needed")}</small>
              <button
                className="btn pri"
                onClick={p.onInstall}
                disabled={p.installing}
              >
                {p.installing ? tr("正在安装…", "Installing…") : tr("一键安装", "Install")}
              </button>
            </div>

            <div className="inst-opt">
              <div className="inst-opt-t">
                <b>{tr("或者自己在终端跑", "Or run it in Terminal")}</b>
              </div>
              <small>{tr("装完回来点「重新检查」", "When done, come back and click “Check again”")}</small>
              <div className="inst-cmd">
                <code className="selectable">npm install -g @anthropic-ai/claude-code</code>
                <button
                  className="inst-copy"
                  title={tr("复制", "Copy")}
                  onClick={() => p.onCopyCmd("npm install -g @anthropic-ai/claude-code")}
                >
                  <IconCopy size={12} />
                </button>
              </div>
            </div>
          </div>

          {(p.installing) && (
            <div className="inst-progress">
              <span className="spinner" />
              <span>{tr("正在下载，网速慢要等一两分钟", "Downloading. This can take a minute or two on a slow connection")}</span>
            </div>
          )}

          {p.installLog && (
            <pre className="ob-term selectable inst-log">{p.installLog.slice(-900)}</pre>
          )}

          <div className="ob-acts" style={{ marginTop: 18 }}>
            <button className="btn" onClick={p.onRunCheckup} disabled={p.checkingUp}>
              {tr("装好了，重新检查", "Installed, check again")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ob">
      {/* 从设置里重新打开引导的人，随时能回去，不用硬走完三步 */}
      {p.onExit && (
        <button className="ob-exit" onClick={p.onExit}>
          {tr("返回应用", "Back to app")}
        </button>
      )}
      <div className="ob-art">
        <Art name="welcome" />
      </div>

      <div className="ob-copy">
        <img className="ob-icon" src="./assets/app-icon.png" alt="" />
        <h1>{TITLE[step]}</h1>

        <div className="ob-steps">
          {[1, 2, 3, 4].map((n) => (
            <span key={n} className={`ob-dot${step === n ? " on" : ""}${step > n ? " done" : ""}`}>
              {step > n ? <Tick /> : n}
            </span>
          ))}
          <span className="ob-step-name">{STEP_NAME[step]}</span>
        </div>

        {/* ═══ 1 检查电脑 ═══ */}
        {step === 1 && (
          <>
            <p>{p.checkingUp ? tr("正在检查…", "Checking…") : blocked ? tr("还差一样东西。", "One thing is missing.") : tr("都没问题。", "All good.")}</p>

            <div className="ck">
              {(p.checkup?.items ?? []).map((item) => (
                <div key={item.key} className={`ck-item ${item.status}`}>
                  <span className="ck-icon">
                    {item.status === "ok" ? <Tick /> : item.status === "warn" ? <Bang /> : <Cross />}
                  </span>
                  <span className="ck-name">{item.label}</span>
                  <span
                    className="ck-val"
                    title={`${item.title}${item.detail ? ` · ${item.detail}` : ""}`}
                  >
                    {item.title}
                  </span>
                </div>
              ))}
              {!p.checkup && !p.checkingUp && (
                <div className="ck-item">
                  <span className="ck-name">{tr("还没检查", "Not checked yet")}</span>
                  <button className="btn" style={{ marginLeft: "auto" }} onClick={p.onRunCheckup}>
                    <IconRefresh />
                    {tr("重新检查", "Check again")}
                  </button>
                </div>
              )}
            </div>

            {blocked && (
              <button className="inst-entry" onClick={() => setShowInstall(true)}>
                <span className="inst-entry-icon">
                  <Cross />
                </span>
                <span className="inst-entry-body">
                  <b>{tr("还差 Claude Code", "Claude Code is missing")}</b>
                  <small>{tr("点这里去安装，装完自动回来", "Click to install. You'll return here automatically")}</small>
                </span>
                <span className="inst-entry-go">→</span>
              </button>
            )}
          </>
        )}

        {/* ═══ 2 建环境 + 登录 ═══ */}
        {step === 2 && (
          <>
            <p>
              {tr(
                "起个名字就行 —— 设备码、终端画像这些软件自己分配好，每个环境互不重样。",
                "Just pick a name. Device IDs and terminal profiles are assigned for you, and each environment gets its own.",
              )}
            </p>

            <div className="ob-row">
              <input
                className="ob-input"
                value={newLabel}
                placeholder={tr("给这个环境起个名字", "Name this environment")}
                onChange={(e) => setNewLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newLabel.trim()) {
                    const a = p.onCreateAccount(newLabel.trim());
                    p.onSelectAccount(a.id);
                    setNewLabel("");
                  }
                }}
              />
              <button
                className="btn pri"
                disabled={!newLabel.trim()}
                onClick={() => {
                  const a = p.onCreateAccount(newLabel.trim());
                  p.onSelectAccount(a.id);
                  setNewLabel("");
                }}
              >
                {tr("新建", "Create")}
              </button>
            </div>

            <button
              className="ob-alt"
              onClick={async () => {
                setOpenScan(!openScan);
                if (openScan || scanned) return;
                setScanError(null);
                try {
                  setScanned(await p.onOpenFolderScan());
                } catch {
                  setScanError(tr("读取已有环境失败。收起后重新打开可重试。", "Couldn't read existing environments. Close and reopen this section to retry."));
                }
              }}
            >
              <span>{tr("或者，用电脑上已有的", "Or use one already on this Mac")}</span>
              <span className="ob-alt-go">{openScan ? tr("收起", "Hide") : tr("查看 →", "View →")}</span>
            </button>

            {openScan && (
              <div className="ob-scan">
                {scanError ? (
                  <div className="xp-err" role="alert">{scanError}</div>
                ) : !scanned ? (
                  <div className="in-cap">{tr("扫描中…", "Scanning…")}</div>
                ) : scanned.length === 0 ? (
                  <div className="in-cap">{tr("没找到已有环境。", "No existing environments found.")}</div>
                ) : (
                  scanned.map((d) => (
                    <button
                      key={d.configDir}
                      className="ob-item"
                      onClick={() => {
                        p.onImportDir(d.configDir, d.configDir.replace(/^\.claude-?/, "") || tr("导入", "Imported"));
                        setScanned(null);
                        setOpenScan(false);
                      }}
                    >
                      <span className="ob-item-main">
                        <b>~/{d.configDir}</b>
                        <small>
                          {d.email ?? tr("没登录过", "Never signed in")} · {tr(`${d.sessions} 个对话`, `${d.sessions} sessions`)}
                        </small>
                      </span>
                      <span className="ob-item-add">{tr("用它", "Use")}</span>
                    </button>
                  ))
                )}
              </div>
            )}

            {p.accounts.length > 0 && (
              <>
                <div className="ob-label">{tr("选中的环境", "Selected environment")}</div>
                <div className="ob-pick">
                  {p.accounts.map((a) => (
                    <button
                      key={a.id}
                      className={`ob-item${p.activeAccount?.id === a.id ? " on" : ""}`}
                      onClick={() => p.onSelectAccount(a.id)}
                    >
                      <span className="av" style={{ background: a.tint }}>
                        {a.label.slice(0, 1)}
                      </span>
                      <span className="ob-item-main">
                        <b>{a.label}</b>
                        <small>
                          ~/{a.configDir} · {a.terminal?.term ?? ""}
                        </small>
                      </span>
                      {p.activeAccount?.id === a.id && <span className="ob-item-add">{tr("已选", "Selected")}</span>}
                    </button>
                  ))}
                </div>
              </>
            )}


          </>
        )}

        {/* ═══ 3 网络出口 ═══ */}
        {step === 3 && p.activeAccount && (
          <>
            <p>
              {tr(
                "这个环境走哪条路出去？三种方式都能用，之后在环境设置里随时能换。",
                "How should this environment go out? All three work, and you can switch later in the environment settings.",
              )}
            </p>

            {/* 三种方式 —— 和「网络出口」页上的是同一套概念、同一套配色 */}
            <div className="pm-cards ob-modes">
              {PROXY_MODES.map((m) => {
                const on = obMode === m.id;
                return (
                  <button
                    key={m.id}
                    className={`pm-card${on ? " on" : ""}`}
                    disabled={obStarting || checkingRoute}
                    onClick={() => {
                      setObErr(null);
                      setObMode(m.id);
                    }}
                    data-mode={m.id}
                  >
                    <span className="pm-t">
                      <b>{tr(m.zh, m.en)}</b>
                      {m.id === "managed" && <em>{tr("推荐", "Recommended")}</em>}
                      {on && (
                        <span className="pm-on">
                          <IconCheck size={11} />
                        </span>
                      )}
                    </span>
                    <small>{tr(m.dzh, m.den)}</small>
                  </button>
                );
              })}
            </div>

            {obMode === "managed" && (
              <div className="ob-flow">
                <ExitSubscribe selected={subPick} onPick={setSubPick} />
                <button
                  className="btn pri ob-go"
                  disabled={!subPick || obStarting || checkingRoute}
                  onClick={() => void createManagedInOb()}
                >
                  <IconCheck size={11} />
                  {obStarting ? tr("启动中…", "Starting…") : tr("创建这个出口", "Create this exit")}
                </button>
              </div>
            )}

            {obMode === "own" && (
              <>
                <button className="btn ghost" disabled={p.scanningProxy || checkingRoute} onClick={p.onScanProxy}>
                  {p.scanningProxy ? tr("检测中…", "Checking…") : tr("检测本机代理", "Find local proxies")}
                </button>
                {p.scanningProxy && !p.proxyCandidates ? (
                  <div className="ob-wait" style={{ marginTop: 8 }}>
                    <span className="spinner" />
                    {tr("正在检测本机代理…", "Detecting local proxies…")}
                  </div>
                ) : (
                  <div className="proxy-list">
                    {(p.proxyCandidates ?? [])
                      .filter((c) => c.ok && !(managed && c.host === px?.host && c.port === px.port))
                      .map((c) => {
                        const used = hasProxy && px!.host === c.host && px!.port === c.port && px!.protocol === c.protocol;
                        return (
                          <button
                            key={`${c.host}:${c.port}`}
                            className={`proxy-item${used ? " used" : ""}`}
                            disabled={checkingRoute}
                            onClick={() => {
                              if (used) return;
                              setObErr(null);
                              p.onSetProxy(p.activeAccount!.id, {
                                protocol: c.protocol,
                                host: c.host,
                                port: c.port,
                                noProxy: "localhost,127.0.0.1,::1",
                              });
                            }}
                          >
                            <span className="proxy-dot ok" />
                            <span className="proxy-item-main">
                              <b className="mono">
                                {c.protocol}://{c.host}:{c.port}
                              </b>
                              <small>
                                {c.label}
                                {c.ip ? tr(` · 出口 ${c.ip}`, ` · Exit ${c.ip}`) : ""}
                              </small>
                            </span>
                            {used ? <span className="proxy-used">{tr("使用中", "In use")}</span> : null}
                          </button>
                        );
                      })}

                    {p.proxyCandidates && !p.proxyCandidates.some((c) => c.ok) && !p.scanningProxy && (
                      <div className="in-cap" style={{ padding: "8px 2px" }}>
                        {tr(
                          "没找到能用的代理。如果有代理地址，点下面手动填。",
                          "No working proxy found. If you have a proxy address, enter it manually below.",
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* 手动配置收进二级，不占主界面 */}
                {!showManualProxy ? (
                  <button className="ob-alt" onClick={() => setShowManualProxy(true)}>
                    <span>{tr("手动填代理地址", "Enter proxy address manually")}</span>
                    <span className="ob-alt-go">→</span>
                  </button>
                ) : (
                  <div className="manual-proxy">
                    <div className="ob-row">
                      <input
                        className="ob-input"
                        placeholder="127.0.0.1"
                        value={manual.host}
                        onChange={(e) => setManual({ ...manual, host: e.target.value })}
                      />
                      <input
                        className="ob-input ob-port"
                        placeholder={tr("端口", "Port")}
                        value={manual.port}
                        onChange={(e) =>
                          setManual({ ...manual, port: e.target.value.replace(/\D/g, "") })
                        }
                      />
                      <button
                        className="btn"
                        disabled={checkingRoute || !manual.host.trim() || Number(manual.port) < 1 || Number(manual.port) > 65535}
                        onClick={() => {
                          setObErr(null);
                          p.onSetProxy(p.activeAccount!.id, {
                            protocol: "http",
                            host: manual.host.trim(),
                            port: Number(manual.port),
                            noProxy: "localhost,127.0.0.1,::1",
                          });
                          setManual({ host: "", port: "" });
                          setShowManualProxy(false);
                        }}
                      >
                        {tr("用这个", "Use this")}
                      </button>
                    </div>
                    <div className="in-cap">
                      {tr(
                        "端口不知道的话，在代理软件设置里看「HTTP 代理端口」。",
                        "Not sure about the port? Check “HTTP proxy port” in your proxy app's settings.",
                      )}
                    </div>
                  </div>
                )}
              </>
            )}

            {obMode === "direct" && (
              <div className="ob-note">
                {tr(
                  "直连使用系统路由。VPN 或 TUN 仍可能接管流量，能访问 IPv6 的服务也可能看到你的 IPv6 出口。",
                  "Direct uses the system route. VPN or TUN may still handle traffic, and IPv6-capable services may see your IPv6 exit.",
                )}
              </div>
            )}

            {obErr && <div className="xp-err" role="alert">{obErr}</div>}
            {!routeReady && <p className="in-cap">{obMode === "managed"
              ? tr("请选择节点并创建托管出口，再继续。", "Select a node and create the managed exit to continue.")
              : tr("请选择检测到的代理，或手动填写地址。", "Choose a detected proxy or enter its address manually.")}</p>}
            {currentMode === obMode && (!p.activeAccount.enforceProxy || hasProxy) && (
                <div className="proxy-current">
                <span>{tr("这个环境的出口", "This environment's exit")}</span>
                <b className="mono">
                  {hasProxy ? `${px!.protocol}://${px!.host}:${px!.port}` : tr("直连", "Direct")}
                </b>
                {ip ? (
                  <span className="proxy-ip">
                    <Tick /> {ip}
                    <IpBadge ip={ip} compact />
                  </span>
                ) : (
                  <button className="proxy-check" onClick={() => p.onCheckExit(p.activeAccount!.id)}>
                    {tr("测一下", "Test")}
                  </button>
                )}
              </div>
            )}
          </>
        )}

        {step === 4 && (
          <>
            <p>{tr(
              "授权页面使用所选浏览器的网络设置。需要使用特定出口时，请先确认浏览器的网络设置，再打开授权页。",
              "The authorization page uses the selected browser's network settings. Check those settings before opening the page if you need a specific route.",
            )}</p>
            {p.activeAccount && (
              <>
                {loggedIn ? (
                  <div className="ob-ok">
                    <span className="ob-ok-icon">
                      <Tick />
                    </span>
                    <div>
                      <b>{tr("已登录", "Signed in")}</b>
                      <small>{st?.email ?? ""}</small>
                    </div>
                  </div>
                ) : (
                  <div className="ob-acts" style={{ marginTop: 14 }}>
                    <LoginButton
                      account={p.activeAccount!}
                      busy={p.busy}
                      waiting={Boolean(p.loginTermId)}
                      label={tr("登录 Claude", "Sign in to Claude")}
                      onLogin={(b: string) => p.onLogin(p.activeAccount!.id, b)}
                    />
                  </div>
                )}

                {p.loginTermId && (
                  <>
                    <LoginConsole termId={p.loginTermId} signedIn={loggedIn} />
                    <button className="btn ghost" onClick={() => p.onCancelLogin(p.activeAccount!.id)}>
                      {tr("取消登录", "Cancel sign-in")}
                    </button>
                  </>
                )}
              </>
            )}
          </>
        )}

        {/* 底部导航 */}
        <div className="ob-acts" style={{ marginTop: 24 }}>
          {step > 1 && (
            <button className="btn ghost" disabled={obStarting || checkingRoute || p.busy || Boolean(p.loginTermId)} onClick={() => setStep(step - 1)}>
              {tr("上一步", "Back")}
            </button>
          )}

          {step === 1 && (
            <button
              className={blocked ? "btn" : "btn pri"}
              disabled={blocked || p.checkingUp}
              onClick={() => setStep(2)}
              title={blocked ? tr("先把上面的问题解决", "Fix the issue above first") : undefined}
            >
              {blocked ? tr("先装 Claude Code", "Install Claude Code first") : tr("下一步", "Continue")}
            </button>
          )}

          {step === 2 && (
            <button
              className="btn pri"
              disabled={!p.activeAccount}
              onClick={() => {
                setObMode(currentMode);
                setObErr(null);
                setStep(3);
              }}
            >
              {p.activeAccount ? tr("下一步", "Continue") : tr("先建环境", "Create an environment first")}
            </button>
          )}

          {step === 3 && (
            <button className="btn pri" disabled={!routeReady || obStarting || checkingRoute} onClick={() => void continueWithRoute()}>
              {checkingRoute ? tr("正在检查端口…", "Checking proxy port…") : obMode === "direct" ? tr("使用直连并继续", "Use Direct and continue") : tr("使用此代理并继续", "Use this proxy and continue")}
            </button>
          )}

          {step === 4 && (
            <button className="btn pri" disabled={p.busy || Boolean(p.loginTermId)} onClick={p.onFinish}>
              <Tick />
              {loggedIn ? tr("开始使用", "Get started") : tr("稍后登录，进入应用", "Sign in later and open the app")}
            </button>
          )}
        </div>

        <div className="ob-foot">
          {step === 1 && tr("只检查本机环境，不上传任何东西", "Only checks this Mac. Nothing is uploaded")}
          {step === 2 && tr("每个环境的凭证、对话、设备码都是分开的", "Each environment keeps its own credentials, sessions and device ID")}
          {step === 3 && tr("以后在「环境」里随时能改", "You can change this anytime in Environments")}
        </div>
      </div>
    </div>
  );
}

/* ── 小尺寸状态图标：库里的 i-check 是"圆圈+勾"合成字形，缩小后糊成 G ── */

function Glyph({ d }: { d: string }) {
  return (
    <svg
      width={9}
      height={9}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={d} />
    </svg>
  );
}

function Tick() {
  return <Glyph d="M3.4 8.6 L6.6 11.6 L12.8 4.6" />;
}
function Cross() {
  return <Glyph d="M4.4 4.4 L11.6 11.6 M11.6 4.4 L4.4 11.6" />;
}
function Bang() {
  return <Glyph d="M8 3.6 L8 9.2 M8 12.4 L8 12.6" />;
}
