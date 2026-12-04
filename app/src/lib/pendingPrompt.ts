/**
 * 首页写的第一句话：建窗口时先放这里，终端成功启动 Claude Code 后清除，作为启动参数传进去。
 *
 * 不放进持久化的 state —— 否则下次打开应用恢复会话时，会把这句话再发一遍。
 */
const pending = new Map<string, string>();
const clones = new Map<string, string>();

export function setPendingPrompt(windowId: string, text: string) {
  if (text.trim()) pending.set(windowId, text.trim());
}

export function getPendingPrompt(windowId: string): string | undefined {
  return pending.get(windowId);
}

export function clearPendingPrompt(windowId: string) {
  pending.delete(windowId);
}

/** 仓库地址只保留在内存里，用于当前标签页的启动和重试。 */
export function setPendingClone(windowId: string, url: string) {
  clones.set(windowId, url);
}

export function getPendingClone(windowId: string) {
  return clones.get(windowId);
}

export function clearPendingClone(windowId: string) {
  return clones.delete(windowId);
}
