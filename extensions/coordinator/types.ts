import type { ChannelContract } from "../_compat/index.ts";

export const COORDINATOR_CHANNEL_NAME = "coordinator";

export type SessionStatus = "idle" | "streaming" | "stopped" | "completed" | "not_found";
export type DelegateReplyMode = "auto" | "interrupt" | "followUp";
export type DelegateStatusWaitingType =
  | "streaming"
  | "compacting"
  | "completed"
  | "idle"
  | "stopped"
  | "not_found";

export interface DelegateStatusDetail {
  phase: string;
  waitingType: DelegateStatusWaitingType;
  waitingSince?: number;
  lastMessages?: string[];
}

export interface DelegatedTask {
  sessionId: string;
  title: string;
  task: string;
  projectPath: string;
  dispatchedAt: number;
  status: SessionStatus;
  replyMode?: DelegateReplyMode;
  timeoutMs?: number;
  timeoutAt?: number;
  completedAt?: number;
  result?: string;
  isCompacting?: boolean;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export interface DelegateCreateResult {
  sessionId: string;
  status: "started" | "already_running" | "error";
  error?: string;
}

export interface DelegateSendResult {
  delivered: boolean;
  targetStatus: "active" | "started" | "not_found";
}

export interface DelegateListResult {
  tasks: DelegatedTask[];
}

export interface DelegateStatusExt {
  task: DelegatedTask | null;
  status?: SessionStatus | "not_found";
  detail?: DelegateStatusDetail;
  isCompacting?: boolean;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export interface CoordinatorChannelContract extends ChannelContract {
  methods: {
    session_delegate: {
      params: {
        task: string;
        title?: string;
        agent?: string;
        agentName?: string;
        model?: string;
        projectPath?: string;
        replyMode?: DelegateReplyMode;
        timeoutMs?: number;
      };
      return: DelegateCreateResult;
    };
    session_delegate_send: {
      params: {
        targetSessionId: string;
        message: string;
        mode?: "followUp" | "steer";
      };
      return: DelegateSendResult;
    };
    session_delegate_status: {
      params: { sessionId: string };
      return: DelegateStatusExt;
    };
    session_delegate_list: {
      params: Record<string, never>;
      return: DelegateListResult;
    };
    session_delegate_stop: {
      params: { sessionId: string };
      return: { ok: boolean };
    };
    session_delegate_remove: {
      params: { sessionId: string };
      return: { ok: boolean };
    };
    session_delegate_clear_stopped: {
      params: Record<string, never>;
      return: { removed: number };
    };
    session_delegate_fork: {
      params: {
        sessionId: string;
        task: string;
        title?: string;
        agent?: string;
        agentName?: string;
        model?: string;
        projectPath?: string;
      };
      return: DelegateCreateResult;
    };
    session_delegate_sync: {
      params: {
        task: string;
        title?: string;
        agent?: string;
        agentName?: string;
        model?: string;
        timeoutMs?: number;
        projectPath?: string;
        /** Current recursion depth. Starts at 1 for the first subagent call. */
        depth?: number;
        /** Variables passed down to the subagent, accessible via $variable in task templates. */
        variables?: Record<string, string>;
        /** Tool call ID from the parent session, used to route progress events back. */
        toolCallId?: string;
      };
      return: {
        sessionId: string;
        status: "completed" | "timeout" | "error" | "aborted";
        exitCode: number;
        finalText: string;
        error?: string;
      };
    };
  };
  events: {
    message_received: { fromSessionId: string; message: string };
    task_started: { sessionId: string; title: string; task: string };
    task_stopped: { sessionId: string };
    task_completed: { sessionId: string; result?: string };
    task_error: { sessionId: string; error: string };
    delegate_progress: {
      sessionId: string;
      toolCallId: string;
      eventType: string;
      data?: unknown;
    };
  };
}
