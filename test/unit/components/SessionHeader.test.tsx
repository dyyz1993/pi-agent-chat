/**
 * @vitest-environment happy-dom
 *
 * 会话头（第 4 期 PR-I）：顶部这一行的单位是会话——标题（点一下改名）、六个胶囊、复制链接、置顶、「＋ 新会话」；
 * 没有项目页签。store 是真的，只 mock RPC 和剪贴板。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../../../src/shared/modules/project";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: (ns?: string | string[]) => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.includes(":")
        ? `${key}${vars ? `:${JSON.stringify(vars)}` : ""}`
        : `${Array.isArray(ns) ? ns[0] : (ns ?? "common")}:${key}${vars ? `:${JSON.stringify(vars)}` : ""}`,
  }),
}));

const mockApiCall = vi.fn();
const mockCopy = vi.fn();
vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  const apiClientMock = Object.create(actual.apiClient) as Record<string, unknown>;
  apiClientMock.call = (...args: unknown[]) => mockApiCall(...args);
  apiClientMock.subscribe = () => Promise.resolve("sub-1");
  return { ...actual, apiClient: apiClientMock };
});
vi.mock("../../../src/mainview/components/chat/preview/use-clipboard", () => ({
  useClipboard: () => ({ copied: false, copy: mockCopy }),
}));

import { SessionHeader } from "../../../src/mainview/components/session-first/SessionHeader";
import { useHomeStore } from "../../../src/mainview/stores/use-home-store";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useStatusStore } from "../../../src/mainview/stores/use-status-store";
import { useAgentStore } from "../../../src/mainview/stores/use-agent-store";

const SESSION: SessionMeta = {
  sessionId: "s1",
  name: "Fix the login bug",
  sessionPath: "/tmp/s1.jsonl",
  projectPath: "/Users/me/code/demo",
  parentSessionPath: null,
  delegateParentSessionId: null,
  delegateType: null,
  messageCount: 2,
  firstMessage: "hi",
  createdAt: 1,
  updatedAt: 2,
  status: "idle",
};

beforeEach(() => {
  mockApiCall.mockReset();
  mockCopy.mockReset();
  mockApiCall.mockResolvedValue({});
  useSessionStore.setState({
    activeSessionId: "s1",
    activeSubsessionId: null,
    sessionsByProject: { "/Users/me/code/demo": [{ ...SESSION }] },
    projectTabs: [{ id: "p1", name: "demo", path: "/Users/me/code/demo" }],
    currentModel: { provider: "mock", id: "mock_model" } as never,
    availableModels: [],
    agentReady: true,
    thinkingLevelBySession: { s1: "medium" },
  } as never);
  useStatusStore.setState({ permissionProfile: "yolo", remoteRuntimeBySession: {} } as never);
  useAgentStore.setState({ currentAgentBySession: { s1: "build" }, agents: [] } as never);
  useHomeStore.setState({ active: false });
});
afterEach(cleanup);

describe("SessionHeader", () => {
  it("shows the session (title + context chips), never a project tab", () => {
    render(<SessionHeader />);
    expect(screen.getByTestId("session-header")).toBeTruthy();
    expect(screen.getByTestId("session-header-title").textContent).toBe("Fix the login bug");
    expect(screen.getByTestId("session-chip-space").textContent).toContain("demo");
    expect(screen.getByTestId("session-chip-machine").textContent).toContain("home:machine.local");
    expect(screen.getByTestId("session-chip-agent").textContent).toContain("home:agent.default");
    expect(screen.getByTestId("session-chip-model").textContent).toContain("mock model");
    expect(screen.getByTestId("session-chip-permission").textContent).toContain("home:more.permissionYolo");
    // 思考胶囊显示的是文案（status:thinkingMedium），点开能换
    expect(screen.getByTestId("session-chip-thinking").textContent).toContain("status:thinkingMedium");
    // 不是隔离 worktree → 没有隔离胶囊
    expect(screen.queryByTestId("session-chip-isolated")).toBeNull();
    expect(screen.queryByTestId("tab-add-project")).toBeNull();
  });

  it("labels an isolated worktree and an SSH machine (with connection tone) with the right chips", () => {
    useSessionStore.setState({
      sessionsByProject: { "/Users/me/code/demo/.pi/worktrees/chat-x": [{ ...SESSION, projectPath: "/Users/me/code/demo/.pi/worktrees/chat-x" }] },
      projectTabs: [{ id: "p2", name: "box", path: "/Users/me/code/demo/.pi/worktrees/chat-x", remote: { runtime: "ssh", profileId: "x", host: "xyz-mac" } } as never],
    } as never);
    useStatusStore.setState({ remoteRuntimeBySession: { s1: { status: "disconnected" } } } as never);
    render(<SessionHeader />);
    expect(screen.getByTestId("session-chip-isolated").textContent).toContain("home:isolated.on");
    const machine = screen.getByTestId("session-chip-machine");
    expect(machine.textContent).toContain("xyz-mac");
    expect(machine.className).toContain("text-status-error");
  });

  it("rename: click the title, Enter commits through the store; Escape cancels", async () => {
    render(<SessionHeader />);
    fireEvent.click(screen.getByTestId("session-header-title"));
    const input = screen.getByTestId("session-header-title-input") as HTMLInputElement;
    expect(input.value).toBe("Fix the login bug");
    fireEvent.change(input, { target: { value: "Login bug — fixed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(useSessionStore.getState().sessionsByProject["/Users/me/code/demo"][0].name).toBe("Login bug — fixed"));
    await waitFor(() => expect(screen.queryByTestId("session-header-title-input")).toBeNull());

    fireEvent.click(screen.getByTestId("session-header-title"));
    const again = screen.getByTestId("session-header-title-input");
    fireEvent.change(again, { target: { value: "discard me" } });
    fireEvent.keyDown(again, { key: "Escape" });
    expect(useSessionStore.getState().sessionsByProject["/Users/me/code/demo"][0].name).toBe("Login bug — fixed");
  });

  it("pin toggles the session's pinned flag; ＋ opens the home with this session as context; copy link points at #/s/<id>", async () => {
    render(<SessionHeader />);
    const pin = screen.getByTestId("session-header-pin");
    expect(pin.getAttribute("data-pinned")).toBe("false");
    fireEvent.click(pin);
    await waitFor(() =>
      expect(useSessionStore.getState().sessionsByProject["/Users/me/code/demo"][0].pinned).toBe(true),
    );
    expect(screen.getByTestId("session-header-pin").getAttribute("data-pinned")).toBe("true");

    fireEvent.click(screen.getByTestId("session-header-copy-link"));
    expect(mockCopy).toHaveBeenCalledTimes(1);
    expect(String(mockCopy.mock.calls[0][0])).toMatch(/#\/s\/s1$/);

    await act(async () => {
      fireEvent.click(screen.getByTestId("session-header-new"));
    });
    expect(useHomeStore.getState().active).toBe(true);
  });

  it("without an active session the bar still renders (title falls back, no context chips)", () => {
    useSessionStore.setState({ activeSessionId: null, sessionsByProject: {} } as never);
    render(<SessionHeader />);
    expect(screen.getByTestId("session-header-title").textContent).toContain("sessionHeader.untitled");
    expect(screen.queryByTestId("session-chip-space")).toBeNull();
    expect(screen.queryByTestId("session-chip-agent")).toBeNull();
  });
});

describe("SessionHeader · switchable chips (relocated from the old sidebar bottom controls, K1)", () => {
  it("agent chip opens a list and switching calls agent.switchAgent + updates the chip", async () => {
    useAgentStore.setState({
      currentAgentBySession: { s1: "build" },
      agents: [{ name: "explore", description: "Read-only exploration", source: "user", filePath: "/x/explore.md" }],
    } as never);
    render(<SessionHeader />);
    fireEvent.click(screen.getByTestId("session-chip-agent"));
    const opt = await screen.findByTestId("session-chip-agent-option-explore");
    expect(opt.textContent).toContain("explore");
    fireEvent.click(opt);
    await waitFor(() =>
      expect(
        mockApiCall.mock.calls.some(
          (c) => c[0] === "agent.switchAgent" && (c[1] as { agentName: string }).agentName === "explore",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.getByTestId("session-chip-agent").textContent).toContain("explore"));
  });

  it("thinking chip lists the levels and calls agent.setThinkingLevel", async () => {
    render(<SessionHeader />);
    fireEvent.click(screen.getByTestId("session-chip-thinking"));
    const opt = await screen.findByTestId("session-chip-thinking-option-high");
    fireEvent.click(opt);
    await waitFor(() =>
      expect(
        mockApiCall.mock.calls.some(
          (c) => c[0] === "agent.setThinkingLevel" && (c[1] as { level: string }).level === "high",
        ),
      ).toBe(true),
    );
  });
});
