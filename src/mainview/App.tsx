import { useEffect, useState, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw } from "lucide-react";
import { apiClient, isDesktopLocalMode, resolveAuthToken } from "./lib/api-client";
import { useAppStore } from "./stores/use-app-store";
import { useSessionStore } from "./stores/use-session-store";
import {
  setupProjectStatusSubscription,
  setupSessionRenamedSubscription,
} from "./stores/session-subscriptions";
import { useChatStore } from "./stores/use-chat-store";
import { useGoalStore } from "./stores/use-goal-store";
import { useNotificationStore } from "./stores/use-notification-store";
import { runQuickCreateAutoStart, type QuickCreateAutoStart } from "./lib/quick-create-auto-start";
import { abortPreviousAndTrack } from "./lib/quick-create-registry";
import { createLogger } from "../shared/lib/logger";
import { MainLayout } from "./layouts/MainLayout";
import { ProjectPickerDialog } from "./components/project-picker/ProjectPickerDialog";
import { SshProjectDialog } from "./components/welcome/SshProjectDialog";
import { DiagnosticPanel } from "./components/debug/DiagnosticPanel";
import { useDiagnosticStore } from "./stores/use-diagnostic-store";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoginPage } from "./components/LoginPage";
import { createStartupTrace } from "./lib/startup-monitor";
import { runRestoreFlow } from "./lib/restore-flow";
import { createSessionRouter, type SessionRouter } from "./lib/session-route";
import { openSessionById } from "./lib/session-first-actions";
import { ensureHomeDirLoaded } from "./lib/home-dir";
import { setupUnreadTracking } from "./stores/use-unread-store";
import { useHomeStore } from "./stores/use-home-store";
import { HomeLayout } from "./components/home/HomeLayout";
import { SettingsPanel } from "./components/settings/SettingsPanel";
import type { ProjectTab } from "./types";

function App() {
  const { t } = useTranslation("common");
  const { t: tChat } = useTranslation("chat");
  const log = createLogger("chat");
  const initError = useAppStore((s) => s.initError);
  const ready = useAppStore((s) => s.ready);
  const initializeConnection = useAppStore((s) => s.initializeConnection);
  const addLog = useAppStore((s) => s.addLog);
  const { t: tHome } = useTranslation("home");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sshPickerOpen, setSshPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 首页底部的「档位」「MCP」胶囊：打开设置并直接落到那一页
  const [settingsInitialTab, setSettingsInitialTab] = useState<"models" | "resources" | undefined>(undefined);
  const [projectLoading, setProjectLoading] = useState(false);
  const restoredFlag = useAppStore((s) => s.restored);
  const [restoring, setRestoring] = useState(!useAppStore.getState().restored);
  const addProjectTab = useSessionStore((s) => s.addProjectTab);
  const loadSessionsForProject = useSessionStore((s) => s.loadSessionsForProject);
  const projectTabs = useSessionStore((s) => s.projectTabs);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const homeActive = useHomeStore((s) => s.active);
  const routerRef = useRef<SessionRouter | null>(null);
  // subscribe 回调是注册时闭包，读不到最新的 restoring state——用 ref 同步
  const restoringRef = useRef(restoring);
  restoringRef.current = restoring;
  // 首页：没有任何项目 tab，或用户按了「+」在看新会话的输入框
  const showHome = homeActive || projectTabs.length === 0;

  // 桌面本地模式走 IPC，不需要 token；浏览器端和桌面远程模式仍然要（否则连接会被 401 拒绝）
  const [hasToken, setHasToken] = useState(() => !!resolveAuthToken() || isDesktopLocalMode());
  const [loginError, setLoginError] = useState<string | null>(null);
  const loginTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quickStartAbortRef = useRef<AbortController | null>(null);
  const quickStartTabIdRef = useRef<string | null>(null);
  const handleDiagnosticToggle = useCallback((e: KeyboardEvent) => {
    if (e.ctrlKey && e.shiftKey && e.key === "D") {
      e.preventDefault();
      useDiagnosticStore.getState().toggle();
    }
  }, []);

  useEffect(() => {
    window.addEventListener("keydown", handleDiagnosticToggle);
    return () => window.removeEventListener("keydown", handleDiagnosticToggle);
  }, [handleDiagnosticToggle]);

  useEffect(() => {
    return () => {
      if (loginTimerRef.current) clearTimeout(loginTimerRef.current);
      quickStartAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const quickStartTabId = quickStartTabIdRef.current;
    if (!quickStartTabId) return;
    if (!projectTabs.some((tab) => tab.id === quickStartTabId)) {
      quickStartAbortRef.current?.abort();
      quickStartAbortRef.current = null;
      quickStartTabIdRef.current = null;
    }
  }, [projectTabs]);

  const handleLogin = useCallback(() => {
    setLoginError(null);
    setHasToken(true);

    loginTimerRef.current = setTimeout(() => {
      const currentReady = useAppStore.getState().ready;
      if (!currentReady) {
        localStorage.removeItem("rpc-auth-token");
        setLoginError("连接失败，请检查 Token 是否正确");
        setHasToken(false);
      }
    }, 15000);
  }, []);

  useEffect(() => {
    if (ready && loginTimerRef.current) {
      clearTimeout(loginTimerRef.current);
      loginTimerRef.current = null;
    }
  }, [ready]);

  useEffect(() => {
    if (!hasToken) return;

    let cancelled = false;
    let stopUnreadTracking: (() => void) | null = null;

    const doInit = async () => {
      if (cancelled) return;
      await Promise.all([
        initializeConnection(),
        setupProjectStatusSubscription(),
        setupSessionRenamedSubscription(),
      ]);
      if (cancelled) return;
      // 连上就问一次家目录（侧栏把路径缩成 ~/…、技能/插件的 global/project 归属都要它）
      ensureHomeDirLoaded();
      // 未读：按会话状态迁移记账（随连接生命周期装一次）
      stopUnreadTracking = setupUnreadTracking();
    };

    doInit();

    return () => {
      cancelled = true;
      stopUnreadTracking?.();
      stopUnreadTracking = null;
    };
  }, [initializeConnection, hasToken]);

  useEffect(() => {
    if (!ready || restoredFlag) return;

    let cancelled = false;
    const trace = createStartupTrace("app.restore");
    useAppStore.setState({ restored: true });
    setRestoring(true);

    runRestoreFlow({
      isCancelled: () => cancelled,
      setRestoring,
      addLog,
      callApi: (method, params) => apiClient.call(method as never, params as never),
      loadSessionsForProject,
      addProjectTab,
      setActiveProject: (id, opts) => useSessionStore.getState().setActiveProject(id, opts),
      setActiveSession: (id, skipFetch) =>
        useSessionStore.getState().setActiveSession(id, skipFetch),
      createNewSession: () => useSessionStore.getState().createNewSession(),
      getProjectTabs: () => useSessionStore.getState().projectTabs,
      getLastActiveSessionByProject: () => useSessionStore.getState().lastActiveSessionByProject,
      loadSessionMessages: (sid, opts) => useChatStore.getState().loadSessionMessages(sid, opts),
      log,
      trace,
    });

    return () => {
      cancelled = true;
    };
  }, [ready, addLog, addProjectTab, loadSessionsForProject]);

  // 会话地址（#/s/<id>）：启动时地址栏里带的会话由恢复流程处理（它读同一个 hash）；
  // 之后地址变了（推送打开 / 手输 / 前进后退）就打开那个会话。
  useEffect(() => {
    const router = createSessionRouter(
      {
        getLocationHash: () => window.location.hash,
        replaceHash: (hash) =>
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}${hash}`,
          ),
        onHashChange: (handler) => {
          const listener = () => handler(window.location.hash);
          window.addEventListener("hashchange", listener);
          return () => window.removeEventListener("hashchange", listener);
        },
      },
      {
        onSessionRequested: (sessionId) => {
          void openSessionById(sessionId, (date) => tHome("tab.defaultSpace", { date }));
        },
      },
    );
    routerRef.current = router;
    return () => {
      router.dispose();
      routerRef.current = null;
    };
  }, [tHome]);

  // 任何会话被激活 → 离开首页。restore 期间不算（那时选中的是"恢复出来的会话"，不是
  // 用户按「+」之后的动作；restore 完成后用户点「+」回首页，这之前 activeSessionId 不变，
  // 这条订阅不会误伤）。
  useEffect(() => {
    return useSessionStore.subscribe((state, prev) => {
      if (restoringRef.current) return;
      if (state.activeSessionId && state.activeSessionId !== prev.activeSessionId) {
        useHomeStore.getState().closeHome();
      }
    });
  }, []);

  // 地址栏跟着当前会话走（恢复完成之后才开始，免得把启动时要读的 hash 抹掉）
  useEffect(() => {
    if (restoring) return;
    routerRef.current?.syncActiveSession(activeSessionId);
  }, [restoring, activeSessionId]);

  // 启动期不再需要延迟 1.2s 再调一次 fetchAllProjectsSessionsStatus：
  // project.scanSessions 在加载每个项目 sessions 列表时，会顺带把该 RPC 的 batch 状态
  // 一起返回并写入 sessionStatusMap（见 session-project-actions.ts），
  // 所以活跃项目一加载完就立即拥有正确状态；非活跃项目由 TabBar 立刻拉。
  // 实时变化走 setupProjectStatusSubscription 推送。

  const handleSelectProject = async (
    path: string,
    name: string,
    options?: { quickStart?: QuickCreateAutoStart },
  ) => {
    setProjectLoading(true);

    const prevSessionId = useSessionStore.getState().activeSessionId;
    if (prevSessionId) {
      useSessionStore.getState().cleanupActiveSession(prevSessionId);
    }

    try {
      await apiClient.call("project.open", { path });
      addLog(`Opened project: ${name}`);
    } catch (err) {
      addLog(`Failed to open project: ${err instanceof Error ? err.message : String(err)}`);
    }

    const tabId = `proj-${path.replace(/\//g, "-")}`;
    addProjectTab({ id: tabId, name, path });
    useSessionStore
      .getState()
      .setActiveProject(tabId, options?.quickStart ? { skipAutoSession: true } : undefined);
    addLog(`Loaded project: ${name}`);

    setProjectLoading(false);

    if (options?.quickStart) {
      const controller = abortPreviousAndTrack(quickStartAbortRef);
      quickStartTabIdRef.current = tabId;
      const notifStore = useNotificationStore.getState();
      const startNotifId = notifStore.push({
        message: tChat("quickCreate.started", { name }),
        level: "warning",
        actions: [
          {
            id: "cancel",
            label: t("cancel"),
            onClick: () => controller.abort(),
          },
        ],
      });

      void runQuickCreateAutoStart(
        path,
        name,
        options.quickStart,
        {
          createNewSession: (projectPath) =>
            useSessionStore.getState().createNewSession(projectPath),
          startAgent: (sessionId, projectPath, sessionPath) =>
            apiClient.call("agent.start", {
              sessionId,
              projectPath,
              sessionPath,
            }) as Promise<{ status: "started" | "already_running" }>,
          setInputText: (text) => useChatStore.getState().setInputText(text),
          sendMessage: () => useChatStore.getState().sendMessage(),
          startSetup: (sessionId, objective, options) =>
            useGoalStore.getState().startSetup(sessionId, objective, options),
          submitContract: (sessionId, contract, options) =>
            useGoalStore.getState().submitContract(sessionId, contract, options),
          fetchGoalStatus: async (sessionId, options) => {
            await useGoalStore.getState().fetchStatus(sessionId, {
              force: true,
              signal: options?.signal,
            });
            return useGoalStore.getState().bySession[sessionId]?.status ?? null;
          },
          approveContract: (sessionId, options) =>
            useGoalStore.getState().approveContract(sessionId, options),
          addLog,
        },
        { signal: controller.signal },
      )
        .then((result) => {
          if (startNotifId) notifStore.dismiss(startNotifId);
          if (result.goalStarted) {
            notifStore.push({
              message: tChat("quickCreate.completed", { name }),
              level: "info",
            });
          } else if (/cancel/i.test(result.error ?? "")) {
            notifStore.push({
              message: tChat("quickCreate.cancelled", { name }),
              level: "info",
            });
          } else {
            notifStore.push({
              message: tChat("quickCreate.failed", { error: result.error ?? "" }),
              level: "warning",
            });
          }
        })
        .catch((err) => {
          if (startNotifId) notifStore.dismiss(startNotifId);
          const message = err instanceof Error ? err.message : String(err);
          addLog(`Quick create auto-start failed: ${message}`);
          log.warn("Quick create auto-start failed", { projectPath: path, error: message });
          notifStore.push({
            message: tChat("quickCreate.failed", { error: message }),
            level: "error",
          });
        });
    }
  };

  const handleRemoteProjectOpened = useCallback(
    (tab: ProjectTab) => {
      // 远程目录只在"首页的机器 / 空间胶囊"里有意义（会话还没建）：不管从哪个视图打开的向导，
      // 都回首页、把机器和空间写回去——顶部没有项目页签了，不再"打开项目"（第 4 期 PR-I）
      useHomeStore.getState().openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
      useHomeStore.getState().setParams({
        machine: { kind: "ssh", host: tab.remote?.host ?? "", name: tab.name },
        space: {
          kind: "project",
          path: tab.path,
          name: tab.name,
          runtime: tab.runtime ?? "ssh",
          ...(tab.remote ? { remote: tab.remote } : {}),
        },
        isolated: false,
      });
      addLog(`Remote project picked for the home box: ${tab.name}`);
    },
    [addLog],
  );

  // 选项目 = 选空间：回首页、空间胶囊预选它（原型里没有"打开项目"这回事）。
  // 例外是快捷创建（quickStart）：它本来就是要直接在那个目录里建会话开跑，沿用老路径。
  const handlePickProject = (
    path: string,
    name: string,
    options?: { quickStart?: QuickCreateAutoStart },
  ) => {
    setPickerOpen(false);
    if (options?.quickStart) {
      void handleSelectProject(path, name, options);
      return;
    }
    useHomeStore.getState().openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
    useHomeStore.getState().setParams({ machine: { kind: "local" }, space: { kind: "project", path, name } });
  };

  if (!hasToken) {
    return (
      <ErrorBoundary>
        <LoginPage
          onLogin={handleLogin}
          loginError={loginError}
          onClearError={() => setLoginError(null)}
        />
      </ErrorBoundary>
    );
  }

  if (!ready || restoring || projectLoading) {
    const showRetry = initError && !restoring && !projectLoading;
    return (
      <ErrorBoundary>
        <div className="h-screen flex items-center justify-center bg-bg-primary">
          <div className="text-center">
            {showRetry ? (
              <>
                <div className="text-status-error text-sm font-medium mb-2">
                  {t("connectionFailed")}
                </div>
                <div className="text-text-tertiary text-xs mb-4 max-w-xs">{initError}</div>
                <button
                  onClick={initializeConnection}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-accent hover:bg-accent-hover rounded-lg text-sm text-white transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t("retry")}
                </button>
              </>
            ) : (
              <>
                <div className="inline-block w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin mb-4" />
                <div className="text-text-secondary text-sm">
                  {!ready
                    ? t("connectingRpc")
                    : projectLoading
                      ? t("loadingProject")
                      : t("restoringSession")}
                </div>
              </>
            )}
          </div>
        </div>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <>
        {showHome ? (
          <HomeLayout
            onOpenProjectPicker={() => setPickerOpen(true)}
            onOpenSettings={(tab) => {
              setSettingsInitialTab(tab);
              setSettingsOpen(true);
            }}
            onOpenSshDialog={() => setSshPickerOpen(true)}
          />
        ) : (
          <MainLayout
            onOpenSettings={() => {
              setSettingsInitialTab(undefined);
              setSettingsOpen(true);
            }}
          />
        )}
        {/* 设置面板两个视图共用一份状态（入口在侧栏表头）；顶部没有项目页签，加项目走首页的项目胶囊 */}
        {settingsOpen && (
          <SettingsPanel
            onClose={() => setSettingsOpen(false)}
            initialTab={settingsInitialTab}
            key={settingsInitialTab ?? "default"}
          />
        )}
        <ProjectPickerDialog
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={handlePickProject}
          onOpenRemoteProject={() => setSshPickerOpen(true)}
        />
        <SshProjectDialog
          open={sshPickerOpen}
          onClose={() => setSshPickerOpen(false)}
          onOpened={handleRemoteProjectOpened}
        />
        <DiagnosticPanel />
      </>
    </ErrorBoundary>
  );
}

export default App;
