/**
 * 上下文的换算口径。
 *
 * 只放在一处 —— 侧栏、右栏、统计页都要用同一个分母。
 * 以前这个常量写在 Inspector.tsx 里，侧栏要用就得再抄一份，
 * 两份一旦漂移，同一个会话在两处会显示不同的百分比。
 */

/**
 * 上下文窗口。主力模型（opus 5.5 / sonnet 5）都是 1M。
 *
 * 426k 这种数字按 200k 折算会显示成 100%，那是假读数 ——
 * 所以这个值必须跟实际模型对上，不能拍。
 */
export const CONTEXT_WINDOW = 1_000_000;

/**
 * 占用百分比。
 *
 * 一个 token 都没有时是 0%，不是 1%。以前用 Math.max(1, ...) 兜底，
 * 于是刚开的空会话面板上就写着「1%」—— 明明什么都没装进去，却先占掉一格。
 */
export function contextPct(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.min(100, Math.max(1, Math.round((tokens / CONTEXT_WINDOW) * 100)));
}

/** 紧凑写法：1234 → 1.2k，用在小尺寸标签上 */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n < 1000) return String(Math.round(n));
  return `${(n / 1000).toFixed(1)}k`;
}
