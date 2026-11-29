import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "i18next";

import "../../../src/mainview/lib/i18n";
import { ResourcePanel } from "../../../src/mainview/components/resources-panel/ResourcePanel";
import { apiClient } from "../../../src/mainview/lib/api-client";
import { useLayoutStore } from "../../../src/mainview/layouts/use-layout-store";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useSubagentStore } from "../../../src/mainview/stores/use-subagent-store";

const GLOBAL_AGENTS = "/home/me/.pi/agent/AGENTS.md";
const PROJECT_AGENTS = "/repo/AGENTS.md";
const EXPERT_FILE = "/home/me/.pi/agent/agents/pi-expert.md";
const SKILL_FILE = "/home/me/.agents/skills/a-stock/SKILL.md";

type CallImplementation = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function mockRuntime(impl: Partial<CallImplementation> = {}) {
  const full: CallImplementation = async (method, params) => {
    if (impl[method]) return impl[method]!(method, params);
    switch (method) {
      case "agent.getContextFiles":
        return {
          files: [
            { path: GLOBAL_AGENTS, content: "# global context", scope: "global" },
            { path: PROJECT_AGENTS, content: "# project context", scope: "project" },
          ],
          agentDir: "/home/me/.pi/agent",
          projectPath: "/repo",
        };
      case "agent.getAgents":
        return {
          agents: [
            { name: "build", description: "Build things", source: "builtin", filePath: "" },
            { name: "pi-expert", description: "Pi expert", source: "user", filePath: EXPERT_FILE },
          ],
        };
      case "agent.getSkills":
        return {
          skills: [{ name: "a-stock", description: "stocks", filePath: SKILL_FILE, baseDir: "/x" }],
        };
      case "agent.getCommands":
        return [
          { name: "review", description: "review it", source: "prompt" },
          { name: "bash", description: "bash things", source: "extension" },
        ];
      case "agent.getExtensions":
        return {
          extensions: [
            {
              path: "extensions/bash-ext/index.ts",
              resolvedPath: "/app/extensions/bash-ext/index.ts",
              toolNames: ["bash"],
              commandNames: [],
              channelNames: ["bash"],
            },
          ],
        };
      case "agent.getMcpServers":
        return { servers: [] };
      case "agent.readResourceFile":
        return { path: PROJECT_AGENTS, content: "# project context", size: 16 };
      default:
        throw new Error(`unexpected rpc: ${method}`);
    }
  };
  return vi.spyOn(apiClient, "call").mockImplementation(((
    method: string,
    params: Record<string, unknown>,
  ) => full(method, params)) as never);
}

describe("ResourcePanel", () => {
  const originalOpenStatusPanel = useLayoutStore.getState().openStatusPanel;

  // 组件测试里 i18n 不会自己初始化（setup 只 mock 了 apiClient）；这里显式初始化成英文
  beforeAll(async () => {
    await i18n.init();
    await i18n.changeLanguage("en");
  });

  afterAll(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  beforeEach(() => {
    // apiClient.call 是 setup 里的全局 vi.fn，调用记录跨用例保留：每条用例前清空
    vi.mocked(apiClient.call).mockClear();
    useSessionStore.setState({ activeSessionId: "sess-1" });
    useSubagentStore.setState({ activeSubsessionId: null });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useLayoutStore.setState({ openStatusPanel: originalOpenStatusPanel });
  });

  it("lists the context files and agents of the session, with scope badges", async () => {
    mockRuntime();
    render(<ResourcePanel />);

    await waitFor(() => expect(screen.getByTestId(`resource-item-${PROJECT_AGENTS}`)).toBeTruthy());
    expect(screen.getByTestId(`resource-item-${GLOBAL_AGENTS}`)).toBeTruthy();
    expect(screen.getByTestId(`resource-item-pi-expert`)).toBeTruthy();
    // 全局上下文文件和用户 Agent 都是"全局"徽标，所以会有多枚
    expect(screen.getAllByTestId("resource-scope-global").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("resource-scope-project")).toBeTruthy();
    expect(screen.getByTestId("resource-scope-builtin")).toBeTruthy();
  });

  it("collapsed sections expand on click and show their items", async () => {
    mockRuntime();
    render(<ResourcePanel />);
    await waitFor(() => expect(screen.getByTestId(`resource-item-${GLOBAL_AGENTS}`)).toBeTruthy());
    expect(screen.queryByTestId(`resource-item-${SKILL_FILE}`)).toBeNull();

    fireEvent.click(screen.getByText("Skills"));

    expect(screen.getByTestId(`resource-item-${SKILL_FILE}`)).toBeTruthy();
  });

  it("opening a readable row fetches the file through the runtime and shows its content", async () => {
    const call = mockRuntime();
    render(<ResourcePanel />);
    await waitFor(() => expect(screen.getByTestId(`resource-item-${PROJECT_AGENTS}`)).toBeTruthy());

    fireEvent.click(screen.getByTestId(`resource-item-${PROJECT_AGENTS}`));

    await waitFor(() => expect(screen.getByTestId("resource-viewer-content").textContent).toBe("# project context"));
    expect(call).toHaveBeenCalledWith("agent.readResourceFile", { sessionId: "sess-1", path: PROJECT_AGENTS });

    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(screen.queryByTestId("resource-viewer")).toBeNull();
  });

  it("items without a file (built-in agents) explain instead of calling the runtime", async () => {
    const call = mockRuntime();
    render(<ResourcePanel />);
    await waitFor(() => expect(screen.getByTestId("resource-item-build")).toBeTruthy());

    fireEvent.click(screen.getByTestId("resource-item-build"));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/no file to view/));
    expect(call).not.toHaveBeenCalledWith("agent.readResourceFile", expect.anything());
  });

  it("a rejected read surfaces the runtime's error instead of hanging", async () => {
    mockRuntime({
      "agent.readResourceFile": async () => {
        throw new Error("read_resource_file: not an allowed resource file");
      },
    });
    render(<ResourcePanel />);
    await waitFor(() => expect(screen.getByTestId(`resource-item-${PROJECT_AGENTS}`)).toBeTruthy());

    fireEvent.click(screen.getByTestId(`resource-item-${PROJECT_AGENTS}`));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/not an allowed resource file/));
  });

  it("without an active session it explains and makes no RPC", () => {
    const call = mockRuntime();
    useSessionStore.setState({ activeSessionId: null });
    render(<ResourcePanel />);

    expect(screen.getByTestId("resource-panel").textContent).toMatch(/Open a session/);
    expect(call).not.toHaveBeenCalled();
  });

  it("when the runtime has not started yet it says so instead of showing seven empty sections", async () => {
    mockRuntime({
      "agent.getContextFiles": async () => {
        throw new Error("Agent not started");
      },
      "agent.getAgents": async () => {
        throw new Error("Agent not started");
      },
      "agent.getSkills": async () => {
        throw new Error("Agent not started");
      },
      "agent.getExtensions": async () => {
        throw new Error("Agent not started");
      },
      "agent.getMcpServers": async () => {
        throw new Error("Agent not started");
      },
    });
    render(<ResourcePanel />);

    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/has not started/));
    expect(screen.queryByText("Skills")).toBeNull();
  });

  it("the shortcut buttons open the matching panels", async () => {
    mockRuntime();
    const opened: Array<string | undefined> = [];
    useLayoutStore.setState({ openStatusPanel: (tab) => opened.push(tab) });
    render(<ResourcePanel />);
    await waitFor(() => expect(screen.getByTestId("resource-link-rules")).toBeTruthy());

    fireEvent.click(screen.getByTestId("resource-link-rules"));
    fireEvent.click(screen.getByTestId("resource-link-hooks"));
    fireEvent.click(screen.getByTestId("resource-link-agent"));

    expect(opened).toEqual(["rules", "hooks", "agent"]);
  });
});
