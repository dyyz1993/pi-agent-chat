/**
 * @vitest-environment happy-dom
 *
 * 工作区「插件」独立面板（第 4 期 K10，照原型 v7）：扩展卡 + 开关 + 内嵌插件 UI 面板（沙箱 iframe）；
 * 内部下划线模块（_host / _multi-compaction）不列。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useStatusStore } from "../../../src/mainview/stores/use-status-store";
import { useUiPanelsStore } from "../../../src/mainview/stores/use-ui-panels-store";
import { PluginsPanel } from "../../../src/mainview/components/plugins/PluginsPanel";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
  }),
}));

vi.mock("../../../src/mainview/components/workspace/PluginPanelFrame", () => ({
  PluginPanelFrame: ({ panelId }: { panelId: string }) => (
    <div data-testid={`mock-panel-frame-${panelId}`}>frame:{panelId}</div>
  ),
}));

describe("PluginsPanel (K10 prototype alignment)", () => {
  const loadPanels = vi.fn(async () => []);
  const togglePluginEnabled = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useSessionStore.setState({
      sessionsByProject: {
        "/proj": [{ sessionId: "s1", sessionPath: "/p.jsonl", projectPath: "/proj" }],
      } as never,
    });
    useStatusStore.setState({
      plugins: [
        {
          name: "image-toolbox",
          path: "/ext/image-toolbox",
          enabled: true,
          toolNames: ["resize"],
          commandNames: ["img"],
          channelNames: [],
          eventNames: [],
          permissionProviderNames: [],
          scope: "global",
        },
        {
          name: "run-resume",
          path: "/ext/run-resume",
          enabled: false,
          toolNames: [],
          commandNames: [],
          channelNames: ["resume"],
          eventNames: [],
          permissionProviderNames: [],
          scope: "project",
        },
        {
          name: "_host",
          path: "/ext/_host",
          enabled: true,
          toolNames: [],
          commandNames: [],
          channelNames: [],
          eventNames: [],
          permissionProviderNames: [],
          scope: "global",
        },
      ],
      togglePluginEnabled,
    });
    useUiPanelsStore.setState({
      panelsBySession: {
        s1: [
          {
            id: "plugin:image-toolbox:contrast",
            extension: "image-toolbox",
            panelId: "contrast",
            title: "Contrast",
            html: "<p>ok</p>",
          },
        ],
      },
      load: loadPanels,
    });
  });

  afterEach(cleanup);

  it("renders product plugins with switches, skips internal _ extensions, and embeds declared UI panels when enabled", () => {
    render(<PluginsPanel activeSessionId="s1" />);
    expect(loadPanels).toHaveBeenCalledWith("s1");
    expect(screen.getByTestId("plugin-card-image-toolbox")).toBeTruthy();
    expect(screen.getByTestId("plugin-card-run-resume")).toBeTruthy();
    expect(screen.queryByTestId("plugin-card-_host")).toBeNull();
    expect(screen.getByTestId("mock-panel-frame-plugin:image-toolbox:contrast")).toBeTruthy();

    fireEvent.click(screen.getByTestId("plugin-switch-run-resume"));
    expect(togglePluginEnabled).toHaveBeenCalledWith("s1", "/proj", "/ext/run-resume");
  });

  it("writes only runtime facts on the facts line and never guesses the source from the path", () => {
    render(<PluginsPanel activeSessionId="s1" />);
    const imageToolbox = screen.getByTestId("plugin-card-image-toolbox");
    // 工具 / 命令 / 面板数是真的；没有通道 / 事件就不写
    expect(imageToolbox.textContent).toContain("pluginPanel.tools");
    expect(imageToolbox.textContent).toContain("pluginPanel.commands");
    expect(imageToolbox.textContent).toContain("pluginPanel.hasPanel");
    expect(imageToolbox.textContent).not.toContain("pluginPanel.channels");
    // run-resume 只有通道、没有工具：写通道，不编「0 个工具」
    const runResume = screen.getByTestId("plugin-card-run-resume");
    expect(runResume.textContent).toContain("pluginPanel.channels");
    expect(runResume.textContent).not.toContain("pluginPanel.tools");
    // 来源是按路径猜的（app 自带扩展走 -e 加载，永远猜成"项目级"）：一个字都不写
    const panel = screen.getByTestId("plugins-panel");
    expect(panel.textContent).not.toContain("pluginPanel.scopeGlobal");
    expect(panel.textContent).not.toContain("pluginPanel.scopeProject");
    // 带 UI 面板的排前面（照原型：图片工具箱那种带面板的插件在第一张卡）
    const cards = screen.getAllByTestId(/^plugin-card-/);
    expect(cards[0]).toBe(imageToolbox);
  });

  it("hides embedded panels when the plugin is disabled and shows an honest note with no session", () => {
    useStatusStore.setState((s) => ({
      plugins: s.plugins.map((p) => (p.name === "image-toolbox" ? { ...p, enabled: false } : p)),
    }));
    const { rerender } = render(<PluginsPanel activeSessionId="s1" />);
    expect(screen.queryByTestId("mock-panel-frame-plugin:image-toolbox:contrast")).toBeNull();

    rerender(<PluginsPanel activeSessionId={null} />);
    expect(screen.getByTestId("plugins-panel").textContent).toContain("pluginPanel.needsSession");
  });
});
