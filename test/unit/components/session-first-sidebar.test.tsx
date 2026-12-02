/**
 * @vitest-environment happy-dom
 *
 * 会话优先侧栏的渲染冒烟（首页 / 聊天视图共用的那个组件）：四段都能切、搜索能筛、行上有
 * 状态 / 未读 / 分支 / 子任务展开、行操作菜单能打开。store 和 RPC 全部 mock。
 * 这层抓的是"渲染期就炸"的错误（undefined 属性、hooks 用错），不是浏览器布局。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../../../src/shared/modules/project";

// vi.mock 的工厂会被提升到文件顶部，它引用的东西必须也用 vi.hoisted 声明
const { mockApiCall, mockSubscribe, unread } = vi.hoisted(() => ({
  mockApiCall: vi.fn(),
  mockSubscribe: vi.fn(async () => "sub-1"),
  unread: new Set<string>(["b"]),
}));

vi.mock("react-i18next", () => ({
  // 和真 i18next 一样：不带命名空间的键加上 ns 前缀，带 "ns:key" 的原样返回
  useTranslation: (ns?: string | string[]) => ({
    t: (key: string) =>
      key.includes(":") ? key : `${Array.isArray(ns) ? ns[0] : (ns ?? "common")}:${key}`,
  }),
}));

vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  return {
    ...actual,
    apiClient: {
      call: (...args: unknown[]) => mockApiCall(...args),
      subscribe: (...args: unknown[]) => mockSubscribe(...args),
      unsubscribe: vi.fn(),
    },
  };
});

vi.mock("../../../src/mainview/lib/session-first-actions", () => ({
  openSessionByMeta: vi.fn(async () => {}),
  openSessionById: vi.fn(async () => true),
  registerSessionMeta: vi.fn(),
  tabNameForProjectPath: (p: string) => p.split("/").pop() ?? p,
  projectTabId: (p: string) => `proj-${p}`,
  isDefaultSpacePath: () => false,
}));

const { sessionState, subagentState, layoutState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: "a",
    sessionStatusMap: { a: "idle", b: "streaming", c: "permission" } as Record<string, unknown>,
    sessionsByProject: {} as Record<string, unknown[]>,
    projectTabs: [] as unknown[],
    agentReady: {},
    renameSession: vi.fn(),
    deleteSession: vi.fn(),
    togglePinSession: vi.fn(),
    fetchInitialState: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    cleanupActiveSession: vi.fn(),
    addProjectTab: vi.fn(),
    setActiveProject: vi.fn(),
    setActiveSession: vi.fn(),
    loadSessionsForProject: vi.fn(async () => []),
    insertAfterPinned: (list: unknown[], s: unknown) => [...list, s],
    findSessionProjectPath: () => "/p",
  },
  subagentState: {
    subsessionsByParent: {} as Record<string, unknown[]>,
    activeSubsessionId: null as string | null,
    subagentStatusMap: {} as Record<string, unknown>,
    revealTarget: null as unknown,
    loadSubsessions: vi.fn(async () => []),
    renameSubagent: vi.fn(),
    deleteSubagent: vi.fn(),
  },
  layoutState: {
    breakpoint: "wide",
    sessionPanel: "pinned",
    hideSession: vi.fn(),
    showSession: vi.fn(),
    toggleSession: vi.fn(),
    toggleSessionCollapse: vi.fn(),
    openStatusPanel: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-session-store", () => {
  const useSessionStore = Object.assign(
    (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
    {
      getState: () => sessionState,
      setState: (patch: Partial<typeof sessionState>) => Object.assign(sessionState, patch),
      subscribe: (fn: () => void) => {
        fn();
        return () => {};
      },
    },
  );
  return {
    useSessionStore,
    insertAfterPinned: sessionState.insertAfterPinned,
    findSessionProjectPath: sessionState.findSessionProjectPath,
  };
});

vi.mock("../../../src/mainview/stores/use-subagent-store", () => {
  const useSubagentStore = Object.assign(
    (selector: (s: typeof subagentState) => unknown) => selector(subagentState),
    { getState: () => subagentState },
  );
  return { useSubagentStore };
});

vi.mock("../../../src/mainview/stores/use-notification-store", () => ({
  useNotificationStore: Object.assign(
    (selector: (s: { push: () => void }) => unknown) => selector({ push: vi.fn() }),
    { getState: () => ({ push: vi.fn() }) },
  ),
}));

vi.mock("../../../src/mainview/stores/use-home-store", () => ({
  useHomeStore: Object.assign(
    (selector: (s: { openHome: () => void; closeHome: () => void }) => unknown) =>
      selector({ openHome: vi.fn(), closeHome: vi.fn() }),
    { getState: () => ({ openHome: vi.fn(), closeHome: vi.fn(), active: false }) },
  ),
}));

vi.mock("../../../src/mainview/stores/use-unread-store", () => ({
  useUnreadStore: Object.assign(
    (
      selector: (s: {
        isUnread: (id: string) => boolean;
        unread: Record<string, number>;
      }) => unknown,
    ) =>
      selector({
        isUnread: (id: string) => unread.has(id),
        unread: Object.fromEntries([...unread].map((id) => [id, 1])),
      }),
    { getState: () => ({ isUnread: (id: string) => unread.has(id) }) },
  ),
}));

vi.mock("../../../src/mainview/layouts/use-layout-store", () => ({
  useLayoutStore: Object.assign(
    (selector: (s: typeof layoutState) => unknown) => selector(layoutState),
    {
      getState: () => layoutState,
    },
  ),
}));

vi.mock("../../../src/mainview/components/chat/primitives/useJumpToSession", () => ({
  jumpToSessionById: vi.fn(async () => {}),
}));

import { SessionFirstSidebar } from "../../../src/mainview/components/session-first/SessionFirstSidebar";
import { useRemoteProjectsStore } from "../../../src/mainview/stores/use-remote-projects-store";

function session(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: id,
    name: "",
    sessionPath: `/tmp/${id}.jsonl`,
    projectPath: "/p",
    parentSessionPath: null,
    delegateParentSessionId: null,
    delegateType: null,
    messageCount: 2,
    firstMessage: `first message of ${id}`,
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
    ...extra,
  };
}

const list = [
  session("a", { name: "Alpha session", updatedAt: 30 }),
  session("b", { updatedAt: 20 }),
  session("c", { updatedAt: 10, projectPath: "/q", pinned: true }),
  session("sess_sub_1", {
    delegateParentSessionId: "a",
    firstMessage: "subtask of alpha",
    updatedAt: 5,
  }),
];

function renderSidebar(props: Partial<React.ComponentProps<typeof SessionFirstSidebar>> = {}) {
  return render(
    <SessionFirstSidebar
      width={244}
      overlay={false}
      sessions={list}
      loading={false}
      truncated={false}
      onCreateAutomation={vi.fn()}
      {...props}
    />,
  );
}

describe("SessionFirstSidebar", () => {
  beforeEach(() => {
    mockApiCall.mockReset();
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "git.status") return { branch: "main" };
      if (method === "loop-scheduler.callChannel") return { loops: [], isScheduler: true };
      if (method === "agent.reload") return { ok: true };
      return {};
    });
    sessionState.sessionStatusMap = { a: "idle", b: "streaming", c: "permission" };
    subagentState.subsessionsByParent = {};
    subagentState.revealTarget = null;
  });
  afterEach(() => cleanup());

  it("recent: renders rows (subagent sessions hidden), marks active / unread / branch / pinned", async () => {
    renderSidebar();
    const listEl = screen.getByTestId("session-list");
    // 置顶的 c 在前；子任务 sess_sub_1 不单独成行
    const ids = within(listEl)
      .getAllByTestId(/^recent-session-/)
      .map((el) => el.getAttribute("data-session-id"));
    expect(ids).toEqual(["c", "a", "b"]);
    const rowA = screen.getByTestId("recent-session-a");
    // 行里和悬停卡里都有标题：取第一个
    expect(within(rowA).getAllByText("Alpha session")[0]).toBeInTheDocument();
    expect(rowA.getAttribute("aria-current")).toBe("true");
    expect(within(rowA).queryByTestId("unread-dot")).toBeNull();
    const rowB = screen.getByTestId("recent-session-b");
    expect(within(rowB).getByTestId("unread-dot")).toBeInTheDocument();
    // 状态图标的 aria-label 说明它在跑（转圈）
    expect(rowB.querySelector('[aria-label="home:status.running"]')).not.toBeNull();
    const rowC = screen.getByTestId("recent-session-c");
    expect(rowC.querySelector('[aria-label="home:status.pending"]')).not.toBeNull();
    expect(rowC.querySelector("svg.lucide-pin")).not.toBeNull();
    // 分支名来自 git.status（mock 回 main），等它落到行上
    await waitFor(() =>
      expect(within(rowA).getByTestId("session-branch")).toHaveTextContent("main"),
    );
    expect(within(rowC).getByTestId("session-branch")).toHaveTextContent("main");
  });

  it("clicking a row opens it; the ⋯ menu lists pin / rename / copy / reload / delete", async () => {
    const { openSessionByMeta } = await import("../../../src/mainview/lib/session-first-actions");
    renderSidebar();
    fireEvent.click(screen.getByTestId("recent-session-a"));
    expect(openSessionByMeta).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "a" }),
      expect.any(Function),
    );
    fireEvent.click(screen.getByTestId("session-row-menu-a"));
    const menu = screen.getByTestId("session-row-menu-popover-a");
    expect(within(menu).getByRole("menuitem", { name: "sidebar:pin" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "common:rename" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "sidebar:copyId" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "home:sidebar.reload" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "common:delete" })).toBeInTheDocument();
    // 置顶走 store
    fireEvent.click(within(menu).getByRole("menuitem", { name: "sidebar:pin" }));
    expect(sessionState.togglePinSession).toHaveBeenCalledWith("a");
  });

  it("rename inline and delete with confirmation go through the store", async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId("session-row-menu-a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "common:rename" }));
    const input = screen.getByTestId("recent-session-a").querySelector("input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "New name" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sessionState.renameSession).toHaveBeenCalledWith("a", "New name");

    fireEvent.click(screen.getByTestId("session-row-menu-a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "common:delete" }));
    // ConfirmDialog 弹出（取消，不真删）
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("sidebar:deleteSessionConfirm");
  });

  it("groups: one group per project, newest group first, with branch on the header", async () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId("sidebar-segment-groups"));
    const groups = screen.getAllByTestId("sidebar-session-group");
    expect(groups).toHaveLength(2);
    expect(groups[0].textContent).toContain("p");
    expect(groups[0].textContent).toContain("2");
    expect(groups[1].textContent).toContain("q");
    await waitFor(() => expect(groups[0].textContent).toContain("main"));
  });

  it("filters: chips narrow the list; 子任务 flattens subagent sessions", () => {
    renderSidebar();
    fireEvent.click(screen.getByTestId("sidebar-segment-filters"));
    fireEvent.click(screen.getByTestId("sidebar-filter-pending"));
    expect(
      screen.getAllByTestId(/^recent-session-/).map((el) => el.getAttribute("data-session-id")),
    ).toEqual(["c"]);
    fireEvent.click(screen.getByTestId("sidebar-filter-subtasks"));
    expect(
      screen.getAllByTestId(/^recent-session-/).map((el) => el.getAttribute("data-session-id")),
    ).toEqual(["sess_sub_1"]);
    fireEvent.click(screen.getByTestId("sidebar-filter-unread"));
    expect(
      screen.getAllByTestId(/^recent-session-/).map((el) => el.getAttribute("data-session-id")),
    ).toEqual(["b"]);
  });

  it("search narrows rows and keeps a parent whose subtask matched", () => {
    renderSidebar();
    // 搜索框常驻（原型 v7），没有开关了
    expect(screen.queryByTestId("session-search-toggle")).toBeNull();
    const input = screen.getByTestId("session-search");
    fireEvent.change(input, { target: { value: "first message of b" } });
    expect(
      screen.getAllByTestId(/^recent-session-/).map((el) => el.getAttribute("data-session-id")),
    ).toEqual(["b"]);
    fireEvent.change(input, { target: { value: "subtask of alpha" } });
    expect(
      screen.getAllByTestId(/^recent-session-/).map((el) => el.getAttribute("data-session-id")),
    ).toEqual(["a"]);
    fireEvent.change(input, { target: { value: "nope" } });
    expect(screen.getByText("home:sidebar.noMatch")).toBeInTheDocument();
  });

  it("subagent rows expand under the parent and the reveal target flashes the right one", async () => {
    subagentState.subsessionsByParent = {
      "/tmp/a.jsonl": [
        {
          sessionId: "sub-1",
          sessionPath: "/tmp/sub-1.jsonl",
          description: "explore things",
          instruction: "do it",
          startedAt: Date.now() - 5000,
          agent: "explore",
        },
      ],
    };
    renderSidebar();
    const toggle = screen.getByTestId("session-subagents-toggle-a");
    // 原型的行里只画一个数字 + 机器人图标，文字说明在 aria-label / title 上
    expect(toggle).toHaveTextContent("1");
    expect(toggle.getAttribute("aria-label")).toContain("home:sidebar.subtasksCount");
    fireEvent.click(toggle);
    expect(subagentState.loadSubsessions).toHaveBeenCalledWith("/tmp/a.jsonl");
    const sub = screen.getByTestId("subagent-item-sub-1");
    expect(within(sub).getByText("explore things")).toBeInTheDocument();
    // DelegationBadge 的定位高亮：revealTarget 指向它 → 闪一下（mock 的 store 不会推更新，切一段触发重渲染）
    subagentState.revealTarget = {
      parentSessionPath: "/tmp/a.jsonl",
      subsessionId: "sub-1",
      nonce: 1,
    };
    fireEvent.click(screen.getByTestId("sidebar-segment-groups"));
    fireEvent.click(screen.getByTestId("sidebar-segment-recent"));
    // 切过段之后 DOM 节点是新的，重新查
    await waitFor(() =>
      expect(screen.getByTestId("subagent-item-sub-1").className).toContain("ring-status-info"),
    );
  });

  it("automations: renders loops from the loop store with toggle / delete actions", async () => {
    mockApiCall.mockImplementation(async (method: string, params: { method?: string }) => {
      if (method === "git.status") return { branch: "main" };
      if (method === "loop-scheduler.callChannel") {
        if (params?.method === "getStatus") {
          // 真实形状：{ type:"status", loops }（loops 在顶层，没有 ok）
          return {
            type: "status",
            loops: [
              {
                id: "loop-1",
                isRunning: false,
                lastRun: Date.now() - 86_400_000,
                nextRun: Date.now() + 3_600_000,
                runCount: 4,
                lastError: null,
              },
            ],
          };
        }
        return {
          isScheduler: true,
          loops: [
            {
              id: "loop-1",
              name: "每天跑测试",
              enabled: true,
              cron: "0 9 * * *",
              prompt: "npm test",
              deliverAs: "followUp",
            },
          ],
          isScheduler: true,
        };
      }
      return {};
    });
    renderSidebar();
    fireEvent.click(screen.getByTestId("sidebar-segment-automations"));
    const row = await screen.findByTestId("automation-row-loop-1");
    expect(within(row).getByText("每天跑测试")).toBeInTheDocument();
    expect(within(row).getByText("home:automation.cron.daily")).toBeInTheDocument();
    expect(row.getAttribute("data-enabled")).toBe("true");
    // 第 4 期 K3c：状态不写字（颜色 + 图标），跑过几次 / 上次什么时候收进整行的 title
    expect(row.getAttribute("title")).toContain("home:automation.runs");
    expect(row.getAttribute("title")).toContain("home:automation.enabled");
    expect(within(row).getByTestId("automation-state-loop-1").className).toContain("text-status-success");
    expect(row.textContent).not.toContain("home:automation.enabled");
    expect(screen.getByTestId("automation-create")).toBeInTheDocument();
  });

  it("empty and loading states", () => {
    const { unmount } = renderSidebar({ sessions: [], loading: true });
    expect(screen.getByText("home:sidebar.loading")).toBeInTheDocument();
    unmount();
    renderSidebar({ sessions: [], loading: false });
    expect(screen.getByText("home:sidebar.empty")).toBeInTheDocument();
  });

  it("has the prototype's chrome: brand + ＋新会话, an always-on search box, segmented tabs and a one-line footer (no bottom controls)", () => {
    renderSidebar({ onOpenSettings: vi.fn() });
    const sidebar = screen.getByTestId("session-sidebar");
    expect(within(sidebar).getByTestId("new-session-button").textContent).toContain("home:sidebar.newChat");
    expect(within(sidebar).getByTestId("session-search")).toBeTruthy();
    expect(screen.queryByTestId("session-search-toggle")).toBeNull();
    expect(within(sidebar).getByTestId("sidebar-segment-recent").getAttribute("aria-selected")).toBe("true");
    expect(within(sidebar).getByTestId("sidebar-machines").getAttribute("data-online")).toBe("1");
    expect(within(sidebar).getByTestId("settings-open-btn").textContent).toContain("home:sidebar.settings");
  });
});

describe("SessionRail", () => {
  it("renders recent sessions as circles (pinned first, subtasks hidden) with active / unread / pending marks", async () => {
    const { SessionRail } =
      await import("../../../src/mainview/components/session-first/SessionRail");
    render(<SessionRail sessions={list} unread={(id) => unread.has(id)} />);
    const rail = screen.getByTestId("session-rail");
    const circles = within(rail).getAllByTestId(/^rail-session-/);
    expect(circles.map((el) => el.getAttribute("data-testid"))).toEqual([
      "rail-session-c",
      "rail-session-a",
      "rail-session-b",
    ]);
    expect(screen.getByTestId("rail-session-a").getAttribute("aria-current")).toBe("true");
    expect(
      within(screen.getByTestId("rail-session-b")).getByTestId("rail-unread-dot"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-expand")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rail-session-c"));
    const { openSessionByMeta } = await import("../../../src/mainview/lib/session-first-actions");
    expect(openSessionByMeta).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "c" }));
  });
});

describe("SessionFirstSidebar · machine label (第 4 期 PR-J)", () => {
  const remoteOf = (host: string, localPath: string) => ({
    runtime: "ssh" as const,
    profileId: "prof-1",
    host,
    remotePath: "/Users/xyz/project",
    localPath,
  });

  afterEach(() => {
    useRemoteProjectsStore.setState({ byLocalPath: {}, loading: false });
  });

  it("labels SSH sessions with their machine and local ones as 本机 (prototype v7)", () => {
    useRemoteProjectsStore.setState({
      byLocalPath: { "/q": remoteOf("xyz-mac", "/q") },
    });
    renderSidebar();
    const remote = within(screen.getByTestId("recent-session-c")).getByTestId("session-machine");
    expect(remote.getAttribute("data-remote")).toBe("true");
    expect(remote.textContent).toBe("xyz-mac");
    const local = within(screen.getByTestId("recent-session-a")).getByTestId("session-machine");
    expect(local.getAttribute("data-remote")).toBe("false");
    expect(local.textContent).toBe("home:sidebar.local");
  });
});
