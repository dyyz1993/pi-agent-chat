/**
 * fork 的 file-review channel 契约 —— 原样搬运（import 改路径）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   extensions/file-review/contract.ts
 * LiveChange 来自 app 兼容层 _compat/file-store（fork 核心逐字节搬运，形状一致）；
 * ChannelContract 来自上游包（fork channel-factory 同形，见 _compat/channel.ts）。
 * app 侧权威方法清单见 src/shared/constants/channel-methods.ts 的 FILE_REVIEW_METHODS。
 */

import type { ChannelContract } from "../_compat/index.ts";
import type { LiveChange } from "../_compat/index.ts";

export const FILE_REVIEW_CHANNEL_NAME = "file-review";

export interface TurnChangeRecord {
  turnIndex: number;
  timestamp: number;
  changes: LiveChange[];
}

export interface TurnSummaryItem {
  turnIndex: number;
  timestamp: number;
  added: number;
  modified: number;
  deleted: number;
  files: string[];
}

export interface FileHistoryEntry {
  turnIndex: number;
  status: string;
  diff: LiveChange["diff"];
}

export interface LiveChangesResult {
  turnIndex: number;
  changes: LiveChange[];
}

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface FileApproval {
  turnIndex: number;
  path: string;
  status: ApprovalStatus;
  timestamp: number;
  /** Explicit step-snapshot entry approved for this file. */
  snapshotEntryId?: string;
  /** Snapshot tree hash for diagnostics; snapshotEntryId remains authoritative. */
  snapshotTreeHash?: string;
}

export interface PendingChange {
  turnIndex: number;
  path: string;
  fileStatus: LiveChange["status"];
  status: ApprovalStatus;
  timestamp: number;
  /** For added: null. For modified: original content. For deleted: original content. */
  oldContent: string | null;
  /** For added: current content. For modified: current content. For deleted: null. */
  newContent: string | null;
  /** Unified diff text for frontend rendering. Empty string if no diff. */
  unifiedDiff: string;
  /** Number of added lines in the diff. */
  addedLines: number;
  /** Number of deleted lines in the diff. */
  deletedLines: number;
}

export interface FileReviewChannelContract extends ChannelContract {
  methods: {
    "review.live": {
      params: Record<string, never>;
      return: LiveChangesResult;
    };
    "review.history": {
      params: { fromTurn?: number; pathFilter?: string };
      return: TurnChangeRecord[];
    };
    "review.summary": {
      params: Record<string, never>;
      return: TurnSummaryItem[];
    };
    "review.fileHistory": {
      params: { path: string };
      return: FileHistoryEntry[];
    };
    "review.clear": {
      params: Record<string, never>;
      return: { ok: boolean };
    };
    "review.pending": {
      params: Record<string, never>;
      return: PendingChange[];
    };
    "review.approve": {
      params: { path: string };
      return: { ok: boolean; snapshotEntryId?: string; error?: string };
    };
    "review.reject": {
      params: { path: string };
      return: { ok: boolean; rolledBack?: boolean; error?: string };
    };
    "review.approveAll": {
      params: Record<string, never>;
      return: { count: number };
    };
    "review.rejectAll": {
      params: Record<string, never>;
      return: { count: number; rolledBack: number };
    };
    "review.approvals": {
      params: { status?: ApprovalStatus };
      return: FileApproval[];
    };
  };
}
