/**
 * tool-gate 提供方（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/tool-gate.ts —— 逐字节搬运（import 路径
 *   改本目录；格式按本仓 prettier 重排）。
 */

import { inputToPermissionRecord, matchesToolPattern } from "../patterns";
import type { PermissionProvider } from "../provider";

export interface ToolGateProviderOptions {
  name?: string;
  priority?: number;
}

const REQUIRED_SYSTEM_TOOLS = new Set(["session_delegate_send"]);

export function createToolGateProvider(options: ToolGateProviderOptions = {}): PermissionProvider {
  return {
    name: options.name ?? "tool-gate",
    priority: options.priority,
    check(ctx) {
      if (REQUIRED_SYSTEM_TOOLS.has(ctx.toolName)) {
        return { type: "pass" };
      }

      const inputRecord = inputToPermissionRecord(ctx.input);
      const allowedTools = ctx.agent?.tools;
      const disallowedTools = ctx.agent?.disallowedTools;

      if (allowedTools && allowedTools.length > 0) {
        const matched = allowedTools.some((pattern) =>
          matchesToolPattern(ctx.toolName, inputRecord, pattern),
        );
        if (!matched) {
          return {
            type: "deny",
            reason: `Tool "${ctx.toolName}" not in allowed tools. Allowed: ${allowedTools.join(", ")}`,
          };
        }
      }

      if (disallowedTools && disallowedTools.length > 0) {
        const matched = disallowedTools.some((pattern) =>
          matchesToolPattern(ctx.toolName, inputRecord, pattern),
        );
        if (matched) {
          return { type: "deny", reason: `Tool "${ctx.toolName}" is explicitly disallowed.` };
        }
      }

      return { type: "pass" };
    },
  };
}
