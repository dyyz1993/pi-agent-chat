/**
 * 权限提供方接口（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/provider.ts —— 逐字节搬运（仅 import 路径从
 *   "./types.ts" 语义保留、格式按本仓 prettier 重排）。
 */

import type { PermissionContext, PermissionDecision } from "./types";

export interface PermissionProvider {
  name: string;
  priority?: number;
  applies?(ctx: PermissionContext): boolean | Promise<boolean>;
  check(ctx: PermissionContext): PermissionDecision | Promise<PermissionDecision>;
}

export interface PermissionProviderFailure {
  providerName: string;
  error: unknown;
  context: PermissionContext;
}
