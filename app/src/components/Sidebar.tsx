import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Account, AccountStatusSnapshot, ShellWindow, View } from "../lib/model";
import { AUTH_LABEL, shortTime } from "../lib/model";
import {
  IconChevronDown,
  IconChart,
  IconClose,
  IconCopy,
  IconFolder,
  IconGlobe,
  IconKey,
  IconPanel,
  IconPlus,
  IconSparkle,
  IconTerminal,
} from "./iconAliases";
import { useContextMenu } from "./ContextMenu";
import { IconEdit, RenameInput } from "./Rename";
import { SETTINGS_GROUPS, type SettingsCat } from "./Settings";
import { tr } from "../lib/i18n";
import { contextPct, fmtTokens } from "../lib/context";

interface Props {
  /** 是否展开。收起时不卸载，只把宽度收到 0 —— 这样能过渡 */
  open: boolean;
  windows: ShellWindow[];
  /** 哪些会话的进程还活着 —— 圆的绿/灰看它，不看“是不是正在看” */
  running: Set<string>;
  /**
   * 每个会话当前的上下文占用（token 数）。读不到就是 null —— 不画条，
   * 也不画成 0%：0 会被理解成“这个会话是空的”，那是假信息。
   */
  ctx: Record<string, { input: number; model: string | null } | null>;
  accounts: Account[];
  activeId: string | null;
  activeAccount: Account | null;
  /** 实时登录态 —— 底部显示真实状态，不显示缓存 */
  accountStatus: Record<string, AccountStatusSnapshot>;
  view: View;
  username: string;
  onSelectWindow: (id: string) => void;
  onCloseWindow: (id: string) => void;
  onNew: () => void;
  onNav: (view: View) => void;
  onAccount: (anchor: HTMLElement) => void;
  /** 底部环境菜单是否开着 —— 开着时这一行保持按下态 */
  accountMenuOpen: boolean;
  onToggleSidebar: () => void;
  onRename: (id: string, title: string) => void;
  onCopy: (text: string) => void;
  onReveal: (path: string) => void;
  /** 设置模式：整条侧栏换成设置分类（跟 Claude Desktop 一样），顶上一个「返回」 */
  settingsCat: SettingsCat;
  onSettingsCat: (c: SettingsCat) => void;
  onExitSettings: () => void;
}

/**
 * 侧栏 —— 设计稿的 .ws。
 *
 * 结构固定：红绿灯让位 → 新建会话 → 三个导航（会话 / 环境 / 设置）
 * → 「最近」列表 → 底部账号。列表行 32px，行间不画线。
 */
export default function Sidebar({
  open,
  windows,
  running,
  ctx,
  accounts,
  activeId,
  activeAccount,
  accountStatus,
  view,
  username,
  onSelectWindow,
  onCloseWindow,
  onNew,
  onNav,
  onAccount,
  accountMenuOpen,
  onToggleSidebar,
  onRename,
  onCopy,
  onReveal,
  settingsCat,
  onSettingsCat,
  onExitSettings,
}: Props) {
  const [width, setWidth] = useState(264);
  const [renaming, setRenaming] = useState<string | null>(null);
  const menu = useContextMenu();
  const dragRef = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      setWidth(Math.min(380, Math.max(220, d.w + (e.clientX - d.x))));
    };
    const up = () => {
      dragRef.current = null;
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, []);

  const sessions = [...windows].sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const accById = new Map(accounts.map((a) => [a.id, a]));

  /**
   * 按环境分组。
   *
   * 组间排序用「该组最新一条的时间」：正在干活的号永远在最上面，
   * 而不是按环境创建顺序 —— 那个跟用户此刻关心什么无关。
   *
   * 环境已经被删掉的会话归到最后单独一组，不能让它凭空消失（用户还能恢复）。
   */
  const grouped: { id: string; label: string; tint: string; items: typeof sessions }[] = (() => {
    const by = new Map<string, typeof sessions>();
    for (const w of sessions) {
      const list = by.get(w.accountId);
      if (list) list.push(w);
      else by.set(w.accountId, [w]);
    }
    const out = [...by.entries()].map(([id, items]) => {
      const a = accById.get(id);
      return {
        id,
        label: a?.label ?? tr("已删除的环境", "Removed environment"),
        tint: a?.tint ?? "var(--t4)",
        items,
        latest: items[0]?.lastActivityAt ?? 0,
      };
    });
    out.sort((x, y) => y.latest - x.latest);
    return out;
  })();

  const nav: { icon: typeof IconTerminal; label: string; view: View; count?: string }[] = [
    { icon: IconSparkle, label: tr("首页", "Home"), view: "home" },
    { icon: IconTerminal, label: tr("会话", "Sessions"), view: "sessions", count: sessions.length ? String(sessions.length) : "" },
    { icon: IconKey, label: tr("环境", "Environments"), view: "accounts", count: accounts.length ? String(accounts.length) : "" },
    // 设置不占主导航（左下角账号菜单、⌘, 都能进）；这里放更常用的「网络」
    { icon: IconGlobe, label: tr("网络", "Network"), view: "network" },
    // 用量统计：本地解析 jsonl，不联网。放在环境之后 —— 先选环境，再看用量
    { icon: IconChart, label: tr("用量", "Usage"), view: "usage" },
  ];

  return (
    <aside
      className={`ws${open ? "" : " shut"}`}
      style={{ "--w": `${width}px` } as CSSProperties}
    >
      <div
        className="ws-resize"
        onMouseDown={(e) => {
          dragRef.current = { x: e.clientX, w: width };
          document.body.style.cursor = "col-resize";
        }}
      />

      {/* 设计稿 168：红绿灯让位条 —— 24 高、左右 6 内距、下 14 间隔 */}
      <div className="lights">
        <span className="sp">
          <button className="ib" title={tr("收起侧栏 ⌘\\", "Hide sidebar ⌘\\")} onClick={onToggleSidebar}>
            <IconPanel />
          </button>
        </span>
      </div>

      {view === "settings" ? (
        <div className="ws-set" key="set">
          <button className="ws-back" onClick={onExitSettings} title={tr("返回应用（Esc / ⌘,）", "Back to app (Esc / ⌘,)")}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3.5 5.5 8l4.5 4.5" />
            </svg>
            {tr("返回应用", "Back to app")}
            <span className="kbd">esc</span>
          </button>
          <div className="ws-set-t">{tr("设置", "Settings")}</div>
          {SETTINGS_GROUPS.map((g) => (
            <div className="ws-set-g" key={g.title}>
              <div className="gl">
                <span>{g.title}</span>
              </div>
              {g.items.map((c) => (
                <button key={c.id} className={`nv${settingsCat === c.id ? " on" : ""}`} onClick={() => onSettingsCat(c.id)}>
                  <c.icon />
                  {c.label}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <>
      {/* 直接建在当前环境里 —— 环境在主界面顶部、或底部那一行切 */}
      <button
        className="new"
        onClick={onNew}
        title={activeAccount ? tr(`在「${activeAccount.label}」里新建会话`, `New session in “${activeAccount.label}”`) : tr("新建会话", "New session")}
      >
        <IconPlus />
        {tr("新建会话", "New session")}
        <span className="kbd">⌘N</span>
      </button>

      {nav.map((n) => (
        <button
          key={n.view}
          /* 「会话」要在总览和终端里都保持高亮 —— 终端属于会话，
             进了终端却让会话那一项熄灭，会让人以为自己跑到了别处。 */
          className={`nv${view === n.view || (n.view === "sessions" && view === "session") ? " on" : ""}`}
          onClick={() => onNav(n.view)}
        >
          <n.icon />
          {n.label}
          <span className="c">{n.count}</span>
        </button>
      ))}

      <div className="gl">
        <span>{tr("最近", "Recent")}</span>
        <span>{sessions.length > 0 ? sessions.length : ""}</span>
      </div>

      {/*
        按环境分组。
        
        以前是平铺按时间排，几个号的会话混在一起 —— 靠每行那个色块去认，
        扫一列下来眼睛要反复做「颜色→是哪个号」的映射，很累。
        分组之后，一段就是一个号，色块可以从行里拿掉，
        省下来的横向空间正好给标题。
        
        组内仍按最后活动时间排，组间按「这组最新的那条」排 ——
        正在用的那个号永远在最上面。
      */}
      <div className="ws-list">
        {sessions.length === 0 ? (
          <div className="rw rw-empty">{tr("还没有会话", "No sessions yet")}</div>
        ) : grouped.map((g) => (
          <div key={g.id} className="ws-group">
            {/* 只有一个环境时没有分组的必要，省掉标题行 */}
            {grouped.length > 1 && (
              <div className="gl gl-env" title={g.label}>
                <span>
                  <i className="gl-dot" style={{ background: g.tint }} />
                  {g.label}
                </span>
                <span>{g.items.length}</span>
              </div>
            )}
            {g.items.map((w) => {
              const live = w.id === activeId && view === "session";
              /** 进程在不在跑 —— 跟“我是不是正在看它”是两件事 */
              const isRunning = running.has(w.id);
              const acc = accById.get(w.accountId);
              const c = ctx[w.id];
              const pct = c ? contextPct(c.input) : null;
              /**
               * 上下文占用用一行 2px 的底边表示，不做横向占位。
               *
               * 侧栏宽度是最稀缺的资源，加个「42%」文本要吃掉 30px，
               * 而用户真正需要的只是「这个会话快满了没有」——
               * 一条从浅到深的线就能回答，满的时候变色提醒。
               */
              const level = pct === null ? "" : pct >= 90 ? " full" : pct >= 70 ? " warm" : "";
              return (
                <div
                  key={w.id}
                  role="button"
                  tabIndex={0}
                  className={`rw${live ? " on" : ""}${pct !== null ? " has-ctx" : ""}`}
                  onClick={() => renaming !== w.id && onSelectWindow(w.id)}
                  onDoubleClick={() => setRenaming(w.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && renaming !== w.id) onSelectWindow(w.id);
                  }}
                  onContextMenu={(e) =>
                    menu.open(
                      e,
                      [
                        { label: tr("打开", "Open"), icon: <IconTerminal size={14} />, run: () => onSelectWindow(w.id) },
                        { label: tr("重命名", "Rename"), icon: <IconEdit />, hint: tr("双击", "Double-click"), run: () => setRenaming(w.id) },
                        "sep",
                        { label: tr("复制目录路径", "Copy path"), icon: <IconCopy size={14} />, run: () => onCopy(w.cwd) },
                        { label: tr("在访达中打开", "Reveal in Finder"), icon: <IconFolder size={14} />, run: () => onReveal(w.cwd) },
                        "sep",
                        { label: tr("关闭会话", "Close session"), icon: <IconClose size={14} />, danger: true, run: () => onCloseWindow(w.id) },
                      ],
                      `${w.title} · ${acc?.label ?? ""}`,
                    )
                  }
                  title={
                    tr(
                      `${w.title} · ${acc?.label ?? ""}\n${w.cwd}${c ? `\n上下文 ${fmtTokens(c.input)} / 1M（${pct}%）${c.model ? ` · ${c.model}` : ""}` : ""}\n双击重命名 · 右键更多`,
                      `${w.title} · ${acc?.label ?? ""}\n${w.cwd}${c ? `\nContext ${fmtTokens(c.input)} / 1M (${pct}%)${c.model ? ` · ${c.model}` : ""}` : ""}\nDouble-click to rename · right-click for more`,
                    )
                  }
                >
                  {/* 状态点：绿=进程在跑，灰=不在线。
                      槽位固定 15px（跟导航图标同宽），文字起点才对得齐。 */}
                  <span
                    className={`dt${isRunning ? " on" : ""}`}
                    title={isRunning ? tr("运行中", "Running") : tr("不在线", "Not running")}
                  />
                  {/* 分组标题里已经有环境了，行内不再重复色块 —— 省 18px 给标题 */}
                  {grouped.length === 1 && (
                    <span className="rw-env" style={{ background: acc?.tint }}>
                      {acc?.label.slice(0, 1)}
                    </span>
                  )}
                  {renaming === w.id ? (
                    <RenameInput
                      value={w.title}
                      onDone={(v) => {
                        if (v) onRename(w.id, v);
                        setRenaming(null);
                      }}
                    />
                  ) : (
                    <span className="nm">{w.title}</span>
                  )}
                  <span
                    className="ws-x"
                    title={tr("关闭会话", "Close session")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseWindow(w.id);
                    }}
                  >
                    <IconClose size={11} />
                  </span>
                  <span className="tm">{shortTime(w.lastActivityAt)}</span>
                  {pct !== null && (
                    <span className={`ws-ctx${level}`} style={{ ["--p" as string]: `${pct}%` }} aria-hidden />
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {menu.node}

      <button
        className={`me${accountMenuOpen ? " open" : ""}`}
        onClick={(e) => onAccount(e.currentTarget)}
        aria-haspopup="menu"
        aria-expanded={accountMenuOpen}
        title={tr("切换环境", "Switch environment")}
      >
        <span className="av" style={activeAccount ? { background: activeAccount.tint } : undefined}>
          {(activeAccount?.label || username || "M").slice(0, 1)}
        </span>
        <span className="who">
          <b>{activeAccount?.label ?? username ?? tr("本机用户", "This Mac")}</b>
          {/* 真实登录态 + 配置目录，一眼能看出现在是哪间屋子 */}
          <small>
            {activeAccount
              ? `~/${activeAccount.configDir} · ${AUTH_LABEL[accountStatus[activeAccount.id]?.auth ?? activeAccount.auth]}`
              : "—"}
          </small>
        </span>
        {/* 这里原本是齿轮，但它点开的是「切换账号」。
            图标跟行为对不上，人会以为这是设置入口 —— 换成上下双箭头表示切换。
            设置本身有侧栏导航项和右上角两处入口，不缺这一个。 */}
        <span className="g">
          <IconChevronDown size={13} />
        </span>
      </button>
        </>
      )}
    </aside>
  );
}
