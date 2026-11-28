import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import { resetPermissionProviderRegistryForTests } from "../../../../extensions/_compat/permissions";
import permissionsExtension, {
  APP_CONTROL_CHANNEL,
} from "../../../../extensions/permissions/index";

/**
 * 权限扩展的上游事件接线测试（扩展测试工具包 + 内存桥，不启动 CLI 进程）：
 *  - `tool_call` 处理器：危险命令在 normal 档位经 `__ui` 产生审批请求
 *    （permissionMeta 与 fork ask-permission 逐字段一致），宿主回答后落定；
 *  - fail-safe：引擎抛错 → 处理器返回 {block:true}；
 *  - `__app` 保留控制 channel：get/set_permission_mode 的帧形状与错误文案。
 */

let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  resetPermissionProviderRegistryForTests();
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  resetPermissionProviderRegistryForTests();
});

interface PushFrame {
  channel: string;
  data: Record<string, unknown>;
}

function uiRequestPushes(): PushFrame[] {
  return (runtime?.host?.pushes ?? []).filter(
    (push): push is PushFrame =>
      push.channel === "__ui" &&
      typeof push.data === "object" &&
      push.data !== null &&
      (push.data as Record<string, unknown>).type === "extension_ui_request",
  );
}

async function waitForUiRequest(): Promise<PushFrame> {
  const host = runtime!.host!;
  return host.waitForFrame(
    (frame) =>
      frame.t === "push" &&
      frame.channel === "__ui" &&
      typeof frame.data === "object" &&
      frame.data !== null &&
      (frame.data as Record<string, unknown>).type === "extension_ui_request",
  ) as Promise<PushFrame>;
}

describe("permissions extension: tool_call wiring", () => {
  it("produces a fork-shaped approval request for dangerous bash and honors a deny", async () => {
    runtime = createExtensionTestRuntime({ cwd: "/tmp/pi-perm-ext-denied" });
    permissionsExtension(runtime.pi);
    const ctx = runtime.createContext({ cwd: "/tmp/pi-perm-ext-denied" });

    const pending = runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "sudo apt install foo" },
      },
      ctx,
    );

    const request = await waitForUiRequest();
    const data = request.data as Record<string, unknown>;
    expect(data.method).toBe("askUserQuestion");
    expect(data.title).toBe("Confirm command");
    expect(data.message).toBe("Run command flagged for sudo?");
    expect(data.toolCallId).toBe("call-1");
    const permissionMeta = data.permissionMeta as Record<string, unknown>;
    expect(permissionMeta).toMatchObject({
      type: "permission_runtime",
      provider: "dangerous-command",
      subject: "command.run",
      actions: ["allow_once", "always_allow_project", "deny_once", "always_deny_project"],
      metadata: { toolName: "bash", command: "sudo apt install foo", patternId: "sudo" },
    });
    expect(Array.isArray(permissionMeta.rememberOptions)).toBe(true);

    // 宿主拒绝（app 审批卡片 Deny 的桥语义）
    runtime.host!.respondUI(String(data.id), {
      action: "responded",
      answers: { permission: { selected: ["3. Deny once"] } },
    });

    const results = await pending;
    expect(results[0]).toEqual({ block: true, reason: 'User selected "Deny once".' });
    expect(uiRequestPushes()).toHaveLength(1);
  });

  it("allows the tool when the host answers allow-once", async () => {
    runtime = createExtensionTestRuntime({ cwd: "/tmp/pi-perm-ext-allowed" });
    permissionsExtension(runtime.pi);
    const ctx = runtime.createContext({ cwd: "/tmp/pi-perm-ext-allowed" });

    const pending = runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "sudo apt install foo" },
      },
      ctx,
    );
    const request = await waitForUiRequest();
    runtime.host!.respondUI(String((request.data as Record<string, unknown>).id), {
      action: "responded",
      answers: { permission: { selected: ["1. Allow once"] } },
    });

    const results = await pending;
    expect(results[0]).toBeUndefined(); // undefined = 放行（上游 tool_call 语义）
  });

  it("does not ask for safe commands", async () => {
    runtime = createExtensionTestRuntime({ cwd: "/tmp/pi-perm-ext-safe" });
    permissionsExtension(runtime.pi);
    const ctx = runtime.createContext({ cwd: "/tmp/pi-perm-ext-safe" });

    const results = await runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "git status" },
      },
      ctx,
    );
    expect(results[0]).toBeUndefined();
    expect(uiRequestPushes()).toHaveLength(0);
  });

  it("asks through the bridge even when the tool is executed via parallel emissions", async () => {
    // 上游默认并行执行时 tool_call 逐个 preflight：两个并发评估各自走链。
    runtime = createExtensionTestRuntime({ cwd: "/tmp/pi-perm-ext-parallel" });
    permissionsExtension(runtime.pi);
    const ctx = runtime.createContext({ cwd: "/tmp/pi-perm-ext-parallel" });

    const first = runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "sudo true" },
      },
      ctx,
    );
    const second = runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-2",
        input: { command: "chmod 777 /tmp/x" },
      },
      ctx,
    );
    const deadline = Date.now() + 5000;
    while (uiRequestPushes().length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(uiRequestPushes()).toHaveLength(2);
    const toolCallIds = uiRequestPushes().map(
      (frame) => (frame.data as Record<string, unknown>).toolCallId,
    );
    expect(toolCallIds).toEqual(["call-1", "call-2"]);
    for (const frame of uiRequestPushes()) {
      runtime.host!.respondUI(String((frame.data as Record<string, unknown>).id), {
        action: "responded",
        answers: { permission: { selected: ["3. Deny once"] } },
      });
    }
    const results = await Promise.all([first, second]);
    expect(results[0][0]).toMatchObject({ block: true });
    expect(results[1][0]).toMatchObject({ block: true });
  });

  it("blocks the tool when the engine itself throws (fail-safe)", async () => {
    runtime = createExtensionTestRuntime({ cwd: "/tmp/pi-perm-ext-failsafe" });
    permissionsExtension(runtime.pi);
    // ctx.sessionManager.getSessionId 抛错 → 引擎装配抛错 → 处理器兜底 block
    const ctx = runtime.createContext({
      cwd: "/tmp/pi-perm-ext-failsafe",
      sessionManager: {
        getSessionId: () => {
          throw new Error("session manager exploded");
        },
      },
    });

    const results = await runtime.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "git status" },
      },
      ctx,
    );
    expect(results[0]).toEqual({
      block: true,
      reason: "Permission runtime failed: session manager exploded",
    });
    expect(uiRequestPushes()).toHaveLength(0);
  });
});

describe("permissions extension: __app control channel", () => {
  it("answers get_permission_mode with the current mode", async () => {
    runtime = createExtensionTestRuntime();
    permissionsExtension(runtime.pi);

    const reply = (await runtime.host!.call(APP_CONTROL_CHANNEL, "get_permission_mode")) as Record<
      string,
      unknown
    >;
    expect(reply).toMatchObject({ ok: true, mode: "normal" });
  });

  it("sets valid modes (including legacy aliases) and returns the normalized mode", async () => {
    runtime = createExtensionTestRuntime();
    permissionsExtension(runtime.pi);

    const yolo = (await runtime.host!.call(APP_CONTROL_CHANNEL, "set_permission_mode", {
      mode: "dontAsk",
    })) as Record<string, unknown>;
    expect(yolo).toMatchObject({ ok: true, mode: "yolo" });

    const get = (await runtime.host!.call(APP_CONTROL_CHANNEL, "get_permission_mode")) as Record<
      string,
      unknown
    >;
    expect(get.mode).toBe("yolo");

    const back = (await runtime.host!.call(APP_CONTROL_CHANNEL, "set_permission_mode", {
      mode: "normal",
    })) as Record<string, unknown>;
    expect(back).toMatchObject({ ok: true, mode: "normal" });
  });

  it("rejects invalid modes with the fork rpc-mode error text", async () => {
    runtime = createExtensionTestRuntime();
    permissionsExtension(runtime.pi);

    const reply = (await runtime.host!.call(APP_CONTROL_CHANNEL, "set_permission_mode", {
      mode: "bogus",
    })) as Record<string, unknown>;
    expect(reply).toMatchObject({
      ok: false,
      error:
        'Invalid permission mode: "bogus". Valid modes: normal, autopilot, readonly, yolo, auto, acceptEdits, dontAsk, always-allow, always-deny',
    });
  });
});
