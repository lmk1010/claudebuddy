import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tr } from "../lib/i18n";

/**
 * 弹窗外壳 —— 遮罩盖住整扇窗（包括侧栏），进出都有动画。
 *
 * 之前遮罩挂在主区里，侧栏还亮着能点，看起来像"弹窗只盖了一半"；
 * 关闭也是瞬间消失，跟打开时的放大淡入对不上。这里统一：
 *   · 遮罩 position: fixed，整窗压暗
 *   · 关闭先播退场（淡出 + 微缩），播完才真正卸载
 *   · 叠了多层时，Esc 只关最上面那一层
 *
 * 渲染到 body 下、层级按叠放顺序递增：
 * 在弹窗里再开弹窗（环境抽屉 → 连接监控）时，如果两者都写死 z-index: 60，
 * 第二层那层半透明遮罩是压不住第一层的 —— 用户会同时看见两个关闭按钮，
 * 还会误点到底下那个。
 */
const stack: number[] = [];
let seq = 0;

/** 第一层弹窗的层级；每多一层加 2（遮罩与对话框各占一级） */
const BASE_Z = 60;

/** 退场动画时长，跟 CSS 里 .mask.out 的动画保持一致 */
const EXIT_MS = 150;

export function useExit(onClose: () => void) {
  const [closing, setClosing] = useState(false);
  const doneRef = useRef(false);
  const close = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    setClosing(true);
    setTimeout(onClose, EXIT_MS);
  }, [onClose]);
  return { closing, close };
}

export default function Modal({
  onClose,
  className = "",
  label,
  onEnter,
  children,
}: {
  onClose: () => void;
  className?: string;
  label: string;
  /** 回车时触发（确认框用）；输入框里的回车不算 */
  onEnter?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const { closing, close } = useExit(onClose);
  const idRef = useRef(0);
  /**
   * 层级在首次渲染时就定下来：此刻 stack 里还没有自己，
   * 所以第一层拿 60、第二层 62。之后 stack 变了也不需要重排 ——
   * 弹窗一旦打开，它相对其他层的先后就不该再跳。
   */
  const [z] = useState(() => BASE_Z + stack.length * 2);
  const dlgRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const dlg = dlgRef.current;
    if (!dlg) return;
    const rect = dlg.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startLeft = rect.left;
    const startTop = rect.top;
    dlg.style.position = "fixed";
    dlg.style.left = `${startLeft}px`;
    dlg.style.top = `${startTop}px`;
    dlg.style.margin = "0";
    dlg.style.animation = "none";
    setDragging(true);
    const onMove = (event: PointerEvent) => {
      const left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, startLeft + event.clientX - startX));
      const top = Math.max(8, Math.min(window.innerHeight - rect.height - 8, startTop + event.clientY - startY));
      dlg.style.left = `${left}px`;
      dlg.style.top = `${top}px`;
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      setDragging(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  };

  useEffect(() => {
    const id = ++seq;
    idRef.current = id;
    stack.push(id);
    return () => {
      const i = stack.indexOf(id);
      if (i >= 0) stack.splice(i, 1);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== idRef.current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === "Enter" && onEnter && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
        onEnter();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close, onEnter]);

  return createPortal(
    <div
      className={`mask${closing ? " out" : ""}`}
      style={{ zIndex: z }}
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <div ref={dlgRef} className={`dlg ${className}${dragging ? " dragging" : ""}`} role="dialog" aria-modal="true" aria-label={label}>
        <div className="dlg-drag-handle" onPointerDown={startDrag} aria-hidden="true" />
        {children(close)}
      </div>
    </div>,
    document.body,
  );
}

/** 二次确认：只问一件事，回车确认、Esc 取消 */
export function ConfirmDialog({
  title,
  body,
  okLabel,
  danger = true,
  /**
   * 危险到不该被一键确认的操作。
   *
   * 默认：确定按钮自动获得焦点，回车就确认。对“关个会话”这种操作是对的 ——
   * 快就行。但对“关掉所有权限确认”这种会把安全模型拆掉的事，回车就生效
   * 意味着一个手滑就能关掉。这类操作必须手动点，焦点放在取消上。
   */
  requireManual = false,
  onOk,
  onClose,
}: {
  title: string;
  body: ReactNode;
  okLabel: string;
  danger?: boolean;
  requireManual?: boolean;
  onOk: () => void;
  onClose: () => void;
}) {
  const okRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 需要手动确认时，焦点在“取消”上 —— 回车应该是安全的那个动作
    (requireManual ? cancelRef : okRef).current?.focus();
  }, [requireManual]);
  return (
    <Modal
      onClose={onClose}
      className="confirm"
      label={title}
      onEnter={requireManual ? undefined : () => okRef.current?.click()}
    >
      {(close) => (
        <>
          <b>{title}</b>
          <p>{body}</p>
          <div className="confirm-acts">
            <button ref={cancelRef} className="btn ghost" onClick={close}>
              {tr("取消", "Cancel")}
            </button>
            <button
              ref={okRef}
              className={`btn ${danger ? "danger" : "pri"}`}
              onClick={() => {
                onOk();
                close();
              }}
            >
              {okLabel}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
