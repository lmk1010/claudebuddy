import type { IpInfo } from "../lib/bridge";
import { useContextMenu } from "./ContextMenu";
import { tr } from "../lib/i18n";

/** 国家码 → 旗帜 emoji */
export function flag(cc: string): string {
  if (!/^[A-Z]{2}$/i.test(cc)) return "";
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/**
 * 出口 IP 的类型判断。
 *
 * 对 Claude 来说最要紧的是「像不像真人在用」：
 *   · 被标记成代理/VPN —— 最差，很多风控直接拦
 *   · 机房 IP（云服务器、IDC）—— 常见于梯子，纯净度一般
 *   · 移动网络 / 住宅宽带 —— 最像真人
 */
export function ipKind(i: IpInfo): { label: string; tone: "ok" | "mid" | "bad"; note: string } {
  if (i.proxy) return { label: tr("代理标记", "Flagged as proxy"), tone: "bad", note: tr("这个 IP 已被公开库标记为代理/VPN，风控概率高", "This IP is flagged as a proxy/VPN in public databases, so risk controls are likely to trigger") };
  if (i.hosting) return { label: tr("机房 IP", "Datacenter"), tone: "mid", note: tr("云服务器或 IDC 的 IP，不是家庭宽带，纯净度一般", "A cloud server or IDC address, not home broadband, so trust is only fair") };
  if (i.mobile) return { label: tr("移动网络", "Mobile"), tone: "ok", note: tr("运营商移动网络，看起来像手机热点", "Carrier mobile network, looks like a phone hotspot") };
  return { label: tr("住宅宽带", "Residential"), tone: "ok", note: tr("家庭/企业宽带，最像真人在用", "Home or business broadband, the most human-like") };
}

/** 去外部站点看更完整的纯净度评分 */
export const CHECKERS: { readonly label: string; url: (ip: string) => string }[] = [
  { get label() { return tr("ip.net.coffee · IP 评分", "ip.net.coffee · IP score"); }, url: (ip) => `https://ip.net.coffee/ip/?ip=${ip}` },
  { get label() { return tr("Scamalytics · 欺诈分", "Scamalytics · Fraud score"); }, url: (ip) => `https://scamalytics.com/ip/${ip}` },
  { get label() { return tr("IPinfo · 归属与类型", "IPinfo · Ownership and type"); }, url: (ip) => `https://ipinfo.io/${ip}` },
  { get label() { return tr("ping0 · 原生 / 广播", "ping0 · Native / broadcast"); }, url: (ip) => `https://ping0.cc/ip/${ip}` },
  { get label() { return tr("IPPure · 纯净度", "IPPure · Trust score"); }, url: (ip) => `https://ippure.com/?ip=${ip}` },
];

/**
 * Explicit links to third-party IP information.
 */
export default function IpBadge({ ip, compact }: { ip: string | null | undefined; compact?: boolean }) {
  const menu = useContextMenu();
  if (!ip) return null;
  const open = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    menu.open(
      { clientX: rect.left, clientY: rect.bottom + 4, preventDefault: () => {}, stopPropagation: () => {} },
      CHECKERS.map((c) => ({ label: c.label, hint: "↗", run: () => void window.claudeBuddy.openExternal(c.url(encodeURIComponent(ip))) })),
      tr(`查 ${ip} 的纯净度`, `Trust score for ${ip}`),
    );
  };

  return (
    <span className={`ipb${compact ? " compact" : ""}`}>
      {/* Some callers render the badge inside a clickable card. */}
      <span
        role="button"
        tabIndex={0}
        className="ipb-more"
        title={tr("在第三方网站查看。网站会看到浏览器的出口。", "Opens a third-party site, which sees the browser's exit.")}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          open(e.currentTarget);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          e.stopPropagation();
          open(e.currentTarget);
        }}
      >
        {tr("查纯净度 ↗", "Check trust ↗")}
      </span>
      {menu.node}
    </span>
  );
}
