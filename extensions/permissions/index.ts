/**
 * 权限运行时扩展（pi-agent-chat）。
 *
 * 把 fork 的权限运行时（"权限档位" + "工具调用审批"）作为上游原装 pi 的扩展
 * 还原。核心事实与来源：
 *  - fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）在
 *    AgentSession.beforeToolCall 里做权限评估；上游 1.6.1 没有权限 API，官方
 *    机制是扩展订阅 `tool_call` 事件拦截（docs/extensions.md "Permission gates" /
 *    tool_call 一节）：处理器可 async（runner 会 await）、可原位改写
 *    `event.input`（真实执行采纳改写）、返回 `{block:true, reason?}` 拦截、
 *    处理器抛错时工具被拦截（fail-safe，docs "Error Handling"）。
 *  - 评估逻辑在 ./engine（fork 两阶段语义）+ ../_compat/permissions（搬运的
 *    fork permissions 核心）；档位状态在 ./mode-state（fork 同款内存态）。
 *
 * 行为要点：
 *  - "ask" 决定经兼容层 UI hub（`__ui` 保留 channel）发出与 fork ask-permission
 *    逐字段一致的 extension_ui_request（permissionMeta.type = "permission_runtime"
 *    或 "path_boundary"），app 的审批卡片直接消费；"记住"选项按 fork 语义写入
 *    PermissionStore（`<PROJECT_SHARED_DIR>/settings.json` 的 permissions.rules，
 *    与 fork 同一文件同一格式，老数据直接可用；项目不受信任时降级为会话内存
 *    规则）；超时/abort 按 fork 落定（undefined → deny）。
 *  - 失败语义：引擎/处理器自身抛错一律返回 `{block:true}`（fail-safe；上游
 *    对 tool_call 处理器错误同样拦截，两层兜底）。
 *  - `__app` 保留控制 channel（不进能力表）：`get_permission_mode` /
 *    `set_permission_mode`，app 侧 UpstreamRpcClient 消费（fork RPC
 *    `get_state.permissionMode` / `set_permission_mode` 的替代通道）。
 *
 * 与 fork 的差异清单见 extensions/_compat/README.md「权限运行时」。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createCompatApi,
  forkCtx,
  type CompatApi,
  type CompatExtensionContext,
} from "../_compat/index";
import type { RawChannel } from "../_compat/bridge";
import {
  asInputRecord,
  formatPermissionModeList,
  getPermissionProviderById,
  registerPermissionProvider,
  type PermissionProvider,
} from "../_compat/permissions";
import {
  evaluateToolCall,
  getSharedPermissionStoreHost,
  resetSharedPermissionStoreHostsForTests,
  type PermissionEngineDeps,
} from "./engine";
import { getPermissionMode, setPermissionMode } from "./mode-state";

/**
 * 保留控制 channel：app ↔ 权限扩展的 fork-only 控制 RPC（不进能力表；
 * app 侧 RESERVED_BRIDGE_CHANNELS 同步登记）。方法（fork RPC 语义）：
 *  - `get_permission_mode` → `{ ok: true, mode }`
 *  - `set_permission_mode` params `{ mode }` → `{ ok: true, mode }` 或
 *    `{ ok: false, error }`（文案与 fork rpc-mode 一致）
 * 以后其它 fork-only 控制 RPC 可以继续挂在这个 channel 上（按 `__call` 方法名
 * 分发）。
 */
export const APP_CONTROL_CHANNEL = "__app";

interface AppChannelCallFrame {
  __call?: string;
  invokeId?: string;
  mode?: unknown;
}

export default function permissionsExtension(pi: ExtensionAPI): void {
  const api = createCompatApi(pi, undefined, "permissions");

  registerControlChannel(api);

  // fork 的两阶段权限评估 + 路径边界，挂在上游 tool_call 事件上。
  // fail-safe：引擎之外的任何错误都拦截工具，绝不静默放行（上游对 tool_call
  // 处理器错误同样 fail-safe，这里是扩展自己的兜底，保证 reason 可见）。
  // ctx 显式标 CompatExtensionContext（fork 形状）：不标注时上下文推断会选中
  // ExtensionAPI 自己的 on 重载（ctx 是上游形状，没有 fork 的 ui 补丁成员）。
  api.on(
    "tool_call",
    async (
      event: { toolName: string; toolCallId?: string; input: unknown },
      ctx: CompatExtensionContext,
    ) => {
      try {
        return await handleToolCallEvent(api, event, ctx);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[permissions-extension] permission runtime failed; blocking tool: ${message}`,
        );
        return { block: true, reason: `Permission runtime failed: ${message}` };
      }
    },
  );
}

/** fork AgentSession 权限评估段的入口形状（engine 的接线）。 */
async function handleToolCallEvent(
  api: CompatApi,
  event: { toolName: string; toolCallId?: string; input: unknown },
  ctx: CompatExtensionContext,
): Promise<{ block: true; reason: string } | undefined> {
  const cwd = ctx.cwd;
  const storeHost = getSharedPermissionStoreHost(cwd);
  const projectTrusted = readProjectTrusted(ctx);
  storeHost.noteTrusted(projectTrusted);
  const deps: PermissionEngineDeps = {
    sessionId: ctx.sessionManager.getSessionId(),
    cwd,
    permissionMode: getPermissionMode(),
    // fork runner.hasUI() ? runner.getUIContext() : null 的等价物：兼容层 UI
    // hub 的 askUserQuestion（桥不可用时落定 undefined → askPermission
    // fail-closed deny，与 fork 无 UI 环境一致）。
    uiContext: forkCtx(api, ctx).ui,
    storeHost,
  };
  return evaluateToolCall(deps, {
    toolName: event.toolName,
    toolCallId: event.toolCallId,
    // asRecord 原样返回对象引用：mutate 决定对它的原位替换会被上游执行采纳
    // （上游文档 tool_call "Mutations to event.input affect the actual tool execution"）。
    input: asInputRecord(event.input),
    isProjectTrusted: () => readProjectTrusted(ctx),
  });
}

/**
 * 上游 ctx.isProjectTrusted 的快照读取；合成 ctx（测试/兜底）没有该成员时按
 * 不可信处理（fork 的保守缺省——remember 规则降级 session，项目 settings 不写）。
 */
function readProjectTrusted(ctx: CompatExtensionContext): boolean {
  return typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
}

/** `__app` 保留控制 channel（同名重复注册按桥的"替换处理器"语义）。 */
function registerControlChannel(api: CompatApi): RawChannel {
  const channel = api.registerChannel(APP_CONTROL_CHANNEL);
  channel.onReceive((data) => {
    const call = data as AppChannelCallFrame;
    if (call.__call === "get_permission_mode") {
      channel.send({ ok: true, mode: getPermissionMode(), invokeId: call.invokeId });
      return;
    }
    if (call.__call === "set_permission_mode") {
      const mode = call.mode;
      if (typeof mode !== "string") {
        const shown = String(mode);
        channel.send({
          ok: false,
          error: `Invalid permission mode: "${shown}". Valid modes: ${formatPermissionModeList()}`,
          invokeId: call.invokeId,
        });
        return;
      }
      const result = setPermissionMode(mode);
      if (!result.ok) {
        channel.send({ ok: false, error: result.error, invokeId: call.invokeId });
        return;
      }
      channel.send({ ok: true, mode: result.mode, invokeId: call.invokeId });
      return;
    }
    // 未知方法：不回包（宿主 call 按超时结束，fork server-channel 行为）。
  });
  return channel;
}

/**
 * 供其它扩展（auto-approver / 未来的 pi-hooks）注册权限提供方；转发到
 * _compat 的跨扩展注册表（globalThis 单例）。权限扩展按档位链从注册表取用，
 * 扩展被禁用（未加载）时环节自动跳过。
 */
export function registerRuntimePermissionProvider(provider: PermissionProvider): () => void {
  return registerPermissionProvider(provider.name, provider);
}

/** 诊断/测试用：按 id 查看注册表（fork runner.getPermissionProvider 语义）。 */
export function lookupRuntimePermissionProvider(
  providerId: string,
): PermissionProvider | undefined {
  return getPermissionProviderById(providerId);
}

/** 测试用：重置扩展的进程级状态（档位 + store 宿主）。 */
export function resetPermissionsExtensionStateForTests(): void {
  resetSharedPermissionStoreHostsForTests();
}
