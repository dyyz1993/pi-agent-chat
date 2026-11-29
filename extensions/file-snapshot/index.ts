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
import { getAgentDir } from "../_compat/storage.ts";
import {
  projectHashFor,
  resolveRetentionPolicy,
  runFileStoreMaintenance,
  type MaintenanceReport,
  type RetentionPolicy,
} from "../_compat/file-store/retention.ts";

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
 *
 * 2026-11-28 起不再用于 GC：按"某个会话目录里出现过的全部哈希"当活跃集合，一是保不住
 * 同项目其它 worktree 桶里的会话（同一个项目 store、不同的 sessions 桶），二是永远
 * 清不掉旧快照。体积控制见下方 runMaintenance（_compat/file-store/retention.ts）。
 * 保留导出给测试和需要枚举单个目录的场景。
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

const DAY_MS = 24 * 60 * 60 * 1000;

/** 通道回复：fork 的 GCResult 形状（deletedObjects / freedBytes / deletedHashes）+ 几个附加字段 */
type MaintenanceReply = GCResult & {
  /** 整个删掉的项目 store 个数（空壳 / 久未使用 / 总量上限） */
  storesRemoved: number;
  throttled: boolean;
  durationMs: number;
};

function toMaintenanceReply(report: MaintenanceReport): MaintenanceReply {
  return {
    deletedObjects: report.projects.reduce((sum, project) => sum + project.objectsDeleted, 0),
    freedBytes: report.projects.reduce((sum, project) => sum + project.bytesFreed, 0),
    deletedHashes: report.projects.flatMap((project) => project.deletedHashes),
    storesRemoved: report.stores.removed.length,
    throttled: report.throttled,
    durationMs: report.durationMs,
  };
}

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

  /**
   * 体积控制统一走保留策略（_compat/file-store/retention.ts）：扫全部会话文件算出
   * "哪些快照还活着"，清掉其余的，再处理久未使用的项目 store。只做当前会话所属项目的
   * 快照清理，且这个项目在目录层面受保护。手动调用不受自动维护的节流限制。
   */
  const runMaintenance = (
    context: ExtensionContext,
    overrides: Partial<RetentionPolicy> = {},
    options: { dryRun?: boolean; force?: boolean } = {},
  ): Promise<MaintenanceReport> => {
    const projectHash = projectHashFor(context.cwd);
    return runFileStoreMaintenance({
      agentDir: getAgentDir(),
      projectHashes: projectHash ? new Set([projectHash]) : undefined,
      protect: projectHash ? new Set([projectHash]) : undefined,
      policy: { ...resolveRetentionPolicy(pi.getSettings()), ...overrides },
      dryRun: options.dryRun,
      force: options.force ?? true,
      log: (message) => console.log(`[file-snapshot] ${message}`),
    });
  };
  const noContext = (): MaintenanceReply => ({
    deletedObjects: 0,
    freedBytes: 0,
    deletedHashes: [],
    storesRemoved: 0,
    throttled: false,
    durationMs: 0,
  });

  channel?.handle("snapshot.gc", async () => {
    if (!ctx) return noContext();
    return toMaintenanceReply(await runMaintenance(ctx));
  });

  channel?.handle("snapshot.prune", async (params: unknown) => {
    if (!ctx) return noContext();
    const { maxAgeMs } = params as { maxAgeMs?: number };
    // fork 语义：maxAgeMs 之内的快照不动
    const overrides: Partial<RetentionPolicy> =
      typeof maxAgeMs === "number" && maxAgeMs >= 0 ? { retentionDays: maxAgeMs / DAY_MS } : {};
    return toMaintenanceReply(await runMaintenance(ctx, overrides));
  });

  channel?.handle("snapshot.stats", () => {
    const mgr = ctx ? api.fileSnapshotManager : null;
    if (!mgr) return { totalObjects: 0, totalBytes: 0, treeObjects: 0, fileObjects: 0 };
    return getGitApi(getInternal(mgr)).getStats();
  });

  channel?.handle("snapshot.enforceLimit", async (params: unknown) => {
    if (!ctx) return noContext();
    const { maxBytes } = params as { maxBytes?: number };
    const overrides: Partial<RetentionPolicy> =
      typeof maxBytes === "number" && maxBytes >= 0 ? { maxBytesPerProject: maxBytes } : {};
    return toMaintenanceReply(await runMaintenance(ctx, overrides));
  });

  api.on("session_start", async (_event: unknown, context: ExtensionContext) => {
    ctx = context;
    const mgr = api.fileSnapshotManager;
    if (!mgr) return;
    // 不在这里等基线拍完：这个钩子挡在上游 switch_session 的应答前面，等它等于让每次
    // 进会话都先等整个工作区扫完（实测占热路径 0.9 s 里的几乎全部）。只发起，
    // 依赖基线的操作（每轮结束的快照、回滚、实时 diff）各自在 ensureInitializedAsync 里等。
    mgr.startInitializeAsync(context.cwd);
  });

  // 首个工具调用前等基线拍完：否则工具在后台扫描读到某个文件之前改了它，基线就会把
  // 首轮改动也扫进去。只有"进会话后立刻就有工具调用"时才会真的等（最多一次扫描）。
  api.on("tool_call", async () => {
    const mgr = api.fileSnapshotManager;
    if (mgr) await mgr.whenReady();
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

  // 自动维护：会话启动后在后台跑一次保留策略（默认 24 小时最多一次），不阻塞启动。
  //
  // fork 是在 session_shutdown 里做 gc + enforceLimit(100MB)：一是把"当前会话目录里出现
  // 过的全部哈希"当活跃集合，永远清不掉旧快照；二是关闭时进程可能等不到扫完会话文件。
  // 现在活跃集合按保留策略从全部会话文件里算（_compat/file-store/retention.ts）。
  api.on("session_start", (_event: unknown, context: ExtensionContext) => {
    setTimeout(() => {
      runMaintenance(context, {}, { force: false })
        .then((report) => {
          if (report.throttled) return;
          const reply = toMaintenanceReply(report);
          if (reply.deletedObjects > 0 || reply.storesRemoved > 0) {
            console.log(
              `[file-snapshot] 维护：清掉 ${reply.deletedObjects} 个对象（${reply.freedBytes} 字节内容），整个删除 ${reply.storesRemoved} 个项目 store`,
            );
          }
        })
        .catch((error: unknown) => {
          console.warn(
            `[file-snapshot] 维护失败（不影响会话）：${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }, 0).unref?.();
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
