/**
 * @vitest-environment happy-dom
 *
 * 首页输入框下面的参数胶囊（第 1 期 PR-C：机器 / 隔离）：机器列表里有 SSH 机器、选 SSH 后空间只列远程项目并提示
 * 先选项目、隔离胶囊在默认空间 / SSH 机器上不可用、选项目后能切换；chipValueToSpace 把 runtime / remote 带上。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecentProject } from "../../../src/shared/modules/project";

const { mockApiCall, homeStoreRef } = vi.hoisted(() => ({
  mockApiCall: vi.fn(),
  // 真 zustand store（在 vi.mock 工厂里建），这样 setParams 会触发重渲染——和真 store 行为一致
  homeStoreRef: {} as { useHomeStore?: unknown },
}));

vi.mock("react-i18next", () => ({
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
      subscribe: vi.fn(async () => "sub-1"),
      unsubscribe: vi.fn(),
    },
  };
});

vi.mock("../../../src/mainview/lib/home-start", () => ({
  startSessionFromHome: vi.fn(async () => ({ sessionId: "s", projectPath: "/p" })),
}));

vi.mock("../../../src/mainview/lib/session-first-actions", () => ({
  createHomeStartDeps: vi.fn(() => ({})),
  openSessionByMeta: vi.fn(async () => {}),
  registerSessionMeta: vi.fn(),
}));

vi.mock("../../../src/mainview/stores/use-home-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/mainview/stores/use-home-store")>();
  const { create } = await import("zustand");
  const useHomeStore = create<Record<string, unknown>>((set) => ({
    active: true,
    params: { ...actual.DEFAULT_HOME_PARAMS },
    starting: false,
    error: null,
    contextSessionId: null,
    openHome: vi.fn(),
    setParams: (patch: Record<string, unknown>) =>
      set((s) => ({ params: { ...(s.params as object), ...patch } })),
    setStarting: vi.fn(),
    setError: vi.fn(),
    closeHome: vi.fn(),
  }));
  homeStoreRef.useHomeStore = useHomeStore;
  return { ...actual, useHomeStore };
});

vi.mock("../../../src/mainview/stores/use-chat-store", () => ({
  useChatStore: Object.assign(
    (selector: (s: { inputText: string }) => unknown) => selector({ inputText: "" }),
    { getState: () => ({ inputText: "", setInputText: vi.fn() }) },
  ),
}));

vi.mock("../../../src/mainview/stores/use-session-store", () => ({
  useSessionStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({
        availableModelsBySession: {},
        currentModel: null,
        sessionsByProject: {},
        projectTabs: [],
      }),
    { getState: () => ({ sessionsByProject: {}, projectTabs: [] }) },
  ),
  findSessionProjectPath: () => null,
}));

vi.mock("../../../src/mainview/stores/use-agent-store", () => ({
  useAgentStore: (selector: (s: { agents: unknown[] }) => unknown) => selector({ agents: [] }),
}));

vi.mock("../../../src/mainview/stores/use-tier-store", () => ({
  useTierStore: Object.assign((selector: (s: unknown) => unknown) => selector({}), {
    getState: () => ({ getCurrentTierForSession: () => null }),
  }),
}));

vi.mock("../../../src/mainview/components/chat/InputBar", () => ({
  InputBar: () => <div data-testid="chat-input" />,
}));

import { HomeView, chipValueToSpace } from "../../../src/mainview/components/home/HomeView";
import {
  DEFAULT_HOME_PARAMS,
  type HomeSessionParams,
} from "../../../src/mainview/stores/use-home-store";
import type { StoreApi, UseBoundStore } from "zustand";

type HomeStore = UseBoundStore<StoreApi<Record<string, unknown>>>;
const homeStore = () => homeStoreRef.useHomeStore as HomeStore;
const homeParams = () => homeStore().getState().params as HomeSessionParams;

const remote = {
  runtime: "ssh" as const,
  profileId: "ssh-1",
  host: "nas",
  remotePath: "/srv/app",
  localPath: "/cfg/remote-projects/ssh-abc",
};
const recentProjects: RecentProject[] = [
  { path: "/local/repo", name: "repo", lastOpened: 3, pinned: false, sessionCount: 1 },
  {
    path: remote.localPath,
    name: "app-on-nas",
    lastOpened: 2,
    pinned: false,
    sessionCount: 1,
    runtime: "ssh",
    remote,
  },
];

function renderHome(props: Partial<React.ComponentProps<typeof HomeView>> = {}) {
  return render(
    <HomeView
      recent={[]}
      statuses={{}}
      onOpenSession={vi.fn()}
      onOpenProjectPicker={vi.fn()}
      onOpenSshDialog={vi.fn()}
      {...props}
    />,
  );
}

describe("HomeView · machine / isolated chips", () => {
  beforeEach(() => {
    mockApiCall.mockReset();
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "project.listRecent") return { projects: recentProjects };
      if (method === "project.listSshProfiles") return { profiles: [{ host: "nas", name: "NAS" }] };
      return {};
    });
    homeStore().setState({ params: { ...DEFAULT_HOME_PARAMS }, error: null });
  });
  afterEach(() => cleanup());

  it("machine chip lists this Mac, SSH profiles and 'other machine…'", async () => {
    renderHome();
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-machine")).toHaveTextContent("home:machine.local"),
    );
    fireEvent.click(screen.getByTestId("home-chip-machine"));
    const menu = screen.getByTestId("home-chip-machine-menu");
    expect(within(menu).getByRole("option", { name: /home:machine.local/ })).toBeInTheDocument();
    expect(within(menu).getByRole("option", { name: /NAS/ })).toBeInTheDocument();
    expect(within(menu).getByRole("option", { name: "home:machine.other" })).toBeInTheDocument();
  });

  it("picking an SSH machine switches the space chip to that machine's remote projects and asks for a pick", async () => {
    renderHome();
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-machine")).toHaveTextContent("home:machine.local"),
    );
    fireEvent.click(screen.getByTestId("home-chip-machine"));
    fireEvent.click(screen.getByRole("option", { name: /NAS/ }));
    expect(homeParams().machine).toEqual({ kind: "ssh", host: "nas", name: "NAS" });
    expect(homeParams().space).toEqual({ kind: "default" });
    await waitFor(() => expect(screen.getByTestId("home-pick-remote-hint")).toBeInTheDocument());
    // 空间胶囊：只列这台机器上的远程项目 + 浏览远端目录…
    fireEvent.click(screen.getByTestId("home-chip-space"));
    const menu = screen.getByTestId("home-chip-space-menu");
    expect(within(menu).getByRole("option", { name: /app-on-nas/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("option", { name: /^repo/ })).toBeNull();
    expect(within(menu).getByRole("option", { name: "home:machine.browse" })).toBeInTheDocument();
    // 选远程项目 → 空间带上 runtime / remote，提示消失
    fireEvent.click(within(menu).getByRole("option", { name: /app-on-nas/ }));
    expect(homeParams().space).toMatchObject({
      kind: "project",
      path: remote.localPath,
      runtime: "ssh",
      remote,
    });
    await waitFor(() => expect(screen.queryByTestId("home-pick-remote-hint")).toBeNull());
  });

  it("'browse remote directory…' opens the SSH dialog instead of the local picker", async () => {
    const onOpenSshDialog = vi.fn();
    const onOpenProjectPicker = vi.fn();
    renderHome({ onOpenSshDialog, onOpenProjectPicker });
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-machine")).toHaveTextContent("home:machine.local"),
    );
    fireEvent.click(screen.getByTestId("home-chip-machine"));
    fireEvent.click(screen.getByRole("option", { name: /NAS/ }));
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-space")).toHaveTextContent("home:space.default"),
    );
    fireEvent.click(screen.getByTestId("home-chip-space"));
    fireEvent.click(screen.getByRole("option", { name: "home:machine.browse" }));
    expect(onOpenSshDialog).toHaveBeenCalledTimes(1);
    expect(onOpenProjectPicker).not.toHaveBeenCalled();
    // 本机时「其它项目…」开的是本地选择器
    fireEvent.click(screen.getByTestId("home-chip-machine"));
    fireEvent.click(screen.getByRole("option", { name: /home:machine.local/ }));
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-space")).toHaveTextContent("home:space.default"),
    );
    fireEvent.click(screen.getByTestId("home-chip-space"));
    fireEvent.click(screen.getByRole("option", { name: "home:space.other" }));
    expect(onOpenProjectPicker).toHaveBeenCalledTimes(1);
  });

  it("isolated chip: unavailable on the default space and on SSH, toggleable inside a local project", async () => {
    renderHome();
    await waitFor(() =>
      expect(screen.getByTestId("home-chip-isolated")).toHaveTextContent("home:isolated.off"),
    );
    // 默认空间：静态胶囊（点不动）
    expect(screen.getByTestId("home-chip-isolated").tagName).toBe("SPAN");
    // 选本地项目 → 可点，点一下变隔离
    fireEvent.click(screen.getByTestId("home-chip-space"));
    fireEvent.click(screen.getByRole("option", { name: /^repo/ }));
    await waitFor(() => expect(screen.getByTestId("home-chip-isolated").tagName).toBe("BUTTON"));
    fireEvent.click(screen.getByTestId("home-chip-isolated"));
    expect(homeParams().isolated).toBe(true);
    expect(screen.getByTestId("home-chip-isolated")).toHaveTextContent("home:isolated.on");
    // 换到 SSH 机器：隔离被重置、胶囊又点不动
    fireEvent.click(screen.getByTestId("home-chip-machine"));
    fireEvent.click(screen.getByRole("option", { name: /NAS/ }));
    expect(homeParams().isolated).toBe(false);
    await waitFor(() => expect(screen.getByTestId("home-chip-isolated").tagName).toBe("SPAN"));
  });

  it("chipValueToSpace carries runtime / remote for remote projects", () => {
    expect(chipValueToSpace(`project:${remote.localPath}`, recentProjects)).toEqual({
      kind: "project",
      path: remote.localPath,
      name: "app-on-nas",
      runtime: "ssh",
      remote,
    });
    expect(chipValueToSpace("project:/local/repo", recentProjects)).toEqual({
      kind: "project",
      path: "/local/repo",
      name: "repo",
    });
  });
});
