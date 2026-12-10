import type { AgentEvent } from "./agent";

export type CoordinatorSessionStatus = "idle" | "streaming" | "stopped" | "completed";
export type DelegateReplyMode = "auto" | "interrupt" | "followUp";

export interface CoordinatorContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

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
  status: CoordinatorSessionStatus;
  replyMode?: DelegateReplyMode;
  completedAt?: number;
  result?: string;
}

export interface DelegateCreateResult {
  sessionId: string;
  status: "started" | "already_running";
}

export interface DelegateSendResult {
  delivered: boolean;
  targetStatus: "active" | "started" | "not_found";
  notFoundReason?: "not_a_delegate_child" | "session_file_missing";
}

export interface DelegateStatusExt {
  task: DelegatedTask | null;
  status?: CoordinatorSessionStatus | "not_found";
  detail?: DelegateStatusDetail;
  isCompacting?: boolean;
  contextUsage?: CoordinatorContextUsage;
}

export interface DelegateListResult {
  tasks: DelegatedTask[];
}

/**
 * coordinator 的 WS RPC（无头接入面 P1，2026-11-30）：等价于模型调 `session_delegate*` 工具，
 * 转到 CLI 进程里的 coordinator 扩展（channel `coordinator`，extensions/coordinator/handler.ts）。
 * 四个方法都以 `sessionId` = **发起委派的父会话**为准（与 agent.* 一致；多用户部署的归属检查
 * 也按 params.sessionId 做），委派出去的子会话叫 `targetSessionId`。未实现的五个只保留声明。
 */
export interface CoordinatorMethods {
  "coordinator.delegate": {
    params: {
      sessionId: string;
      task: string;
      title?: string;
      /** agent 优先于 agentName（后者是 UI/API 命名的兼容别名） */
      agent?: string;
      agentName?: string;
      /** provider/modelId */
      model?: string;
      replyMode?: DelegateReplyMode;
      /** 子会话的项目目录；缺省用父会话的 cwd */
      projectPath?: string;
      /** 异步委派的超时（毫秒）；缺省 10 分钟 */
      timeoutMs?: number;
    };
    result: DelegateCreateResult;
  };
  "coordinator.delegate_send": {
    params: {
      sessionId: string;
      targetSessionId: string;
      message: string;
      mode?: "followUp" | "steer" | "prompt" | "auto";
    };
    result: DelegateSendResult;
  };
  "coordinator.delegate_status": {
    params: { sessionId: string; targetSessionId: string };
    result: DelegateStatusExt;
  };
  "coordinator.delegate_list": {
    params: { sessionId: string };
    result: DelegateListResult;
  };
  "coordinator.delegate_stop": {
    params: { sessionId: string };
    result: { ok: boolean };
  };
  "coordinator.delegate_remove": {
    params: { sessionId: string };
    result: { ok: boolean; removed: boolean };
  };
  "coordinator.delegate_clear_stopped": {
    params: Record<string, never>;
    result: { cleared: string[]; removed: number };
  };
  "coordinator.delegate_fork": {
    params: {
      sessionId: string;
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
    };
    result: DelegateCreateResult;
  };
  "coordinator.delegate_sync": {
    params: {
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
      timeoutMs?: number;
    };
    result: {
      sessionId: string;
      status: "completed" | "timeout" | "error" | "aborted";
      exitCode: number;
      finalText: string;
      error?: string;
    };
  };
}

export type CoordinatorMethodCall =
  | {
      __call: "session_delegate";
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
      replyMode?: DelegateReplyMode;
      timeoutMs?: number;
      projectPath?: string;
      invokeId?: string;
    }
  | {
      __call: "session_delegate_send";
      targetSessionId: string;
      message: string;
      mode?: "followUp" | "steer" | "prompt" | "auto";
      invokeId?: string;
    }
  | { __call: "session_delegate_status"; sessionId: string; invokeId?: string }
  | { __call: "session_delegate_list"; invokeId?: string }
  | { __call: "session_delegate_stop"; sessionId: string; invokeId?: string }
  | {
      __call: "session_delegate_remove";
      sessionId: string;
      targetSessionId?: string;
      invokeId?: string;
    }
  | { __call: "session_delegate_clear_stopped"; sessionId?: string; invokeId?: string }
  | {
      __call: "session_delegate_fork";
      sessionId: string;
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
      projectPath?: string;
      worktree?: { branch: string; sourceBranch?: string };
      invokeId?: string;
    }
  | {
      __call: "session_delegate_sync";
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
      timeoutMs?: number;
      projectPath?: string;
      invokeId?: string;
    };

export type CoordinatorMethodResponse =
  | { method: "session_delegate"; result: DelegateCreateResult }
  | { method: "session_delegate_send"; result: DelegateSendResult }
  | { method: "session_delegate_status"; result: DelegateStatusExt }
  | { method: "session_delegate_list"; result: DelegateListResult }
  | { method: "session_delegate_stop"; result: { ok: boolean } }
  | { method: "session_delegate_remove"; result: { ok: boolean; removed: boolean } }
  | { method: "session_delegate_clear_stopped"; result: { cleared: string[]; removed: number } }
  | { method: "session_delegate_fork"; result: DelegateCreateResult }
  | {
      method: "session_delegate_sync";
      result: {
        sessionId: string;
        status: "completed" | "timeout" | "error" | "aborted";
        exitCode: number;
        finalText: string;
        error?: string;
      };
    };

export type CoordinatorEvent =
  | { type: "message_received"; fromSessionId: string; message: string }
  | { type: "task_started"; sessionId: string; title: string; task: string }
  | { type: "task_stopped"; sessionId: string }
  | { type: "task_completed"; sessionId: string; result?: string }
  | { type: "task_error"; sessionId: string; error: string };

export type CoordinatorChannelEvent = CoordinatorMethodCall | CoordinatorEvent;

/** Method signatures for the coordinator module - required by module-file-naming rule */
export interface CoordinatorMethods {
  session_delegate(params: {
    task: string;
    title?: string;
    agent?: string;
    agentName?: string;
    model?: string;
    replyMode?: DelegateReplyMode;
    timeoutMs?: number;
    projectPath?: string;
    invokeId?: string;
  }): Promise<DelegateCreateResult>;
  session_delegate_send(params: {
    targetSessionId: string;
    message: string;
    mode?: "followUp" | "steer" | "prompt" | "auto";
    invokeId?: string;
  }): Promise<DelegateSendResult>;
  session_delegate_status(params: {
    sessionId: string;
    invokeId?: string;
  }): Promise<DelegateStatusExt>;
  session_delegate_list(params: { invokeId?: string }): Promise<DelegateListResult>;
  session_delegate_stop(params: { sessionId: string; invokeId?: string }): Promise<{ ok: boolean }>;
  session_delegate_remove(params: {
    sessionId: string;
    invokeId?: string;
  }): Promise<{ ok: boolean; removed: boolean }>;
  session_delegate_clear_stopped(params: {
    invokeId?: string;
  }): Promise<{ cleared: string[]; removed: number }>;
  session_delegate_fork(params: {
    sessionId: string;
    task: string;
    title?: string;
    agent?: string;
    agentName?: string;
    model?: string;
    projectPath?: string;
    worktree?: { branch: string; sourceBranch?: string };
    invokeId?: string;
  }): Promise<DelegateCreateResult>;
}

export interface CoordinatorEvents {
  "coordinator.session_created": {
    parentSessionId: string;
    session: {
      sessionId: string;
      name: string;
      sessionPath: string;
      projectPath: string;
      parentSessionPath: string | null;
      delegateParentSessionId: string | null;
      delegateType: string | null;
      messageCount: number;
      firstMessage: string;
      createdAt: number;
      updatedAt: number;
      status: "running";
    };
  };
  "coordinator.session_event": {
    parentSessionId: string;
    childSessionId: string;
    event: AgentEvent;
  };
}
