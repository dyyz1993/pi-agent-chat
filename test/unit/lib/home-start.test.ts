/**
 * 首页"按下发送"这条链路（lib/home-start.ts）：参数怎么解析、步骤的顺序、失败时文字不丢。
 * 依赖全部是假实现；真接线在 session-first-actions.ts（集成 / Playwright 盖）。
 */
import { describe, expect, it, vi } from "vitest";

import {
  REMOTE_START_TIMEOUT_MS,
  resolveHomeStart,
  startSessionFromHome,
  worktreeBranchName,
  type HomeStartDeps,
} from "../../../src/mainview/lib/home-start";
import { DEFAULT_HOME_PARAMS } from "../../../src/mainview/stores/use-home-store";

function makeDeps(overrides: Partial<HomeStartDeps> = {}) {
  const calls: string[] = [];
  const deps: HomeStartDeps = {
    callApi: vi.fn(async (method: string) => {
      calls.push(method);
      if (method === "session.create") {
        return { sessionId: "new-1", sessionPath: "/tmp/new-1.jsonl", projectPath: "/proj" };
      }
      return { status: "started" };
    }),
    getContextProjectPath: vi.fn(() => "/proj"),
    getContextParams: vi.fn(() => ({
      permission: "readonly",
      thinking: "high",
      tier: "pro",
      model: "p/m",
    })),
    openProjectTab: vi.fn((path: string, name: string) => {
      calls.push(`openProjectTab:${path}:${name}`);
      return "tab-1";
    }),
    defaultSpaceTabName: vi.fn((path: string) => `默认 · ${path.split("/").pop()}`),
    isolatedTabLabel: vi.fn((repo: string) => `${repo} · 隔离`),
    createWorktree: vi.fn(async (repoPath: string, branch: string) => {
      calls.push(`createWorktree:${repoPath}:${branch}`);
      return { path: `/Users/x/.pi/worktrees/proj-${branch}`, branch };
    }),
    registerSession: vi.fn(() => {
      calls.push("registerSession");
    }),
    setActiveSession: vi.fn(() => {
      calls.push("setActiveSession");
    }),
    waitForAgentReady: vi.fn(async () => {
      calls.push("waitForAgentReady");
    }),
    applyParams: vi.fn(async () => {
      calls.push("applyParams");
    }),
    setInputText: vi.fn((text: string) => {
      calls.push(`setInputText:${text}`);
    }),
    sendMessage: vi.fn(async () => {
      calls.push("sendMessage");
    }),
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { deps, calls };
}

describe("resolveHomeStart", () => {
  it("inherits the context session's space and params when nothing is picked", () => {
    const resolved = resolveHomeStart(DEFAULT_HOME_PARAMS, {
      projectPath: "/ctx",
      params: { permission: "yolo", thinking: "low", tier: "max", model: "a/b" },
    });
    expect(resolved).toEqual({
      projectPath: "/ctx",
      tabName: null,
      tab: null,
      machine: { kind: "local" },
      isolated: false,
      agent: null,
      permission: "yolo",
      thinking: "low",
      tier: "max",
      model: "a/b",
    });
  });

  it("falls back to the default space when there is no context session", () => {
    const resolved = resolveHomeStart(DEFAULT_HOME_PARAMS, { projectPath: null, params: {} });
    expect(resolved.projectPath).toBeNull();
    expect(resolved.permission).toBeNull();
    expect(resolved.model).toBeNull();
  });

  it("explicit picks win over inheritance", () => {
    const resolved = resolveHomeStart(
      {
        ...DEFAULT_HOME_PARAMS,
        space: { kind: "default" },
        agent: "reviewer",
        permission: "readonly",
        tier: "fast",
      },
      {
        projectPath: "/ctx",
        params: { permission: "yolo", thinking: "high", tier: "max", model: "a/b" },
      },
    );
    expect(resolved.projectPath).toBeNull();
    expect(resolved.agent).toBe("reviewer");
    expect(resolved.permission).toBe("readonly");
    expect(resolved.tier).toBe("fast");
    // 没点的仍沿用
    expect(resolved.thinking).toBe("high");
    expect(resolved.model).toBe("a/b");
  });

  it("isolated only takes effect inside a real project on this Mac", () => {
    // 默认空间：没有仓库可隔离
    expect(
      resolveHomeStart(
        { ...DEFAULT_HOME_PARAMS, space: { kind: "default" }, isolated: true },
        { projectPath: null, params: {} },
      ).isolated,
    ).toBe(false);
    // 项目里：生效
    expect(
      resolveHomeStart(
        {
          ...DEFAULT_HOME_PARAMS,
          space: { kind: "project", path: "/repo", name: "repo" },
          isolated: true,
        },
        { projectPath: null, params: {} },
      ).isolated,
    ).toBe(true);
  });

  it("SSH machine: needs a remote project; isolation is off and the tab carries runtime/remote", () => {
    const remote = {
      runtime: "ssh" as const,
      sshRuntimeKind: "remote-agent-child" as const,
      profileId: "ssh-1",
      host: "nas",
      remotePath: "/srv/app",
      localPath: "/cfg/remote-projects/ssh-abc",
    };
    const machine = { kind: "ssh" as const, host: "nas", name: "nas" };
    // 选了 SSH 机器但空间还是默认 / 本机项目 → 明确拒绝
    expect(() =>
      resolveHomeStart({ ...DEFAULT_HOME_PARAMS, machine }, { projectPath: "/ctx", params: {} }),
    ).toThrow(/remote project/);
    expect(() =>
      resolveHomeStart(
        {
          ...DEFAULT_HOME_PARAMS,
          machine,
          space: { kind: "project", path: "/local", name: "local" },
        },
        { projectPath: null, params: {} },
      ),
    ).toThrow(/remote project/);
    // 远程项目：tab 带 runtime / remote；即便 isolated 勾着也不生效
    const resolved = resolveHomeStart(
      {
        ...DEFAULT_HOME_PARAMS,
        machine,
        isolated: true,
        space: {
          kind: "project",
          path: remote.localPath,
          name: "app",
          runtime: remote.runtime,
          remote,
        },
      },
      { projectPath: null, params: {} },
    );
    expect(resolved.projectPath).toBe(remote.localPath);
    expect(resolved.tab).toEqual({ runtime: "ssh", remote });
    expect(resolved.machine).toEqual(machine);
    expect(resolved.isolated).toBe(false);
  });

  it("worktreeBranchName is a safe git branch name", () => {
    expect(worktreeBranchName(new Date(2026, 11, 1, 9, 5, 3))).toBe("chat-20261201-090503");
    expect(worktreeBranchName()).toMatch(/^chat-\d{8}-\d{6}$/);
  });
});

describe("startSessionFromHome", () => {
  it("creates → opens tab → registers → agent.start (with agent) → activates → waits → applies → sends, in order", async () => {
    const { deps, calls } = makeDeps();
    const result = await startSessionFromHome(
      { text: "  hello there  ", contextSessionId: "ctx-1" },
      { ...DEFAULT_HOME_PARAMS, agent: "reviewer" },
      deps,
    );
    expect(result).toEqual({ sessionId: "new-1", projectPath: "/proj" });
    expect(calls).toEqual([
      "session.create",
      "openProjectTab:/proj:proj",
      "registerSession",
      "agent.start",
      "setActiveSession",
      "waitForAgentReady",
      "applyParams",
      "setInputText:hello there",
      "sendMessage",
    ]);
    expect(deps.callApi).toHaveBeenCalledWith("session.create", { projectPath: "/proj" });
    expect(deps.callApi).toHaveBeenCalledWith("agent.start", {
      sessionId: "new-1",
      projectPath: "/proj",
      sessionPath: "/tmp/new-1.jsonl",
      agent: "reviewer",
    });
    expect(deps.registerSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "new-1", projectPath: "/proj", messageCount: 0 }),
    );
    expect(deps.applyParams).toHaveBeenCalledWith(
      "new-1",
      "/proj",
      expect.objectContaining({
        permission: "readonly",
        thinking: "high",
        tier: "pro",
        model: "p/m",
      }),
    );
  });

  it("omits projectPath for the default space and names the tab 默认 · <date>", async () => {
    const { deps, calls } = makeDeps({
      getContextProjectPath: () => null,
      getContextParams: () => ({}),
    });
    (deps.callApi as ReturnType<typeof vi.fn>).mockImplementation(async (method: string) => {
      calls.push(method);
      if (method === "session.create") {
        return {
          sessionId: "ds-1",
          sessionPath: "/tmp/ds-1.jsonl",
          projectPath: "/Users/x/pi-space/2026-12-01",
        };
      }
      return { status: "started" };
    });
    await startSessionFromHome({ text: "hi", contextSessionId: null }, DEFAULT_HOME_PARAMS, deps);
    expect(deps.callApi).toHaveBeenCalledWith("session.create", {});
    expect(deps.openProjectTab).toHaveBeenCalledWith(
      "/Users/x/pi-space/2026-12-01",
      "默认 · 2026-12-01",
      undefined,
    );
    expect(deps.createWorktree).not.toHaveBeenCalled();
    expect(deps.applyParams).toHaveBeenCalledWith(
      "ds-1",
      "/Users/x/pi-space/2026-12-01",
      expect.objectContaining({ permission: null }),
    );
  });

  it("isolated: creates the worktree first, the session lives in it, the tab is named <repo> · 隔离 (not the long branch)", async () => {
    const { deps, calls } = makeDeps({
      getContextProjectPath: () => "/Users/x/code/proj",
      getContextParams: () => ({}),
    });
    (deps.callApi as ReturnType<typeof vi.fn>).mockImplementation(
      async (method: string, params: { projectPath?: string }) => {
        calls.push(method);
        if (method === "session.create") {
          return {
            sessionId: "wt-1",
            sessionPath: "/tmp/wt-1.jsonl",
            projectPath: params.projectPath ?? "",
          };
        }
        return { status: "started" };
      },
    );
    const result = await startSessionFromHome(
      { text: "hi", contextSessionId: "ctx-1" },
      { ...DEFAULT_HOME_PARAMS, isolated: true },
      deps,
    );
    const branch = (deps.createWorktree as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect((deps.createWorktree as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      "/Users/x/code/proj",
    );
    expect(calls.slice(0, 3)).toEqual([
      `createWorktree:/Users/x/code/proj:${branch}`,
      "session.create",
      `openProjectTab:/Users/x/.pi/worktrees/proj-${branch}:proj · 隔离`,
    ]);
    expect(deps.callApi).toHaveBeenCalledWith("session.create", {
      projectPath: `/Users/x/.pi/worktrees/proj-${branch}`,
    });
    expect(result).toEqual({
      sessionId: "wt-1",
      projectPath: `/Users/x/.pi/worktrees/proj-${branch}`,
      worktree: { path: `/Users/x/.pi/worktrees/proj-${branch}`, branch },
    });
    expect(deps.openProjectTab).toHaveBeenCalledWith(
      `/Users/x/.pi/worktrees/proj-${branch}`,
      "proj · 隔离",
      undefined,
    );
  });

  it("SSH machine: opens the tab with runtime/remote and passes the shadow path through", async () => {
    const remote = {
      runtime: "ssh" as const,
      profileId: "ssh-1",
      host: "nas",
      remotePath: "/srv/app",
      localPath: "/cfg/remote-projects/ssh-abc",
    };
    const { deps } = makeDeps({
      getContextProjectPath: () => null,
      getContextParams: () => ({}),
    });
    (deps.callApi as ReturnType<typeof vi.fn>).mockImplementation(
      async (method: string, params: { projectPath?: string }) => {
        if (method === "session.create") {
          return {
            sessionId: "r-1",
            sessionPath: "/tmp/r-1.jsonl",
            projectPath: params.projectPath ?? "",
          };
        }
        return { status: "started" };
      },
    );
    await startSessionFromHome(
      { text: "hi", contextSessionId: null },
      {
        ...DEFAULT_HOME_PARAMS,
        machine: { kind: "ssh", host: "nas", name: "nas" },
        space: {
          kind: "project",
          path: remote.localPath,
          name: "app",
          runtime: "ssh",
          remote,
        },
      },
      deps,
    );
    expect(deps.createWorktree).not.toHaveBeenCalled();
    expect(deps.callApi).toHaveBeenCalledWith("session.create", { projectPath: remote.localPath });
    expect(deps.openProjectTab).toHaveBeenCalledWith(remote.localPath, "app", {
      runtime: "ssh",
      remote,
    });
    // SSH 机器：agent.start 带长超时（第一次要往远端传运行时）；本机那个用例仍是两参调用
    expect(deps.callApi).toHaveBeenCalledWith(
      "agent.start",
      {
        sessionId: "r-1",
        projectPath: remote.localPath,
        sessionPath: "/tmp/r-1.jsonl",
      },
      { timeoutMs: REMOTE_START_TIMEOUT_MS },
    );
  });

  it("SSH machine without a remote project fails before anything is created", async () => {
    const { deps } = makeDeps();
    await expect(
      startSessionFromHome(
        { text: "hi", contextSessionId: null },
        { ...DEFAULT_HOME_PARAMS, machine: { kind: "ssh", host: "nas", name: "nas" } },
        deps,
      ),
    ).rejects.toThrow(/remote project/);
    expect(deps.callApi).not.toHaveBeenCalled();
    expect(deps.createWorktree).not.toHaveBeenCalled();
  });

  it("does not call agent.start without an agent param (default agent)", async () => {
    const { deps } = makeDeps();
    await startSessionFromHome({ text: "hi", contextSessionId: null }, DEFAULT_HOME_PARAMS, deps);
    expect(deps.callApi).toHaveBeenCalledWith("agent.start", {
      sessionId: "new-1",
      projectPath: "/proj",
      sessionPath: "/tmp/new-1.jsonl",
    });
  });

  it("throws before creating anything on empty text", async () => {
    const { deps } = makeDeps();
    await expect(
      startSessionFromHome({ text: "   ", contextSessionId: null }, DEFAULT_HOME_PARAMS, deps),
    ).rejects.toThrow(/nothing to send/i);
    expect(deps.callApi).not.toHaveBeenCalled();
  });

  it("stops at agent.start failure and never sends", async () => {
    const { deps, calls } = makeDeps({
      callApi: vi.fn(async (method: string) => {
        calls.push(method);
        if (method === "agent.start") throw new Error("agent.start failed: no model");
        return { sessionId: "new-1", sessionPath: "/tmp/new-1.jsonl", projectPath: "/proj" };
      }),
    });
    await expect(
      startSessionFromHome({ text: "hi", contextSessionId: null }, DEFAULT_HOME_PARAMS, deps),
    ).rejects.toThrow(/no model/);
    expect(calls).not.toContain("sendMessage");
    expect(deps.setInputText).not.toHaveBeenCalled();
  });

  it("stops when the agent never becomes ready", async () => {
    const { deps, calls } = makeDeps({
      waitForAgentReady: vi.fn(async () => {
        throw new Error("agent.start timed out");
      }),
    });
    await expect(
      startSessionFromHome({ text: "hi", contextSessionId: null }, DEFAULT_HOME_PARAMS, deps),
    ).rejects.toThrow(/timed out/);
    expect(calls).not.toContain("applyParams");
    expect(calls).not.toContain("sendMessage");
  });
});
