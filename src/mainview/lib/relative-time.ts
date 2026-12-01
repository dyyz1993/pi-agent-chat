/**
 * 相对时间（侧栏每行"距今多久"）。只做计算，文案由调用方的 t() 给
 * （home:time.* 键），这样单测不用起 i18n。
 */
import type { TFunction } from "i18next";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface RelativeTimeStrings {
  justNow: string;
  minutesAgo: (count: number) => string;
  hoursAgo: (count: number) => string;
  yesterday: string;
  daysAgo: (count: number) => string;
}

export function formatRelativeTime(
  timestamp: number,
  strings: RelativeTimeStrings,
  now: number = Date.now(),
): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE) return strings.justNow;
  if (diff < HOUR) return strings.minutesAgo(Math.floor(diff / MINUTE));
  if (diff < DAY) return strings.hoursAgo(Math.floor(diff / HOUR));
  if (diff < 2 * DAY) return strings.yesterday;
  return strings.daysAgo(Math.floor(diff / DAY));
}

/** 给 i18next 的 home:time.* 键做一个适配。 */
export function relativeTimeStringsFromT(t: TFunction): RelativeTimeStrings {
  return {
    justNow: t("time.justNow"),
    minutesAgo: (count) => t("time.minutesAgo", { count }),
    hoursAgo: (count) => t("time.hoursAgo", { count }),
    yesterday: t("time.yesterday"),
    daysAgo: (count) => t("time.daysAgo", { count }),
  };
}

/** 绝对时间（悬停详情用）：本地时区，`YYYY-MM-DD HH:mm`。 */
export function formatAbsoluteTime(timestamp: number): string {
  const d = new Date(timestamp);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 家目录（renderer 里没有 process；HomeLayout 把它传进来，Node 侧测试自己给）。 */
export function setHomeDir(home: string): void {
  homeDir = home.length > 0 ? home : null;
}
let homeDir: string | null = null;

/** 路径缩短：家目录 → `~`，太长就只留最后两段（`~/pi-space/2026-12-01`、`…/pi-agent-chat`）。 */
export function shortenPath(p: string, maxSegments = 2): string {
  const home = homeDir ?? "";
  const s =
    home.length > 0 && (p === home || p.startsWith(home + "/")) ? `~${p.slice(home.length)}` : p;
  const isHome = s === "~" || s.startsWith("~/");
  const segments = s.split("/").filter(Boolean);
  if (segments.length <= maxSegments) return s;
  const tail = segments.slice(-maxSegments).join("/");
  return `${isHome ? "~/" : "…/"}${tail}`;
}
