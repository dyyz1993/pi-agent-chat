/**
 * 从首页开始一个会话（会话优先首页第 1 期）：用户在首页输入框按下发送后才建会话。
 *
 * 顺序（每一步都是"上一步成功才做下一步"，失败就把文字留在输入框里让用户重试）：
 *   1. 解析参数：空间（沿用来源会话的项目 / 选的项目 / 默认空间）、机器（本机 / SSH）、
 *      隔离环境、智能体、权限、思考、档位、模型；
 *   1b. 隔离环境：先给项目建一个新 git worktree（`git.worktreeAdd`），会话落在 worktree 里；
 *   2. `session.create`（不传 projectPath = 默认空间，服务端会建目录）；
 *   3. 给会话所在的目录开一个项目 tab（已有就复用；SSH 项目带上 runtime / remote）并把会话 meta 登记进 store；
 *   4. `agent.start`（带智能体；SSH 项目由服务端按影子目录识别并起远程运行时）→ 激活会话 → 等 agentReady；
 *   5. 套上参数（权限 / 思考 / 档位 / 模型，best effort）；
 *   6. 把文字放进输入框并发送（走现有 sendMessage，事件流 / 恢复逻辑一行不改）。
 *
 * 依赖全部注入，单测用假实现；真实接线在 session-first-actions.ts。
 */
import type { ProjectRuntime, RemoteProjectRef, SessionMeta } from "../../shared/modules/project";
import type {
  HomeMachine,
  HomePermission,
  HomeSessionParams,
  HomeTier,
} from "../stores/use-home-store";

/** SSH 机器上 `agent.start` 的超时：第一次要把运行时（包 + 依赖闭包 + 扩展）传到远端，之后是秒级。 */
export const REMOTE_START_TIMEOUT_MS = 300_000;

export interface ContextSessionParams {
  permission?: HomePermission;
  thinking?: string;
  tier?: HomeTier;
  model?: string;
}

/** 开项目 tab 时要带的额外信息（SSH 项目的 runtime / remote；本机项目不传）。 */
export interface ProjectTabSpec {
  runtime?: ProjectRuntime;
  remote?: RemoteProjectRef;
}

/** 解析后要落到的位置和参数。 */
export interface ResolvedHomeStart {
  /** null = 默认空间 */
  projectPath: string | null;
  /** 项目 tab 上显示的名字；null = 用目录名 / "默认 · 日期" */
  tabName: string | null;
  /** SSH 项目：tab 和会话都要带的信息 */
  tab: ProjectTabSpec | null;
  machine: HomeMachine;
  /** 真正生效的隔离：要在项目里（默认空间没有仓库可隔离）、且在本机（远程建 worktree 没有本地影子目录） */
  isolated: boolean;
  agent: string | null;
  permission: HomePermission | null;
  thinking: string | null;
  tier: HomeTier | null;
  model: string | null;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
}

export interface HomeStartDeps {
  callApi: (
    method: string,
    params: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => Promise<unknown>;
  /** 来源会话所在的项目目录（继承空间用）；没有就 null */
  getContextProjectPath: (sessionId: string) => string | null;
  /** 来源会话的参数（继承用） */
  getContextParams: (sessionId: string) => ContextSessionParams;
  /** 开 / 复用一个项目的 tab 并激活它（不自动选会话）；返回 tabId */
  openProjectTab: (projectPath: string, name: string, tab?: ProjectTabSpec) => string;
  /** 默认空间目录在 tab 上叫什么（按当前语言：「默认 · 2026-12-01」） */
  defaultSpaceTabName: (projectPath: string) => string;
  /** 隔离环境的 worktree 在 tab 上叫什么（按当前语言：「repo · 隔离」；入参是仓库名） */
  isolatedTabLabel: (repoName: string) => string;
  /** 隔离环境：给项目建一个新 git worktree（git.worktreeAdd），返回 worktree 路径 + 分支 */
  createWorktree: (repoPath: string, branch: string) => Promise<WorktreeInfo>;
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
  /** 隔离环境时的 worktree 信息 */
  worktree?: WorktreeInfo;
}

export const PICK_REMOTE_PROJECT_ERROR = "pick a remote project first";

/** 隔离环境的分支名：`chat-YYYYMMDD-HHMMSS`（git 分支名里只允许安全字符）。 */
export function worktreeBranchName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `chat-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

export function resolveHomeStart(
  params: HomeSessionParams,
  context: { projectPath: string | null; params: ContextSessionParams },
): ResolvedHomeStart {
  const space = params.space;
  const projectPath =
    space.kind === "project" ? space.path : space.kind === "inherit" ? context.projectPath : null;
  const remoteProject = space.kind === "project" && space.remote ? space : null;
  const machine = params.machine;
  // 选了 SSH 机器却没选那台机器上的项目：不能悄悄落到本机或来源会话的目录
  if (machine.kind === "ssh" && !remoteProject) throw new Error(PICK_REMOTE_PROJECT_ERROR);
  const isolated =
    params.isolated && projectPath !== null && machine.kind === "local" && !remoteProject;
  return {
    projectPath,
    tabName: space.kind === "project" ? space.name : null,
    tab:
      remoteProject?.runtime || remoteProject?.remote
        ? { runtime: remoteProject.runtime, remote: remoteProject.remote }
        : null,
    machine,
    isolated,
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

  // 1b. 隔离环境：先建 worktree，会话落在里面
  let projectPath = resolved.projectPath;
  let tabName = resolved.tabName;
  let tab = resolved.tab ?? undefined;
  let worktree: WorktreeInfo | undefined;
  if (resolved.isolated && projectPath) {
    const branch = worktreeBranchName();
    worktree = await deps.createWorktree(projectPath, branch);
    // tab 叫「仓库 · 隔离」而不是「仓库 · 分支」：分支名是 chat-YYYYMMDD-HHMMSS，tab 栏 32 字就截断成
    // "repo-iso***191459"（2026-12-01 Playwright 抓到）；分支在侧栏行和会话头部看得到
    tabName = deps.isolatedTabLabel(basename(projectPath));
    projectPath = worktree.path;
    tab = undefined;
  }

  // 2. 建会话：不传 projectPath = 默认空间（目录由服务端建）
  const created = (await deps.callApi("session.create", {
    ...(projectPath ? { projectPath } : {}),
  })) as { sessionId: string; sessionPath: string; projectPath: string };
  projectPath = created.projectPath;
  // tab 名：选了项目用项目名；继承的项目用目录名；默认空间用「默认 · 日期」（文案由接线方给）
  tabName ??= resolved.projectPath ? basename(projectPath) : deps.defaultSpaceTabName(projectPath);
  const tabId = deps.openProjectTab(projectPath, tabName, tab);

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
  const startParams = {
    sessionId: created.sessionId,
    projectPath,
    sessionPath: created.sessionPath,
    ...(resolved.agent ? { agent: resolved.agent } : {}),
  };
  if (resolved.machine.kind === "ssh") {
    // SSH 机器第一次要把运行时传到远端（几十秒到一分钟），普通的 30 秒 RPC 超时等不到（2026-12-01 真机验收抓到）
    await deps.callApi("agent.start", startParams, { timeoutMs: REMOTE_START_TIMEOUT_MS });
  } else {
    await deps.callApi("agent.start", startParams);
  }
  deps.setActiveSession(created.sessionId);
  await deps.waitForAgentReady(created.sessionId, tabId);

  // 5. 套参数（失败不影响发送）
  await deps.applyParams(created.sessionId, projectPath, resolved);

  // 6. 发送
  deps.setInputText(text);
  await deps.sendMessage();
  deps.log.info("home start: message sent", {
    sessionId: created.sessionId,
    projectPath,
    machine: resolved.machine.kind,
    isolated: resolved.isolated,
  });
  return { sessionId: created.sessionId, projectPath, ...(worktree ? { worktree } : {}) };
}
