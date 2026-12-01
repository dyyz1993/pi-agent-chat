import { useEffect, useCallback, useRef } from "react";
import { useLayoutStore } from "./use-layout-store";
import type { Breakpoint } from "./types";
import { ChatPanel } from "../components/chat/ChatPanel";
import { SessionFirstSidebar } from "../components/session-first/SessionFirstSidebar";
import { SessionHeader } from "../components/session-first/SessionHeader";
import { SessionRail } from "../components/session-first/SessionRail";
import { SidebarBottomControls } from "../components/left-sidebar/SidebarBottomControls";
import { RightSidebar } from "../components/right-sidebar/RightSidebar";
import { DiffOverlay } from "../components/diff/DiffOverlay";
import { CodeExpandOverlay } from "../components/chat/primitives/CodeExpandOverlay";
import { MarkdownExpandOverlay } from "../components/chat/MarkdownExpandOverlay";
import { ConnectionBanner } from "../components/ConnectionBanner";
import { useGitStore } from "../stores/use-git-store";
import { useChatOverlayStore } from "../stores/use-chat-overlay-store";
import { useUnreadStore } from "../stores/use-unread-store";
import { useStatusStore } from "../stores/use-status-store";
import { useRecentSessions } from "../hooks/useRecentSessions";
import { useSessionStore } from "../stores/use-session-store";
import { useWorkspaceTabsStore } from "../stores/use-workspace-tabs-store";
import { WorkspaceTabs } from "../components/workspace/WorkspaceTabs";
import { WorkspacePanel } from "../components/workspace/WorkspacePanel";

interface MainLayoutProps {
  /** 设置面板的入口在侧栏表头（顶部是会话头，没有项目页签——第 4 期 PR-I） */
  onOpenSettings?: () => void;
}

export function MainLayout({ onOpenSettings }: MainLayoutProps) {
  const breakpoint = useLayoutStore((s) => s.breakpoint);
  // 工作区页签（对话 / 面板）：按当前会话记
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activePanel = useWorkspaceTabsStore((s) =>
    activeSessionId ? s.activeBySession[activeSessionId] : undefined,
  );
  const panelRequest = useWorkspaceTabsStore((s) => s.panelRequest);

  // 聊天视图挂着 = 有地方画面板：openStatusPanel(tab) 这类老入口改成落到工作区页签上
  useEffect(() => {
    const store = useWorkspaceTabsStore.getState();
    store.setHostMounted(true);
    return () => useWorkspaceTabsStore.getState().setHostMounted(false);
  }, []);
  useEffect(() => {
    if (!panelRequest || !activeSessionId) return;
    useWorkspaceTabsStore.getState().openPanel(activeSessionId, panelRequest.panel);
  }, [panelRequest, activeSessionId]);
  // 跨项目"最近"：侧栏和折叠后的图标栏共用这一份数据
  const {
    sessions: recentSessions,
    loading: recentLoading,
    truncated: recentTruncated,
  } = useRecentSessions();
  const isUnread = useUnreadStore((s) => s.isUnread);
  const setBreakpoint = useLayoutStore((s) => s.setBreakpoint);
  const contentWidth = useLayoutStore((s) => s.contentWidth);
  const setContentWidth = useLayoutStore((s) => s.setContentWidth);
  const sessionWidth = useLayoutStore((s) => s.sessionWidth);
  const statusWidth = useLayoutStore((s) => s.statusWidth);
  const setSessionWidth = useLayoutStore((s) => s.setSessionWidth);
  const setStatusWidth = useLayoutStore((s) => s.setStatusWidth);

  const sessionPanel = useLayoutStore((s) => s.sessionPanel);
  const statusPanel = useLayoutStore((s) => s.statusPanel);
  const sessionCollapsed = useLayoutStore((s) => s.sessionCollapsed);
  const toggleSessionCollapse = useLayoutStore((s) => s.toggleSessionCollapse);

  const leftResizingRef = useRef(false);
  const rightResizingRef = useRef(false);

  useEffect(() => {
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        setBreakpoint(getBP(w));
        setContentWidth(Math.round(w));
      }
    });
    observer.observe(document.documentElement);
    return () => observer.disconnect();
  }, [setBreakpoint, setContentWidth]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "b") {
        e.preventDefault();
        toggleSessionCollapse();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSessionCollapse]);

  function getBP(w: number): Breakpoint {
    if (w < 640) return "mobile";
    if (w < 1024) return "tablet";
    if (w < 1440) return "desktop";
    return "wide";
  }

  function attachDrag(
    startX: number,
    startWidth: number,
    direction: "left" | "right",
    setter: (w: number) => void,
    resizingRef: React.MutableRefObject<boolean>,
  ) {
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    resizingRef.current = true;

    const sign = direction === "left" ? 1 : -1;

    const onMove = (ev: MouseEvent | TouchEvent) => {
      if (!resizingRef.current) return;
      const clientX = "touches" in ev ? ev.touches[0].clientX : ev.clientX;
      setter(startWidth + sign * (clientX - startX));
    };

    const onTouchMove = (ev: TouchEvent) => {
      ev.preventDefault();
      onMove(ev);
    };

    const onUp = () => {
      resizingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onUp);
  }

  const handleLeftResize = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      e.preventDefault();
      const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
      attachDrag(clientX, sessionWidth, "left", setSessionWidth, leftResizingRef);
    },
    [sessionWidth, setSessionWidth],
  );

  const handleRightResize = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      e.preventDefault();
      const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
      attachDrag(clientX, statusWidth, "right", setStatusWidth, rightResizingRef);
    },
    [statusWidth, setStatusWidth],
  );

  const isMobile = breakpoint === "mobile";
  const isTablet = breakpoint === "tablet";

  const showLeftHandle = sessionPanel === "pinned" && !isMobile && !sessionCollapsed;
  const showRightHandle = statusPanel === "pinned" && !isMobile && !isTablet;

  const handleChatAreaClick = useCallback(() => {
    const store = useLayoutStore.getState();
    if (store.sessionPanel === "visible") store.hideSession();
    if (store.statusPanel === "visible") store.hideStatus();
  }, []);

  const currentDiff = useGitStore((s) => s.currentDiff);
  const overlay = useChatOverlayStore((s) => s.overlay);
  const expandTitle = useChatOverlayStore((s) => s.expandTitle);
  const expandContent = useChatOverlayStore((s) => s.expandContent);
  const closeOverlay = useChatOverlayStore((s) => s.close);

  return (
    <div className="app-shell bg-bg-primary text-text-primary flex flex-col overflow-hidden">
      <ConnectionBanner />
      {/* 顶部不再有项目页签栏（TabBar，第 4 期 PR-I 删掉）：顶部的单位是会话，见下面聊天列里的 SessionHeader */}

      {/* === Body - 5 columns === */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* ---- Mobile drawer backdrop ---- */}
        {isMobile && (sessionPanel === "visible" || statusPanel === "visible") && (
          <div
            className="absolute inset-0 bg-bg-overlay backdrop-blur-sm z-10 animate-in fade-in duration-150"
            onClick={handleChatAreaClick}
          />
        )}

        {/* ---- COL 1: 会话优先侧栏（折叠成 56px 图标栏；手机上是抽屉） ---- */}
        {sessionPanel !== "hidden" && sessionCollapsed && !isMobile && (
          <SessionRail sessions={recentSessions} unread={isUnread} />
        )}
        {sessionPanel !== "hidden" &&
          !sessionCollapsed &&
          (!isMobile || sessionPanel === "visible") && (
            <SessionFirstSidebar
              width={isMobile ? Math.min(320, Math.round(contentWidth * 0.85)) : sessionWidth}
              overlay={sessionPanel === "visible"}
              className={isMobile ? "animate-in slide-in-from-left duration-200" : undefined}
              sessions={recentSessions}
              loading={recentLoading}
              truncated={recentTruncated}
              bottomSlot={<SidebarBottomControls />}
              onOpenSettings={onOpenSettings}
              onCreateAutomation={() => {
                // 新建自动化仍在状态面板的 Loop 段：把它展开、把面板打开
                useStatusStore.getState().expandSection("loop");
                useLayoutStore.getState().openStatusPanel("status");
              }}
            />
          )}

        {/* ---- Left Resize Handle ---- */}
        {showLeftHandle && (
          <div
            className="resize-handle"
            style={{ left: sessionWidth }}
            onMouseDown={handleLeftResize}
            onTouchStart={handleLeftResize}
          >
            <div className="resize-handle-indicator w-0.5 h-8 rounded-full bg-border-secondary/70 transition-all duration-150 mx-auto mt-[50vh] -translate-y-1/2" />
          </div>
        )}

        {/* ---- COL 2: Chat Area (center) ---- */}
        <div
          className="flex-1 min-h-0 flex flex-col overflow-hidden relative min-w-[240px]"
          onClick={handleChatAreaClick}
        >
          {/* 会话头（＋ 新会话 / 标题 / 空间·隔离·机器·智能体·模型·权限·思考 / 复制链接 / 置顶）——原型 v7 renderSession */}
          <SessionHeader />
          {/* 工作区页签条：「对话」+ 面板页签 + 「+」+ 「待处理 N」 */}
          <WorkspaceTabs sessionId={activeSessionId} />
          <div className="relative min-h-0 flex-1">
            {/* 聊天区一直挂着（换到面板页签时只是被盖住：滚动位置、流式、草稿都不丢）。
                外面这层必须是 flex 列：ChatPanel 根节点靠 flex-1 撑满，放在普通块里只有内容那么高
                （2026-12-01 PR-E 实测：聊天区缩成半截、下面一片空） */}
            <div
              className="absolute inset-0 flex flex-col"
              aria-hidden={activePanel !== undefined && activePanel !== "chat" ? true : undefined}
              {...(activePanel !== undefined && activePanel !== "chat" ? { inert: "" } : {})}
            >
              <ChatPanel />
            </div>
            {activePanel !== undefined && activePanel !== "chat" && (
              <div
                className="absolute inset-0 z-10"
                onClick={(e) => e.stopPropagation()}
              >
                <WorkspacePanel panel={activePanel} />
              </div>
            )}
          </div>
          {overlay === "diff" && currentDiff && (
            <div onClick={(e) => e.stopPropagation()}>
              <DiffOverlay />
            </div>
          )}
          {overlay === "expand" && (
            <CodeExpandOverlay open onClose={closeOverlay} title={expandTitle}>
              {expandContent}
            </CodeExpandOverlay>
          )}
          {overlay === "markdown" && <MarkdownExpandOverlay />}
        </div>

        {/* ---- Right Resize Handle ---- */}
        {showRightHandle && (
          <div
            className="resize-handle"
            style={{ right: statusWidth }}
            onMouseDown={handleRightResize}
            onTouchStart={handleRightResize}
          >
            <div className="resize-handle-indicator w-0.5 h-8 rounded-full bg-border-secondary/70 transition-all duration-150 mx-auto mt-[50vh] -translate-y-1/2" />
          </div>
        )}

        {/* ---- COL 3: Right Sidebar ---- */}
        {statusPanel !== "hidden" && (!isMobile || statusPanel === "visible") && (
          <RightSidebar
            width={
              isMobile || isTablet ? Math.min(360, Math.round(contentWidth * 0.85)) : statusWidth
            }
            overlay={statusPanel === "visible"}
            className={isMobile ? "animate-in slide-in-from-right duration-200" : undefined}
          />
        )}
      </div>
    </div>
  );
}
