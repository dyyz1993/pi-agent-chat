/**
 * fork 的 file-snapshot 扩展 —— 迁移到上游原装 pi（@earendil-works/pi-coding-agent 1.6.1）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   extensions/file-snapshot/index.ts
 * 迁移改动（逻辑未动，机械替换清单见本目录 MIGRATION.md）：
 *   - pi.registerChannel / createTypedChannel → 兼容层桥（_compat，fd3）；
 *   - ctx.fileSnapshotManager → api.fileSnapshotManager（按会话缓存的注册表，
 *     fork 核心驱动点对照见 _compat/file-store/registry.ts 头注释）；
 *   - ctx.fs → api.fs（本地实现）；
 *   - pi.on → api.on（fork 事件名映射；session_tree 上游原生有，无 skipFiles/preview
 *     字段，经结构交叉读取，读到的恒为 undefined）；
 *   - 每轮快照提交由 _compat/file-store 的 turn_end 驱动承担（fork 是核心
 *     agent-session.ts:1232 做的），工厂末尾 installFileSnapshotDrivers。
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendEntryReturningId,
  createCompatApi,
  createTypedChannel,
  consumeSkipNextFileRestore,
  getSessionFileSnapshotManager,
  type GCResult,
  type ModifiedFileInfo,
} from "../_compat/index.ts";

/** 上游 SessionTreeEvent 没有 fork 的 skipFiles/preview 字段（读到的恒为 undefined）。 */
type TreeEventWithForkFlags = SessionTreeEvent & { skipFiles?: boolean; preview?: boolean };

interface GitApi {
  gc: (hashes: Set<string>) => Promise<GCResult>;
  pruneOldObjects: (age: number, hashes: Set<string>) => Promise<GCResult>;
  getStats: () => {
    totalObjects: number;
    totalBytes: number;
    treeObjects: number;
    fileObjects: number;
  };
  enforceLimit: (limit: number, hashes: Set<string>) => Promise<GCResult>;
  readTree: (hash: string) => Map<string, string>;
  listTreeFiles: (hash: string) => Map<string, string> | null;
}

interface FileSnapshotManagerInternal {
  git: GitApi;
  sessionStartTreeHash: string | null;
  lastCommittedTreeHash: string | null;
}

function getGitApi(mgr: { git: GitApi }): GitApi {
  return mgr.git;
}

function getInternal(mgr: unknown): FileSnapshotManagerInternal {
  return mgr as FileSnapshotManagerInternal;
}

/**
 * Scan all JSONL files in a session directory for step-snapshot hashes.
 * Returns a Set of snapshotTreeHash and baselineTreeHash values found.
 * Exported for testing.
 */
export function collectSnapshotHashesFromDir(sessionDir: string, into?: Set<string>): Set<string> {
  const hashes = into ?? new Set<string>();
  try {
    const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
    for (const file of files) {
      const filePath = join(sessionDir, file);
      try {
        const content = readFileSync(filePath, "utf-8");
        for (const line of content.split("\n")) {
          if (!line.includes("step-snapshot")) continue;
          try {
            const entry = JSON.parse(line) as {
              customType?: string;
              data?: { snapshotTreeHash?: string; baselineTreeHash?: string };
            };
            if (entry.customType === "step-snapshot" && entry.data) {
              if (entry.data.snapshotTreeHash) {
                hashes.add(entry.data.snapshotTreeHash);
              }
              if (entry.data.baselineTreeHash) {
                hashes.add(entry.data.baselineTreeHash);
              }
            }
          } catch {
            // Skip malformed JSON lines
          }
        }
      } catch {
        // Skip unreadable files
      }
    }
  } catch {
    // Session directory may not exist
  }
  return hashes;
}

const DEFAULT_GC_CONFIG = {
  // Auto GC on session shutdown
  autoGCOnShutdown: true,
  // Enforce disk limit (default 100MB)
  maxStoreSizeBytes: 100 * 1024 * 1024,
  // Prune objects older than 30 days
  pruneAgeMs: 30 * 24 * 60 * 60 * 1000,
};

export default function fileSnapshot(pi: ExtensionAPI) {
  const api = createCompatApi(pi, undefined, "file-snapshot");
  let ctx: ExtensionContext | null = null;

  // Create typed channel via the app fd3 bridge (fork: pi.registerChannel, RPC 模式限定；
  // 桥在无宿主时降级为不可用，不再需要 try/catch，保留形状以防意外抛错)
  let channel: ReturnType<typeof createTypedChannel>["server"] | null = null;
  try {
    const raw = api.registerChannel("file-snapshot");
    channel = createTypedChannel(raw).server;
  } catch {
    // bridge unavailable
  }

  channel?.handle("snapshot.list", () => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr || !ctx) return [] as ModifiedFileInfo[];
    return mgr.getModifiedFiles({});
  });

  channel?.handle("snapshot.rollback", async (params: unknown) => {
    if (!ctx) return { ok: false, error: "Extension context not available" };
    const mgr = api.fileSnapshotManager;
    if (!mgr) return { ok: false, error: "fileSnapshotManager not available" };
    const { snapshotId, files } = params as { snapshotId: string; files?: string[] };
    const entries: SessionEntry[] = ctx.sessionManager.getEntries();
    const result = await mgr.restoreFiles(ctx.cwd, {
      targetEntryId: snapshotId,
      files,
      entries,
      appendEntry: (type: string, data: unknown) => {
        pi.appendEntry(type, data);
      },
    });
    return {
      ok: true,
      restoredFiles: [...result.restored, ...result.deleted],
      skippedFiles: result.skipped,
    };
  });

  channel?.handle("snapshot.unrevert", async (params: unknown) => {
    if (!ctx) return { ok: false, error: "Extension context not available" };
    const mgr = api.fileSnapshotManager;
    if (!mgr) return { ok: false, error: "fileSnapshotManager not available" };
    const { snapshotId } = params as { snapshotId: string };
    const entries: SessionEntry[] = ctx.sessionManager.getEntries();
    for (const entry of entries) {
      if (entry.type !== "custom") continue;
      const custom = entry as {
        customType: string;
        data: { rolledBackToLeaf: string; preRollbackTreeHash: string | null };
      };
      if (custom.customType === "unrevert-point" && custom.data.rolledBackToLeaf === snapshotId) {
        const restoreResult = await mgr.restoreFiles(ctx.cwd, {
          snapshotHash: custom.data.preRollbackTreeHash ?? undefined,
          entries,
          appendEntry: (type: string, data: unknown) => {
            pi.appendEntry(type, data);
          },
        });
        return {
          ok: true,
          restoredFiles: [...restoreResult.restored, ...restoreResult.deleted],
        };
      }
    }
    return { ok: false, error: "Unrevert point not found" };
  });

  channel?.handle("snapshot.get", (params: unknown) => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr || !ctx) return null;
    const { snapshotId } = params as { snapshotId: string };
    const data = mgr.getSnapshotAtEntry(snapshotId);
    if (!data) return null;
    const diff = data.diff ?? { added: [], modified: [], deleted: [] };
    return {
      id: snapshotId,
      stepIndex: data.turnIndex,
      treeHash: data.snapshotTreeHash,
      diff,
      files: Object.fromEntries([
        ...diff.added.map((f) => [f, "added"]),
        ...diff.modified.map((f) => [f, "modified"]),
        ...diff.deleted.map((f) => [f, "deleted"]),
      ]),
      rolledBack: false,
    };
  });

  channel?.handle("snapshot.restoreByHash", async (params: unknown) => {
    if (!ctx) return { restored: [] };
    const mgr = api.fileSnapshotManager;
    if (!mgr) return { restored: [] };
    const { snapshotTreeHash, files } = params as { snapshotTreeHash: string; files?: string[] };
    const entries: SessionEntry[] = ctx.sessionManager.getEntries();
    const result = await mgr.restoreFiles(ctx.cwd, {
      snapshotHash: snapshotTreeHash,
      files,
      entries,
      appendEntry: (type: string, data: unknown) => {
        pi.appendEntry(type, data);
      },
    });
    return {
      restored: [...result.restored, ...result.deleted],
    };
  });

  channel?.handle("snapshot.gc", () => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr) return { deletedObjects: 0, freedBytes: 0 };
    const activeHashes = mgr.getActiveTreeHashes();
    return getGitApi(getInternal(mgr)).gc(activeHashes);
  });

  channel?.handle("snapshot.prune", (params: unknown) => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr) return { deletedObjects: 0, freedBytes: 0 };
    const { maxAgeMs } = params as { maxAgeMs?: number };
    const activeHashes = mgr.getActiveTreeHashes();
    const age = maxAgeMs ?? DEFAULT_GC_CONFIG.pruneAgeMs;
    return getGitApi(getInternal(mgr)).pruneOldObjects(age, activeHashes);
  });

  channel?.handle("snapshot.stats", () => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr) return { totalObjects: 0, totalBytes: 0, treeObjects: 0, fileObjects: 0 };
    return getGitApi(getInternal(mgr)).getStats();
  });

  channel?.handle("snapshot.enforceLimit", (params: unknown) => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr) return { deletedObjects: 0, freedBytes: 0 };
    const { maxBytes } = params as { maxBytes?: number };
    const activeHashes = mgr.getActiveTreeHashes();
    const limit = maxBytes ?? DEFAULT_GC_CONFIG.maxStoreSizeBytes;
    return getGitApi(getInternal(mgr)).enforceLimit(limit, activeHashes);
  });

  api.on("session_start", async (_event: unknown, context: ExtensionContext) => {
    ctx = context;
    const mgr = api.fileSnapshotManager;
    if (!mgr) return;
    await mgr.initializeAsync(ctx.cwd);
  });

  api.on("session_tree", async (event: unknown, _ctx: ExtensionContext) => {
    const e = event as TreeEventWithForkFlags;
    // fork 的 skipFiles 语义：事件自带 skipFiles 时跳过；上游 1.6.1 的
    // SessionTreeEvent 没有该字段，`__host` 扩展在调用 navigateTree(skipFiles)
    // 前会 arm 全进程标志（_compat/host-navigation），这里追加消费（读后即清）。
    if (e.skipFiles || consumeSkipNextFileRestore()) return;
    const mgr = api.fileSnapshotManager;
    if (!mgr) return;

    const targetEntryId = e.newLeafId ?? undefined;

    const entries: SessionEntry[] = _ctx.sessionManager.getEntries();
    const result = await mgr.restoreFiles(_ctx.cwd, {
      targetEntryId,
      preview: e.preview,
      currentLeafId: e.oldLeafId,
      entries,
      appendEntry: (type: string, data: unknown) => {
        pi.appendEntry(type, data);
      },
    });

    // If restoreFiles returned empty but target is null (rollback to root with empty start),
    // we need to handle this case by reading current files and deleting them.
    if (
      !e.preview &&
      targetEntryId === undefined &&
      result.deleted.length === 0 &&
      result.restored.length === 0
    ) {
      // Check if sessionStartTreeHash is null (empty dir at start)
      const internal = getInternal(mgr);
      const sessionStartHash = internal.sessionStartTreeHash;
      const lastCommittedHash = internal.lastCommittedTreeHash;
      const compareTo = lastCommittedHash ?? sessionStartHash;

      if (sessionStartHash === null && compareTo !== null) {
        const { join: joinPath } = await import("node:path");
        const git = getGitApi(internal);
        if (git && typeof git.listTreeFiles === "function") {
          const currentFiles = git.listTreeFiles(compareTo);
          if (currentFiles) {
            for (const filePath of currentFiles.keys()) {
              try {
                await api.fs.delete(joinPath(_ctx.cwd, filePath));
              } catch {
                // File may already be deleted
              }
            }
          }
        }
      }
    }

    // Return preview result so previewRollback() can read it
    return { restored: result.restored, deleted: result.deleted, skipped: result.skipped };
  });

  // Auto GC on session shutdown
  api.on("session_shutdown", async (_event: unknown, _ctx: ExtensionContext) => {
    if (!DEFAULT_GC_CONFIG.autoGCOnShutdown) return;

    const mgr = api.fileSnapshotManager;
    if (!mgr) return;

    try {
      const activeHashes =
        typeof mgr.getActiveTreeHashes === "function"
          ? mgr.getActiveTreeHashes()
          : new Set<string>();

      // Scan all JSONL files in the project session directory to collect
      // snapshot hashes from other sessions (delegates, etc.) so GC
      // doesn't delete objects still in use by those sessions.
      const sessionDir = _ctx.sessionManager.getSessionDir();
      collectSnapshotHashesFromDir(sessionDir, activeHashes);

      const git = getGitApi(getInternal(mgr));

      // Run GC to clean up unreferenced objects
      const gcResult = await git.gc(activeHashes);
      if (gcResult.deletedObjects > 0) {
        console.log(
          `[file-snapshot] GC: deleted ${gcResult.deletedObjects} objects, freed ${gcResult.freedBytes} bytes`,
        );
      }

      // Enforce disk limit
      const limitResult = await git.enforceLimit(DEFAULT_GC_CONFIG.maxStoreSizeBytes, activeHashes);
      if (limitResult.deletedObjects > 0) {
        console.log(
          `[file-snapshot] Limit: deleted ${limitResult.deletedObjects} objects, freed ${limitResult.freedBytes} bytes`,
        );
      }
    } catch (error) {
      console.error("[file-snapshot] GC failed:", error);
    }
  });

  // 每轮快照提交（fork 是核心 agent-session.ts:1232 的 turn_end 钩子做的）。
  //
  // 为什么不用 _compat 的 installFileSnapshotDrivers：它的安装守卫是**进程级
  // once**（globalThis），而上游 reload / switch_session 会作废旧 runner 并
  // 重新执行扩展工厂——新 runner 里守卫仍为 true，turn_end 提交就此断掉
  // （2026-11-28 host-live 集成测试实测：reload 后 get_modified_files 恒空）。
  // 本扩展是唯一的安装方，按"工厂运行一次 = 每个 runner 世代一次"安装，
  // reload 后由新工厂自然补装，跨世代恰好一份处理器。
  // 订阅顺序保持原语义：session_start 先建 manager（捕获 session-start 基线，
  // 必须先于首轮 turn_end，否则基线会把首轮变更扫进去）；turn_end 的提交发生在
  // 本扩展/其他扩展的 turn_end 处理之后（factory 末尾注册）。
  api.on("session_start", (_event: unknown, context: ExtensionContext) => {
    getSessionFileSnapshotManager(context);
  });
  api.on("turn_end", (event: unknown, context: ExtensionContext): unknown => {
    const turnIndex =
      typeof (event as { turnIndex?: number }).turnIndex === "number"
        ? (event as { turnIndex: number }).turnIndex
        : 0;
    const signal = context.signal;
    const manager = getSessionFileSnapshotManager(context);
    // fork 语义：abort 导致的失败静默（fork agent-session.ts:1240-1242）
    return manager
      .onTurnEndAsync(
        context.cwd,
        turnIndex,
        (type: string, data: unknown) => appendEntryReturningId(pi, context, type, data) ?? "",
        signal,
      )
      .catch((err: unknown) => {
        if (signal?.aborted) return undefined;
        throw err;
      });
  });
}
