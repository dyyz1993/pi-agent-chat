/**
 * run-resume channel（`resume`）的调用与回包整理：handler 之外的可测部分。
 *
 *  - 回包是桥上过来的无类型 JSON，这里校验形状后再交给前端；
 *  - CLI 就绪时扩展工厂已执行、hello 已发出，但 hello 帧的到达有极小的竞态窗口：
 *    channel 还没通告时短暂重试几次；其它错误（扩展被禁用、ion 后端）直接抛出，
 *    由 handler 落成 `supported:false`。
 */
import type { ResumeContinueResult, ResumeStatus } from "./run-resume-types";

/**
 * UpstreamBridge 的拒绝文案：channel 未被任何已加载扩展注册，或桥还没接上（远程
 * child 的桥是稍后经 TCP 接入的）。两种都可能稍后就好，值得短暂重试。
 */
const CHANNEL_UNAVAILABLE = /channel resume.*not available/;

export const UNSUPPORTED_RESUME_STATUS: Readonly<ResumeStatus> = Object.freeze({
  supported: false,
  canContinue: false,
  interrupted: null,
  reason: "unsupported",
});

export function normalizeResumeStatus(reply: Record<string, unknown>): ResumeStatus {
  const interrupted = reply.interrupted;
  const status: ResumeStatus = {
    supported: reply.supported === true,
    canContinue: reply.supported === true && reply.canContinue === true,
    interrupted:
      interrupted !== null && typeof interrupted === "object" && !Array.isArray(interrupted)
        ? (interrupted as ResumeStatus["interrupted"])
        : null,
  };
  if (typeof reply.reason === "string") status.reason = reply.reason;
  return status;
}

export function normalizeResumeResult(reply: Record<string, unknown>): ResumeContinueResult {
  const result: ResumeContinueResult = { started: reply.started === true };
  if (typeof reply.reason === "string") result.reason = reply.reason;
  return result;
}

export function isResumeChannelUnavailable(error: unknown): boolean {
  return CHANNEL_UNAVAILABLE.test(error instanceof Error ? error.message : String(error));
}

/**
 * 调一次 `resume` channel 方法。channel 尚未通告时按 `retryDelayMs` 重试到 `attempts` 次。
 */
export async function callResumeChannel(
  method: string,
  call: (method: string) => Promise<unknown>,
  options: {
    attempts?: number;
    retryDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<Record<string, unknown>> {
  const attempts = options.attempts ?? 4;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown = new Error(`resume ${method}: no attempt made`);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const reply = await call(method);
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
        throw new Error(`resume ${method}: unexpected reply shape`);
      }
      return reply as Record<string, unknown>;
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isResumeChannelUnavailable(error)) break;
      await sleep(options.retryDelayMs ?? 200);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
