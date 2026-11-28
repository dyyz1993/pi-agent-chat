/**
 * stored-decision 提供方（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/stored-decision.ts —— 逐字节搬运
 *   （`../../../utils/type-helpers.ts` → `../helpers`；格式按本仓 prettier 重排）。
 */

import { getPathArg as getPathArgFromHelpers } from "../helpers";
import { normalizeCommandForPermission } from "../command-patterns";
import type { PermissionProvider } from "../provider";
import type { PermissionRuleDecision, PermissionRuleMatchInput } from "../store";
import type { PermissionContext } from "../types";

const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "patch"]);
const READ_TOOLS = new Set(["read"]);

export interface StoredDecisionLookup {
  findDecision(input: PermissionRuleMatchInput): PermissionRuleDecision | undefined;
}

export interface StoredDecisionProviderOptions {
  store: StoredDecisionLookup;
  name?: string;
  priority?: number;
  resolveCandidates?: (ctx: PermissionContext) => PermissionRuleMatchInput[];
}

export function createStoredDecisionProvider(
  options: StoredDecisionProviderOptions,
): PermissionProvider {
  return {
    name: options.name ?? "stored-decision",
    priority: options.priority,
    check(ctx) {
      const candidates = options.resolveCandidates?.(ctx) ?? defaultStoredDecisionCandidates(ctx);
      for (const candidate of candidates) {
        const decision = options.store.findDecision(candidate);
        if (!decision) continue;
        if (decision.action === "allow") {
          return {
            type: "allow",
            reason: `Allowed by stored permission rule ${decision.rule.id}`,
          };
        }
        return {
          type: "deny",
          reason: `Denied by stored permission rule ${decision.rule.id}`,
        };
      }
      return { type: "pass" };
    },
  };
}

export function defaultStoredDecisionCandidates(
  ctx: PermissionContext,
): PermissionRuleMatchInput[] {
  const candidates: PermissionRuleMatchInput[] = [];
  const toolName = ctx.toolName.toLowerCase();
  if (toolName === "bash") {
    const command = typeof ctx.input.command === "string" ? ctx.input.command : undefined;
    if (command) {
      candidates.push({
        provider: "dangerous-command",
        subject: "command.run",
        value: command,
        scope: "project",
      });
      const normalized = normalizeCommandForPermission(command);
      if (normalized !== command) {
        candidates.push({
          provider: "dangerous-command",
          subject: "command.run",
          value: normalized,
          scope: "project",
        });
      }
    }
  }

  const path = getPathArgFromHelpers(ctx.input);
  if (path) {
    if (WRITE_TOOLS.has(toolName)) {
      candidates.push({
        provider: "path-access",
        subject: "file.write",
        value: path,
        scope: "project",
      });
    } else if (READ_TOOLS.has(toolName)) {
      candidates.push({
        provider: "path-access",
        subject: "file.read",
        value: path,
        scope: "project",
      });
    }
  }

  return candidates;
}
