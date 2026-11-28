/**
 * 权限引擎 —— fork agent-session 权限评估段的参数化移植。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/agent-session.ts 的 _evaluateToolPermission / _applyPermissionDecision /
 *   _askPermission / _createToolPermissionProvider（装配语义）。
 *
 * 两阶段语义（逐行对应 fork）：
 *  1. pre 阶段：档位的 preProviders（priority=(index+1)*10），defaultDecision
 *     = pass；决定经 applyDecision 应用（deny→block；ask→询问后递归应用；
 *     mutate→原位替换 input 后继续）；pre 为 allow 时直接放行（跳过 post）；
 *  2. post 阶段：档位的 postProviders，defaultDecision 缺省 {type:"allow"}
 *     （fork PermissionRuntime 的缺省值）；决定同上应用。
 *  3. 路径边界：权限评估放行后跑 checkPathBoundary（fork beforeToolCall 里
 *     权限评估之后的第二段），ask 经同一 askPermission 落定。
 *
 * 与 fork 的差异（README「权限运行时」差异表）：
 *  - ctx.agent（Agent frontmatter 的 tools/disallowedTools/paths）上游后端没有
 *    Agent 切换能力，装配的 context 不带 agent —— tool-gate / path-access 在
 *    没有这些声明时恒 pass（fork 语义：没有声明就不拦截）；
 *  - "pi-hooks" / "auto-approver" / 自定义 providerId 从跨扩展注册表取
 *    （fork 从 extension runner 取）；注册表里没有时跳过该环节（fork 的
 *    pi-hooks 也是 hasHandlers("tool_call") 为 false 时不装配）。
 *
 * 失败语义：PermissionRuntime 把提供方抛错转 deny（fail-safe）；本模块的
 * handleToolCall 再兜一层 try/catch（引擎之外的错误也 block）。
 */

import {
  askPermission,
  checkPathBoundary,
  createProjectSettingsHost,
  createDangerousCommandProvider,
  createPathAccessProvider,
  createReadonlyProvider,
  createStoredDecisionProvider,
  createToolGateProvider,
  emitPermissionRequest,
  getPermissionProfile,
  getPermissionProviderById,
  hasPermissionRequestHandlers,
  type PermissionContext,
  type PermissionDecision,
  type PermissionProvider,
  type PermissionProviderId,
  type PermissionRequest,
  PermissionRuntime,
  PermissionStore,
  replaceInputInPlace,
  type AskPermissionUiContext,
} from "../_compat/permissions";

/** fork _createToolPermissionProvider 的装配语义（builtin + 注册表）。 */
export function createToolPermissionProvider(
  providerId: PermissionProviderId,
  priority: number,
  options: { store: PermissionStore },
): PermissionProvider | undefined {
  switch (providerId) {
    case "tool-gate":
      return createToolGateProvider({ priority });
    case "readonly":
      return createReadonlyProvider({ priority });
    case "stored-decision":
      return createStoredDecisionProvider({ priority, store: options.store });
    case "path-access":
      return createPathAccessProvider({ priority });
    // fork：agent-session 以 action:"ask" 装配 dangerous-command（normal /
    // autopilot 档位询问；yolo 档位不在 profiles 里，提供方自身 pass）。
    case "dangerous-command":
      return createDangerousCommandProvider({ priority, action: "ask" });
    // fork：runner 里没有 tool_call 处理器（或扩展没注册该提供方）时不装配。
    // auto-approver 由 auto-approver 扩展注册；pi-hooks 由 pi-hooks 扩展
    // （待迁移）注册；扩展被禁用时注册表里没有，环节跳过。
    case "pi-hooks":
    case "auto-approver": {
      const provider = getPermissionProviderById(providerId);
      return provider ? { ...provider, priority } : undefined;
    }
    // fork 里 case "file-time-guard": return undefined（file-time-guard 是扩展
    // 自己用 tool_call 事件拦截，不在提供方链里）。
    case "file-time-guard":
      return undefined;
    // 其它自定义 providerId：注册表查找（fork 的 default case 语义）。
    default: {
      const provider = getPermissionProviderById(providerId);
      return provider ? { ...provider, priority } : undefined;
    }
  }
}

/** 引擎装配依赖（测试可注入替身）。 */
export interface PermissionEngineDeps {
  sessionId: string;
  cwd: string;
  /** 当前档位（fork _permissionMode）。 */
  permissionMode: string;
  /** fork ExtensionUIContext 等价物（无 UI 时传 null → ask fail-closed deny）。 */
  uiContext: AskPermissionUiContext | null;
  /** fork PermissionStore 的宿主（session 规则 WeakMap 按宿主实例承载）。 */
  storeHost: PermissionStoreHost;
}

/**
 * PermissionStore 宿主的进程级持有者。fork 里 settingsManager 是 runner 级
 * 单例（session 规则存它的 WeakMap）；兼容层对应"每个 cwd 一个共享宿主"，
 * 见 getSharedPermissionStoreHost。
 */
export interface PermissionStoreHost {
  host: ReturnType<typeof createProjectSettingsHost>;
  /** 每次工具调用前刷新信任快照（上游 ctx.isProjectTrusted）。 */
  noteTrusted(trusted: boolean): void;
}

const SHARED_STORE_HOST_KEY = "__pi_agent_chat_permissions_shared_store_host__";

const globalStoreHostContainer = globalThis as typeof globalThis & {
  [SHARED_STORE_HOST_KEY]?: Map<string, PermissionStoreHost>;
};

function sharedStoreHostMap(): Map<string, PermissionStoreHost> {
  const existing = globalStoreHostContainer[SHARED_STORE_HOST_KEY];
  if (existing) return existing;
  const created = new Map<string, PermissionStoreHost>();
  globalStoreHostContainer[SHARED_STORE_HOST_KEY] = created;
  return created;
}

/**
 * 每个 cwd 一个进程级宿主（跨 jiti 副本与扩展工厂重执行共享——fork 的
 * settingsManager 语义）。信任快照按每次工具调用刷新。
 */
export function getSharedPermissionStoreHost(cwd: string): PermissionStoreHost {
  const map = sharedStoreHostMap();
  const existing = map.get(cwd);
  if (existing) return existing;
  const trustState = { trusted: false };
  const host = createProjectSettingsHost({ cwd, isProjectTrusted: () => trustState.trusted });
  const holder: PermissionStoreHost = {
    host,
    noteTrusted(trusted: boolean) {
      trustState.trusted = trusted;
    },
  };
  map.set(cwd, holder);
  return holder;
}

/** 测试用：清空共享宿主缓存。 */
export function resetSharedPermissionStoreHostsForTests(): void {
  sharedStoreHostMap().clear();
}

export interface ToolCallEvaluationInput {
  toolName: string;
  toolCallId?: string;
  /**
   * 上游 tool_call 事件的 input 对象（**原对象**，mutate 决定原位替换它的
   * 内容——上游文档保证 event.input 的就地修改会被真实执行采纳）。
   */
  input: Record<string, unknown>;
  /** 覆盖 deps 里的 isProjectTrusted 快照（每次调用先刷新）。 */
  isProjectTrusted?: () => boolean;
}

export type ToolCallEvaluationResult = { block: true; reason: string } | undefined;

/**
 * fork _evaluateToolPermission + _checkPathBoundary 的合并移植（顺序一致）。
 * 返回 undefined 表示放行（input 可能已被 mutate 替换）。
 */
export async function evaluateToolCall(
  deps: PermissionEngineDeps,
  evaluation: ToolCallEvaluationInput,
): Promise<ToolCallEvaluationResult> {
  if (evaluation.isProjectTrusted) {
    deps.storeHost.noteTrusted(evaluation.isProjectTrusted());
  }
  const input = evaluation.input;
  const context: PermissionContext = {
    sessionId: deps.sessionId,
    cwd: deps.cwd,
    permissionProfile: deps.permissionMode,
    toolName: evaluation.toolName,
    toolCallId: evaluation.toolCallId,
    input,
    // fork 带 agent 声明（Agent frontmatter）；上游后端没有 Agent 切换能力，
    // 不带 agent（tool-gate / path-access 对未声明恒 pass，fork 语义一致）。
  };
  const profile = getPermissionProfile(deps.permissionMode);
  const store = new PermissionStore(deps.storeHost.host);
  const createProvider = (providerId: PermissionProviderId, priority: number) =>
    createToolPermissionProvider(providerId, priority, { store });

  // ── pre 阶段（fork _evaluateToolPermission 第一段）────────────────
  const preProviders = profile.preProviders
    .map((providerId, index) => createProvider(providerId, (index + 1) * 10))
    .filter((provider): provider is PermissionProvider => provider !== undefined);
  const preDecision = await new PermissionRuntime({
    providers: preProviders,
    defaultDecision: { type: "pass" },
  }).evaluate(context);
  const preResult = await applyPermissionDecision(deps, preDecision, input, store);
  if (preResult) return preResult;
  if (preDecision.type === "allow") {
    // fork：pre 决定为 allow 就直接放行——但仍跑路径边界（fork beforeToolCall
    // 的第二段不受 pre allow 影响）。
    return applyPathBoundary(deps, evaluation, profile, input);
  }

  // ── post 阶段（fork _evaluateToolPermission 第二段；缺省 allow）────
  const postProviders = profile.postProviders
    .map((providerId, index) => createProvider(providerId, (index + 1) * 10))
    .filter((provider): provider is PermissionProvider => provider !== undefined);
  const postDecision = await new PermissionRuntime({
    providers: postProviders,
  }).evaluate({ ...context, input });
  const postResult = await applyPermissionDecision(deps, postDecision, input, store);
  if (postResult) return postResult;
  return applyPathBoundary(deps, evaluation, profile, input);
}

/** fork beforeToolCall 第二段：路径边界（文件类工具 cwd 之外的写/敏感读）。 */
async function applyPathBoundary(
  deps: PermissionEngineDeps,
  evaluation: ToolCallEvaluationInput,
  profile: ReturnType<typeof getPermissionProfile>,
  input: Record<string, unknown>,
): Promise<ToolCallEvaluationResult> {
  const request = checkPathBoundary({
    toolName: evaluation.toolName,
    args: evaluation.input,
    cwd: deps.cwd,
    sessionId: deps.sessionId,
    toolCallId: evaluation.toolCallId,
    profile,
  });
  if (!request) return undefined;
  return applyPermissionDecision(
    deps,
    { type: "ask", request },
    input,
    new PermissionStore(deps.storeHost.host),
  );
}

/** fork _applyPermissionDecision 的逐行移植（ask 经 askPermission 落定）。 */
async function applyPermissionDecision(
  deps: PermissionEngineDeps,
  decision: PermissionDecision,
  input: Record<string, unknown>,
  store: PermissionStore,
): Promise<ToolCallEvaluationResult> {
  switch (decision.type) {
    case "deny":
      return { block: true, reason: decision.reason };
    case "ask":
      return applyPermissionDecision(
        deps,
        await askForRequest(deps, decision.request, input, store),
        input,
        store,
      );
    case "mutate":
      replaceInputInPlace(input, decision.input);
      return undefined;
    case "allow":
    case "pass":
      return undefined;
  }
}

/** fork _askPermission 的移植：uiContext + PermissionStore（无 UI fail-closed）。 */
async function askForRequest(
  deps: PermissionEngineDeps,
  request: PermissionRequest,
  input: Record<string, unknown>,
  store: PermissionStore,
): Promise<PermissionDecision> {
  return askPermission({
    request,
    input,
    uiContext: deps.uiContext,
    store,
    // fork：`runner.hasPermissionRequestHandlers() ? (event) => runner.emitPermissionRequest(event)
    // : undefined`——有扩展注册了 permission_request 处理器（pi-hooks 执行 Claude 兼容的
    // PermissionRequest 钩子）时，弹审批卡之前先让它表态；没人注册就不提供。
    emitPermissionRequest: hasPermissionRequestHandlers()
      ? (event) => emitPermissionRequest(event)
      : undefined,
  });
}
