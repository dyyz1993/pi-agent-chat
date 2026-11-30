/**
 * coordinator 的 WS RPC（无头接入面 P1，2026-11-30）：把前端的委派操作转到 CLI 进程里的
 * coordinator 扩展。逻辑在 `../agent/coordinator-rpc.ts`（可测），这里只做接线：
 * process-manager 的 callChannel + 超时 + 注册。
 *
 * 扩展没加载 / channel 没通告时 callChannel 会抛错——照原样抛给调用方，不伪装成"没有任务"。
 */
import type { RPCServer } from "@dyyz1993/rpc-core";
import type { HandlerOptions } from "../rpc-schema";
import { createRegister } from "../rpc-schema";
import { COORDINATOR_CALL_TIMEOUT_MS, createCoordinatorOperations } from "../agent/coordinator-rpc";
import { withTimeout } from "../lib/with-timeout";
import { getProcessManager } from "./agent";
import { createLogger } from "../lib/logger";

const log = createLogger("coordinator");

export function register(server: RPCServer, _options: HandlerOptions): void {
  const r = createRegister(server);

  const ops = createCoordinatorOperations(async (sessionId, channelName, method, params) => {
    const manager = getProcessManager();
    if (!manager) throw new Error("agent process manager not ready");
    try {
      return await withTimeout(
        manager.callChannel(sessionId, channelName, method, params),
        COORDINATOR_CALL_TIMEOUT_MS,
        `coordinator ${method}`,
      );
    } catch (err) {
      log.warn("coordinator channel call failed", {
        method,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  });

  r("coordinator.delegate", (params) => ops.delegate(params));
  r("coordinator.delegate_send", (params) => ops.delegateSend(params));
  r("coordinator.delegate_status", (params) => ops.delegateStatus(params));
  r("coordinator.delegate_list", (params) => ops.delegateList(params));
}
