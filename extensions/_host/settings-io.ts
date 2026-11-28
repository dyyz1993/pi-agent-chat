/**
 * fork `get_settings` / `set_settings` 的文件级实现（`__host` 扩展）。
 *
 * fork 语义（packages/coding-agent/src/modes/rpc/rpc-mode.ts 的
 * `get_settings` / `set_settings` case + core/settings-manager.ts）：
 *  - `get_settings`：scope="project" → 项目共享设置文件的内容；否则 → 全局
 *    设置文件的内容（原样对象，含 fork/上游各自认识的全部键）；
 *  - `set_settings`：`applyOverrides(settings, scope)` = 深合并进对应 scope 的
 *    设置并落盘（保留未提及的键）；scope 缺省 "global"。
 *
 * 上游 1.6.1 的 SettingsManager 只暴露合并读（getSettings）与已知字段的
 * setter；`applyOverrides(overrides)` 只改内存、不落盘也没有 scope 参数。
 * 任意键的 scope 级写入只能走文件：直接 read-modify-write 两个设置文件。
 * 文件路径与上游/fork 相同：
 *  - 全局 `<PI_AGENT_DIR>/settings.json`（getAgentDir() 与 fork 逐字节兼容）；
 *  - 项目 `<cwd>/.pi/settings.json`（AGENTS.md 的 <PROJECT_SHARED_DIR>）。
 *
 * 信任门（AGENTS.md「项目共享配置」规则 + fork settings-manager 行为）：
 * 项目写入只在项目已 trusted 时允许；未 trusted 时抛 fork 同文案
 * "Project is not trusted; refusing to write project settings"，不静默降级。
 *
 * 写入策略：整文件读 → 深合并 → 原子替换写（同目录临时文件 + rename）。
 * 上游设置加载容忍未知键、写路径只在 modified 字段上合并，因此这里写入的
 * 任意键不会被上游 SettingsManager 清掉（`_compat/permissions` 的
 * project-settings-host 已验证同一结论）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { getAgentDir } from "../_compat/storage";

export type SettingsScope = "global" | "project";

export type SettingsRecord = Record<string, unknown>;

/** fork settings-manager.deepMergeSettings 的等价实现（对象递归合并，其余覆盖）。 */
function deepMergeSettings(
  base: SettingsRecord,
  overrides: SettingsRecord,
): SettingsRecord {
  const merged: SettingsRecord = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const current = merged[key];
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      merged[key] = deepMergeSettings(current as SettingsRecord, value as SettingsRecord);
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function settingsFilePath(cwd: string, scope: SettingsScope): string {
  if (scope === "project") {
    return join(cwd, ".pi", "settings.json");
  }
  return join(getAgentDir(), "settings.json");
}

function readSettingsFile(filePath: string): SettingsRecord {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SettingsRecord;
    }
    return {};
  } catch (err: unknown) {
    // fork 的设置加载同样容忍坏文件（回落空对象）；读不出来按空处理，
    // 但写回时整文件替换，坏文件会被健康的 JSON 覆盖。
    console.warn(
      `[pi-agent-chat-host] settings file is not valid JSON, treating as empty: ${filePath} ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
    return {};
  }
}

/** fork `get_settings`：按 scope 返回该设置文件的原始内容（无文件时 {}). */
export function readScopedSettings(cwd: string, scope: SettingsScope | undefined): SettingsRecord {
  return readSettingsFile(settingsFilePath(cwd, scope ?? "global"));
}

/**
 * fork `set_settings`：深合并写入对应 scope 的设置文件。
 * project 写入前必须通过 `isProjectTrusted`（fork 同文案拒绝）。
 */
export function writeScopedSettings(options: {
  cwd: string;
  scope: SettingsScope | undefined;
  overrides: SettingsRecord;
  isProjectTrusted: () => boolean;
}): void {
  const scope: SettingsScope = options.scope ?? "global";
  if (Object.keys(options.overrides).length === 0) {
    return;
  }
  if (scope === "project" && !options.isProjectTrusted()) {
    throw new Error("Project is not trusted; refusing to write project settings");
  }
  const filePath = settingsFilePath(options.cwd, scope);
  const merged = deepMergeSettings(readSettingsFile(filePath), options.overrides);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}
