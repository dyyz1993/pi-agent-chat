/**
 * 默认空间（会话优先首页第 0 期，2026-12-01）：没选项目时新会话落的地方。
 *
 * 规矩（用户定）：按日期分目录——这些会话没有项目名，只能按日期建文件夹；
 * 根目录可在设置里改（config.json 的 `defaultSpaceDir`，缺省 `~/pi-space`）。
 * 这里只做纯计算，不碰磁盘：建目录由 session.create 做。
 */
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";

export const DEFAULT_SPACE_DIR_SETTING = "defaultSpaceDir";
export const DEFAULT_SPACE_BASE = "~/pi-space";

/** `YYYY-MM-DD`（本地时区）：默认空间里一天一个文件夹。 */
export function defaultSpaceDateKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function expandHome(dir: string): string {
  if (dir === "~") return homedir();
  if (dir.startsWith("~/")) return join(homedir(), dir.slice(2));
  return dir;
}

/** 根目录：空 / 全空白 → `~/pi-space`；相对路径按家目录解析（设置里写 `pi-space` 和 `~/pi-space` 一个意思）。 */
function resolveBase(configured: string | null | undefined): string {
  const trimmed = configured?.trim() ?? "";
  const base = expandHome(trimmed.length > 0 ? trimmed : DEFAULT_SPACE_BASE);
  return isAbsolute(base) ? base : resolve(homedir(), base);
}

/** 默认空间当天目录的绝对路径。 */
export function resolveDefaultSpaceDir(
  configured: string | null | undefined,
  now: Date = new Date(),
): string {
  return join(resolveBase(configured), defaultSpaceDateKey(now));
}

/** 这个路径是不是在默认空间里（设置里改过根目录也算）。 */
export function isInsideDefaultSpace(
  target: string,
  configured: string | null | undefined,
): boolean {
  const absolute = resolveBase(configured);
  const t = resolve(target);
  return t === absolute || t.startsWith(absolute + "/");
}
