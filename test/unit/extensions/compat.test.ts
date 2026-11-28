/**
 * @vitest-environment node
 *
 * compat 层单测：事件名映射（fork → 上游）、callLLM 无工具路径（假
 * modelRegistry）、registerChannel 同名替换、数据目录懒 getter 随事件刷新。
 *
 * 共享桥注入内存端点（setSharedBridgeForTests），vitest worker 自己持有 fd，
 * 绝不真碰 fd 3。
 */
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  createCompatApi,
  resetCompatWarnStateForTests,
  type CallLLMOptions,
} from "../../../extensions/_compat/compat";
import { encodeProjectPath } from "../../../extensions/_compat/storage";
import {
  ExtensionBridge,
  setSharedBridgeForTests,
  type BridgeEndpoints,
} from "../../../extensions/_compat/bridge";
import { ServerChannel } from "../../../extensions/_compat/channel";

/** 记录 pi.on 注册的最小 fake ExtensionAPI（只填 compat 实际调用的成员）。 */
function makeFakePi(): {
  pi: ExtensionAPI;
  registrations: Array<{
    event: string;
    handler: (event: never, ctx: ExtensionContext) => unknown;
  }>;
} {
  const registrations: Array<{
    event: string;
    handler: (event: never, ctx: ExtensionContext) => unknown;
  }> = [];
  const pi: ExtensionAPI = Object.assign(Object.create(null), {
    on: (event: never, handler: (event: never, ctx: ExtensionContext) => unknown) => {
      registrations.push({ event: String(event), handler });
      return () => {
        const index = registrations.findIndex((r) => r.handler === handler);
        if (index >= 0) registrations.splice(index, 1);
      };
    },
  });
  return { pi, registrations };
}

/** 最小 fake ExtensionContext（只填 compat 实际读取的字段；cwd 必须真实存在，
 *  projectDataDir 的 resolveProjectIdentity 会对它做 realpathSync）。 */
function makeFakeCtx(options?: {
  cwd?: string;
  sessionId?: string;
  sessionDir?: string;
  thinkingLevel?: "off" | "low" | "high";
  streamResult?: unknown;
}): ExtensionContext {
  const assistantMessage = {
    role: "assistant",
    content: [
      { type: "text", text: "answer part 1" },
      { type: "thinking", thinking: "..." },
      { type: "text", text: "answer part 2" },
    ],
    api: "openai-completions",
    provider: "mock",
    model: "mock-1",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const streamOptionsSeen: Record<string, unknown> = {};
  const ctx: ExtensionContext = Object.assign(Object.create(null), {
    cwd: options?.cwd ?? agentDirRoot,
    model: {
      api: "openai-completions",
      provider: "mock",
      id: "mock-1",
      name: "Mock",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
      baseUrl: "http://127.0.0.1:1",
    },
    thinkingLevel: options?.thinkingLevel ?? "off",
    modelRegistry: {
      streamSimple: (_model: unknown, _context: unknown, opts?: Record<string, unknown>) => {
        Object.assign(streamOptionsSeen, opts ?? {});
        return { result: async () => options?.streamResult ?? assistantMessage };
      },
    },
    sessionManager: {
      getSessionId: () => options?.sessionId ?? "sess-A",
      getSessionDir: () => options?.sessionDir ?? path.join(agentDirRoot, "sessions", "--bucket--"),
    },
  });
  (ctx as { __streamOptionsSeen?: Record<string, unknown> }).__streamOptionsSeen =
    streamOptionsSeen;
  return ctx;
}

/** 内存端点 + 两侧句柄：inbound 可直接注入宿主帧，outbound 收集扩展发出的帧。 */
function makeMemoryBridge() {
  const inbound = new PassThrough(); // 宿主 → 扩展
  const outbound = new PassThrough(); // 扩展 → 宿主
  const endpoints: BridgeEndpoints = {
    readStream: () => inbound,
    writeChunk: (chunk, callback) => {
      outbound.write(chunk, () => callback(null));
    },
  };
  const writtenFrames: Array<Record<string, unknown>> = [];
  let outboundBuffer = "";
  outbound.on("data", (chunk: Buffer) => {
    outboundBuffer += chunk.toString("utf8");
    let newline = outboundBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = outboundBuffer.slice(0, newline);
      outboundBuffer = outboundBuffer.slice(newline + 1);
      if (line.trim()) writtenFrames.push(JSON.parse(line) as Record<string, unknown>);
      newline = outboundBuffer.indexOf("\n");
    }
  });
  const sendHostFrame = (frame: unknown) => {
    inbound.write(`${JSON.stringify(frame)}\n`);
  };
  const setShared = () => setSharedBridgeForTests(new ExtensionBridge(endpoints));
  return { endpoints, writtenFrames, sendHostFrame, setShared, inbound, outbound };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

// 数据目录 getter 会真实 mkdir：隔离 PI_CODING_AGENT_DIR，不许写 ~/.pi/agent
let agentDirRoot = "";

describe("compat：createCompatApi", () => {
  let memory: ReturnType<typeof makeMemoryBridge>;
  const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    resetCompatWarnStateForTests();
    // 数据目录 getter 会真实 mkdir：必须隔离 PI_CODING_AGENT_DIR，不许写 ~/.pi/agent
    agentDirRoot = mkdtempSync(path.join(tmpdir(), "pi-compat-agentdir-"));
    process.env.PI_CODING_AGENT_DIR = agentDirRoot;
    memory = makeMemoryBridge();
    memory.setShared();
  });

  afterEach(() => {
    setSharedBridgeForTests(null);
    vi.restoreAllMocks();
    memory.inbound.destroy();
    memory.outbound.destroy();
    if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(agentDirRoot, { recursive: true, force: true });
  });

  it("事件名映射：fork 用到且上游存在的 20 个事件全部透传", () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const forkEvents = [
      "after_provider_response",
      "agent_end",
      "agent_start",
      "before_agent_start",
      "context",
      "input",
      "message_end",
      "message_start",
      "resources_discover",
      "session_before_compact",
      "session_compact",
      "session_shutdown",
      "session_start",
      "session_tree",
      "tool_call",
      "tool_execution_end",
      "tool_execution_start",
      "tool_result",
      "turn_end",
      "turn_start",
    ];
    for (const name of forkEvents) {
      api.on(name as never, () => {});
    }
    expect(registrations.map((r) => r.event).sort()).toEqual([...forkEvents].sort());
  });

  it("fork-only 事件（entries_invalidated/permission_request）注册为 no-op 且只告警一次", () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const off1 = api.on("entries_invalidated", () => {});
    api.on("entries_invalidated", () => {});
    api.on("permission_request", () => {});
    // ui 事件不再是 no-op：由兼容层 UI hub 承接（不透传上游、不告警），见 ui.test.ts
    const offUi = api.on("ui", () => {});
    expect(registrations).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(2); // 每个事件名只告警一次
    expect(typeof off1).toBe("function");
    expect(() => off1()).not.toThrow();
    expect(typeof offUi).toBe("function");
    expect(() => offUi()).not.toThrow();
  });

  it("未知事件名：no-op + 告警一次，不透传给上游", () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    api.on("test_event" as never, () => {});
    api.on("test_event" as never, () => {});
    expect(registrations).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("on 包装刷新当前 ctx：数据目录 getter 跟随最后一次事件分发的 ctx", () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx({ sessionId: "sess-A" }), "demo-ext");
    api.on("session_start", () => {});
    expect(api.sessionDataDir).toContain(path.join("sess-A", "demo-ext"));

    const handler = registrations.find((r) => r.event === "session_start");
    expect(handler).toBeDefined();
    const otherCwd = path.join(tmpdir(), "other");
    mkdirSync(otherCwd, { recursive: true });
    handler?.handler({} as never, makeFakeCtx({ sessionId: "sess-B", cwd: otherCwd }));
    expect(api.sessionDataDir).toContain(path.join("sess-B", "demo-ext"));
    // 与 storage 基准函数逐字节对齐
    expect(api.cwdDataDir).toBe(
      path.join(agentDirRoot, "cwd-data", encodeProjectPath(otherCwd), "demo-ext"),
    );
    expect(api.globalDataDir).toBe(path.join(agentDirRoot, "extensions-data", "demo-ext"));
    expect(api.projectDataDir).toBe(
      path.join(
        agentDirRoot,
        "project-data",
        encodeProjectPath(realpathSync(otherCwd)),
        "demo-ext",
      ),
    );
  });

  it("无 ctx 时数据目录 getter 抛明确错误", () => {
    const { pi } = makeFakePi();
    const api = createCompatApi(pi, undefined, "demo-ext");
    expect(() => api.sessionDataDir).toThrow(/no extension context seen yet/);
  });

  it("callLLM 无工具：streamSimple + reasoning 按 ctx.thinkingLevel，文本块按 \\n join", async () => {
    const { pi } = makeFakePi();
    const ctx = makeFakeCtx({ thinkingLevel: "high" });
    const api = createCompatApi(pi, ctx, "demo");
    const options: CallLLMOptions = {
      systemPrompt: "be brief",
      messages: [{ role: "user", content: "hi" }],
    };
    await expect(api.callLLM(options)).resolves.toBe("answer part 1\nanswer part 2");
    const seen = (ctx as { __streamOptionsSeen?: Record<string, unknown> }).__streamOptionsSeen;
    expect(seen?.reasoning).toBe("high");
    expect(seen?.maxTokens).toBeUndefined();
  });

  it("callLLM thinkingLevel=off 时不传 reasoning；maxTokens/signal 透传", async () => {
    const { pi } = makeFakePi();
    const ctx = makeFakeCtx({ thinkingLevel: "off" });
    const api = createCompatApi(pi, ctx, "demo");
    const controller = new AbortController();
    await api.callLLM({
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 128,
      signal: controller.signal,
    });
    const seen = (ctx as { __streamOptionsSeen?: Record<string, unknown> }).__streamOptionsSeen;
    expect(seen?.reasoning).toBeUndefined();
    expect(seen?.maxTokens).toBe(128);
    expect(seen?.signal).toBe(controller.signal);
  });

  it("callLLM 消息转换：string → text 块；assistant 消息丢图片块并补模型头", async () => {
    const { pi } = makeFakePi();
    let capturedContext: unknown;
    const ctx = makeFakeCtx();
    (
      ctx.modelRegistry as {
        streamSimple: (m: unknown, c: unknown, o?: unknown) => { result: () => Promise<never> };
      }
    ).streamSimple = (_m, c) => {
      capturedContext = c;
      return { result: () => Promise.reject(new Error("skip")) };
    };
    const api = createCompatApi(pi, ctx, "demo");
    const options: CallLLMOptions = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", data: "Zm9v", mimeType: "image/png" },
          ],
        },
        { role: "assistant", content: "prev answer" },
        { role: "user", content: "go on" },
      ],
    };
    await api.callLLM(options).catch(() => {});
    const context = capturedContext as {
      systemPrompt?: string;
      messages?: Array<{
        role: string;
        content: unknown;
        provider?: string;
        model?: string;
        stopReason?: string;
      }>;
    };
    expect(context.systemPrompt).toBe("");
    expect(context.messages?.length).toBe(3);
    expect(context.messages?.[0]).toMatchObject({ role: "user" });
    expect((context.messages?.[0]?.content as unknown[]).length).toBe(2);
    expect(context.messages?.[1]).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      provider: "mock",
      model: "mock-1",
    });
    expect(
      (context.messages?.[1]?.content as Array<{ type: string }>).every((b) => b.type === "text"),
    ).toBe(true);
  });

  it("callLLM 无模型时抛 No model selected；signal 已中止时抛 Aborted", async () => {
    const { pi } = makeFakePi();
    const noModelCtx = makeFakeCtx();
    (noModelCtx as { model?: unknown }).model = undefined;
    const api = createCompatApi(pi, noModelCtx, "demo");
    await expect(api.callLLM({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(
      /No model selected/,
    );
    // fork 检查顺序：先 model 再 signal.aborted —— 有模型的 ctx 才轮到 Aborted
    const apiWithModel = createCompatApi(makeFakePi().pi, makeFakeCtx(), "demo");
    const controller = new AbortController();
    controller.abort();
    await expect(
      apiWithModel.callLLM({
        messages: [{ role: "user", content: "hi" }],
        signal: controller.signal,
      }),
    ).rejects.toThrow(/Aborted/);
  });

  it("callLLM 带 tools：显式 not supported yet（上游无受支持的进程内临时 agent 循环）", async () => {
    const { pi } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    await expect(
      api.callLLM({ messages: [{ role: "user", content: "hi" }], tools: ["read"] }),
    ).rejects.toThrow(/not supported yet/);
  });

  it("callLLMSafe 与 callLLM 行为一致", async () => {
    const { pi } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    await expect(api.callLLMSafe({ messages: [{ role: "user", content: "safe" }] })).resolves.toBe(
      "answer part 1\nanswer part 2",
    );
    await expect(
      api.callLLMSafe({ messages: [{ role: "user", content: "hi" }], tools: ["read"] }),
    ).rejects.toThrow(/not supported yet/);
  });

  it("registerChannel：每次注册发 hello；同名重复注册替换处理器（fork registerOrReplace）", async () => {
    const { pi } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");

    const raw1 = api.registerChannel("demo");
    await flush();
    const hello1 = memory.writtenFrames.find((f) => f.t === "hello");
    expect(hello1).toMatchObject({ t: "hello", channels: ["demo"] });

    const server1 = new ServerChannel(raw1);
    server1.handle("echo", () => ({ from: "old" }));

    const raw2 = api.registerChannel("demo");
    await flush();
    // hello 重发，集合不变
    const hellos = memory.writtenFrames.filter((f) => f.t === "hello");
    expect(hellos.length).toBe(2);
    expect(hellos[1]).toMatchObject({ t: "hello", channels: ["demo"] });

    const server2 = new ServerChannel(raw2);
    server2.handle("echo", () => ({ from: "new" }));

    // 宿主视角调用 echo：旧 server 的处理器已被替换掉，回包来自 new
    memory.sendHostFrame({
      t: "call",
      id: "t1",
      channel: "demo",
      data: { __call: "echo", invokeId: "inv_test1" },
    });
    await flush();
    const replies = memory.writtenFrames.filter((f) => f.t === "reply");
    expect(replies.length).toBe(1);
    expect(replies[0]).toMatchObject({ t: "reply", channel: "demo" });
    expect((replies[0].data as { from?: string }).from).toBe("new");
    expect((replies[0].data as { invokeId?: string }).invokeId).toBe("inv_test1");
  });

  it("createTypedChannel 返回 fork 形状的 server/client", () => {
    const { pi } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const typed = api.createTypedChannel(api.registerChannel("demo2"));
    expect(typeof typed.server.handle).toBe("function");
    expect(typeof typed.server.emit).toBe("function");
    expect(typeof typed.client.call).toBe("function");
    expect(typeof typed.client.on).toBe("function");
    expect(typed.server.raw_.name).toBe("demo2");
    expect(typed.client.raw_.name).toBe("demo2");
  });
});
