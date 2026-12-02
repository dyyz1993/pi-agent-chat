/**
 * @vitest-environment happy-dom
 *
 * 设置面新分区（第 3 期 PR-G）的渲染冒烟：机器（SSH 配置增删改 + 测连接）、默认空间根目录、
 * 扩展与资源的跳转按钮、外部 Agent 的配置片段（token 只能是占位符）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshProfile } from "../../../src/shared/modules/project";

const mockApiCall = vi.fn();

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: (_ns?: string | string[]) => ({
    t: (key: string, fallback?: unknown, vars?: Record<string, unknown>) => {
      // 和真 i18next 一样：有 fallback 文案就返回文案（插值 {{name}}），没有就返回 key
      if (typeof fallback === "string") {
        return fallback.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars?.[k] ?? ""));
      }
      return key;
    },
  }),
}));

vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  // use-session-store 在 import 时就调 apiClient.onReconnect：要保留原型上的方法，只换掉 call
  const apiClientMock = Object.create(actual.apiClient) as Record<string, unknown>;
  apiClientMock.call = (...args: unknown[]) => mockApiCall(...args);
  return {
    ...actual,
    apiClient: apiClientMock,
  };
});

import { getServerWsUrl } from "../../../src/mainview/lib/api-client";
import { MachinesSection, parseSshArgs } from "../../../src/mainview/components/settings/sections/MachinesSection";
import { DefaultSpaceRow } from "../../../src/mainview/components/settings/sections/DefaultSpaceRow";
import { ExternalAgentsSection } from "../../../src/mainview/components/settings/sections/ExternalAgentsSection";
import { PluginsSection } from "../../../src/mainview/components/settings/sections/ShortPages";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useStatusStore } from "../../../src/mainview/stores/use-status-store";
import { useWorkspaceTabsStore } from "../../../src/mainview/stores/use-workspace-tabs-store";

let profiles: SshProfile[];
let spaceDir: string | null;
let testResult: { ok: boolean; stdout: string; stderr: string; error?: string };

function installApi() {
  mockApiCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "project.listSshProfiles":
        return { profiles };
      case "project.listDetectedSshHosts":
        return { hosts: [{ host: "nas", name: "nas", source: "ssh-config" }] };
      case "project.upsertSshProfile": {
        const now = Date.now();
        const existing = params.id ? profiles.find((p) => p.id === params.id) : undefined;
        const profile: SshProfile = {
          id: existing?.id ?? `sp-${profiles.length + 1}`,
          name: String(params.name),
          host: String(params.host),
          sshArgs: params.sshArgs as string[] | undefined,
          shell: params.shell as string | undefined,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        profiles = existing ? profiles.map((p) => (p.id === profile.id ? profile : p)) : [...profiles, profile];
        return { profile };
      }
      case "project.removeSshProfile":
        profiles = profiles.filter((p) => p.id !== params.profileId);
        return { ok: true };
      case "project.testSshProfile":
        return testResult;
      case "project.getDefaultSpaceDir":
        return { dir: spaceDir, resolved: `/home/u/${spaceDir ?? "pi-space"}/2026-12-02` };
      case "project.setDefaultSpaceDir":
        spaceDir = String(params.dir).trim() || null;
        return { ok: true, resolved: `/home/u/${spaceDir ?? "pi-space"}/2026-12-02` };
      default:
        return { ok: true };
    }
  });
}

beforeEach(() => {
  profiles = [];
  spaceDir = null;
  testResult = { ok: true, stdout: "Linux box 6.1\n", stderr: "" };
  mockApiCall.mockReset();
  installApi();
  useWorkspaceTabsStore.setState({ tabsBySession: {}, activeBySession: {}, hostMounted: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("getServerWsUrl", () => {
  it("points external agents at the API server, not at the vite page port", () => {
    // happy-dom 不让 replaceState 到别的 origin，所以固定用页面自己的 origin
    // dev：页面和 server 不同端口 → 用 VITE_API_TARGET
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_API_TARGET", "http://127.0.0.1:4001");
    expect(getServerWsUrl()).toBe("ws://127.0.0.1:4001");

    // 显式的 ?ws= 优先，保留它的路径、不带 token
    window.history.replaceState(null, "", "http://localhost:3000/?ws=wss%3A%2F%2Fexample.com%2Fws&token=x");
    expect(getServerWsUrl()).toBe("wss://example.com/ws");

    // 非 dev（部署后）：就是页面自己的地址
    vi.stubEnv("DEV", false);
    window.history.replaceState(null, "", "http://localhost:3000/?token=x");
    expect(getServerWsUrl()).toBe("ws://localhost:3000");
  });
});

describe("parseSshArgs", () => {
  it("splits on whitespace and keeps quoted segments", () => {
    expect(parseSshArgs("  -i ~/.ssh/id_x   -p 2222 ")).toEqual(["-i", "~/.ssh/id_x", "-p", "2222"]);
    expect(parseSshArgs(`-o "IdentityFile ~/.ssh/id a" -v`)).toEqual(["-o", "IdentityFile ~/.ssh/id a", "-v"]);
    expect(parseSshArgs("")).toEqual([]);
  });
});

describe("MachinesSection", () => {
  it("lists profiles, and an empty state before any", async () => {
    render(<MachinesSection />);
    await screen.findByTestId("machines-detected");
    expect(screen.queryByTestId("machines-list")).toBeNull(); // 空状态时没有列表容器
    expect(screen.getByTestId("settings-machines").textContent).toContain("还没有添加机器");
  });

  it("validates, then creates with parsed sshArgs, then edits", async () => {
    render(<MachinesSection />);
    await waitFor(() => expect(screen.getByTestId("machines-detected")).toBeTruthy());
    // ~/.ssh/config 里看到的可以一键预填
    fireEvent.click(screen.getByTestId("machines-detected-nas"));
    expect((screen.getByTestId("machines-form-host") as HTMLInputElement).value).toBe("nas");
    expect((screen.getByTestId("machines-form-name") as HTMLInputElement).value).toBe("nas");

    fireEvent.click(screen.getByTestId("machines-form-save"));
    // 名字从 host 预填了，host 也有 → 直接保存成功
    const row = await screen.findByTestId("machines-row-sp-1");
    expect(row.textContent).toContain("nas");
    // 没填 ssh 参数就不传这个字段（服务端 normalizeSshArgs 会给 []）
    const upsert = mockApiCall.mock.calls.find((c) => c[0] === "project.upsertSshProfile");
    expect(upsert![1]).not.toHaveProperty("sshArgs");
    expect(upsert![1]).not.toHaveProperty("shell");

    // 新建第二个：留名字报错；ssh 参数切数组
    fireEvent.click(screen.getByTestId("machines-add"));
    fireEvent.click(screen.getByTestId("machines-form-save"));
    expect(screen.getByTestId("machines-error").textContent).toContain("先给这台机器起个名字");
    fireEvent.change(screen.getByTestId("machines-form-name"), { target: { value: "office mac" } });
    fireEvent.change(screen.getByTestId("machines-form-host"), { target: { value: "mac@office" } });
    fireEvent.change(screen.getByTestId("machines-form-sshargs"), { target: { value: "-i ~/.ssh/id_ed25519 -p 2222" } });
    fireEvent.click(screen.getByTestId("machines-form-save"));
    await waitFor(() => expect(screen.getByTestId("machines-row-sp-2").textContent).toContain("office mac"));
    expect(profiles[1].sshArgs).toEqual(["-i", "~/.ssh/id_ed25519", "-p", "2222"]);
    expect(screen.getByTestId("machines-row-sp-2").textContent).toContain("-i ~/.ssh/id_ed25519 -p 2222");
    expect(screen.queryByTestId("machines-form")).toBeNull();

    // 编辑：表单预填，改名保存
    fireEvent.click(screen.getByTestId("machines-edit-sp-2"));
    expect((screen.getByTestId("machines-form-sshargs") as HTMLInputElement).value).toBe("-i ~/.ssh/id_ed25519 -p 2222");
    fireEvent.change(screen.getByTestId("machines-form-name"), { target: { value: "office mac 2" } });
    fireEvent.click(screen.getByTestId("machines-form-save"));
    await waitFor(() => expect(screen.getByTestId("machines-row-sp-2").textContent).toContain("office mac 2"));
    expect(profiles).toHaveLength(2);
    expect(profiles[1].name).toBe("office mac 2");
  });

  it("shows the connection test outcome and deletes after confirmation", async () => {
    profiles = [
      { id: "sp-1", name: "box", host: "box", createdAt: 1, updatedAt: 1 },
    ];
    render(<MachinesSection />);
    await screen.findByTestId("machines-row-sp-1");

    testResult = { ok: false, stdout: "", stderr: "ssh: connect to host box port 22: Connection refused" };
    fireEvent.click(screen.getByTestId("machines-test-sp-1"));
    const result = await screen.findByTestId("machines-test-result-sp-1");
    expect(result.getAttribute("data-ok")).toBe("false");
    expect(result.textContent).toContain("Connection refused");
    const call = mockApiCall.mock.calls.find((c) => c[0] === "project.testSshProfile");
    expect(call![1]).toEqual({ profileId: "sp-1", remotePath: "~" });

    fireEvent.click(screen.getByTestId("machines-delete-sp-1"));
    const dialog = await screen.findByTestId("machines-delete-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /delete/i }));
    await waitFor(() => expect(screen.queryByTestId("machines-row-sp-1")).toBeNull());
    expect(profiles).toEqual([]);
  });
});

describe("DefaultSpaceRow", () => {
  it("shows the default, then saves a typed root and can go back to default with an empty value", async () => {
    render(<DefaultSpaceRow />);
    await waitFor(() => expect(screen.getByTestId("settings-default-space-configured").textContent).toContain("未设置"));
    expect(screen.getByTestId("settings-default-space-resolved").textContent).toContain("/home/u/pi-space/2026-12-02");

    fireEvent.click(screen.getByTestId("settings-default-space-edit"));
    fireEvent.change(screen.getByTestId("settings-default-space-input"), { target: { value: "~/my-space" } });
    fireEvent.click(screen.getByTestId("settings-default-space-save"));
    await waitFor(() => expect(screen.getByTestId("settings-default-space-configured").textContent).toBe("~/my-space"));
    expect(spaceDir).toBe("~/my-space");
    expect(screen.queryByTestId("settings-default-space-input")).toBeNull();

    fireEvent.click(screen.getByTestId("settings-default-space-edit"));
    fireEvent.change(screen.getByTestId("settings-default-space-input"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("settings-default-space-save"));
    await waitFor(() => expect(screen.getByTestId("settings-default-space-configured").textContent).toContain("未设置"));
    expect(spaceDir).toBeNull();
  });

  it("surfaces a rejected save instead of pretending", async () => {
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "project.getDefaultSpaceDir") return { dir: null, resolved: "/x" };
      if (method === "project.setDefaultSpaceDir") throw new Error("EACCES: permission denied");
      return { ok: true };
    });
    render(<DefaultSpaceRow />);
    await waitFor(() => expect((screen.getByTestId("settings-default-space-edit") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("settings-default-space-edit"));
    fireEvent.change(screen.getByTestId("settings-default-space-input"), { target: { value: "/nope" } });
    fireEvent.click(screen.getByTestId("settings-default-space-save"));
    await waitFor(() => expect(screen.getByTestId("settings-default-space-error").textContent).toContain("EACCES"));
  });
});

describe("PluginsSection（K7：原型里每页有自己的入口，不再有「扩展与资源」跳转页）", () => {
  it("keeps the panel entry inert until a session layout is mounted, and says why", async () => {
    useSessionStore.setState({ activeSessionId: null });
    useWorkspaceTabsStore.setState({ hostMounted: false });
    const onOpenPanel = vi.fn();
    render(<PluginsSection sessionId={null} canOpenPanel={false} onOpenPanel={onOpenPanel} />);
    const row = (await screen.findByTestId("settings-resources-open-plugins")) as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain("resources.needsSession");
    fireEvent.click(row);
    expect(onOpenPanel).not.toHaveBeenCalled();
  });

  it("opens the workspace panel for the active session when the layout is there", async () => {
    const onOpenPanel = vi.fn();
    render(<PluginsSection sessionId="s1" canOpenPanel onOpenPanel={onOpenPanel} />);
    const row = (await screen.findByTestId("settings-resources-open-plugins")) as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    fireEvent.click(row);
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
  });

  it("lists loaded plugins with a switch each and toggles through the status store", async () => {
    useSessionStore.setState({
      activeSessionId: "s1",
      sessionsByProject: {
        "/proj": [{ sessionId: "s1", sessionPath: "/p.jsonl", projectPath: "/proj" }],
      } as never,
    });
    useStatusStore.setState({
      plugins: [
        {
          name: "bash-ext",
          path: "/x/bash-ext",
          enabled: true,
          toolNames: ["bash"],
          commandNames: [],
          channelNames: [],
          eventNames: [],
          permissionProviderNames: [],
          scope: "global",
        },
      ],
    });
    const toggleSpy = vi.spyOn(useStatusStore.getState(), "togglePluginEnabled");
    render(<PluginsSection sessionId="s1" canOpenPanel={false} onOpenPanel={vi.fn()} />);
    const sw = await screen.findByTestId("settings-plugin-switch-bash-ext");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    expect(toggleSpy).toHaveBeenCalledWith("s1", "/proj", "/x/bash-ext");
  });
});

describe("ExternalAgentsSection", () => {
  it("renders MCP and CLI snippets with the placeholder token, never a real one", async () => {
    // 页面地址里带着真 token（?token=…）也不能让它出现在设置面里
    window.history.replaceState(null, "", "/?token=super-secret-token-123#/s/x");
    render(<ExternalAgentsSection />);
    const mcp = await screen.findByTestId("settings-external-mcp");
    const parsed = JSON.parse(mcp.textContent ?? "{}") as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(parsed.mcpServers["pi-agent-chat"].command).toBe("node");
    expect(parsed.mcpServers["pi-agent-chat"].args[0]).toMatch(/cli\/mcp-server\.mjs$/);
    expect(parsed.mcpServers["pi-agent-chat"].env.PI_CHAT_TOKEN).toBe("<AUTH_TOKEN>");
    expect(parsed.mcpServers["pi-agent-chat"].env.PI_CHAT_URL).toMatch(/^wss?:\/\//);
    const cli = screen.getByTestId("settings-external-cli").textContent ?? "";
    expect(cli).toContain("PI_CHAT_TOKEN=<AUTH_TOKEN>");
    expect(cli).toContain("cli/pi-chat.mjs -p");
    const all = screen.getByTestId("settings-external").textContent ?? "";
    expect(all).not.toContain("super-secret-token-123");
    expect(screen.getByTestId("settings-external-mcp-tools").textContent).toContain("snapshot_rollback");
  });
});
