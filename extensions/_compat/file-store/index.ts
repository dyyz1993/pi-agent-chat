/**
 * fork 核心文件存储（file-store）在 app 兼容层里的落点。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   src/core/file-store/index.ts 的导出面 + 本目录新增的 registry.ts
 *     （fork 核心驱动点的兼容替身，见 registry.ts 头注释的对照表）。
 * 导出面与 fork file-store/index.ts 保持一致，fork 扩展里的
 * `import { FileSnapshotManager } from ".../file-store/..."` 只需改路径。
 */

export type {
  BatchDiffResult,
  FileDiffInfo,
  FileHistoryEntry,
  LiveChange,
  ModifiedFileInfo,
  RestoreResult,
  StepSnapshotData,
} from "./file-snapshot-manager";
export { FileSnapshotManager } from "./file-snapshot-manager";
export type {
  FileSystemCapability,
  FileSystemDirent,
  FileSystemReadBatchOptions,
  FileSystemReadBatchResult,
  FileSystemStat,
  FileSystemWalkEntry,
  FileSystemWalkOptions,
  FileSystemWalkResult,
} from "./filesystem-capability";
export { createLocalFileSystemCapability } from "./filesystem-capability";
export type {
  CompressionOptions,
  GCResult,
  ObjectMetadata,
  StepDiff,
  SweepOptions,
  TreeEntry,
  TreeSnapshot,
} from "./internal-git";
export { computeProjectHash, InternalGit } from "./internal-git";
// app 侧新增（fork 没有）：保留策略 / 体积控制，见 retention.ts 头注释
export {
  applyStoreRemovals,
  collectSnapshotsByProject,
  DEFAULT_RETENTION_POLICY,
  listStores,
  parseSizeLimit,
  planStoreSweep,
  projectHashFor,
  pruneProjectStore,
  resolveRetentionPolicy,
  runFileStoreMaintenance,
  SCAN_CACHE_FILE,
  selectLiveTrees,
  sessionScanCacheFromJson,
  sessionScanCacheToJson,
  sweepOrphanStores,
  UNKNOWN_PROJECT,
} from "./retention";
export type {
  MaintenanceReport,
  ProjectPruneReport,
  RetentionPolicy,
  SessionScanCache,
  SessionSnapshots,
  SnapshotRef,
  StoreEntry,
  StoreSweepReport,
} from "./retention";
export {
  appendEntryReturningId,
  getSessionFileSnapshotManager,
  installFileSnapshotDrivers,
  resetFileSnapshotRegistryForTests,
  setSessionFileSnapshotManagerForTests,
} from "./registry";
