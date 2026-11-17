import { useMemo, useRef, useState, type CSSProperties } from "react";
import ContextMenu from "./ContextMenu";
import { IconEdit } from "./Rename";
import type { Account, BuddyState, GitInfo, PermissionMode, ShellWindow } from "../lib/model";
import { fmtDuration, proxyLabel } from "../lib/model";
import TerminalView from "./TerminalView";
import { NetScore, useNetReport } from "./NetReport";
import { useExitDrift } from "../lib/drift";
import TermSettings from "./TermSettings";
import { TERM_PADDING } from "../lib/termThemes";
import { tr } from "../lib/i18n";
import type { GuardHit } from "../lib/guard";
import {
  IconClose,
  IconCode,
  IconCopy,
  IconFolder,
  IconGlobe,
  IconPanel,
  IconPlus,
  IconTerminal,
  IconWarning,
} from "./iconAliases";

interface Props {
  windows: ShellWindow[];
  accounts: Account[];
  active: ShellWindow | null;
  git: GitInfo | null;
  uiScale: number;
  fontSize: number;
  fontFamily: string;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  copyOnSelect: boolean;
  ptyOk: boolean;
  onSelect: (id: string) => void;
  onToggleConsole: () => void;
  /** 右栏开关。之前这个按钮错绑到了 onToggleConsole，点了只会切终端/改动 */
  onTogglePanel: () => void;
  panelOpen: boolean;
  /** 当前会话的权限模式。“跳过所有确认”必须在会话里一直看得见 */
  permission: PermissionMode;
  /** 点权限标记 → 打开权限菜单，就地改回来 */
  onPickPermission: (el: HTMLElement) => void;
  /** 关闭会话请求。交给上层弹二次确认，不直接关 */
  onRequestClose: (id: string) => void;
  /** 关掉除它以外的所有会话（同样走二次确认） */
  onRequestCloseOthers: (id: string) => void;
  onRename: (id: string, title: string) => void;
  /** 打开某个环境的「网络出口」 */
  onEditNetwork: (id: string) => void;
  /** 终端外观（配色 / 字体 / 字号 / 行高 / 边距），顶栏「Aa」面板里改 */
  termState: BuddyState;
  onTermChange: (patch: Partial<BuddyState>) => void;
  showDiff: boolean;
  onToggleDiff: () => void;
  /** ⌘T：在当前账号下再开一个窗口 */
  onNew: () => void;
}

/**
 * 会话主区 —— 设计稿 08 · session。
 *
 * 标题行用衬线项目名；中栏整块就是终端面（不再单独悬浮一张卡）。
 * 标签条只用一条发丝线和下划线选中态，没有第二道边框、没有投影。
 */
export default function SessionMain({
  windows,
  accounts,
  active,
  git,
  fontSize,
  fontFamily,
  cursorStyle,
  cursorBlink,
  copyOnSelect,
  ptyOk,
  onSelect,
  onTogglePanel,
  panelOpen,
  permission,
  onPickPermission,
  onRequestClose,
  onRequestCloseOthers,
  onRename,
  onEditNetwork,
  termState,
  onTermChange,
  onToggleConsole,
  showDiff,
  onToggleDiff,
  onNew,
}: Props) {
  const accountById = useMemo(() => {
    const m = new Map<string, Account>();
    for (const a of accounts) m.set(a.id, a);
    return m;
  }, [accounts]);

  const running = active ? Date.now() - active.startedAt : 0;
  /**
   * 出口 IP 和分数取同一份报告。
   *
   * 和其他地方一样：IP 从 state 取、分数从报告取的话，两个数据源刷新节奏不同，
   * 中间会出现"显示 A 的 IP、配 B 的分数"。同一个 hook 内部有缓存和合并，
   * 和旁边那个 <NetScore> 共享同一份结果，不会多发请求。
   */
  const shAcct = active ? accountById.get(active.accountId) : undefined;
  const shReport = useNetReport(shAcct?.id, shAcct ? proxyLabel(shAcct.proxy) : "");
  const shExitIp = shReport?.ip ?? shAcct?.lastExitIp ?? null;
  /**
   * 这个会话跑着的时候，出口还在不在。
   *
   * 开会话前有闸，跑起来之后就没人看了 —— 而真实出事方式恰恰是运行中掉线：
   * mihomo 崩了、订阅到期、用户把代理软件关了。那时 HTTPS_PROXY 指向一个
   * 没人监听的端口，Claude Code 会静默降级成直连，账号那边看到的就是异地登录。
   * 这里只看本机端口，不发任何请求。
   */
  const drift = useExitDrift(shAcct ?? null, Boolean(active));
  const [renaming, setRenaming] = useState<string | null>(null);
  /**
   * 输入预检的提示。
   *
   * 只存最近一条，不排队：连续几次命中时，后面那条比前面那条更相关。
   * 带 n 是为了让「本会话已提醒 N 次」成立 —— 用户划掉就没了，那个计数
   * 是有价值的，它说的是「你在这个号上已经试了几次这类东西」。
   */
  const [notice, setNotice] = useState<{ id: string; hits: GuardHit[]; secrets: string[]; n: number } | null>(null);
  const noticeTimer = useRef<number | null>(null);

  /**
   * 用户回车提交了一行，而且它命中了预检规则。
   *
   * 注意时机：这是**已经写给 PTY 之后**才被调用 —— 只能提示，不能反悔。
   * 想真正拦住必须改写输入流，那会把误判变成“我打的字没反应”，代价太大。
   */
  const noteInput = (id: string, hits: GuardHit[], secrets: string[]) => {
    setNotice((prev) => ({ id, hits, secrets, n: (prev?.id === id ? prev.n : 0) + 1 }));
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    // 12 秒：够读完一句话，又不至于一直杵在那里变成噪声
    noticeTimer.current = window.setTimeout(() => setNotice(null), 12_000);
  };
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null);
  const [tset, setTset] = useState<DOMRect | null>(null);
  const termPad = TERM_PADDING[termState.terminalPadding ?? "normal"];

  return (
    <>
      <div className="sh">
        <div className="sh-l">
          <span className="sh-t">{active?.title ?? tr("会话", "Session")}</span>
          {active && accountById.get(active.accountId) && (
            <span className="sh-env" title={`~/${accountById.get(active.accountId)!.configDir}`}>
              <span className="tw-tab-av" style={{ background: accountById.get(active.accountId)!.tint }}>
                {accountById.get(active.accountId)!.label.slice(0, 1)}
              </span>
              {accountById.get(active.accountId)!.label}
            </span>
          )}
          {/* 当前环境的出口和信任分：会话里最该一眼看到的就是「我现在从哪出去、干不干净」 */}
          {active && accountById.get(active.accountId) && (
            <button
              className="sh-net"
              onClick={() => onEditNetwork(active.accountId)}
              title={
                shAcct
                  ? tr(
                      `Claude 看到的出口 IP${shExitIp ? `：${shExitIp}` : "（还没测到）"} · 本机线路 ${proxyLabel(shAcct.proxy)} · 点开看体检`,
                      `Exit IP Claude sees${shExitIp ? `: ${shExitIp}` : " (not measured yet)"} · local route ${proxyLabel(shAcct.proxy)} · click for health check`,
                    )
                  : tr("这个环境的网络出口 · 点开看体检", "This environment's network exit · click for health check")
              }
            >
              <IconGlobe size={12} />
              {/* 显示公网出口 IP —— 127.0.0.1:7950 是内部实现，对用户没意义 */}
              <span className="mono">
                {!shAcct ? tr("直连", "Direct") : shReport?.starting ? tr("启动中…", "Starting…") : (shExitIp ?? tr("测出口…", "Measuring…"))}
              </span>
              <NetScore accountId={active.accountId} proxyKey={proxyLabel(shAcct!.proxy)} />
            </button>
          )}
          {active?.branch ? <span className="sh-br">branch {active.branch}</span> : null}
          {/*
            关掉了所有确认 —— 一直在顶栏里挂着。

            这是这一屏最危险的一个状态，而以前它连个痕迹都没有：菜单一关，
            就只剩“Claude 没再问我”这一个模糊感受。点一下就是权限菜单，
            想改回去不用先想起它是在哪儿设的。
          */}
          {permission === "bypassPermissions" && (
            <button
              className="sh-bypass"
              onClick={(e) => onPickPermission(e.currentTarget)}
              title={tr(
                "这个会话不问你任何事：改文件、跑命令都直接执行。点开改回逐次确认",
                "This session asks you nothing: file edits and commands run straight away. Click to go back to asking each time",
              )}
            >
              <IconWarning size={12} />
              {tr("已关闭全部确认", "All checks off")}
            </button>
          )}
          <span className="sh-dot" />
          <span className="sh-st">
            {active ? tr(`运行中 · ${fmtDuration(running / 1000)}`, `Running · ${fmtDuration(running / 1000)}`) : tr("没有活动会话", "No active session")}
          </span>
        </div>

        <div className="sh-r">
          <div className="seg sm">
            <button className={showDiff ? "" : "on"} onClick={onToggleConsole}>
              <IconTerminal />
              {tr("终端", "Terminal")}
            </button>
            <button className={showDiff ? "on" : ""} onClick={onToggleDiff} disabled={!git?.branch}>
              <IconCode />
              {tr("改动", "Changes")} <em>{git?.changes.length ?? 0}</em>
            </button>
          </div>
          <button
            className={`ib sh-aa${tset ? " on" : ""}`}
            title={tr("终端外观：配色、字体、字号", "Terminal appearance: theme, font, size")}
            onClick={(e) => setTset(tset ? null : e.currentTarget.getBoundingClientRect())}
          >
            Aa
          </button>
          <button
            className={`ib${panelOpen ? " on" : ""}`}
            title={panelOpen ? tr("收起右栏 ⌘B", "Collapse side panel ⌘B") : tr("展开右栏 ⌘B", "Expand side panel ⌘B")}
            onClick={onTogglePanel}
          >
            <IconPanel />
          </button>
        </div>
      </div>

      {/*
        出口断了 —— 挂在终端正上方，跟终端同宽，不可能看不见。

        不是 toast：这件事必须一直杵在那儿直到修好。一闪而过的提示反而危险，
        因为它会让人以为“已经被拦住了”，而实际上 claude 已经带着本地 IP 在发请求。
      */}
      {drift && shAcct && (
        <div className="drift" role="alert">
          <IconWarning size={14} />
          <div className="drift-t">
            <b>{tr("出口已经断开", "The exit is down")}</b>
            <span>
              {tr(
                `环境「${shAcct.label}」的代理 ${drift.route} 连不上了。这个会话里的请求现在会直接走本机宽带 —— 账号那边看到的是异地登录，这是封号的典型形态。`,
                `“${shAcct.label}” cannot reach its proxy ${drift.route}. Requests in this session now go out on this Mac's own connection — the account sees a foreign sign-in, which is the classic ban pattern.`,
              )}
            </span>
          </div>
          <button className="btn ghost sm" onClick={() => onEditNetwork(shAcct.id)}>
            {tr("去修出口", "Fix the exit")}
          </button>
        </div>
      )}

      {/*
        输入预检提示条。

        放在终端正上方、跟出口断开那条同一个位置、同一套语言：贴着终端，不遮挡内容，
        划掉就没。**不是拦截** —— 请求已经发出去了，现在拦没有意义，
        能让用户知道自己在做什么就够了。

        配色故意弱于出口断开那种红色：那一种是“已经出事”，这一种是“你可能要注意”。
      */}
      {notice && (
        <div className="guard" role="status">
          <IconWarning size={14} />
          <div className="guard-t">
            {notice.secrets.length > 0 && (
              <b className="guard-sec">
                {tr(
                  `这一行里有看起来像密钥的东西：${notice.secrets.join("、")}`,
                  `This line looks like it contains ${notice.secrets.join(", ")}`,
                )}
              </b>
            )}
            {notice.hits.map((h) => (
              <span key={h.key} className="guard-row">
                <b>{h.what}</b>
                <span>{h.why}</span>
              </span>
            ))}
            {notice.n > 1 && (
              <span className="guard-n">
                {tr(`本会话已经提醒过 ${notice.n} 次`, `Flagged ${notice.n} times this session`)}
              </span>
            )}
          </div>
          <button className="btn ghost sm" onClick={() => setNotice(null)}>
            {tr("知道了", "Got it")}
          </button>
        </div>
      )}

      <div className="tw">
        <div className="tw-bar">
          <div className="tw-tabs">
            {windows.map((w) => {
              const acc = accountById.get(w.accountId);
              return (
                <div
                  key={w.id}
                  role="tab"
                  aria-selected={active?.id === w.id}
                  tabIndex={0}
                  className={`tw-tab${active?.id === w.id ? " on" : ""}`}
                  onClick={() => onSelect(w.id)}
                  onDoubleClick={() => setRenaming(w.id)}
                  onAuxClick={(e) => {
                    // 中键关闭，浏览器页签的老习惯
                    if (e.button === 1) onRequestClose(w.id);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCtx({ id: w.id, x: e.clientX, y: e.clientY });
                  }}
                  title={`${w.title} · ${acc?.label ?? ""}\n${w.cwd}\n${tr("双击重命名 · 右键更多", "Double-click to rename · right-click for more")}`}
                >
                  <span className="tw-tab-av" style={{ background: acc?.tint }}>
                    {acc?.label.slice(0, 1)}
                  </span>
                  {renaming === w.id ? (
                    <input
                      className="tw-tab-in"
                      autoFocus
                      defaultValue={w.title}
                      onClick={(e) => e.stopPropagation()}
                      onFocus={(e) => e.currentTarget.select()}
                      onBlur={(e) => {
                        const v = e.currentTarget.value.trim();
                        if (v && v !== w.title) onRename(w.id, v);
                        setRenaming(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          e.currentTarget.value = w.title;
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  ) : (
                    <span className="tw-tab-t">{w.title}</span>
                  )}
                  {!w.runsClaude && <span className="tw-tab-k">zsh</span>}
                  {/* 页签自己的关闭入口：hover 或当前页签才露出来，免得一排叉号把标签挤碎 */}
                  <button
                    className="tw-tab-x"
                    title={tr("关闭会话 ⌘W", "Close session ⌘W")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestClose(w.id);
                    }}
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              );
            })}
            <button className="tw-add" title={tr("新会话 ⌘T", "New session ⌘T")} onClick={onNew}>
              <IconPlus />
            </button>
          </div>
          {/* 设计稿 685：右侧只放分支 · 配置目录 · 出口 · 路径，都是等宽小字 */}
          <span className="tw-meta">
            {active?.branch ? `${active.branch} · ` : ""}
            {active ? accountById.get(active.accountId)?.configDir : ""}
            {active ? ` · ${shorten(active.cwd)}` : ""}
          </span>
        </div>

        <div className="tw-term">
          {showDiff ? (
            <DiffPane git={git} />
          ) : !ptyOk ? (
            <div className="term-hint">
              <span>{tr("浏览器预览模式没有 PTY", "Browser preview mode has no PTY")}</span>
              <span>{tr(`用 npm run app 启动 Electron 才能在 ${active?.cwd ?? "目录"} 里起终端`, `Launch Electron with npm run app to start a terminal in ${active?.cwd ?? "the folder"}`)}</span>
            </div>
          ) : (
            <>
              {windows.map((w) => {
                const acc = accountById.get(w.accountId);
                if (!acc) return null;
                return (
                  <TerminalView
                    key={w.id}
                    win={w}
                    accountId={w.accountId}
                    active={w.id === active?.id}
                    fontSize={fontSize}
                    fontFamily={fontFamily}
                    cursorStyle={cursorStyle}
                    cursorBlink={cursorBlink}
                    copyOnSelect={copyOnSelect}
                    themeId={termState.terminalTheme ?? "auto"}
                    lineHeight={Math.min(termState.terminalLineHeight ?? 1.2, 1.4)}
                    padding={termPad}
                    onInputSubmit={(_line, hits, secrets) => noteInput(w.id, hits, secrets)}
                  />
                );
              })}
              {windows.length === 0 && (
                <div className="term-hint">
                  <span>{tr("还没有会话", "No sessions yet")}</span>
                  <span>{tr("按 ⌘N 在选定目录里启动 Claude Code", "Press ⌘N to start Claude Code in the selected folder")}</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {tset && <TermSettings state={termState} anchor={tset} onChange={onTermChange} onClose={() => setTset(null)} />}

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          title={windows.find((x) => x.id === ctx.id)?.title}
          onClose={() => setCtx(null)}
          items={[
            { label: tr("重命名", "Rename"), icon: <IconEdit />, hint: tr("双击", "Double-click"), run: () => setRenaming(ctx.id) },
            {
              label: tr("复制目录路径", "Copy folder path"),
              icon: <IconCopy size={14} />,
              run: () => {
                const w = windows.find((x) => x.id === ctx.id);
                if (w) void navigator.clipboard.writeText(w.cwd).catch(() => {});
              },
            },
            {
              label: tr("在访达中打开", "Reveal in Finder"),
              icon: <IconFolder size={14} />,
              run: () => {
                const w = windows.find((x) => x.id === ctx.id);
                if (w) void window.claudeBuddy.reveal(w.cwd);
              },
            },
            "sep",
            { label: tr("关闭", "Close"), icon: <IconClose size={14} />, hint: "⌘W", danger: true, run: () => onRequestClose(ctx.id) },
            {
              label: tr("关闭其他会话", "Close other sessions"),
              danger: true,
              disabled: windows.length < 2,
              run: () => onRequestCloseOthers(ctx.id),
            },
          ]}
        />
      )}
    </>
  );
}

/** 改动视图：真实读到的 git diff 摘要，不伪造内容 */
function shorten(p: string): string {
  const m = p.match(/^\/Users\/[^/]+(\/.*)?$/);
  return m ? `~${m[1] ?? ""}` : p;
}

function DiffPane({ git }: { git: GitInfo | null }) {
  const style: CSSProperties = {
    position: "absolute",
    inset: 0,
    overflow: "auto",
    padding: "20px 28px",
    fontFamily: "var(--mono)",
    fontSize: 12.5,
    lineHeight: 1.7,
    color: "var(--tfg)",
  };
  if (!git?.branch) {
    return (
      <div style={style}>
        <span style={{ color: "var(--tm)" }}>{tr("这个目录不是一个 git 仓库。", "This folder is not a git repository.")}</span>
      </div>
    );
  }
  return (
    <div style={style}>
      <div style={{ marginBottom: 14, color: "var(--tm)" }}>
        branch {git.branch} · {tr(`${git.changes.length} 个文件`, `${git.changes.length} files`)} ·{" "}
        <span style={{ color: "var(--tg)" }}>+{git.totalAdd}</span>{" "}
        <span style={{ color: "var(--red, #c64545)" }}>−{git.totalDel}</span>
      </div>
      {git.changes.length === 0 ? (
        <span style={{ color: "var(--tm)" }}>{tr("工作区干净。", "Working tree clean.")}</span>
      ) : (
        git.changes.map((c) => (
          <div key={c.path} style={{ display: "flex", gap: 12 }}>
            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {c.path}
            </span>
            <span style={{ color: "var(--tg)", width: 44, textAlign: "right" }}>+{c.add}</span>
            <span style={{ color: "var(--tc)", width: 44, textAlign: "right" }}>−{c.del}</span>
          </div>
        ))
      )}
    </div>
  );
}
