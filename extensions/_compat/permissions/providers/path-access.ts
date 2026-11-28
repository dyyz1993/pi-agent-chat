/**
 * path-access 提供方（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/path-access.ts —— 逐字节搬运
 *   （`../../../utils/type-helpers.ts` → `../helpers`；格式按本仓 prettier 重排）。
 *
 * 语义说明（README「权限运行时」差异表）：fork 里 ctx.agent.paths 来自当前
 * Agent frontmatter；上游后端还没有 Agent 切换能力，权限扩展装配的 ctx 不带
 * agent.paths —— 本提供方在没有 paths 时恒 pass（fork 语义一致：没有 Agent
 * 路径限制时不拦截）。
 */

import { getPathArg as getPathArgFromHelpers } from "../helpers";
import { matchesAnyPathPattern, normalizePermissionPath } from "../path-patterns";
import type { PermissionProvider } from "../provider";

const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "patch"]);
const READ_TOOLS = new Set(["read"]);
const SKIP_PATH_TOOLS = new Set(["grep", "glob", "find", "ls"]);

export interface PathAccessProviderOptions {
  name?: string;
  priority?: number;
}

export function createPathAccessProvider(
  options: PathAccessProviderOptions = {},
): PermissionProvider {
  return {
    name: options.name ?? "path-access",
    priority: options.priority,
    check(ctx) {
      const paths = ctx.agent?.paths;
      if (!paths) return { type: "pass" };
      const toolName = ctx.toolName.toLowerCase();

      if (WRITE_TOOLS.has(toolName)) {
        const writePaths = paths.write;
        if (!writePaths || writePaths.length === 0) return { type: "pass" };
        const rawPath = getPathArgFromHelpers(ctx.input);
        if (!rawPath) return { type: "pass" };
        const normalized = normalizePermissionPath(rawPath);
        if (matchesAnyPathPattern(normalized, writePaths)) return { type: "pass" };
        return {
          type: "deny",
          reason: `Path ${normalized} is not in the allowed write paths: ${writePaths.join(", ")}`,
        };
      }

      if (READ_TOOLS.has(toolName)) {
        const readPaths = paths.read;
        if (!readPaths || readPaths.length === 0) return { type: "pass" };
        const rawPath = getPathArgFromHelpers(ctx.input);
        if (!rawPath) return { type: "pass" };
        const normalized = normalizePermissionPath(rawPath);
        if (matchesAnyPathPattern(normalized, readPaths)) return { type: "pass" };
        return {
          type: "deny",
          reason: `Path ${normalized} is not in the allowed read paths: ${readPaths.join(", ")}`,
        };
      }

      if (SKIP_PATH_TOOLS.has(toolName)) return { type: "pass" };

      return { type: "pass" };
    },
  };
}
