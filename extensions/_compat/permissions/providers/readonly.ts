/**
 * readonly 提供方（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/readonly.ts —— 逐字节搬运（格式按本仓
 *   prettier 重排）。
 */

import type { PermissionProvider } from "../provider";

export interface ReadonlyProviderOptions {
  name?: string;
  priority?: number;
  profiles?: readonly string[];
}

const MUTATING_TOOLS = new Set(["write", "edit", "multiedit", "patch"]);

export function createReadonlyProvider(options: ReadonlyProviderOptions = {}): PermissionProvider {
  const profiles = new Set(options.profiles ?? ["readonly"]);
  return {
    name: options.name ?? "readonly",
    priority: options.priority,
    check(ctx) {
      if (!profiles.has(ctx.permissionProfile)) return { type: "pass" };
      const toolName = ctx.toolName.toLowerCase();
      if (MUTATING_TOOLS.has(toolName)) {
        return {
          type: "deny",
          reason: `Readonly permission profile blocks mutating tool "${ctx.toolName}".`,
        };
      }
      if (toolName === "bash") {
        return {
          type: "deny",
          reason: "Readonly permission profile blocks bash commands.",
        };
      }
      return { type: "pass" };
    },
  };
}
