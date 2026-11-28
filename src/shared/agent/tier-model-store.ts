import { createReadStream, existsSync, readFileSync } from "fs";
import { homedir } from "os";
import * as path from "path";
import * as readline from "readline";

import { createLogger } from "../lib/logger";
import {
  getSessionTierConfig,
  getTierModelDefaults,
  setTierModelDefaults,
  updateSessionTierConfig,
  type SessionTierConfigEntry,
  type TierModelMapping,
} from "../lib/project-config";
import { isTierKey, TIER_KEYS, type TierKey } from "./agent-runtime-config";

const log = createLogger("agent");

/**
 * upstream 后端的档位映射存储（app 层真相）。
 *
 * fork 运行时把全局默认放在 <agentDir>/settings.json 的 tierModels、把会话覆盖
 * 写进会话 JSONL 的 session_tier_config 条目；上游运行时没有档位概念，所以这两层
 * 都搬到 app 自己的 config.json（<PI_APP_CONFIG_DIR>/config.json，经 project-config
 * 的串行队列读写）：
 *
 *   - tierModels:           全局默认（键缺省 = 未初始化，允许一次性导入 fork 值）
 *   - sessionTierConfigs:   按 sessionId 的覆盖 { models, selectedTier? }，
 *                           只在用户真正改过档位的会话上出现
 *
 * fork 时代的值按"兼容读取、一次性导入"处理：导入发生后以 app 配置为准，
 * 不再回写运行时设置。ion 后端不走本模块（档位仍归 ion 运行时，见
 * process-manager 的 useAppTierStore 分流）。
 *
 * 契约：docs/architecture/model-tier-scope-contract.md。
 */

const TIER_MODEL_KEYS: readonly TierKey[] = TIER_KEYS;

export interface SessionTierConfigSnapshot {
  tierModels: Record<string, string>;
  currentTier: string | null;
  /** 仅 fork 遗留条目携带；upstream 由运行时自己恢复当前模型 */
  currentModel: { provider: string; id: string } | null;
}

interface LegacySessionTierEntry {
  tierModels: Record<string, string>;
  currentTier: string | null;
  currentModel: { provider: string; id: string } | null;
}

function normalizeMapping(models: Record<string, string> | TierModelMapping): TierModelMapping {
  const mapping: TierModelMapping = {};
  for (const key of TIER_MODEL_KEYS) {
    const value = models[key];
    if (typeof value === "string" && value.trim()) mapping[key] = value.trim();
  }
  return mapping;
}

function mappingsEqual(a: TierModelMapping, b: TierModelMapping): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const tierKey = key as TierKey;
    if ((a[tierKey] ?? "").trim() !== (b[tierKey] ?? "").trim()) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 全局默认
// ---------------------------------------------------------------------------

/** fork 时代导入每进程只尝试一次（导入后 app 配置有键，天然不再触发）。 */
let globalImportAttempted = false;

function getAgentSettingsPath(): string {
  // 与 agent-runtime-config.getAgentSettingsPath 同语义：空白 PI_CODING_AGENT_DIR 回落默认目录
  const trimmedAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() ?? "";
  if (trimmedAgentDir !== "") {
    return path.join(trimmedAgentDir, "settings.json");
  }
  return path.join(homedir(), ".pi", "agent", "settings.json");
}

function readForkSettingsTierModels(): TierModelMapping | null {
  const settingsPath = getAgentSettingsPath();
  if (!existsSync(settingsPath)) return null;
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { tierModels?: unknown };
    if (!settings.tierModels || typeof settings.tierModels !== "object") return null;
    const mapping = normalizeMapping(settings.tierModels as Record<string, string>);
    return Object.keys(mapping).length > 0 ? mapping : null;
  } catch (err: unknown) {
    log.warn("failed to read fork-era tier models from agent settings", {
      settingsPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 全局默认档位映射。app 配置里没有 tierModels 键时，做一次 fork 时代导入：
 * 读 <agentDir>/settings.json 的 tierModels 并写入 app 配置；之后以 app 配置为准，
 * 不回写运行时设置。
 */
export async function getGlobalTierModelDefaults(): Promise<TierModelMapping> {
  const existing = await getTierModelDefaults();
  if (existing !== undefined) return existing;
  if (globalImportAttempted) return {};
  globalImportAttempted = true;
  const forkModels = readForkSettingsTierModels();
  if (!forkModels) return {};
  await setTierModelDefaults(forkModels);
  log.info("imported fork-era tier model defaults into app config", {
    tiers: Object.keys(forkModels),
  });
  return forkModels;
}

/** 全局设置面板的写入入口：直接覆盖全局默认（全局默认的作用域只有这一层）。 */
export async function setGlobalTierModelDefaults(
  models: Record<string, string> | TierModelMapping,
): Promise<void> {
  globalImportAttempted = true;
  await setTierModelDefaults(normalizeMapping(models));
}

// ---------------------------------------------------------------------------
// 会话覆盖
// ---------------------------------------------------------------------------

/** fork 时代会话 JSONL 导入每会话只尝试一次（导入后 app 配置有条目，天然不再触发）。 */
const sessionJsonlImportAttempted = new Set<string>();

async function readLastLegacySessionTierEntry(
  sessionPath: string,
): Promise<LegacySessionTierEntry | null> {
  if (!sessionPath || !existsSync(sessionPath)) return null;
  const rl = readline.createInterface({
    input: createReadStream(sessionPath, { encoding: "utf-8" }),
    crlfDelay: Infinity,
  });
  let last: LegacySessionTierEntry | null = null;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.type !== "session_tier_config") continue;
        last = {
          tierModels: (parsed.tierModels ?? {}) as Record<string, string>,
          currentTier: (parsed.currentTier as string | null) ?? null,
          currentModel: (parsed.currentModel as { provider: string; id: string } | null) ?? null,
        };
      } catch {
        continue;
      }
    }
  } catch (err: unknown) {
    log.debug("failed to read legacy session tier entries", {
      sessionPath,
      err: err instanceof Error ? err.message : String(err),
    });
  } finally {
    rl.close();
  }
  return last;
}

/**
 * 会话覆盖条目。app 里没有该会话的覆盖时，回退读会话 JSONL 里最后一条
 * session_tier_config（fork 时代遗留），读到有效值就一次性导入 app 配置；
 * 读不到按没有处理。
 */
export async function getOrImportSessionTierConfig(
  sessionId: string,
  sessionPath?: string,
): Promise<SessionTierConfigEntry | null> {
  const existing = await getSessionTierConfig(sessionId);
  if (existing) return existing;
  if (!sessionPath || sessionJsonlImportAttempted.has(sessionId)) return null;
  sessionJsonlImportAttempted.add(sessionId);
  const legacy = await readLastLegacySessionTierEntry(sessionPath);
  if (!legacy) return null;
  const worthImporting =
    Object.keys(normalizeMapping(legacy.tierModels)).length > 0 || Boolean(legacy.currentTier);
  if (!worthImporting) return null;
  const imported: SessionTierConfigEntry = {
    models: normalizeMapping(legacy.tierModels),
    ...(legacy.currentTier && isTierKey(legacy.currentTier)
      ? { selectedTier: legacy.currentTier }
      : {}),
  };
  const written = await updateSessionTierConfig(sessionId, (current) => current ?? imported);
  log.info("imported fork-era session tier config into app config", { sessionId });
  return written ?? imported;
}

/**
 * 会话生效映射：会话覆盖（models 非空）→ 全局默认 → 空。
 */
export async function getEffectiveTierModels(
  sessionId: string,
  sessionPath?: string,
): Promise<TierModelMapping> {
  const entry = await getOrImportSessionTierConfig(sessionId, sessionPath);
  if (entry && Object.keys(entry.models).length > 0) return { ...entry.models };
  return getGlobalTierModelDefaults();
}

/**
 * 会话级保存（agent.setTierModels / session.saveTierConfig 的 models 部分）。
 *
 * - 全局默认为空且保存了非空映射 → 播种一次全局默认（契约 Global Defaults）；
 *   全局默认已存在时绝不覆盖。
 * - 已有覆盖条目 → 更新 models；
 * - 没有条目且与生效映射不同（用户真的改了）→ 新建条目；
 * - 没有条目且与生效映射相同（例如前端把生效映射回灌的水化调用）→ 不创建条目，
 *   覆盖数量以用户真正改过档位的会话为限。
 */
export async function saveSessionTierModels(
  sessionId: string,
  models: Record<string, string>,
  options?: { sessionPath?: string },
): Promise<void> {
  const normalized = normalizeMapping(models);

  const globalModels = await getGlobalTierModelDefaults();
  const seededGlobal = Object.keys(globalModels).length === 0 && Object.keys(normalized).length > 0;
  if (seededGlobal) {
    await setGlobalTierModelDefaults(normalized);
  }

  const entry = await getOrImportSessionTierConfig(sessionId, options?.sessionPath);
  if (entry) {
    await updateSessionTierConfig(sessionId, (current) => ({
      models: normalized,
      selectedTier: current?.selectedTier,
    }));
    return;
  }

  // 播种时的首次保存也是一次真实的用户保存：会话保留自己的覆盖条目，
  // 之后全局默认被编辑时这个会话不会跟着变（fork 时代会话映射不随全局漂移）。
  if (seededGlobal) {
    await updateSessionTierConfig(sessionId, () => ({ models: normalized }));
    return;
  }

  // 没有条目且与生效映射相同（例如前端把生效映射回灌的水化调用）→ 不创建条目，
  // 覆盖数量以用户真正改过档位的会话为限。
  const effective =
    Object.keys(globalModels).length > 0 ? globalModels : await getGlobalTierModelDefaults();
  if (mappingsEqual(normalized, effective)) return;
  await updateSessionTierConfig(sessionId, () => ({ models: normalized }));
}

/** 记录会话选中的档位（switchTier 成功后调用；models 为空表示映射跟随全局默认）。 */
export async function recordSessionTierSelection(sessionId: string, tier: TierKey): Promise<void> {
  await updateSessionTierConfig(sessionId, (current) => ({
    models: current?.models ?? {},
    selectedTier: tier,
  }));
}

/**
 * 会话恢复（session.loadTierConfig）。app 条目优先；fork 遗留条目在
 * getOrImportSessionTierConfig 里完成一次性导入。
 */
export async function loadSessionTierConfigSnapshot(
  sessionId: string,
  sessionPath: string,
): Promise<SessionTierConfigSnapshot | null> {
  const entry = await getOrImportSessionTierConfig(sessionId, sessionPath);
  if (!entry) return null;
  return {
    tierModels: { ...entry.models },
    currentTier: entry.selectedTier ?? null,
    currentModel: null,
  };
}

/** 测试专用：清空进程内导入标记（导入本身以 app 配置键/条目为准，可安全重放）。 */
export function resetTierModelStoreCachesForTest(): void {
  globalImportAttempted = false;
  sessionJsonlImportAttempted.clear();
}
