/**
 * 会话优先首页和现有项目 / 会话机制之间的胶水（第 1 期）。
 *
 * 首页只认"会话"，但底下仍是项目 tab + sessionsByProject 这套（ChatPanel / TabBar / 恢复流程都靠它）。
 * 这里的函数负责：给任意目录开 tab、把会话登记进去、从"最近"列表打开一个会话、等智能体就绪。
 * 编排逻辑（建会话 → 起 → 发）在 lib/home-start.ts，单测打那边；这里是薄接线。
 */
import type { ProjectRuntime, RemoteProjectRef, SessionMeta } from "../../shared/modules/project";
import { createLogger } from "../../shared/lib/logger";
import { apiClient } from "./api-client";
import type { HomeStartDeps } from "./home-start";
import { useAppStore } from "../stores/use-app-store";
import { useChatStore } from "../stores/use-chat-store";
import { useHomeStore } from "../stores/use-home-store";
import { useStatusStore } from "../stores/use-status-store";
import { useRemoteProjectsStore } from "../stores/use-remote-projects-store";
import { useTierStore } from "../stores/use-tier-store";
import {
  findSessionProjectPath,
  insertAfterPinned,
  useSessionStore,
} from "../stores/use-session-store";

export function projectTabId(projectPath: string): string {
  return `proj-${projectPath.replace(/\//g, "-")}`;
}

/** 默认空间的目录（~/pi-space/<日期>）：它不是"项目"，不进最近项目列表。 */
export function isDefaultSpacePath(projectPath: string): boolean {
  return /\/pi-space\/\d{4}-\d{2}-\d{2}\/?$/.test(projectPath);
}

function basenameOf(p: string): string {
  return p.split("/").filter(Boolean).pop() ?? p;
}

/** 「默认 · 2026-12-01」这种文案由调用方按当前语言给（home:tab.defaultSpace）；没给就用中文缺省。 */
export type DefaultSpaceLabel = (date: string) => string;
const FALLBACK_DEFAULT_SPACE_LABEL: DefaultSpaceLabel = (date) => `默认 · ${date}`;

/** 一个目录在项目 tab 上叫什么：默认空间「默认 · 2026-12-01」，别的用目录名。 */
export function tabNameForProjectPath(
  projectPath: string,
  defaultSpaceLabel: DefaultSpaceLabel = FALLBACK_DEFAULT_SPACE_LABEL,
): string {
  if (isDefaultSpacePath(projectPath)) {
    return defaultSpaceLabel(basenameOf(projectPath));
  }
  return basenameOf(projectPath);
}

/** SSH 项目的本地影子目录（`<CONFIG_DIR>/remote-projects/ssh-…`）：真正的项目在远端，本地这个目录不进最近项目。 */
export function isRemoteShadowPath(projectPath: string): boolean {
  return /\/remote-projects\/ssh-[^/]+\/?$/.test(projectPath);
}

/**
 * 给一个目录开（或复用）项目 tab 并激活它，不自动挑会话。
 * 和 App.handleSelectProject 做的事一致：先清掉上一个会话的订阅，再 addProjectTab + setActiveProject(skipAutoSession)。
 * SSH 项目把 runtime / remote 一起交给 addProjectTab（已存在的 tab 按 path 合并，保留它的 remote-… id）。
 * 返回实际生效的 tabId（同路径的 tab 已存在时复用它的 id）。
 */
export function openProjectTab(
  projectPath: string,
  name: string,
  tab?: { runtime?: ProjectRuntime; remote?: RemoteProjectRef },
): string {
  const store = useSessionStore.getState();
  const prevSessionId = store.activeSessionId;
  if (prevSessionId) store.cleanupActiveSession(prevSessionId);

  if (!isDefaultSpacePath(projectPath) && !isRemoteShadowPath(projectPath)) {
    void apiClient.call("project.open", { path: projectPath }).catch(() => {});
  }

  const tabId = projectTabId(projectPath);
  store.addProjectTab({
    id: tabId,
    name,
    path: projectPath,
    ...(tab?.runtime ? { runtime: tab.runtime } : {}),
    ...(tab?.remote ? { remote: tab.remote } : {}),
  });
  // 远程项目：记下"这个路径在哪台机器上"，侧栏行 / 会话头的机器标签要用（第 4 期 PR-J）
  if (tab?.remote) useRemoteProjectsStore.getState().remember(projectPath, tab.remote);
  const existing = useSessionStore.getState().projectTabs.find((t) => t.path === projectPath);
  const activeId = existing?.id ?? tabId;
  useSessionStore.getState().setActiveProject(activeId, { skipAutoSession: true });
  return activeId;
}

/** 把一个刚建的会话登记进 sessionsByProject（setActiveSession / 侧栏列表靠它找到会话）。 */
export function registerSessionMeta(meta: SessionMeta): void {
  useSessionStore.setState((s) => {
    const existing = s.sessionsByProject[meta.projectPath] || [];
    if (existing.some((sess) => sess.sessionId === meta.sessionId)) return {};
    return {
      sessionsByProject: {
        ...s.sessionsByProject,
        [meta.projectPath]: insertAfterPinned(existing, meta),
      },
    };
  });
}

/** 等智能体起来（agentReady）；项目启动失败 / 超时就抛，文案给首页显示。 */
export function waitForAgentReady(
  sessionId: string,
  tabId: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const s = useSessionStore.getState();
      if (s.agentReady[sessionId]) {
        resolve();
        return;
      }
      if (s.projectStartFailed[tabId]) {
        reject(new Error(s.projectStartError[tabId] || "agent.start failed"));
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("agent.start timed out"));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

/**
 * 从"最近"列表打开一个会话：它所在目录有 tab 就复用，没有就开一个；会话列表没加载过就加载；
 * 然后 setActiveSession（它会起智能体 / 走热路径）。首页随之关闭。
 */
export async function openSessionByMeta(
  session: SessionMeta,
  defaultSpaceLabel?: DefaultSpaceLabel,
): Promise<void> {
  const state = useSessionStore.getState();
  const tab = state.projectTabs.find((t) => t.path === session.projectPath);
  // 它所在项目的 tab 已经是当前 tab：只换会话（不重跑 setActiveProject，省掉一次列表 / git 刷新）
  if (!tab || state.activeProjectId !== tab.id) {
    openProjectTab(
      session.projectPath,
      tabNameForProjectPath(session.projectPath, defaultSpaceLabel),
    );
  }
  if (!useSessionStore.getState().sessionsByProject[session.projectPath]) {
    await useSessionStore.getState().loadSessionsForProject(session.projectPath);
  }
  // "最近"列表里带来的 meta 先登记，setActiveSession 的 ensureSession 才找得到它
  registerSessionMeta(session);
  useHomeStore.getState().closeHome();
  useSessionStore.getState().setActiveSession(session.sessionId, true);
}

/**
 * 从地址栏（#/s/<id> 或 ?session=<id>）打开一个会话：先查它在哪，再走 openSessionByMeta。
 * 找不到就留在首页并记一条日志。
 */
export async function openSessionById(
  sessionId: string,
  defaultSpaceLabel?: DefaultSpaceLabel,
): Promise<boolean> {
  const lookup = (await apiClient.call("project.findSessionById", { sessionId })) as {
    session: (SessionMeta & { sessionPath: string }) | null;
  };
  const session = lookup.session;
  if (!session) {
    useAppStore.getState().addLog(`Session not found: ${sessionId}`);
    return false;
  }
  await openSessionByMeta(session, defaultSpaceLabel);
  return true;
}

export type IsolatedTabLabel = (repoName: string) => string;
const FALLBACK_ISOLATED_TAB_LABEL: IsolatedTabLabel = (repo) => `${repo} · 隔离`;

/**
 * 首页"按下发送"这条链路的真实接线（lib/home-start.ts 的依赖）。
 * 参数继承和 createNewSession 的尾巴一致：有来源会话就复制它的档位 / 模型配置，没有就按胶囊选的来。
 */
export function createHomeStartDeps(
  defaultSpaceLabel?: DefaultSpaceLabel,
  isolatedTabLabel: IsolatedTabLabel = FALLBACK_ISOLATED_TAB_LABEL,
): HomeStartDeps {
  const contextProjectPath = (sessionId: string) =>
    findSessionProjectPath(useSessionStore.getState(), sessionId);
  return {
    callApi: (method, params, options) =>
      apiClient.call(method as never, params as never, options),
    getContextProjectPath: contextProjectPath,
    getContextParams: (sessionId) => {
      const session = useSessionStore.getState();
      const tierStore = useTierStore.getState();
      const projectPath = contextProjectPath(sessionId) ?? "";
      const tier = tierStore.getCurrentTierForSession(sessionId, projectPath);
      const model =
        session.modelBySession[sessionId] ??
        (sessionId === session.activeSessionId ? session.currentModel : null);
      return {
        permission: useStatusStore.getState().getRememberedPermissionProfile(sessionId),
        thinking: session.thinkingLevelBySession[sessionId],
        tier: tier ?? undefined,
        model: model ? `${model.provider}/${model.id}` : undefined,
      };
    },
    openProjectTab,
    defaultSpaceTabName: (projectPath) => tabNameForProjectPath(projectPath, defaultSpaceLabel),
    isolatedTabLabel,
    // 隔离环境：git.worktreeAdd 在 ~/.pi/worktrees/<仓库>-<分支> 下建 worktree（远程项目不走这里）
    createWorktree: async (repoPath, branch) => {
      const result = (await apiClient.call("git.worktreeAdd", { repoPath, branch })) as {
        worktree: { path: string; branch: string };
      };
      return { path: result.worktree.path, branch: result.worktree.branch };
    },
    registerSession: registerSessionMeta,
    setActiveSession: (sessionId) => useSessionStore.getState().setActiveSession(sessionId, true),
    waitForAgentReady,
    applyParams: async (sessionId, projectPath, resolved) => {
      const log = createLogger("home");
      const tierStore = useTierStore.getState();
      const contextSessionId = useHomeStore.getState().contextSessionId;
      // 档位 / 模型：和 createNewSession 一样，优先整份复制来源会话的档位配置
      try {
        const sourceModels = contextSessionId
          ? useTierStore
              .getState()
              .getTierModelsForSession(contextSessionId, contextProjectPath(contextSessionId) ?? "")
          : null;
        if (sourceModels && Object.keys(sourceModels).length > 0) {
          tierStore.setSessionTierModels(sessionId, projectPath, sourceModels);
        }
        if (resolved.tier) {
          tierStore.setSessionCurrentTier(sessionId, projectPath, resolved.tier);
          await tierStore.switchToTier(resolved.tier, sessionId);
          await tierStore.saveTierModelsForSession(
            sessionId,
            projectPath,
            sourceModels && Object.keys(sourceModels).length > 0
              ? sourceModels
              : tierStore.globalDefaults,
          );
        } else if (resolved.model) {
          await apiClient.call("agent.setModel", { sessionId, model: resolved.model });
          await tierStore.saveSessionTierConfig(sessionId);
        }
      } catch (err) {
        log.warn("home start: tier/model not applied", {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      if (resolved.permission) {
        try {
          await apiClient.call("agent.setPermissionMode", { sessionId, mode: resolved.permission });
          useStatusStore.getState().applyPermissionProfileSnapshot(resolved.permission, sessionId);
        } catch (err) {
          log.warn("home start: permission not applied", {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (resolved.thinking) {
        try {
          await apiClient.call("agent.setThinkingLevel", { sessionId, level: resolved.thinking });
          useSessionStore.getState().setThinkingLevel(resolved.thinking, sessionId);
        } catch (err) {
          log.warn("home start: thinking level not applied", {
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    setInputText: (text) => useChatStore.getState().setInputText(text),
    sendMessage: () => useChatStore.getState().sendMessage(),
    log: createLogger("home"),
  };
}
