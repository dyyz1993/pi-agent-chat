/**
 * @vitest-environment happy-dom
 *
 * 状态面板顶部的 4 行摘要（第 4 期 K9，照原型）：模型 + 档位 / 扩展数 + 名字 / MCP 已连接 / 机器 + 隔离 or 项目目录。
 * 数据全部来自真实 store，断言每个值都接对了来源。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useStatusStore } from "../../../src/mainview/stores/use-status-store";
import { useTierStore } from "../../../src/mainview/stores/use-tier-store";
import { StatusSummary } from "../../../src/mainview/components/status-panel/StatusSummary";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
  }),
}));

describe("StatusSummary", () => {
  beforeEach(() => {
    useSessionStore.setState({
      currentModel: { provider: "zai", id: "glm-5.4" } as never,
      sessionsByProject: {
        "/proj/.worktrees/feat": [{ sessionId: "s1", sessionPath: "/p.jsonl", projectPath: "/proj/.worktrees/feat" }],
      } as never,
    });
    useTierStore.setState({
      dataBySession: { s1: { tierModels: {}, currentTier: "pro", projectPath: "/proj/.worktrees/feat" } },
    });
    useStatusStore.setState({
      plugins: [
        { name: "run-resume", path: "/x/run-resume", enabled: true, toolNames: [], commandNames: [], channelNames: [], eventNames: [], permissionProviderNames: [], scope: "global" },
        { name: "_host", path: "/x/_host", enabled: true, toolNames: [], commandNames: [], channelNames: [], eventNames: [], permissionProviderNames: [], scope: "global" },
      ],
      mcpServersBySession: {
        s1: [
          { name: "github", status: "connected", toolCount: 3, tools: [], scope: "global" },
          { name: "playwright", status: "error", toolCount: 0, tools: [], scope: "global" },
        ],
      },
    });
  });

  afterEach(cleanup);

  it("shows model + tier, counts only product extensions, counts only connected MCP servers, and flags an isolated worktree", () => {
    render(<StatusSummary sessionId="s1" />);
    expect(screen.getByTestId("status-summary-model").textContent).toContain("glm-5.4");
    expect(screen.getByTestId("status-summary-model").textContent).toContain('summary.tier:{"tier":"tierPro"}');
    // _host 是内部扩展，不计入"扩展 N 个"
    expect(screen.getByTestId("status-summary-extensions").textContent).toContain('summary.count:{"count":1}');
    expect(screen.getByTestId("status-summary-extensions").textContent).toContain("run-resume");
    expect(screen.getByTestId("status-summary-extensions").textContent).not.toContain("_host");
    expect(screen.getByTestId("status-summary-mcp").textContent).toContain('summary.mcpConnected:{"count":1}');
    expect(screen.getByTestId("status-summary-mcp").textContent).toContain("github");
    expect(screen.getByTestId("status-summary-machine").textContent).toContain("home:machine.local");
    expect(screen.getByTestId("status-summary-machine").textContent).toContain("summary.isolatedWorktree");
  });

  it("with no session and no model it still renders the four rows with honest placeholders", () => {
    useSessionStore.setState({ currentModel: null, sessionsByProject: {} } as never);
    useStatusStore.setState({ plugins: [], mcpServersBySession: {} });
    render(<StatusSummary sessionId={null} />);
    expect(screen.getByTestId("status-summary-model").textContent).toContain("summary.noModel");
    expect(screen.getByTestId("status-summary-extensions").textContent).toContain('summary.count:{"count":0}');
    expect(screen.getByTestId("status-summary-mcp").textContent).toContain("summary.mcpNone");
    expect(screen.getByTestId("status-summary-machine").textContent).toContain("summary.noProject");
  });
});
