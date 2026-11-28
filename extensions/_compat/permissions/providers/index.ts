/**
 * 权限提供方出口（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/providers/index.ts —— 同名 re-export（格式按本仓
 *   prettier 重排）。file-time-guard 在 fork 的 provider 表里也是"不装配"
 *   （agent-session case "file-time-guard": return undefined——fork 里它是
 *   扩展自己用 tool_call 事件拦截，不在提供方链里），因此这里没有它。
 */

export { type AutoApproverProviderOptions, createAutoApproverProvider } from "./auto-approver";
export {
  createDangerousCommandProvider,
  type DangerousCommandAction,
  type DangerousCommandPattern,
  type DangerousCommandProviderOptions,
  DEFAULT_DANGEROUS_COMMAND_PATTERNS,
  findDangerousCommandMatch,
} from "./dangerous-command";
export { createPathAccessProvider, type PathAccessProviderOptions } from "./path-access";
export {
  createPiHooksProvider,
  type PiHooksProviderOptions,
  type PiHooksToolCallEvent,
  type PiHooksToolCallEventResult,
} from "./pi-hooks";
export { createReadonlyProvider, type ReadonlyProviderOptions } from "./readonly";
export {
  createStoredDecisionProvider,
  defaultStoredDecisionCandidates,
  type StoredDecisionLookup,
  type StoredDecisionProviderOptions,
} from "./stored-decision";
export { createToolGateProvider, type ToolGateProviderOptions } from "./tool-gate";
