/**
 * PermissionRuntime —— 提供方链求值器（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/runtime.ts —— 逐字节搬运（仅格式按本仓 prettier 重排）。
 *
 * 语义要点：按 priority 升序跑提供方；applies 为 false 跳过；pass 落到下一个；
 * 第一个非 pass 决定即返回；提供方抛错转成 deny（fail-safe，fail-closed）；
 * 全部 pass 时返回 defaultDecision（缺省 {type:"allow"}）。
 */

import type { PermissionProvider, PermissionProviderFailure } from "./provider";
import type { PermissionContext, PermissionDecision } from "./types";

export interface PermissionRuntimeOptions {
  providers?: PermissionProvider[];
  onProviderFailure?: (failure: PermissionProviderFailure) => void;
  defaultDecision?: PermissionDecision;
}

export class PermissionRuntime {
  private providers: PermissionProvider[];
  private onProviderFailure?: (failure: PermissionProviderFailure) => void;
  private defaultDecision: PermissionDecision;

  constructor(options: PermissionRuntimeOptions = {}) {
    this.providers = sortProviders(options.providers ?? []);
    this.onProviderFailure = options.onProviderFailure;
    this.defaultDecision = options.defaultDecision ?? { type: "allow" };
  }

  getProviders(): readonly PermissionProvider[] {
    return this.providers;
  }

  setProviders(providers: PermissionProvider[]): void {
    this.providers = sortProviders(providers);
  }

  registerProvider(provider: PermissionProvider): void {
    this.providers = sortProviders([...this.providers, provider]);
  }

  async evaluate(ctx: PermissionContext): Promise<PermissionDecision> {
    for (const provider of this.providers) {
      try {
        if (provider.applies) {
          const applies = await provider.applies(ctx);
          if (!applies) continue;
        }

        const decision = await provider.check(ctx);
        if (decision.type === "pass") continue;
        return decision;
      } catch (error) {
        this.onProviderFailure?.({ providerName: provider.name, error, context: ctx });
        return {
          type: "deny",
          reason: `Permission provider "${provider.name}" failed: ${formatProviderError(error)}`,
        };
      }
    }

    return this.defaultDecision;
  }
}

function sortProviders(providers: PermissionProvider[]): PermissionProvider[] {
  return [...providers].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
}

function formatProviderError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
