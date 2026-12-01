/**
 * 把 cron 表达式翻成"人话"的键 + 参数（文案由 i18n 的 home:automation.cron.* 给）。
 * 只认常见形状（每 N 分钟 / 每小时第 M 分 / 每天 / 工作日 / 每周几 / 每月几号），别的原样返回。
 */

export type CronDescription =
  | { key: "everyMinutes"; minutes: string }
  | { key: "everyHours"; hours: string; minute: string }
  | { key: "hourlyAt"; minute: string }
  | { key: "daily"; time: string }
  | { key: "weekdays"; time: string }
  | { key: "weekly"; time: string; weekday: string }
  | { key: "monthly"; time: string; day: string }
  | { key: "raw"; cron: string };

const WEEKDAY_NAMES: Record<string, string> = {
  sun: "0",
  mon: "1",
  tue: "2",
  wed: "3",
  thu: "4",
  fri: "5",
  sat: "6",
};

const pad = (n: string) => n.padStart(2, "0");
const time = (hour: string, minute: string) => `${pad(hour)}:${pad(minute)}`;
const isNumber = (s: string) => /^\d{1,2}$/.test(s);

export function describeCron(cron: string): CronDescription {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { key: "raw", cron };
  const [min, hour, dom, mon, dow] = parts.map((p) => p.toLowerCase());

  if (
    min.startsWith("*/") &&
    isNumber(min.slice(2)) &&
    hour === "*" &&
    dom === "*" &&
    mon === "*" &&
    dow === "*"
  ) {
    return { key: "everyMinutes", minutes: String(Number(min.slice(2))) };
  }
  if (
    hour.startsWith("*/") &&
    isNumber(hour.slice(2)) &&
    isNumber(min) &&
    dom === "*" &&
    mon === "*" &&
    dow === "*"
  ) {
    return { key: "everyHours", hours: String(Number(hour.slice(2))), minute: pad(min) };
  }
  if (isNumber(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { key: "hourlyAt", minute: pad(min) };
  }
  if (!isNumber(min) || !isNumber(hour)) return { key: "raw", cron };
  const at = time(hour, min);
  if (dom === "*" && mon === "*" && dow === "*") return { key: "daily", time: at };
  if (dom === "*" && mon === "*" && (dow === "1-5" || dow === "mon-fri")) {
    return { key: "weekdays", time: at };
  }
  if (dom === "*" && mon === "*" && (isNumber(dow) || dow in WEEKDAY_NAMES)) {
    return { key: "weekly", time: at, weekday: WEEKDAY_NAMES[dow] ?? dow };
  }
  if (isNumber(dom) && mon === "*" && dow === "*") return { key: "monthly", time: at, day: dom };
  return { key: "raw", cron };
}
