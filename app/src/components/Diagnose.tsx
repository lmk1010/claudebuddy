import { useCallback, useState } from "react";
import type { DiagnoseResult } from "../lib/bridge";
import { IconRefresh } from "./iconAliases";
import StatusIcon from "./StatusIcon";
import { tr } from "../lib/i18n";
import { askDetect } from "../lib/detect";

/**
 * 连通诊断 —— 403 / 连不上到底卡在哪一层。
 *
 * 只做这一件事。这里以前还有个 `part="clean"` 分支（200 多行账号清理界面），
 * 但清理已经整体搬到 CleanPage，全项目再没人传 clean 进来 —— 那是一整块
 * 永远渲染不到的代码，留着只会让人以为这里也能清理。
 *
 * 联网这件事必须由用户点头：它向 cloudflare / claude.ai / api.anthropic.com
 * 逐个发真实请求，还拿本机出口 IP 去打 proxycheck，都是会留痕的动作。
 * 所以进来不自动跑，只给一个「开始诊断」。
 */
export default function Diagnose({ embedded }: { embedded?: boolean }) {
  const [diag, setDiag] = useState<DiagnoseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const d = await window.claudeBuddy.diagnoseRun().catch(() => null);
      setDiag(d && d.ok ? d : null);
      if (!d || !d.ok) setErr(tr("诊断没跑起来，请用 npm run app 启动。", "Diagnostics did not start. Start the app with npm run app."));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  /** 联网诊断：点了才跑，且先说清会连谁 */
  async function runNet() {
    const allow = await askDetect({
      targets: ["cloudflare.com", "claude.ai", "platform.claude.com", "api.anthropic.com", "proxycheck.io", "ip-api.com"],
      exposes: tr(
        "本机直连出口 IP、请求时间，以及一条到 claude.ai 的探测请求。这些站点会记录来源地址。",
        "This Mac's direct exit IP, the request time, and one probe to claude.ai. Those sites record the source address.",
      ),
      why: tr(
        "诊断用来判断 403 或连不上到底卡在网络、Cloudflare 挑战、账号还是额度哪一层。",
        "The diagnosis tells you whether a 403 or failure sits at the network, the Cloudflare challenge, the account, or quota.",
      ),
    });
    if (!allow) return;
    await load();
  }

  return (
    <>
      {!embedded && <h1>{tr("连通诊断", "Connectivity diagnosis")}</h1>}

      {err && <div className="diag-head">{err}</div>}

      <p className="dx-lead">
        {tr(
          "用这台电脑当前的网络（不走任何环境的代理）逐层探测：出口 → Cloudflare 挑战 → 账号 → 额度，看 403 / 连不上卡在哪一层。",
          "Probes layer by layer using this Mac's current network (no environment proxy): exit, Cloudflare challenge, account, quota, to see which layer causes a 403 or connection failure.",
        )}
      </p>

      {!diag && !busy && (
        <div className="em-card dx-loading">
          <p className="dx-lead">
            {tr(
              "这一页会真的往外发请求：出口 → Cloudflare 挑战 → 账号 → 额度。不点就不会有任何请求发出。",
              "This page sends real requests out: exit → Cloudflare challenge → account → quota. Nothing is sent until you start it.",
            )}
          </p>
          <button className="btn" onClick={() => void runNet()}>
            {tr("开始诊断", "Start diagnosis")}
          </button>
        </div>
      )}

      {!diag && busy && (
        <div className="em-card dx-loading">
          <span className="nr-spin" />
          {tr("正在逐层探测：网络出口 → Bot 挑战 → 账号 → 额度…", "Probing layer by layer: network exit → bot challenge → account → quota…")}
        </div>
      )}

      {diag &&
        (() => {
          // 总体结论的色调取最差的一层
          const worst = diag.layers.some((l) => l.status === "fail")
            ? "bad"
            : diag.layers.some((l) => l.status === "warn")
              ? "mid"
              : "ok";
          return (
            <>
              <div className={`dx-sum ${worst}`}>
                <StatusIcon tone={worst} size={30} />
                <div className="dx-sum-t">
                  <b>{diag.headline}</b>
                  <small>
                    {diag.exitIp ? (
                      <>
                        {tr("本机直连出口", "Direct exit of this Mac")} <span className="mono">{diag.exitIp.ip}</span> · {diag.exitIp.asn}
                      </>
                    ) : (
                      tr("出口没查到", "Exit not found")
                    )}
                    {worst === "ok"
                      ? tr(" · 若仍遇到 403，多半是登录态失效，重新登录这个环境即可", " · If you still get a 403, the sign-in has most likely expired. Sign in to this environment again")
                      : ""}
                  </small>
                </div>
                <button className="btn" disabled={busy} onClick={() => void runNet()}>
                  <IconRefresh />
                  {busy ? tr("检查中…", "Checking…") : tr("重新检查", "Check again")}
                </button>
              </div>

              <div className="em-card dx-list">
                {diag.layers.map((l, i) => {
                  const tone = l.status === "ok" ? "ok" : l.status === "warn" ? "mid" : l.status === "fail" ? "bad" : "idle";
                  return (
                    <div key={l.id} className="dx-row">
                      <StatusIcon tone={tone} size={22} n={i + 1} />
                      <div className="dx-main">
                        <div className="dx-t">
                          <b>{l.label}</b>
                          <span className={`nr-tag ${tone === "idle" ? "" : tone}`}>
                            {l.status === "ok"
                              ? tr("通", "OK")
                              : l.status === "warn"
                                ? tr("注意", "Warning")
                                : l.status === "fail"
                                  ? tr("不通", "Unreachable")
                                  : tr("未测", "Not tested")}
                          </span>
                        </div>
                        <p className="dx-n">{l.note}</p>
                        {/* 原始数据按「 · 」「；」拆成一枚枚小签，比一整行等宽长串好扫 */}
                        <div className="dx-chips">
                          {l.detail
                            .split(/ · |；/)
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .map((s, k) => {
                              const m = s.match(/^([^：:\d]+?)[：:]\s*(.+)$/);
                              return (
                                <span className="dx-chip" key={k}>
                                  {m ? (
                                    <>
                                      <em>{m[1]}</em>
                                      {m[2]}
                                    </>
                                  ) : (
                                    s
                                  )}
                                </span>
                              );
                            })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {diag.uaVerdict.tested && diag.uaVerdict.uaDecidesResult && (
                <div className="em-card dx-ua">
                  <b>{tr("UA 对照", "UA comparison")}</b>
                  <span>
                    {tr("浏览器 UA", "Browser UA")} <code>{diag.uaVerdict.browser}</code> · {tr("CLI UA", "CLI UA")} <code>{diag.uaVerdict.cli}</code>
                  </span>
                  <small>{diag.uaVerdict.summary}</small>
                </div>
              )}
            </>
          );
        })()}
    </>
  );
}
