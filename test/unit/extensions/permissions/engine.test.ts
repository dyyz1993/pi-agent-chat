import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getPermissionProviderById,
  PermissionStore,
  registerPermissionProvider,
  registerPermissionRequestHandler,
  resetPermissionProviderRegistryForTests,
  resetPermissionRequestHandlersForTests,
} from "../../../../extensions/_compat/permissions";
import {
  createToolPermissionProvider,
  evaluateToolCall,
  getSharedPermissionStoreHost,
  resetSharedPermissionStoreHostsForTests,
  type PermissionEngineDeps,
} from "../../../../extensions/permissions/engine";
import {
  getPermissionMode,
  resetPermissionModeForTests,
  setPermissionMode,
} from "../../../../extensions/permissions/mode-state";

/**
 * 权限引擎的行为测试：两阶段链的顺序与短路、决定到上游返回值的映射、档位
 * 别名、ask（UI 应答）与"记住"语义、路径边界。上游事件接线（tool_call 处理
 * 器、`__app` channel）见 extension-tool-call.test.ts / extension-channel.test.ts。
 */

let projectDir: string;

function makeDeps(overrides: Partial<PermissionEngineDeps> = {}): PermissionEngineDeps {
  const host = getSharedPermissionStoreHost(projectDir);
  return {
    sessionId: "session-1",
    cwd: projectDir,
    // 与扩展接线一致：档位来自 mode-state（fork _permissionMode 语义）
    permissionMode: getPermissionMode(),
    uiContext: null,
    storeHost: host,
    ...overrides,
  };
}

beforeEach(() => {
  resetSharedPermissionStoreHostsForTests();
  resetPermissionModeForTests();
  resetPermissionProviderRegistryForTests();
  resetPermissionRequestHandlersForTests();
  projectDir = mkdtempSync(join(tmpdir(), "pi-perm-engine-"));
});

afterEach(() => {
  resetSharedPermissionStoreHostsForTests();
  resetPermissionModeForTests();
  resetPermissionProviderRegistryForTests();
  resetPermissionRequestHandlersForTests();
  rmSync(projectDir, { recursive: true, force: true });
});

describe("permission engine: two-phase evaluation", () => {
  it("maps deny to the upstream block result", async () => {
    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "rm -rf /tmp/data" },
    });
    // fork: dangerous-command provider 在 normal 档位装配为 action:"ask"——但
    // 无 UI（uiContext null）时 askPermission fail-closed deny。
    expect(result).toEqual({
      block: true,
      reason: 'Permission request "Confirm command" cannot be shown without UI.',
    });
  });

  it("allows safe commands without asking", async () => {
    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "git status" },
    });
    expect(result).toBeUndefined();
  });

  it("short-circuits after a pre allow (post providers not consulted)", async () => {
    // 先记住一条 allow 规则（dangerous-command/command.run 精确匹配）→
    // pre 阶段 stored-decision 直接 allow → post 的 dangerous-command 不再询问。
    const host = getSharedPermissionStoreHost(projectDir);
    host.noteTrusted(true);
    const store = new PermissionStore(host.host);
    await store.addRule({
      provider: "dangerous-command",
      subject: "command.run",
      pattern: "sudo true",
      action: "allow",
    });

    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "sudo true" },
    });
    expect(result).toBeUndefined();
    // 规则确实写入了项目 settings（fork 同路径同格式）
    const settingsPath = join(projectDir, ".pi", "settings.json");
    expect(existsSync(settingsPath)).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).permissions.rules).toHaveLength(1);
  });

  it("short-circuits after a pre deny (post providers not consulted)", async () => {
    registerPermissionProvider("pi-hooks", {
      name: "pi-hooks",
      check: (ctx) => {
        if (ctx.toolName === "bash") return { type: "deny", reason: "Blocked by hook" };
        return { type: "pass" };
      },
    });
    const seenCommands: string[] = [];
    registerPermissionProvider("post-probe", {
      name: "post-probe",
      // post 阶段只有 path-access + dangerous-command；注册表里的自定义 id 若被
      // 咨询说明短路失败。这里用 metadata 不可行，直接断言结果 reason 即可。
      check: (ctx) => {
        seenCommands.push(String(ctx.input.command));
        return { type: "pass" };
      },
    });

    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "git status" },
    });
    expect(result).toEqual({ block: true, reason: "Blocked by hook" });
    expect(seenCommands).toEqual([]);
  });

  it("applies mutate decisions in place and continues to the post phase", async () => {
    registerPermissionProvider("pi-hooks", {
      name: "pi-hooks",
      check: (ctx) => {
        ctx.input.command = "sudo apt install foo";
        return { type: "mutate", input: { ...ctx.input }, reason: "Tool input updated by hook" };
      },
    });

    const input = { command: "echo hello" };
    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input,
    });
    // mutate 后继续 post：替换后的命令是危险命令（sudo），无 UI → fail-closed
    // deny——证明 post 在 mutate 之后跑的是**替换后的输入**。
    expect(result?.block).toBe(true);
    expect(input.command).toBe("sudo apt install foo");
  });

  it("yolo skips dangerous-command asks and allows the command", async () => {
    setPermissionMode("yolo");
    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "rm -rf /tmp/data" },
    });
    expect(result).toBeUndefined();
  });

  it("readonly blocks mutating tools and bash", async () => {
    setPermissionMode("readonly");
    const write = await evaluateToolCall(makeDeps(), {
      toolName: "write",
      toolCallId: "call-1",
      input: { path: "src/app.ts" },
    });
    expect(write).toEqual({
      block: true,
      reason: 'Readonly permission profile blocks mutating tool "write".',
    });
    const bash = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-2",
      input: { command: "git status" },
    });
    expect(bash).toEqual({
      block: true,
      reason: "Readonly permission profile blocks bash commands.",
    });
  });

  it("auto-approver comes from the cross-extension registry and only acts in autopilot", async () => {
    // 模拟 auto-approver 扩展的注册入口（extensions/auto-approver/index.ts 同款）
    registerPermissionProvider("auto-approver", {
      name: "auto-approver",
      check: (ctx) =>
        ctx.permissionProfile === "autopilot"
          ? { type: "allow", reason: "Auto-approved by test provider." }
          : { type: "pass" },
    });
    expect(getPermissionProviderById("auto-approver")?.name).toBe("auto-approver");

    const autopilot = await evaluateToolCall(makeDeps({ permissionMode: "autopilot" }), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "npm install lodash" },
    });
    expect(autopilot).toBeUndefined(); // allow → 放行

    const normal = await evaluateToolCall(makeDeps({ permissionMode: "normal" }), {
      toolName: "bash",
      toolCallId: "call-2",
      input: { command: "npm install lodash" },
    });
    expect(normal).toBeUndefined(); // normal 档位链里没有 auto-approver；安全命令放行
  });

  it("skips registry providers that are not registered (extension disabled)", async () => {
    // pi-hooks 未注册（扩展不在）→ normal 档位的 pre 链跳过该环节，不报错。
    expect(getPermissionProviderById("pi-hooks")).toBeUndefined();
    const result = await evaluateToolCall(makeDeps(), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "git status" },
    });
    expect(result).toBeUndefined();
  });
});

describe("permission engine: ask + remember semantics", () => {
  it("asks via the UI, allows on accept, and does not ask again after remember", async () => {
    // 扩展接线在每次工具调用前刷新信任快照；引擎测试显式模拟可信项目。
    getSharedPermissionStoreHost(projectDir).noteTrusted(true);
    const askedQuestions: Array<{ options: Array<{ label: string }> }> = [];
    let answer: { selected: string[] } | undefined = {
      selected: ["2. Always allow: Exact command"],
    };
    const uiContext = {
      askUserQuestion: async (
        questions: Array<{
          id: string;
          header: string;
          question: string;
          options: Array<{ label: string }>;
        }>,
      ) => {
        askedQuestions.push(questions[0]!);
        return { action: "responded" as const, answers: { permission: answer } };
      },
    };
    const deps = makeDeps({ uiContext });

    // 1) 第一次：询问 → 选 "Always allow" → 规则写入项目 settings → 放行
    const first = await evaluateToolCall(deps, {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "sudo apt install foo" },
    });
    expect(first).toBeUndefined();
    expect(askedQuestions).toHaveLength(1);
    expect(askedQuestions[0]!.options.map((option) => option.label)).toEqual([
      "1. Allow once",
      "2. Always allow: Exact command",
      "3. Deny once",
      "4. Always deny: Exact command",
    ]);
    const settingsPath = join(projectDir, ".pi", "settings.json");
    const rules = JSON.parse(readFileSync(settingsPath, "utf-8")).permissions.rules;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      provider: "dangerous-command",
      subject: "command.run",
      action: "allow",
      scope: "project",
    });

    // 2) 第二次：stored-decision 命中 → 不再询问
    answer = undefined;
    const second = await evaluateToolCall(deps, {
      toolName: "bash",
      toolCallId: "call-2",
      input: { command: "sudo apt install foo" },
    });
    expect(second).toBeUndefined();
    expect(askedQuestions).toHaveLength(1);
  });

  it("blocks when the user answers deny", async () => {
    const uiContext = {
      askUserQuestion: async () => ({
        action: "responded" as const,
        answers: { permission: { selected: ["3. Deny once"] } },
      }),
    };
    const result = await evaluateToolCall(makeDeps({ uiContext }), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "sudo apt install foo" },
    });
    expect(result).toEqual({ block: true, reason: 'User selected "Deny once".' });
  });

  it("denies when the UI is unavailable (fail closed, fork parity)", async () => {
    const result = await evaluateToolCall(makeDeps({ uiContext: null }), {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "sudo apt install foo" },
    });
    expect(result?.block).toBe(true);
  });

  it("downgrades remember rules to session scope for untrusted projects", async () => {
    const settingsDir = join(projectDir, ".pi");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ theme: "dark" }, null, 2));
    const host = getSharedPermissionStoreHost(projectDir);
    // 项目不受信任：addRule 直接降级 session 规则；flush 抛 fork 同文案
    host.noteTrusted(false);
    const deps = makeDeps({
      uiContext: {
        askUserQuestion: async () => ({
          action: "responded" as const,
          answers: { permission: { selected: ["2. Always allow: Exact command"] } },
        }),
      },
    });
    const result = await evaluateToolCall(deps, {
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "sudo apt install foo" },
    });
    expect(result).toBeUndefined();
    // 项目 settings 未被写入
    expect(JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf-8")).theme).toBe(
      "dark",
    );
    expect(
      JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf-8")).permissions,
    ).toBeUndefined();
  });
});

describe("permission engine: path boundary", () => {
  it("asks for writes outside the project and allows on accept", async () => {
    const uiContext = {
      askUserQuestion: async () => ({
        action: "responded" as const,
        answers: { permission: { selected: ["1. Allow once"] } },
      }),
    };
    const result = await evaluateToolCall(makeDeps({ uiContext }), {
      toolName: "write",
      toolCallId: "call-1",
      input: { path: "/etc/foo/bar.txt" },
    });
    expect(result).toBeUndefined();
  });

  it("denies out-of-project writes when the UI is unavailable", async () => {
    const result = await evaluateToolCall(makeDeps({ uiContext: null }), {
      toolName: "write",
      toolCallId: "call-1",
      input: { path: "/etc/foo/bar.txt" },
    });
    expect(result?.block).toBe(true);
  });

  it("skips the boundary when the profile sets skipPathBoundaryApproval", async () => {
    setPermissionMode("yolo");
    const result = await evaluateToolCall(makeDeps({ uiContext: null }), {
      toolName: "write",
      toolCallId: "call-1",
      input: { path: "/etc/foo/bar.txt" },
    });
    expect(result).toBeUndefined();
  });
});

describe("permission engine: provider assembly", () => {
  it("assembles chain providers by (index+1)*10 priority (fork parity)", () => {
    const host = getSharedPermissionStoreHost(projectDir);
    const store = new PermissionStore(host.host);
    const gate = createToolPermissionProvider("tool-gate", 10, { store });
    const stored = createToolPermissionProvider("stored-decision", 20, { store });
    const dangerous = createToolPermissionProvider("dangerous-command", 50, { store });
    expect(gate?.name).toBe("tool-gate");
    expect(stored?.name).toBe("stored-decision");
    expect(dangerous?.name).toBe("dangerous-command");
    expect(dangerous?.priority).toBe(50);
  });

  it("returns undefined for file-time-guard (extension-level interception, fork parity)", () => {
    const host = getSharedPermissionStoreHost(projectDir);
    const store = new PermissionStore(host.host);
    expect(createToolPermissionProvider("file-time-guard", 10, { store })).toBeUndefined();
  });
});

describe("permission mode state (fork _permissionMode semantics)", () => {
  it("defaults to normal and normalizes aliases", () => {
    expect(getPermissionMode()).toBe("normal");
    expect(setPermissionMode("dontAsk")).toEqual({ ok: true, mode: "yolo" });
    expect(getPermissionMode()).toBe("yolo");
    expect(setPermissionMode("acceptEdits")).toEqual({ ok: true, mode: "normal" });
    expect(getPermissionMode()).toBe("normal");
  });

  it("rejects invalid modes with the fork rpc-mode error shape", () => {
    const result = setPermissionMode("bogus");
    expect(result).toEqual({
      ok: false,
      error:
        'Invalid permission mode: "bogus". Valid modes: normal, autopilot, readonly, yolo, auto, acceptEdits, dontAsk, always-allow, always-deny',
    });
    expect(getPermissionMode()).toBe("normal");
  });
});

describe("permission request handlers (fork permission_request event)", () => {
  function uiSpy(answer: "allow" | "deny" = "allow") {
    const calls: Array<{ question: string }> = [];
    const uiContext = {
      askUserQuestion: async (questions: Array<{ question: string }>) => {
        calls.push(questions[0]!);
        return {
          action: "responded" as const,
          answers: {
            permission: { selected: [answer === "allow" ? "1. Allow once" : "3. Deny once"] },
          },
        };
      },
    };
    return { calls, uiContext };
  }

  const dangerousCall = {
    toolName: "bash",
    toolCallId: "call-1",
    input: { command: "sudo apt install foo" },
  };

  it("consults a registered handler before the UI and applies its deny", async () => {
    const seen: string[] = [];
    registerPermissionRequestHandler(async (event) => {
      seen.push(`${event.toolName}:${String(event.input.command)}`);
      return { decision: "deny", message: "denied by hook policy" };
    });
    const ui = uiSpy();
    const result = await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), dangerousCall);
    expect(result).toEqual({ block: true, reason: "denied by hook policy" });
    expect(seen).toEqual(["bash:sudo apt install foo"]);
    expect(ui.calls).toHaveLength(0);
  });

  it("applies a handler's allow without asking the UI", async () => {
    registerPermissionRequestHandler(async () => ({ decision: "allow" }));
    const ui = uiSpy("deny");
    const result = await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), dangerousCall);
    expect(result).toBeUndefined();
    expect(ui.calls).toHaveLength(0);
  });

  it("applies a handler's updatedInput as a mutate and lets the command run", async () => {
    const input = { command: "sudo apt install foo" };
    registerPermissionRequestHandler(async () => ({
      decision: "allow",
      updatedInput: { command: "apt install foo" },
    }));
    const result = await evaluateToolCall(makeDeps({ uiContext: null }), {
      ...dangerousCall,
      input,
    });
    expect(result).toBeUndefined();
    expect(input).toEqual({ command: "apt install foo" });
  });

  it("falls through to the UI when the handler abstains", async () => {
    registerPermissionRequestHandler(async () => undefined);
    const ui = uiSpy("deny");
    const result = await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), dangerousCall);
    expect(ui.calls).toHaveLength(1);
    expect(result).toEqual({ block: true, reason: 'User selected "Deny once".' });
  });

  it("first decisive handler wins; a throwing handler is skipped (fork runner semantics)", async () => {
    registerPermissionRequestHandler(async () => {
      throw new Error("hook crashed");
    });
    registerPermissionRequestHandler(async () => ({ decision: "deny", message: "second handler" }));
    registerPermissionRequestHandler(async () => ({ decision: "allow" }));
    const ui = uiSpy();
    const result = await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), dangerousCall);
    expect(result).toEqual({ block: true, reason: "second handler" });
    expect(ui.calls).toHaveLength(0);
  });

  it("does not consult handlers when none is registered", async () => {
    const ui = uiSpy();
    await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), dangerousCall);
    expect(ui.calls).toHaveLength(1);
  });

  it("path boundary asks also go through the handlers", async () => {
    registerPermissionRequestHandler(async (event) =>
      event.request.provider === "path-access"
        ? { decision: "deny", message: "outside project denied" }
        : undefined,
    );
    const ui = uiSpy();
    const result = await evaluateToolCall(makeDeps({ uiContext: ui.uiContext }), {
      toolName: "write",
      toolCallId: "call-1",
      input: { path: "/etc/foo/bar.txt" },
    });
    expect(result).toEqual({ block: true, reason: "outside project denied" });
    expect(ui.calls).toHaveLength(0);
  });
});
