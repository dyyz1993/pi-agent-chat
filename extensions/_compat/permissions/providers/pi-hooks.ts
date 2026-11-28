/**
 * pi-hooks 提供方（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/pi-hooks.ts —— 逻辑逐行搬运；改动：
 *   - ToolCallEvent / ToolCallEventResult 类型来自 fork extensions/types.ts，
 *     本包类型面没有 fork 的 extensions 类型树，按 fork 字段语义本地声明
 *     （ToolCallEventResult = { block?, reason?, terminate?, updatedInput? }；
 *     与上游 1.6.1 tool_call 返回值 `{block, reason, terminate}` 结构兼容，
 *     updatedInput 是 fork 的扩展结果字段）；
 *   - 格式按本仓 prettier 重排。
 *
 * 装配说明：该提供方依赖 pi-hooks 扩展（本分支还没有；另一个任务在迁）。
 * 权限扩展按"运行时注册表里有 pi-hooks 提供方才装配"处理——pi-hooks 扩展
 * 迁移时调用 `_compat/permissions/provider-registry.ts` 的
 * `registerPermissionProvider("pi-hooks", createPiHooksProvider({...}))`
 * 即可接入（见 README「权限运行时」的交接说明）。
 */

import type { PermissionProvider } from "../provider";
import type { PermissionDecision } from "../types";

/** fork extensions/types.ts 的 ToolCallEventResult 形状（本地声明，见文件头）。 */
export interface PiHooksToolCallEventResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
  updatedInput?: Record<string, unknown>;
}

/** fork extensions/types.ts 的 ToolCallEvent 形状中 pi-hooks 实际构造的字段。 */
export interface PiHooksToolCallEvent {
  type: "tool_call";
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
}

export interface PiHooksProviderOptions {
  name?: string;
  priority?: number;
  emitToolCall: (
    event: PiHooksToolCallEvent,
  ) => Promise<PiHooksToolCallEventResult | undefined> | PiHooksToolCallEventResult | undefined;
}

export function createPiHooksProvider(options: PiHooksProviderOptions): PermissionProvider {
  return {
    name: options.name ?? "pi-hooks",
    priority: options.priority,
    async check(ctx): Promise<PermissionDecision> {
      const originalInput = cloneRecord(ctx.input);
      const eventInput = cloneRecord(ctx.input);
      const result = await options.emitToolCall({
        type: "tool_call",
        toolName: ctx.toolName,
        toolCallId: ctx.toolCallId ?? "",
        input: eventInput,
      });

      if (result?.block) {
        return {
          type: "deny",
          reason: result.reason ?? "Blocked by hook",
        };
      }

      if (result && "updatedInput" in result && isRecord(result.updatedInput)) {
        Object.assign(eventInput, result.updatedInput);
      }

      if (!recordsEqual(originalInput, eventInput)) {
        return {
          type: "mutate",
          input: eventInput,
          reason: "Tool input updated by hook",
        };
      }

      return { type: "pass" };
    },
  };
}

function cloneRecord(input: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(input) as Record<string, unknown>;
  } catch {
    return { ...input };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftJson = safeStringify(left);
  const rightJson = safeStringify(right);
  if (leftJson === undefined || rightJson === undefined) {
    return left === right;
  }
  return leftJson === rightJson;
}

function safeStringify(value: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}
