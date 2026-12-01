/**
 * 插件 UI 面板 RPC handler（第 4 期 PR-H）：前端 ↔ 扩展的 `__panels` 保留通道。
 * 清单和调用都只认"这个会话的 agent 真的加载了的扩展"——agent 没起就是没有面板，不伪造。
 */
import type { RPCServer } from "@dyyz1993/rpc-core";
import type { HandlerOptions, R } from "../rpc-schema";
import { createRegister } from "../rpc-schema";
import { createLogger } from "../lib/logger";
import { withTimeout } from "../lib/with-timeout";
import { getProcessManager } from "./agent";
import { PANELS_BRIDGE_CHANNEL } from "../agent/upstream-backend/bridge-channels";
import { toExtensionPanelId, toUiPanelDescriptor } from "../agent/ui-panel-ids";
import type { UiPanelCallResult } from "../modules/ui-panels";

const log = createLogger("ui-panels");
const DEFAULT_CALL_TIMEOUT_MS = 5_000;
const MAX_CALL_TIMEOUT_MS = 30_000;

type ExtensionPanel = {
  extension: string;
  id: string;
  title: string;
  icon?: string;
  html: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function register(server: RPCServer, _options: HandlerOptions): void {
  const r = createRegister(server);

  r("ui-panels.list", async (params) => {
    const manager = getProcessManager();
    if (!manager || !manager.hasSession(params.sessionId)) {
      return { panels: [] } as R<"ui-panels.list">;
    }
    try {
      const listed = (await withTimeout(
        manager.callChannel(params.sessionId, PANELS_BRIDGE_CHANNEL, "list", {}),
        DEFAULT_CALL_TIMEOUT_MS,
      )) as unknown;
      const panels = isRecord(listed) && Array.isArray(listed.panels) ? listed.panels : [];
      // 只收形状对的（extension / id / html 都得有），坏声明不进菜单
      return {
        panels: (panels as unknown[])
          .filter((p): p is ExtensionPanel => isRecord(p) && typeof p.extension === "string" && typeof p.id === "string" && typeof p.html === "string")
          .map(toUiPanelDescriptor),
      } as R<"ui-panels.list">;
    } catch (err) {
      // 没有任何扩展声明面板时 `__panels` 根本没注册——这就是"没有面板"，不是错误
      const msg = err instanceof Error ? err.message : String(err);
      log.debug("list ui panels: no __panels channel", { err: msg });
      return { panels: [] } as R<"ui-panels.list">;
    }
  });

  r("ui-panels.call", async (params) => {
    const manager = getProcessManager();
    if (!manager || !manager.hasSession(params.sessionId)) {
      return { ok: false, error: "Agent is not running for this session." } as UiPanelCallResult as R<"ui-panels.call">;
    }
    const timeoutMs = Math.min(Math.max(params.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, 250), MAX_CALL_TIMEOUT_MS);
    // app 侧的 id 带 `plugin:` 前缀（工作区页签 id）；扩展侧注册表的键是 `<extension>:<id>`
    const extensionPanelId = toExtensionPanelId(params.panelId);
    try {
      const reply = (await withTimeout(
        manager.callChannel(params.sessionId, PANELS_BRIDGE_CHANNEL, "call", {
          panelId: extensionPanelId,
          method: params.method,
          params: params.params ?? {},
          sessionId: params.sessionId,
        }),
        timeoutMs + 1_000,
      )) as unknown;
      if (isRecord(reply) && reply.ok === true) {
        return { ok: true, result: reply.result ?? null } as UiPanelCallResult as R<"ui-panels.call">;
      }
      if (isRecord(reply) && reply.ok === false) {
        return { ok: false, error: typeof reply.error === "string" ? reply.error : "panel call failed" } as UiPanelCallResult as R<"ui-panels.call">;
      }
      return { ok: false, error: "Unexpected response from the panel extension." } as UiPanelCallResult as R<"ui-panels.call">;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("ui panel call failed", { panelId: params.panelId, method: params.method, err: msg });
      return { ok: false, error: msg } as UiPanelCallResult as R<"ui-panels.call">;
    }
  });
}
