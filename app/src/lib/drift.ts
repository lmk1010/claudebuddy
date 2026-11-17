/**
 * 会话运行中的出口漂移监控。
 *
 * 为什么需要它：
 *
 * 开会话之前有一整道闸（gateExit + 主进程 fail-closed），但会话**跑起来之后**
 * 就再没人看了。而真实的出事方式恰恰是运行中断掉：mihomo 崩了、订阅到期、
 * 节点被踢、用户自己关了代理软件。这时 `HTTPS_PROXY` 指向一个没人监听的端口，
 * 而 Claude Code 里的 HTTP 客户端遇到连不上代理是**直接降级直连**的 ——
 * 于是同一条对话前半段在美国出口、后半段在家里宽带，账号那边看到的就是异地登录。
 *
 * 判据只用本机端口有没有在监听：
 *
 *   · 它完全在 127.0.0.1 上做一次 TCP connect，不发任何请求、不留任何外部痕迹；
 *   · 每 15 秒一次的开销可以忽略，也不需要用户确认（没有东西往外发）；
 *   · 端口关了就是确定性的 fail-open，没有误报的余地 —— 这是最难伪造的证据。
 *
 * 刻意**不做**周期性真实 IP 比对：那要往外发请求、要留痕、要一次次问用户，
 * 而它换来的信息（IP 变了）在端口还活着时几乎总意味着用户自己换了线路，
 * 属于「知道也好、不知道也不致命」。真正致命的那个信号，本机就能拿到。
 */
import { useEffect, useRef, useState } from "react";
import type { Account } from "./model";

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
export function useExitDrift(account: Account | null, enabled: boolean): ExitDrift {
  const [drift, setDrift] = useState<ExitDrift>(null);
  /** 连续失败次数。跨轮次保留，所以用 ref 而不是 state */
  const fails = useRef(0);

  /** 依赖只认真正影响结果的字段，避免每次渲染都重开定时器 */
  const protocol = account?.proxy?.protocol ?? "none";
  const host = account?.proxy?.host ?? "";
  const port = account?.proxy?.port ?? 0;
  const key = `${protocol}:${host}:${port}`;

  useEffect(() => {
    setDrift(null);
    fails.current = 0;

    /** 没配代理就是明确的直连选择，不是「漂移」—— 不在这里纠缠 */
    if (!enabled || protocol === "none" || !host || !port) return;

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
          setDrift({ at: Date.now(), route: `${host}:${port}` });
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
  }, [enabled, key, protocol, host, port]);

  return drift;
}
