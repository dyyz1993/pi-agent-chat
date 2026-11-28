/**
 * fork 的 file-snapshot channel 契约 —— 原样搬运（import 改路径）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   extensions/file-snapshot/contract.ts
 * GCResult / ModifiedFileInfo 来自 app 兼容层 _compat/file-store（fork 核心逐字节
 * 搬运，类型形状一致）；ChannelContract 来自上游包（与 fork 的 channel-factory 同形，
 * 已由 _compat/channel.ts 验证）。app 侧权威方法清单见
 * src/shared/constants/channel-methods.ts 的 FILE_SNAPSHOT_METHODS。
 */

import type { ChannelContract } from "../_compat/index.ts";
import type { GCResult, ModifiedFileInfo } from "../_compat/index.ts";

export const FILE_SNAPSHOT_CHANNEL_NAME = "file-snapshot";

export interface SnapshotInfo {
  id: string;
  stepIndex: number;
  treeHash: string;
  diff: { added: string[]; modified: string[]; deleted: string[] };
  files: Record<string, "added" | "modified" | "deleted">;
  rolledBack: boolean;
}

export interface RollbackResult {
  ok: boolean;
  restoredFiles: string[];
  error?: string;
}

export interface RestoreByHashResult {
  restored: string[];
}

export interface StoreStats {
  totalObjects: number;
  totalBytes: number;
  treeObjects: number;
  fileObjects: number;
}

export interface FileSnapshotChannelContract extends ChannelContract {
  methods: {
    "snapshot.list": {
      params: Record<string, never>;
      return: ModifiedFileInfo[];
    };
    "snapshot.rollback": {
      params: { sessionId: string; snapshotId: string; files?: string[] };
      return: RollbackResult;
    };
    "snapshot.unrevert": {
      params: { sessionId: string; snapshotId: string };
      return: RollbackResult;
    };
    "snapshot.get": {
      params: { sessionId: string; snapshotId: string };
      return: SnapshotInfo | null;
    };
    "snapshot.restoreByHash": {
      params: { snapshotTreeHash: string; files?: string[] };
      return: RestoreByHashResult;
    };
    "snapshot.gc": {
      params: Record<string, never>;
      return: GCResult;
    };
    "snapshot.prune": {
      params: { maxAgeMs?: number };
      return: GCResult;
    };
    "snapshot.stats": {
      params: Record<string, never>;
      return: StoreStats;
    };
    "snapshot.enforceLimit": {
      params: { maxBytes?: number };
      return: GCResult;
    };
  };
}
