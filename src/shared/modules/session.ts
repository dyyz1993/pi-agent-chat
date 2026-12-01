export interface SessionMethods {
  "session.getMetadata": {
    params: {};
    result: {
      sessionId: string;
      sessionPath: string;
      projectPath: string;
      cwd: string;
      delegateParentSessionId?: string;
      createdAt?: string;
    };
  };
  "session.getEntries": {
    params: { sessionPath: string; limit?: number; cursor?: string };
    result: { entries: SessionEntry[]; nextCursor: string | null; hasMore: boolean };
  };
  "session.create": {
    /** projectPath 可省：落到默认空间（~/pi-space/<日期>，可在设置里改目录） */
    params: { projectPath?: string };
    result: { sessionId: string; sessionPath: string; projectPath: string };
  };
  "session.rename": {
    params: { sessionId: string; sessionPath: string; newName: string };
    result: { ok: boolean };
  };
  "session.delete": {
    params: { sessionId: string; sessionPath: string };
    result: { ok: boolean };
  };
  "session.pin": {
    params: { sessionId: string };
    result: { pinnedSessionIds: string[] };
  };
  "session.unpin": {
    params: { sessionId: string };
    result: { pinnedSessionIds: string[] };
  };
  "session.listPinned": {
    params: {};
    result: { pinnedSessionIds: string[] };
  };
  "session.updateCwd": {
    params: { sessionPath: string; newCwd: string };
    result: { ok: boolean };
  };
  "session.saveTierConfig": {
    params: {
      /** 会话档位覆盖按 sessionId 存 app 配置（见 src/shared/agent/tier-model-store.ts） */
      sessionId: string;
      sessionPath: string;
      tierModels: Record<string, string>;
      currentTier: string | null;
      currentModel: { provider: string; id: string } | null;
    };
    result: { ok: boolean };
  };
  "session.loadTierConfig": {
    params: { sessionId: string; sessionPath: string };
    result: {
      config: {
        tierModels: Record<string, string>;
        currentTier: string | null;
        currentModel: { provider: string; id: string } | null;
      } | null;
    };
  };
}

export interface SessionEntry {
  id: string;
  type:
    | "message"
    | "model_change"
    | "thinking_level_change"
    | "system_event"
    | "session_info"
    | "compaction"
    | "custom"
    | "label"
    | "deletion"
    | "branch_summary"
    | "custom_message"
    | "segment_summary"
    | "session";
  parentId: string | null;
  timestamp: number;
  data: Record<string, unknown>;
}
