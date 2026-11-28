/**
 * PermissionStoreSettingsHost 的兼容层实现 —— 直接读写 `<PROJECT_SHARED_DIR>/
 * settings.json`（即 `<cwd>/.pi/settings.json`）的 `permissions.rules`。
 *
 * fork 里这个宿主由 SettingsManager 充当（getProjectSettings /
 * isProjectTrusted / applyOverrides / flush），写盘有锁与字段跟踪。上游 1.6.1
 * 的 SettingsManager 没有开放任意字段的写入口（markProjectModified 私有），
 * 因此这里自己做文件级 read-modify-write：
 *  - 读：JSON.parse 现有文件（不存在/解析失败 → {}），只暴露 permissions 字段
 *    （宿主接口也只消费它）；其它键不动；
 *  - 写：重读文件 → 合并 permissions 键 → 写回（保留其它键；上游设置加载对
 *    未知键是容忍的，写路径也只在 modified 字段上合并，`permissions` 不会被
 *    上游清掉）；
 *  - 信任门：`isProjectTrusted()` 由装配方注入（上游 ctx.isProjectTrusted）。
 *    untrusted 时 flush 抛 "Project is not trusted; refusing to write project
 *    settings"（fork settings-manager 同文案）——ask-permission 的
 *    isProjectTrustWriteError 按该文案把 remember 规则降级为 session 规则；
 *    PermissionStore.addRule 本身也会先按 isProjectTrusted()===false 降级。
 *
 * 与 fork 的差异：不经过上游 SettingsManager 的文件锁（withLock）；写只发生
 * 在用户点击"记住"时，频率极低，与上游 CLI 自己的设置写并发的窗口可忽略
 * （README「权限运行时」差异表有记录）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { PermissionSettings, PermissionStoreSettingsHost } from "./store";

export const UNTRUSTED_PROJECT_SETTINGS_ERROR =
  "Project is not trusted; refusing to write project settings";

export interface ProjectSettingsHostOptions {
  /** 项目根（canonical；决定 settings.json 位置）。 */
  cwd: string;
  /** 项目信任状态（上游 ctx.isProjectTrusted 的快照或 getter）。 */
  isProjectTrusted: () => boolean;
}

export function projectSettingsFilePath(cwd: string): string {
  return join(cwd, ".pi", "settings.json");
}

function readSettingsFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * 构造一个宿主实例。每个实例持有自己的内存 overrides（fork 的 applyOverrides
 * 语义）；session 规则由 PermissionStore 的 WeakMap（按宿主实例）承载，因此
 * "每次评估新建 store + 同一宿主实例" 与 fork 的
 * "new PermissionStore(this.settingsManager)" 等价。
 */
export function createProjectSettingsHost(
  options: ProjectSettingsHostOptions,
): PermissionStoreSettingsHost {
  const filePath = projectSettingsFilePath(options.cwd);
  let overrides: { permissions?: PermissionSettings } | null = null;

  return {
    getProjectSettings(): { permissions?: unknown } {
      if (overrides) return { ...readSettingsFile(filePath), ...overrides };
      return readSettingsFile(filePath);
    },
    isProjectTrusted(): boolean {
      return options.isProjectTrusted();
    },
    applyOverrides(override: { permissions?: PermissionSettings }, scope: "project"): void {
      if (scope !== "project") {
        // fork 的宿主也只接 "project"（PermissionStore.writeRules 固定传 project）
        return;
      }
      overrides = deepMergeOverrides(overrides ?? {}, override);
    },
    async flush(): Promise<void> {
      if (!options.isProjectTrusted()) {
        throw new Error(UNTRUSTED_PROJECT_SETTINGS_ERROR);
      }
      if (!overrides) return;
      const current = readSettingsFile(filePath);
      const merged = { ...current, ...overrides };
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`);
      overrides = null;
    },
  };
}

function deepMergeOverrides(
  base: { permissions?: PermissionSettings },
  override: { permissions?: PermissionSettings },
): { permissions?: PermissionSettings } {
  if (override.permissions === undefined) return base;
  return { ...base, permissions: override.permissions };
}
