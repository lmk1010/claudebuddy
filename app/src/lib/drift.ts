/** Monitors reachability of the configured proxy port while a session is open. */
import { useEffect, useRef, useState } from "react";
import type { SessionRoute } from "./bridge";

/** 端口探测间隔。够快能在一分钟内发现，够慢到不占资源 */
const POLL_MS = 15_000;

/** 连续几次失败才报。一次抖动（进程正在重启监听）不该惊动用户 */
const FAILS_TO_REPORT = 2;

export type ExitDrift = {
  /** 什么时候发现的 */
  at: number;
  /** 这个环境本该走的代理 */
  route: string;
} | null;

/**
 * 盯着一个环境的出口还在不在。
 *
 * 只在会话运行中启用（enabled），没会话时不必盯。
 */
export function useExitDrift(proxy: SessionRoute["proxy"]): ExitDrift {
  const [drift, setDrift] = useState<ExitDrift>(null);
  /** 连续失败次数。跨轮次保留，所以用 ref 而不是 state */
  const fails = useRef(0);

  /** 依赖只认真正影响结果的字段，避免每次渲染都重开定时器 */
  const host = proxy?.host ?? "";
  const port = proxy?.port ?? 0;

  useEffect(() => {
    setDrift(null);
    fails.current = 0;

    /** 没配代理就是明确的直连选择，不是「漂移」—— 不在这里纠缠 */
    if (!host || !port) return;

    let alive = true;
    const tick = async () => {
      try {
        const r = await window.claudeBuddy.portOpen({ host, port });
        if (!alive) return;
        if (r.open) {
          fails.current = 0;
          setDrift(null);
          return;
        }
        fails.current += 1;
        if (fails.current >= FAILS_TO_REPORT) {
          const address = host.includes(":") ? `[${host}]` : host;
          setDrift({ at: Date.now(), route: `${address}:${port}` });
        }
      } catch {
        /* 问不到不算证据，保持原判断 */
      }
    };

    void tick();
    const t = setInterval(() => void tick(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [host, port]);

  return drift;
}
