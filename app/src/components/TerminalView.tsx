import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { ApprovedSessionRoute } from "../lib/bridge";
import type { ShellWindow } from "../lib/model";
import { resolveTermTheme } from "../lib/termThemes";
import { clearPendingClone, clearPendingPrompt, getPendingClone, getPendingPrompt } from "../lib/pendingPrompt";
import { LineBuffer, scanInput, type GuardHit } from "../lib/guard";
import { tr } from "../lib/i18n";

/**
 * 一个窗口的终端视图。
 *
 * 每个窗口**独立一个 xterm 实例 + 独立一个 PTY**，不是标签页共用。
 * 窗口 A 的进程死了不影响窗口 B，各自的滚动缓冲、环境变量、工作目录都是分开的。
 *
 * 已启动的实例留在 DOM 中，非激活的用 visibility 隐藏。
 *
 * 而且切到别的页面时（环境/网络/首页），本组件会被卸载 —— 那时**不杀进程**，
 * 只断开视图；进程的生命周期跟着标签页走，回来时用 term:attach 接回去，
 * 并把切走期间缓冲的输出补上。
 *
 * 配色来自设计稿的 .tw：浅色 #FFFEFB / 暗色 #24221F，语法色按底色重调，
 * 保证纸面上也有 4.5:1。
 */

interface Props {
  win: ShellWindow;
  /** 账号只传 id —— 目录与环境由主进程组装，渲染层拿不到路径 */
  accountId: string;
  active: boolean;
  fontSize: number;
  fontFamily: string;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  copyOnSelect: boolean;
  /** 配色 id（auto = 跟随应用） */
  themeId?: string;
  lineHeight?: number;
  padding?: string;
  onCloneComplete: (id: string) => void;
  getApprovedRoute: (id: string) => ApprovedSessionRoute | undefined;
  onLaunchAttemptEnd: (id: string) => void;
  onRetryRequested: (id: string, run: () => void) => void;
  onEditNetwork: () => void;
  onOpenShell: () => void;
  onGoHome: () => void;
  /**
   * 用户真的回车提交了一行时回调（含行内容）。
   *
   * 只在这里扫一遍、报给上层；**不改写、不拦截**这道按键流。
   * 拦截需要改写 PTY 输入，任何误判都会变成用户直接打不了字。
   */
  onInputSubmit?: (line: string, hits: GuardHit[], secrets: string[]) => void;
}

export default function TerminalView({
  win,
  accountId,
  active,
  fontSize,
  fontFamily,
  cursorStyle,
  cursorBlink,
  copyOnSelect,
  themeId = "auto",
  lineHeight = 1.2,
  padding,
  onCloneComplete,
  getApprovedRoute,
  onLaunchAttemptEnd,
  onRetryRequested,
  onEditNetwork,
  onOpenShell,
  onGoHome,
  onInputSubmit,
}: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [attempt, setAttempt] = useState(0);
  const [launchError, setLaunchError] = useState<{ message: string; missingFolder?: boolean } | null>(null);
  const [phase, setPhase] = useState<"starting" | "ready" | "exited">("starting");

  // 挂载：建 xterm、接数据流、起 PTY。只跑一次。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontFamily: monoStack(fontFamily),
      fontSize,
      lineHeight,
      letterSpacing: 0,
      cursorBlink,
      cursorStyle,
      allowProposedApi: true,
      disableStdin: true,
      scrollback: 10000,
      macOptionIsMeta: true,
      theme: resolveTermTheme(themeId),
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);

    termRef.current = term;
    fitRef.current = fit;

    // StrictMode 会挂载→卸载→再挂载：dispose 之后 rAF / ResizeObserver
    // 的回调还可能跑进来，那时 xterm 内部的 renderService 已经没了。
    let disposed = false;
    let exited = false;
    /** 实时数据放行了没有 —— 见 offData 里那段说明 */
    let live = false;
    const pending: string[] = [];
    const safeFit = () => {
      if (disposed || termRef.current !== term) return;
      if (!term.element || term.element.offsetWidth === 0) return;
      try {
        fit.fit();
      } catch {
        /* 容器隐藏或字体还没量出来时会抛，忽略 */
      }
    };

    // 首帧之后才 fit，否则容器尺寸还没定下来
    requestAnimationFrame(safeFit);

    /**
     * 按键流：原样交给 PTY，同时旁听一份用来拼「用户刚打的那一行」。
     *
     * 扫描结果只作提示。xterm 在 PTY 就绪之前会显示启动状态并暂停终端输入。
     */
    const lines = new LineBuffer();
    const sub = term.onData((data) => {
      window.claudeBuddy.writeTerm(win.id, data);
      const line = lines.feed(data);
      if (!line) return;
      const r = scanInput(line);
      if (r.hits.length || r.secrets.length) onInputSubmit?.(line, r.hits, r.secrets);
    });

    const offData = (() => {
      /**
       * 实时输出先攒着，等 attach 决策做完再放行。
       *
       * 不然会和回放的旧输出交错：订阅比 attach 早，而 attach 走 IPC 是异步的 ——
       * 期间的实时数据会先写进 xterm，紧接着回放缓冲又把同一段重写一遍，
       * 结果顺序乱、内容重。
       */
      return window.claudeBuddy.onTermData((p) => {
        if (p.id !== win.id) return;
        if (!live) {
          pending.push(p.data);
          return;
        }
        term.write(p.data);
      });
    })();
    const offExit = window.claudeBuddy.onTermExit((p) => {
      if (p.id !== win.id) return;
      exited = true;
      term.options.disableStdin = true;
      setPhase("exited");
      term.write(`\r\n\x1b[38;5;244m[${tr(`进程已退出，代码 ${p.exitCode}`, `Process exited, code ${p.exitCode}`)}]\x1b[0m\r\n`);
    });

    /**
     * 先量好再启动。之前一建好就用 xterm 默认的 80×24 起 PTY，随后才 fit 到真实宽度 ——
     * Claude Code 的界面在启动中途被改尺寸，会把 logo 和标题画成两份、互相压在一起。
     * 所以：等字体加载完 → fit → 拿到真实的 cols/rows 再起进程。
     */
    const start = async () => {
      try {
        await document.fonts?.ready;
      } catch {
        /* 没有 fonts API 就直接量 */
      }
      // 容器可能还没排版完：最多等几帧，直到有宽度
      for (let i = 0; i < 10 && (!host.offsetWidth || !term.element?.offsetWidth); i++) {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      }
      safeFit();
      if (disposed) return;

      /**
       * 先问主进程：这个 id 的进程还活着吗？
       *
       * 终端进程的生命周期绑在标签页上，不绑在这个组件上 —— 用户切到环境/
       * 网络/首页时本组件会卸载，但进程不该跟着死。活着就把它切走期间缓冲的
       * 输出补回来。没有活进程时，只有用户已经确认打开才启动。
       *
       * 尺寸一起带过去：attach 里会先 resize 再回缓冲，保证回放和画布同一个坐标系。
       */
      let reused = false;
      try {
        const a = await window.claudeBuddy.attachTerm(win.id, term.cols, term.rows);
        if (disposed) return;
        if (a?.alive) {
          if (a.buffer) {
            // 回放要**写完**再放行实时数据。xterm 的 write 是排队异步消费的，
            // 不等它写完就 append，新数据会挤到旧画面中间。
            await new Promise<void>((r) => term.write(a.buffer, r));
          }
          reused = true;
        }
      } catch {
        /* 接回失败时仍需检查用户有没有发起启动。 */
      }

      if (disposed) return;
      const expectedRoute = getApprovedRoute(win.id);
      if (!reused && (!activeRef.current || !expectedRoute)) {
        if (!disposed) setPhase("exited");
        return;
      }
      const r = reused
        ? { ok: true, error: undefined, cloned: false, code: undefined }
        : await window.claudeBuddy.spawnTerm({
            id: win.id,
            account: accountId,
            cwd: win.cwd,
            cols: term.cols,
            rows: term.rows,
            expectedRoute,
            command: win.runsClaude ? "claude" : undefined,
            rawCommand: win.runsClaude ? undefined : win.rawCommand,
            cloneUrl: getPendingClone(win.id),
            permission: win.permission,
            prompt: win.runsClaude ? getPendingPrompt(win.id) : undefined,
            sessionId: win.runsClaude ? win.sessionId : undefined,
            resumeSessionId: win.runsClaude ? win.resumeSessionId : undefined,
            resumeIfPresent: win.runsClaude && (Boolean(win.restored) || attempt > 0),
          }).finally(() => onLaunchAttemptEnd(win.id));

      // 决策做完了，放行实时数据（等待期间攒下的先补上）
      if (!disposed) {
        live = true;
        for (const d of pending) term.write(d);
      }
      pending.length = 0;
      return r;
    };
    void start().then((r) => {
      if (!r) return;
      if (r.cloned && clearPendingClone(win.id)) onCloneComplete(win.id);
      if (r.ok) {
        clearPendingPrompt(win.id);
        if (!disposed && !exited) {
          term.options.disableStdin = false;
          setPhase("ready");
        }
      } else if (!disposed) {
        setLaunchError({
          message: r.error ?? tr("终端无法启动。", "The terminal could not start."),
          missingFolder: r.code === "missingFolder",
        });
      }
    }).catch((error) => {
      if (!disposed) setLaunchError({ message: error instanceof Error ? error.message : String(error) });
    });

    const ro = new ResizeObserver(() => {
      if (disposed) return;
      safeFit();
      if (termRef.current === term) {
        window.claudeBuddy.resizeTerm(win.id, term.cols, term.rows);
      }
    });
    ro.observe(host);

    return () => {
      disposed = true;
      ro.disconnect();
      sub.dispose();
      offData();
      offExit();
      // 不杀进程：只断开这个视图。进程跟着标签页活，关标签页时才由上层 killTerm
      term.dispose();
      // 清掉 xterm 在宿主里留下的节点，否则再挂载时旧元素会和新的渲染服务打架
      host.replaceChildren();
      termRef.current = null;
    };
    // 只按窗口 id 建一次；account/cwd 变了自己关窗重开
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [win.id, attempt]);

  // 外观设置变化：改选项，不重建终端
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.fontSize = fontSize;
    t.options.fontFamily = monoStack(fontFamily);
    t.options.cursorStyle = cursorStyle;
    t.options.cursorBlink = cursorBlink;
    t.options.lineHeight = lineHeight;
    t.options.theme = resolveTermTheme(themeId);
    requestAnimationFrame(() => {
      if (termRef.current !== t) return;
      try {
        fitRef.current?.fit();
        window.claudeBuddy.resizeTerm(win.id, t.cols, t.rows);
      } catch {
        /* 忽略 */
      }
    });
    // padding 变了容器尺寸跟着变，也要重新 fit
  }, [fontSize, fontFamily, cursorStyle, cursorBlink, lineHeight, themeId, padding, win.id]);

  // 选中即复制（iTerm2 习惯）
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    const sub = t.onSelectionChange(() => {
      if (!copyOnSelect) return;
      const sel = t.getSelection();
      if (sel) void navigator.clipboard.writeText(sel).catch(() => {});
    });
    return () => sub.dispose();
  }, [copyOnSelect]);

  // 切到激活：fit + 重新取主题（可能换过明暗）
  useEffect(() => {
    const t = termRef.current;
    if (!t || !active || phase !== "ready" || launchError) return;
    t.options.theme = resolveTermTheme(themeId);
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        window.claudeBuddy.resizeTerm(win.id, t.cols, t.rows);
        t.focus();
      } catch {
        /* 忽略 */
      }
    });
  }, [active, win.id, attempt, launchError, phase]);

  const retry = () => onRetryRequested(win.id, () => {
    setLaunchError(null);
    setPhase("starting");
    setAttempt((n) => n + 1);
  });

  return (
    <div
      className="term-pane"
      data-hidden={active ? "false" : "true"}
      aria-hidden={!active}
      style={{ padding, background: resolveTermTheme(themeId).background }}
    >
      {!launchError && phase === "starting" && (
        <div className="drift" role="status">
          {getPendingClone(win.id) ? tr("正在克隆仓库…", "Cloning the repository…") : tr("正在准备终端…", "Preparing the terminal…")}
        </div>
      )}
      {launchError && (
        <div className="drift" role="alert">
          <div className="drift-t">
            <b>{tr("终端启动失败", "Terminal startup failed")}</b>
            <span>{launchError.message}</span>
          </div>
          {launchError.missingFolder
            ? <button className="btn ghost sm" onClick={onGoHome}>{tr("回首页选择目录", "Choose a folder from Home")}</button>
            : <button className="btn ghost sm" onClick={onEditNetwork}>{tr("检查出口", "Check exit")}</button>}
          <button className="btn ghost sm" onClick={retry}>{tr("重试启动", "Retry startup")}</button>
        </div>
      )}
      {!launchError && phase === "exited" && (
        <div className="drift" role="status">
          <div className="drift-t"><b>{tr("终端已退出", "Terminal exited")}</b></div>
          {win.runsClaude && <button className="btn ghost sm" onClick={onOpenShell}>{tr("打开普通终端", "Open a regular terminal")}</button>}
          <button className="btn ghost sm" onClick={retry}>{tr("重新打开", "Reopen")}</button>
        </div>
      )}
      <div ref={hostRef} className="term-host" />
    </div>
  );
}

/** 用户选的字体排第一，后面跟中文与系统回退 */
function monoStack(family: string): string {
  return `"${family}", "JetBrains Mono", "SF Mono", ui-monospace, Menlo, "PingFang SC", monospace`;
}
