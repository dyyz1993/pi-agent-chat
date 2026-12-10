/**
 * coordinator WS RPC 的核心逻辑（handler 之外的可测部分）。
 *
 * 四个操作都转到 CLI 进程里的 coordinator 扩展（channel `coordinator`），等价于模型调
 * `session_delegate*` 工具——channel 现有 9 个方法一个没改，这里只是另一个调用方。
 *
 * 回包是无类型的 JSON（桥上过来的，带 `invokeId`）：
 *  - `invokeId` 剥掉再交给前端；
 *  - 扩展的 `session_delegate` 失败时不抛，而是回 `{ sessionId:"error-…", status:"already_running", error }`
 *    ——RPC 把它翻成抛错（"不要伪造假成功"），调用方拿到的是明确的失败而不是一个像结果的对象。
 */
import type {
  DelegateCreateResult,
  DelegateListResult,
  DelegateSendResult,
  DelegateStatusExt,
} from "../modules/coordinator";
import { COORDINATOR_METHODS } from "../constants/channel-methods";

export type CoordinatorCallChannel = (
  sessionId: string,
  channelName: string,
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export const COORDINATOR_CHANNEL_NAME = "coordinator";

/** 委派创建是起进程 + 发任务，但本身应当很快；超时说明卡在扩展 / 进程上 */
export const COORDINATOR_CALL_TIMEOUT_MS = 20_000;

/** 剥掉桥的关联 id；非对象回包原样返回（让后面的形状校验去报错）。 */
export function normalizeCoordinatorReply<T>(reply: unknown): T {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return reply as T;
  const rest = { ...(reply as Record<string, unknown>) };
  delete rest.invokeId;
  return rest as T;
}

function requireObject(reply: unknown, what: string): Record<string, unknown> {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    throw new Error(
      `coordinator.${what}: 扩展回包不是对象（${JSON.stringify(reply)?.slice(0, 120)}）`,
    );
  }
  return reply as Record<string, unknown>;
}

/**
 * 四个操作。`callChannel` 由调用方注入（handler 注入 process-manager 的；测试注入假的）。
 */
export function createCoordinatorOperations(callChannel: CoordinatorCallChannel) {
  const call = async (
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => callChannel(sessionId, COORDINATOR_CHANNEL_NAME, method, params);

  return {
    async delegate(params: {
      sessionId: string;
      task: string;
      title?: string;
      agent?: string;
      agentName?: string;
      model?: string;
      replyMode?: "auto" | "interrupt" | "followUp";
      projectPath?: string;
      timeoutMs?: number;
    }): Promise<DelegateCreateResult> {
      const reply = normalizeCoordinatorReply<Record<string, unknown>>(
        await call(params.sessionId, COORDINATOR_METHODS.DELEGATE, {
          task: params.task,
          title: params.title,
          agent: params.agent ?? params.agentName,
          model: params.model,
          replyMode: params.replyMode,
          projectPath: params.projectPath,
          timeoutMs: params.timeoutMs,
        }),
      );
      const result = requireObject(reply, "delegate");
      if (typeof result.error === "string" && result.error.length > 0) {
        throw new Error(`委派失败：${result.error}`);
      }
      if (typeof result.sessionId !== "string" || result.sessionId.startsWith("error-")) {
        throw new Error("委派失败：扩展没有返回会话 id");
      }
      const create: DelegateCreateResult = {
        sessionId: result.sessionId,
        status: result.status === "already_running" ? "already_running" : "started",
      };
      return create;
    },

    async delegateSend(params: {
      sessionId: string;
      targetSessionId: string;
      message: string;
      mode?: "followUp" | "steer" | "prompt" | "auto";
    }): Promise<DelegateSendResult> {
      const reply = normalizeCoordinatorReply<Record<string, unknown>>(
        await call(params.sessionId, COORDINATOR_METHODS.DELEGATE_SEND, {
          targetSessionId: params.targetSessionId,
          message: params.message,
          mode: params.mode,
        }),
      );
      const result = requireObject(reply, "delegate_send");
      const send: DelegateSendResult = {
        delivered: result.delivered === true,
        targetStatus:
          result.targetStatus === "active" || result.targetStatus === "not_found"
            ? result.targetStatus
            : "started",
      };
      if (
        result.notFoundReason === "not_a_delegate_child" ||
        result.notFoundReason === "session_file_missing"
      ) {
        send.notFoundReason = result.notFoundReason;
      }
      return send;
    },

    async delegateStatus(params: {
      sessionId: string;
      targetSessionId: string;
    }): Promise<DelegateStatusExt> {
      const reply = normalizeCoordinatorReply<Record<string, unknown>>(
        await call(params.sessionId, COORDINATOR_METHODS.DELEGATE_STATUS, {
          sessionId: params.targetSessionId,
        }),
      );
      const result = requireObject(reply, "delegate_status");
      // 扩展的回包就是 DelegateStatusExt 的形状（task / status / detail / isCompacting / contextUsage）
      return result as unknown as DelegateStatusExt;
    },

    async delegateList(params: { sessionId: string }): Promise<DelegateListResult> {
      const reply = normalizeCoordinatorReply<Record<string, unknown>>(
        await call(params.sessionId, COORDINATOR_METHODS.DELEGATE_LIST, {}),
      );
      const result = requireObject(reply, "delegate_list");
      return {
        tasks: Array.isArray(result.tasks) ? (result.tasks as DelegateListResult["tasks"]) : [],
      };
    },
  };
}
