/**
 * 权限运行时（fork permissions 核心 + ask-permission + path-permission-store
 * 的上游化搬运）出口。
 *
 * 与 fork `src/core/permissions/index.ts` 的差异：额外导出搬运来的
 * ask-permission / path-permission-store / path-boundary（fork 里在
 * core/ 与 agent-session.ts 内），以及兼容层新增的 project-settings-host 与
 * provider-registry。
 */

export {
  type CommandPatternSuggestion,
  createDangerousCommandPatternSuggestions,
  normalizeCommandForPermission,
} from "./command-patterns";
export { asInputRecord, checkPathBoundary, replaceInputInPlace } from "./path-boundary";
export { matchesAnyPathPattern, matchPathGlob, normalizePermissionPath } from "./path-patterns";
export { inputToPermissionRecord, matchesToolPattern } from "./patterns";
export {
  type BuiltinPermissionProfileName,
  type BuiltinPermissionProviderId,
  formatPermissionModeList,
  getPermissionProfile,
  isPermissionProfileInput,
  type LegacyPermissionProfileName,
  listPermissionProfiles,
  normalizePermissionProfile,
  type PermissionProfile,
  type PermissionProfileInput,
  type PermissionProfileName,
  type PermissionProviderId,
  registerPermissionProfile,
} from "./profiles";
export {
  getPermissionProviderById,
  listRegisteredPermissionProviders,
  registerPermissionProvider,
  resetPermissionProviderRegistryForTests,
} from "./provider-registry";
export type { PermissionProvider, PermissionProviderFailure } from "./provider";
export {
  type AutoApproverProviderOptions,
  createAutoApproverProvider,
  createDangerousCommandProvider,
  createPathAccessProvider,
  createPiHooksProvider,
  createReadonlyProvider,
  createStoredDecisionProvider,
  createToolGateProvider,
  type DangerousCommandAction,
  type DangerousCommandPattern,
  type DangerousCommandProviderOptions,
  DEFAULT_DANGEROUS_COMMAND_PATTERNS,
  defaultStoredDecisionCandidates,
  findDangerousCommandMatch,
  type PathAccessProviderOptions,
  type PiHooksProviderOptions,
  type PiHooksToolCallEvent,
  type PiHooksToolCallEventResult,
  type ReadonlyProviderOptions,
  type StoredDecisionLookup,
  type StoredDecisionProviderOptions,
  type ToolGateProviderOptions,
} from "./providers";
export { PermissionRuntime, type PermissionRuntimeOptions } from "./runtime";
export {
  type PermissionRule,
  type PermissionRuleAction,
  type PermissionRuleDecision,
  type PermissionRuleInput,
  type PermissionRuleMatchInput,
  type PermissionRuleScope,
  type PermissionSettings,
  PermissionStore,
  type PermissionStoreSettingsHost,
  readPermissionRules,
} from "./store";
export {
  askPermission,
  type AskPermissionOptions,
  type AskPermissionStore,
  type AskPermissionUiContext,
  type PermissionRequestEvent,
  type PermissionRequestResult,
} from "./ask-permission";
export { PathPermissionStore } from "./path-permission-store";
export {
  emitPermissionRequest,
  hasPermissionRequestHandlers,
  type PermissionRequestHandler,
  registerPermissionRequestHandler,
  resetPermissionRequestHandlersForTests,
} from "./permission-request-registry";
export {
  createProjectSettingsHost,
  projectSettingsFilePath,
  UNTRUSTED_PROJECT_SETTINGS_ERROR,
} from "./project-settings-host";
export type {
  PermissionAction,
  PermissionContext,
  PermissionDecision,
  PermissionRememberOption,
  PermissionRequest,
} from "./types";
