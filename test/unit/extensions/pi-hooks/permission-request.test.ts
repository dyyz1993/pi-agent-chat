/**
 * @vitest-environment node
 *
 * pi-hooks 的 PermissionRequest 钩子接入权限运行时的测试。
 *
 * fork 里这是 runner 的 `permission_request` 事件：ask-permission 在弹审批卡之前
 * 先派发给扩展，pi-hooks 执行 Claude 兼容的 `PermissionRequest` 钩子并表态
 * （exit 2 = 拒绝；exit 0 只是不否决，仍会弹审批卡），第一个表态的处理器胜出。
 * 上游没有这个事件，改经 `_compat/permissions` 的跨扩展注册表
 * （emitPermissionRequest）；权限扩展的引擎在有处理器时先问它
 * （见 test/unit/extensions/permissions/engine.test.ts）。
 *
 * 隔离：HOME 指到临时目录，hooks 配置只写在临时项目里；hook 命令只有 exit / echo。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  emitPermissionRequest,
  hasPermissionRequestHandlers,
  resetPermissionRequestHandlersForTests,
} from "../../../../extensions/_compat/permissions/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import piHooksFactory from "../../../../extensions/pi-hooks/index.ts";

const originalHome = process.env.HOME;
let fakeHome = "";
let projectDir = "";
let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "pi-hooks-permreq-home-"));
  process.env.HOME = fakeHome;
  projectDir = mkdtempSync(join(tmpdir(), "pi-hooks-permreq-proj-"));
  resetPermissionRequestHandlersForTests();
  runtime = createExtensionTestRuntime();
  piHooksFactory(runtime.pi);
});

afterEach(() => {
  resetPermissionRequestHandlersForTests();
  process.env.HOME = originalHome;
  runtime?.cleanup();
  runtime = undefined;
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

function writePermissionRequestHooks(command: string, matcher = "*"): void {
  mkdirSync(join(projectDir, ".claude"), { recursive: true });
  writeFileSync(
    join(projectDir, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PermissionRequest: [{ matcher, hooks: [{ type: "command", command }] }],
      },
    }),
  );
}

async function startSession(): Promise<void> {
  await runtime!.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    runtime!.createContext({ cwd: projectDir }),
  );
}

/** 一次工具调用（审批总是紧跟在同一次 tool_call 之后：处理器用它的 ctx）。 */
async function callTool(toolName = "Bash"): Promise<void> {
  await runtime!.emit(
    "tool_call",
    { type: "tool_call", toolName, toolCallId: "tc-1", input: { command: "echo hi" } },
    runtime!.createContext({ cwd: projectDir }),
  );
}

function permissionRequestEvent(toolName = "Bash") {
  const request = {
    requestId: "perm-1",
    sessionId: "session-1",
    toolCallId: "tc-1",
    provider: "dangerous-command",
    subject: "bash",
    title: "Run dangerous command",
    message: "Allow this command?",
    actions: ["allow_once", "deny_once"],
    rememberOptions: [],
    metadata: {},
    createdAt: "2026-11-28T00:00:00.000Z",
  };
  return {
    type: "permission_request" as const,
    toolName,
    toolCallId: "tc-1",
    input: { command: "echo hi" } as Record<string, unknown>,
    reason: "dangerous command",
    request,
    subject: request.subject,
    title: request.title,
    message: request.message,
    actions: request.actions,
  };
}

describe("pi-hooks PermissionRequest 钩子（fork permission_request 事件）", () => {
  it("工厂加载即注册处理器；session_shutdown 后注销", async () => {
    expect(hasPermissionRequestHandlers()).toBe(true);
    await startSession();
    await runtime!.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "shutdown" },
      runtime!.createContext({ cwd: projectDir }),
    );
    expect(hasPermissionRequestHandlers()).toBe(false);
    // 注销后不再有人表态 → 交给审批卡
    expect(await emitPermissionRequest(permissionRequestEvent())).toBeUndefined();
  });

  it("钩子 exit 0 → 不否决（undefined，仍交给审批卡）", async () => {
    // fork 行为：processHookEvent 只返回 {block:true} 或 undefined，所以 fork 处理器里的
    // `{ decision: "allow" }` 分支不可达——PermissionRequest 钩子只能否决，不能自动放行。
    writePermissionRequestHooks("exit 0");
    await startSession();
    await callTool();
    expect(await emitPermissionRequest(permissionRequestEvent())).toBeUndefined();
    // 钩子确实被执行过（执行日志里有这一条）
    const log = (await runtime!.host!.call("hooks", "hooks.getLog", {}, 5_000)) as {
      entries: Array<{ event: string; decision: string; exitCode: number }>;
    };
    expect(log.entries.some((e) => e.event === "PermissionRequest" && e.exitCode === 0)).toBe(true);
  });

  it("钩子 exit 2 → deny，stderr 作为理由", async () => {
    writePermissionRequestHooks('echo "blocked by policy" 1>&2; exit 2');
    await startSession();
    await callTool();
    const result = await emitPermissionRequest(permissionRequestEvent());
    expect(result).toMatchObject({ decision: "deny" });
    expect(result?.message).toContain("blocked by policy");
  });

  it("没有配置 PermissionRequest 钩子 → 不表态（undefined）", async () => {
    await startSession();
    await callTool();
    expect(await emitPermissionRequest(permissionRequestEvent())).toBeUndefined();
  });

  it("matcher 不匹配的工具 → 不表态", async () => {
    writePermissionRequestHooks("exit 2", "Write");
    await startSession();
    await callTool();
    expect(await emitPermissionRequest(permissionRequestEvent("Bash"))).toBeUndefined();
    // 匹配的工具才拦
    const denied = await emitPermissionRequest(permissionRequestEvent("Write"));
    expect(denied).toMatchObject({ decision: "deny" });
  });

  it("钩子运行时会关闭（hooks.setEnabled=false）→ 不表态", async () => {
    writePermissionRequestHooks("exit 2");
    await startSession();
    await runtime!.host!.call("hooks", "hooks.setEnabled", { enabled: false }, 5_000);
    await callTool();
    expect(await emitPermissionRequest(permissionRequestEvent())).toBeUndefined();
  });

  it("session_start 之前没有 ctx → 不表态且不抛错", async () => {
    writePermissionRequestHooks("exit 2");
    expect(await emitPermissionRequest(permissionRequestEvent())).toBeUndefined();
  });
});
