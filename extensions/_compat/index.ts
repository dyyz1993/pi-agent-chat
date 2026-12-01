/**
 * pi-agent-chat 扩展兼容层（_compat）。
 *
 * 用途：让写在 pi fork（@dyyz1993/pi-coding-agent 0.78）里的扩展尽量原样跑在
 * 上游原装 pi（@earendil-works/pi-coding-agent 1.6.1）上。app（pi-agent-chat）
 * 以 `-ne -e extensions/<name>/index.ts` 加载扩展；本目录以 `_` 开头，不会被
 * 当作扩展加载（app 的扩展发现跳过下划线目录），只作为普通 TS 模块被扩展
 * import（jiti 直接加载 .ts）。
 *
 * 用法（迁移一个 fork 扩展时的最小改动）：
 *   - import { createTypedChannel } from "@dyyz1993/pi-coding-agent"
 *     → import { createCompatApi } from "../_compat/index.ts";
 *   - 工厂签名不变：export default function (pi: ExtensionAPI)；
 *   - const api = createCompatApi(pi, undefined, "<扩展名>");
 *   - pi.registerChannel(...) → api.registerChannel(...)；
 *   - 事件处理器里用到 ctx.cwdDataDir / ctx.sessionDataDir 等的位置改用
 *     api.cwdDataDir / api.sessionDataDir（懒 getter，随事件刷新）；
 *   - pi.callLLM / pi.callLLMSafe → api.callLLM / api.callLLMSafe；
 *   - pi.on("fork 事件名", ...) → api.on("fork 事件名", ...)（无等价物的事件
 *     是 no-op，见 README 对照表）。
 *
 * 注意：本目录没有默认导出（index.ts 不 export default function (pi)），
 * 避免被上游 CLI 误当成扩展执行。
 */

export {
  ExtensionBridge,
  getSharedBridge,
  resetSharedBridgeForTests,
  setSharedBridgeForTests,
  type BridgeCallFrame,
  type BridgeEndpoints,
  type ExtensionInboundFrame,
  type ExtensionOutboundFrame,
  type RawChannel,
} from "./bridge";
export {
  ClientChannel,
  ServerChannel,
  createTypedChannel,
  defineChannel,
  type ChannelContract,
  type EventData,
  type EventKeys,
  type MethodKeys,
  type MethodParams,
  type MethodReturn,
  type TypedChannel,
} from "./channel";
export {
  encodeProjectPath,
  findCanonicalGitRoot,
  getAgentDir,
  getCwdDataDir,
  getGlobalDataDir,
  getProjectDataDir,
  getSessionDataDir,
  resolveProjectIdentity,
  resolveProjectRoot,
} from "./storage";
export {
  createCompatApi,
  type BackgroundTask,
  type CallLLMContentBlock,
  type CallLLMOptions,
  type CompatApi,
  type ForkExtras,
  resetCompatToolOperationsProviderForTests,
  setToolOperationsProviderForTests,
} from "./compat";
export {
  OutputCollector,
  getShellEnv,
  killProcessTree,
  killTrackedDetachedChildren,
  sanitizeBinaryOutput,
  spawnManagedProcess,
  untrackDetachedChildPid,
  waitForChildProcess,
  type SpawnManagedOptions,
  type SpawnedProcess,
} from "./bash-core";
export {
  forkCtx,
  getBareForkCtx,
  getSharedUIHub,
  normalizeDialogTimeout,
  resetSharedUIHubForTests,
  type AskUserQuestion,
  type AskUserQuestionAnswer,
  type AskUserQuestionOption,
  type AskUserQuestionOptions,
  type AskUserQuestionResponse,
  type CompatExtensionContext,
  type CompatUIHub,
  type ExtensionUIPermissionMeta,
  type UIEvent,
  type UIEventHandler,
  type UIEventResult,
} from "./ui";
export {
  getExtensionRuntimeResourcePolicy,
  type ExtensionRuntimeKind,
  type ExtensionRuntimeResourcePolicy,
} from "./runtime-policy";
export {
  armSkipNextFileRestore,
  consumeSkipNextFileRestore,
  disarmSkipNextFileRestore,
  peekSkipNextFileRestoreForTests,
  resetSkipNextFileRestoreForTests,
} from "./host-navigation";
export {
  appendEntryReturningId,
  computeProjectHash,
  createLocalFileSystemCapability,
  FileSnapshotManager,
  getSessionFileSnapshotManager,
  installFileSnapshotDrivers,
  InternalGit,
  resetFileSnapshotRegistryForTests,
  setSessionFileSnapshotManagerForTests,
} from "./file-store/index";
export type {
  BatchDiffResult,
  FileDiffInfo,
  FileHistoryEntry,
  FileSystemCapability,
  GCResult,
  LiveChange,
  ModifiedFileInfo,
  RestoreResult,
  StepSnapshotData,
} from "./file-store/index";
export {
  MAX_PANEL_HTML_CHARS,
  PANELS_CHANNEL,
  dispatchUiPanelCall,
  listUiPanels,
  panelKey,
  registerUiPanel,
  resetUiPanelsForTests,
  type UiPanelCallContext,
  type UiPanelDefinition,
  type UiPanelHandle,
  type UiPanelMethodHandler,
} from "./ui-panels";
