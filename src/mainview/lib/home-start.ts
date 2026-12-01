/**
 * 从首页开始一个会话（会话优先首页第 1 期）：用户在首页输入框按下发送后才建会话。
 *
 * 顺序（每一步都是"上一步成功才做下一步"，失败就把文字留在输入框里让用户重试）：
 *   1. 解析参数：空间（沿用来源会话的项目 / 选的项目 / 默认空间）、智能体、权限、思考、档位、模型；
 *   2. `session.create`（不传 projectPath = 默认空间，服务端会建目录）；
 *   3. 给会话所在的目录开一个项目 tab（已有就复用）并把会话 meta 登记进 store；
 *   4. `agent.start`（带智能体）→ 激活会话（走现有 setActiveSession 的热路径）→ 等 agentReady；
 *   5. 套上参数（权限 / 思考 / 档位 / 模型，best effort）；
 *   6. 把文字放进输入框并发送（走现有 sendMessage，事件流 / 恢复逻辑一行不改）。
 *
 * 依赖全部注入，单测用假实现；真实接线在 App.tsx。
 */
import type { SessionMeta } from "../../shared/modules/project";
import type { HomePermission, HomeSessionParams, HomeTier } from "../stores/use-home-store";

export interface ContextSessionParams {
  permission?: HomePermission;
  thinking?: string;
  tier?: HomeTier;
  model?: string;
}

/** 解析后要落到的位置和参数。 */
export interface ResolvedHomeStart {
  /** null = 默认空间 */
  projectPath: string | null;
  /** 项目 tab 上显示的名字；null = 用目录名 / "默认 · 日期" */
  tabName: string | null;
  agent: string | null;
  permission: HomePermission | null;
  thinking: string | null;
  tier: HomeTier | null;
  model: string | null;
}

export interface HomeStartDeps {
  callApi: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** 来源会话所在的项目目录（继承空间用）；没有就 null */
  getContextProjectPath: (sessionId: string) => string | null;
  /** 来源会话的参数（继承用） */
  getContextParams: (sessionId: string) => ContextSessionParams;
  /** 开 / 复用一个项目的 tab 并激活它（不自动选会话）；返回 tabId */
  openProjectTab: (projectPath: string, name: string) => string;
  /** 默认空间目录在 tab 上叫什么（按当前语言：「默认 · 2026-12-01」） */
  defaultSpaceTabName: (projectPath: string) => string;
  /** 把新会话的 meta 写进 sessionsByProject（setActiveSession 要靠它找到会话） */
  registerSession: (meta: SessionMeta) => void;
  setActiveSession: (sessionId: string) => void;
  /** 等智能体起来；项目启动失败或超时要抛 */
  waitForAgentReady: (sessionId: string, tabId: string) => Promise<void>;
  /** 套参数（权限 / 思考 / 档位 / 模型）；失败只记日志 */
  applyParams: (sessionId: string, projectPath: string, params: ResolvedHomeStart) => Promise<void>;
  setInputText: (text: string) => void;
  sendMessage: () => Promise<void>;
  log: {
    info: (msg: string, ctx?: Record<string, unknown>) => void;
    warn: (msg: string, ctx?: Record<string, unknown>) => void;
  };
}

export interface HomeStartResult {
  sessionId: string;
  projectPath: string;
}

export function resolveHomeStart(
  params: HomeSessionParams,
  context: { projectPath: string | null; params: ContextSessionParams },
): ResolvedHomeStart {
  const projectPath =
    params.space.kind === "project"
      ? params.space.path
      : params.space.kind === "inherit"
        ? context.projectPath
        : null;
  return {
    projectPath,
    tabName: params.space.kind === "project" ? params.space.name : null,
    agent: params.agent,
    permission: params.permission ?? context.params.permission ?? null,
    thinking: params.thinking ?? context.params.thinking ?? null,
    tier: params.tier ?? context.params.tier ?? null,
    model: params.model ?? context.params.model ?? null,
  };
}

function basename(p: string): string {
  return p.split("/").filter(Boolean).pop() ?? p;
}

/**
 * 真实执行。调用方负责把 `starting` / `error` 写进 use-home-store。
 */
export async function startSessionFromHome(
  input: { text: string; contextSessionId: string | null },
  params: HomeSessionParams,
  deps: HomeStartDeps,
): Promise<HomeStartResult> {
  const text = input.text.trim();
  if (!text) throw new Error("Nothing to send");

  const contextProjectPath = input.contextSessionId
    ? deps.getContextProjectPath(input.contextSessionId)
    : null;
  const resolved = resolveHomeStart(params, {
    projectPath: contextProjectPath,
    params: input.contextSessionId ? deps.getContextParams(input.contextSessionId) : {},
  });

  // 2. 建会话：不传 projectPath = 默认空间（目录由服务端建）
  const created = (await deps.callApi("session.create", {
    ...(resolved.projectPath ? { projectPath: resolved.projectPath } : {}),
  })) as { sessionId: string; sessionPath: string; projectPath: string };
  const projectPath = created.projectPath;
  // tab 名：选了项目用项目名；继承的项目用目录名；默认空间用「默认 · 日期」（文案由接线方给）
  const tabName =
    resolved.tabName ??
    (resolved.projectPath ? basename(projectPath) : deps.defaultSpaceTabName(projectPath));
  const tabId = deps.openProjectTab(projectPath, tabName);

  // 3. 登记会话 meta，让 setActiveSession / 侧栏列表能找到它
  const now = Date.now();
  deps.registerSession({
    sessionId: created.sessionId,
    name: "",
    sessionPath: created.sessionPath,
    projectPath,
    parentSessionPath: null,
    delegateParentSessionId: null,
    delegateType: null,
    messageCount: 0,
    firstMessage: "",
    createdAt: now,
    updatedAt: now,
    status: "idle",
  });

  // 4. 起智能体（带智能体）→ 激活 → 等就绪
  await deps.callApi("agent.start", {
    sessionId: created.sessionId,
    projectPath,
    sessionPath: created.sessionPath,
    ...(resolved.agent ? { agent: resolved.agent } : {}),
  });
  deps.setActiveSession(created.sessionId);
  await deps.waitForAgentReady(created.sessionId, tabId);

  // 5. 套参数（失败不影响发送）
  await deps.applyParams(created.sessionId, projectPath, resolved);

  // 6. 发送
  deps.setInputText(text);
  await deps.sendMessage();
  deps.log.info("home start: message sent", { sessionId: created.sessionId, projectPath });
  return { sessionId: created.sessionId, projectPath };
}
