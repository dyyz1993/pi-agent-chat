/**
 * 扩展测试工具包 —— 上游 ExtensionAPI 假件 + _compat 兼容层 + 内存桥。
 *
 * fork 的 `extensions/__shared__/testkit.ts` 在上游化迁移后的继任者：让一个
 * 迁移扩展的单测在**不启动 CLI 进程**的情况下跑通"工厂 → createCompatApi →
 * 事件分发 / 工具执行 / UI 请求 → channel 帧"的完整链路。组成：
 *
 *  - `createExtensionTestRuntime()`：fake 上游 ExtensionAPI（on / registerTool /
 *    registerCommand / registerFlag / getFlag / appendEntry / sendMessage /
 *    sendUserMessage / setSessionName / getSessionName / getSettings …）+
 *    可控的假 ExtensionContext（cwd / sessionManager / ui / modelRegistry），
 *    `emit` 手动派发事件（ctx 会经 compat 包装成 fork 形状），
 *    `callTool` / `callCommand` 直接执行注册项；
 *  - 内存桥：`setSharedBridgeForTests` 注入内存端点（vitest worker 自己占着
 *    fd 3，绝不真碰），`runtime.host` 是宿主侧：记录 hello / push / reply 帧、
 *    可 call 扩展 channel 方法、可对 `__ui` respondUI 回答；
 *  - `runtime.emitUI`：经 UI hub（CompatUIHub.emitUIEventForTests）派发 fork
 *    形状 UIEvent 给 `api.on("ui")` 处理器（notify 等方法的事件只有这条路）。
 *
 * 与 fork testkit 的差异（迁移测试时注意）：
 *  - fork testkit 直接 mock `ctx.ui.askUserQuestion` / `pi.callLLM`；这里对应
 *    机制是 UI hub（注册 `api.on("ui")` 处理器回包，或 host.respondUI 注入）
 *    与 `runtime.llm.responses` 队列（streamSimple 假件，`runtime.llm.calls`
 *    记录每次调用的 context / options）；
 *  - fork 的 `runtime.handlers` 按 fork 事件名派发；这里按**上游事件名**派发
 *    （本批 6 个扩展两者同名；fork-only 事件是 no-op，派发不到）；
 *  - fork testkit 不打类型；本工具包在 tsconfig.extensions.json 的 strict
 *    范围内编译（extensions/_compat/**）。
 *
 * 用法示例（完整用例见 test/unit/extensions/<name>/）：
 *
 * ```ts
 * import { createExtensionTestRuntime } from "../../../extensions/_compat/testing";
 * const runtime = createExtensionTestRuntime();
 * extensionFactory(runtime.pi);           // 扩展内部 createCompatApi(runtime.pi, …)
 * runtime.llm.responses.push("标题");     // callLLM 假件
 * await runtime.emit("turn_end", { turnIndex: 0, … }, ctx);
 * expect(runtime.setSessionName).toHaveBeenCalledWith("标题");
 * await runtime.cleanup();
 * ```
 */

import { PassThrough } from "node:stream";
import { vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ExtensionBridge, setSharedBridgeForTests, type BridgeEndpoints } from "../bridge";
import {
  resetCompatToolOperationsProviderForTests,
  resetCompatWarnStateForTests,
} from "../compat";
import {
  forkCtx,
  getSharedUIHub,
  resetSharedUIHubForTests,
  type CompatExtensionContext,
  type UIEvent,
  type UIEventResult,
} from "../ui";

// ── 类型（fork testkit 同名概念的继任者）──────────────────────────────

/** 事件处理器注册记录（上游事件名；compat 的 on 包装前先落在这里）。 */
export interface EventRegistration {
  event: string;
  handler: (event: never, ctx: ExtensionContext) => unknown;
}

/** 注册的工具定义（测试需要的最小形状）。 */
export interface RegisteredTool {
  name: string;
  label?: string;
  description?: string;
  parameters?: unknown;
  promptSnippet?: string;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<unknown>;
  renderCall?: (...args: unknown[]) => unknown;
  renderResult?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

/** 注册的命令。 */
export interface RegisteredCommand {
  name: string;
  description?: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

/** 注册的 CLI flag。 */
export interface RegisteredFlag {
  name: string;
  description?: string;
  type: "boolean" | "string";
  default?: boolean | string;
}

/** 宿主侧收到的帧（扩展 → 宿主）。 */
export interface HostFrame {
  t: "reply" | "push" | "hello";
  channel?: string;
  data?: unknown;
  channels?: string[];
}

/** callLLM 假件记录的一次调用。 */
export interface LlmCallRecord {
  /** 传给 streamSimple 的 LlmContext（systemPrompt / messages）。 */
  context: Record<string, unknown>;
  /** 传给 streamSimple 的 options（maxTokens / signal / reasoning）。 */
  options: Record<string, unknown>;
}

export interface TestRuntimeOptions {
  /** 事件 ctx / 工具 execute 的 cwd（默认进程 cwd）。 */
  cwd?: string;
  sessionId?: string;
  sessionDir?: string;
  /** pi.getSettings() 返回值（合并默认 {}）。 */
  settings?: Record<string, unknown>;
  /** 覆盖 getFlag 的返回值（优先于 registerFlag 的 default）。 */
  flagValues?: Record<string, boolean | string | undefined>;
  /** callLLM 假件按序返回的文本；空队列时返回 ""。 */
  llmResponses?: string[];
  /** callLLM 假件按序抛出的错误（优先于 responses；测 LLM 失败路径）。 */
  llmErrors?: unknown[]; /** 是否接内存桥（默认 true；关掉可测"桥不可用"降级路径）。 */
  bridge?: boolean;
}

export interface ExtensionTestRuntime {
  /** fake 上游 ExtensionAPI（迁移扩展工厂的入参）。 */
  pi: ExtensionAPI;
  /** pi.on 的注册记录（上游事件名）。 */
  registrations: EventRegistration[];
  /** 注册的工具（by name）。 */
  tools: Map<string, RegisteredTool>;
  /** 注册的命令（by name）。 */
  commands: Map<string, RegisteredCommand>;
  /** 注册的 flag（by name；含 default）。 */
  flags: Map<string, RegisteredFlag>;
  /** getFlag 覆盖值。 */
  flagValues: Record<string, boolean | string | undefined>;
  /** pi.getSettings() 的返回值。 */
  settings: Record<string, unknown>;
  /** callLLM 假件：按序返回的文本队列 + 按序抛出的错误 + 每次调用的记录。 */
  llm: { responses: string[]; errors: unknown[]; calls: LlmCallRecord[] };
  /** appendEntry 记录（customType + data）。 */
  entries: Array<{ customType: string; data: unknown }>;
  /** mock：appendEntry / setSessionName / sendUserMessage / sendMessage。 */
  appendEntry: ReturnType<typeof vi.fn>;
  setSessionName: ReturnType<typeof vi.fn>;
  sendUserMessage: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  /** pi.getSessionName() 的返回值（测试直接赋值）。 */
  getSessionNameReturn: string | undefined;
  /** fake 上游 UI（默认事件 ctx 的 ui；notify/select/confirm/… 是 vi.fn）。 */
  ui: Record<string, ReturnType<typeof vi.fn>>;
  /** 宿主侧桥句柄（options.bridge 为 false 时为 null）。 */
  host: TestExtensionHost | null;
  /** 构造一个假上游 ExtensionContext（默认值 + overrides）。 */
  createContext(overrides?: Record<string, unknown>): ExtensionContext;
  /** 构造 fork 形状 ctx（forkCtx 包装；askUserQuestion/respondUI 可用）。 */
  forkContext(overrides?: Record<string, unknown>): CompatExtensionContext;
  /** 派发事件给已注册处理器（上游事件名；ctx 缺省用 createContext()）。 */
  emit(event: string, payload: unknown, ctx?: ExtensionContext): Promise<unknown[]>;
  /** 派发 fork 形状 UIEvent 给 UI hub 处理器（api.on("ui") 注册的）。 */
  emitUI(event: UIEvent, ctx?: CompatExtensionContext): Promise<UIEventResult>;
  /** 执行注册工具的 execute（ctx 缺省用 createContext()）。 */
  callTool(
    toolName: string,
    params?: Record<string, unknown>,
    ctx?: ExtensionContext,
  ): Promise<unknown>;
  /** 执行注册命令的 handler（ctx 缺省用 createContext()）。 */
  callCommand(commandName: string, args?: string, ctx?: ExtensionContext): Promise<void>;
  /** 重置单例与内存桥（afterEach 调用；幂等）。 */
  cleanup(): void;
}

// ── 宿主侧桥（测试断言 channel 帧与注入 UI 回答）─────────────────────

let hostSequence = 0;

/**
 * 内存桥的宿主侧。与 `ExtensionBridge`（扩展侧）经一对 PassThrough 对接：
 *  - `endpoints()` 给扩展侧桥用（readStream 读宿主写出的帧，writeChunk 写回）；
 *  - `frames` / `pushes` 记录扩展发出的全部帧（断言 hello / push / reply）；
 *  - `call(channel, method, params)` 发宿主 call 帧（fork `channel.call` 语义）
 *    并等带同 invokeId 的回帧；
 *  - `respondUI(id, answer)` 对保留 channel `__ui` 发 respond call 帧
 *    （app 侧 upstream-ui.ts 的桥分支语义）。
 */
export class TestExtensionHost {
  /** 宿主 → 扩展 字节流（扩展侧桥从这里读）。 */
  readonly inbound: PassThrough = new PassThrough();
  /** 扩展 → 宿主 字节流（本类解析）。 */
  readonly outbound: PassThrough = new PassThrough();
  /** 扩展发出的全部帧。 */
  readonly frames: HostFrame[] = [];
  /** frames 里 t === "push" 的子集（channel 事件推送）。 */
  readonly pushes: Array<{ channel: string; data: unknown }> = [];
  /** hello 通告过的 channel 名集合。 */
  readonly channels = new Set<string>();

  private pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private buffer = "";
  private closed = false;

  constructor() {
    this.outbound.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let newline = this.buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.trim().length > 0) this.handleLine(line);
        newline = this.buffer.indexOf("\n");
      }
    });
    this.outbound.on("end", () => this.close(new Error("extension stream ended")));
    this.outbound.on("error", (err: Error) => this.close(err));
  }

  /** 扩展侧桥的内存端点（传给 ExtensionBridge 构造 / setSharedBridgeForTests）。 */
  endpoints(): BridgeEndpoints {
    return {
      readStream: () => this.inbound,
      writeChunk: (chunk, callback) => {
        this.outbound.write(chunk, () => callback(null));
      },
    };
  }

  /** 宿主 call 扩展 channel 方法（fork channel.call：`{__call, invokeId, ...params}`）。 */
  call(
    channel: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("test host closed"));
    const invokeId = `host-invoke-${++hostSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(invokeId);
        reject(new Error(`host call ${channel}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(invokeId, { resolve, reject, timer });
      this.write({
        t: "call",
        id: `host-call-${hostSequence}`,
        channel,
        data: { ...params, __call: method, invokeId },
      });
    });
  }

  /** 对 `__ui` 注入回答（app respondUI 的桥分支：`{__call:"respond", id, ...answer}`）。 */
  respondUI(id: string, answer: Record<string, unknown>): void {
    this.write({
      t: "call",
      id: `host-ui-${++hostSequence}`,
      channel: "__ui",
      data: { __call: "respond", id, ...answer },
    });
  }

  /** 等待一帧到达（轮询 frames；测试断言 push / hello 用）。 */
  async waitForFrame(
    predicate: (frame: HostFrame) => boolean,
    timeoutMs = 5_000,
    label = "host frame",
  ): Promise<HostFrame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(
          `timeout waiting for ${label}; frames so far: ${JSON.stringify(this.frames).slice(0, 2000)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** 关闭并拒绝所有未决 call（清理用；幂等）。 */
  close(reason: Error = new Error("test host closed")): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of [...this.pending]) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.pending.clear();
    this.inbound.destroy();
    this.outbound.destroy();
  }

  private write(frame: Record<string, unknown>): void {
    this.inbound.write(`${JSON.stringify(frame)}\n`);
  }

  private handleLine(line: string): void {
    let frame: HostFrame;
    try {
      frame = JSON.parse(line) as HostFrame;
    } catch {
      return;
    }
    this.frames.push(frame);
    if (frame.t === "hello" && Array.isArray(frame.channels)) {
      for (const name of frame.channels) this.channels.add(name);
      return;
    }
    if (frame.t === "push" && typeof frame.channel === "string") {
      this.pushes.push({ channel: frame.channel, data: frame.data });
    }
    const data = frame.data;
    const invokeId =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>).invokeId
        : undefined;
    if (typeof invokeId === "string") {
      const pending = this.pending.get(invokeId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(invokeId);
        pending.resolve(data);
      }
    }
  }
}

// ── fake ExtensionContext ────────────────────────────────────────────

function createFakeAssistantMessage(text: string): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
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
}

/**
 * 假上游 ExtensionContext（只填兼容层与迁移扩展实际读取的成员）。用
 * `Object.assign(Object.create(null), …)` 免去 `as unknown as` 强转（与
 * test/unit/extensions/compat.test.ts 同一手法）。
 */
function buildFakeContext(
  runtime: ExtensionTestRuntime,
  overrides: Record<string, unknown>,
): ExtensionContext {
  const assistantText = () => runtime.llm.responses.shift() ?? "";
  const ctx = Object.assign(Object.create(null), {
    cwd: overrides.cwd ?? process.cwd(),
    mode: "rpc",
    hasUI: true,
    ui: overrides.ui ?? runtime.ui,
    sessionManager: overrides.sessionManager ?? {
      getSessionId: () => "test-session",
      getSessionDir: () => "/tmp/test-session-dir",
      getSessionName: () => runtime.getSessionNameReturn,
      getEntries: vi.fn(() => []),
      // 上游 ReadonlySessionManager 成员（todo-ext 等按分支恢复状态的扩展用）
      getBranch: vi.fn(() => []),
    },
    model: {
      api: "openai-completions",
      provider: "mock",
      id: "mock-1",
      name: "Mock Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
      baseUrl: "http://127.0.0.1:1",
    },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (
        _model: unknown,
        context: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => {
        runtime.llm.calls.push({ context, options });
        const failure = runtime.llm.errors.shift();
        if (failure !== undefined) {
          return {
            result: async () => {
              throw failure;
            },
          };
        }
        const text = assistantText();
        return { result: async () => createFakeAssistantMessage(text) };
      },
    },
  });
  return Object.assign(ctx, overrides) as ExtensionContext;
}

// ── fake ExtensionAPI ────────────────────────────────────────────────

function buildFakePi(runtime: ExtensionTestRuntime): ExtensionAPI {
  const pi = Object.assign(Object.create(null), {
    on: (event: never, handler: (event: never, ctx: ExtensionContext) => unknown) => {
      runtime.registrations.push({ event: String(event), handler });
      const handlerRef = handler;
      return () => {
        const index = runtime.registrations.findIndex((r) => r.handler === handlerRef);
        if (index >= 0) runtime.registrations.splice(index, 1);
      };
    },
    registerTool: (tool: RegisteredTool) => {
      runtime.tools.set(tool.name, tool);
    },
    registerCommand: (name: string, options: Omit<RegisteredCommand, "name">) => {
      runtime.commands.set(name, { name, ...options });
    },
    registerFlag: (name: string, options: Omit<RegisteredFlag, "name">) => {
      runtime.flags.set(name, { name, ...options });
    },
    registerShortcut: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    getFlag: (name: string) => {
      if (name in runtime.flagValues) return runtime.flagValues[name];
      return runtime.flags.get(name)?.default;
    },
    getSettings: () => runtime.settings,
    sendMessage: runtime.sendMessage,
    sendUserMessage: runtime.sendUserMessage,
    appendEntry: runtime.appendEntry,
    setSessionName: runtime.setSessionName,
    getSessionName: () => runtime.getSessionNameReturn,
    setLabel: vi.fn(),
    exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0, code: 0 })),
    getActiveTools: vi.fn(() => []),
    getAllTools: vi.fn(() => []),
    setActiveTools: vi.fn(),
    getCommands: vi.fn(() => []),
    getThinkingLevel: vi.fn(() => "off" as const),
  });
  return pi as ExtensionAPI;
}

// ── createExtensionTestRuntime ───────────────────────────────────────

export function createExtensionTestRuntime(options: TestRuntimeOptions = {}): ExtensionTestRuntime {
  const runtime: ExtensionTestRuntime = {
    pi: undefined as unknown as ExtensionAPI,
    registrations: [],
    tools: new Map(),
    commands: new Map(),
    flags: new Map(),
    flagValues: { ...(options.flagValues ?? {}) },
    settings: { ...(options.settings ?? {}) },
    llm: {
      responses: [...(options.llmResponses ?? [])],
      errors: [...(options.llmErrors ?? [])],
      calls: [],
    },
    entries: [],
    appendEntry: vi.fn((customType: string, data?: unknown) => {
      runtime.entries.push({ customType, data });
    }),
    setSessionName: vi.fn(),
    sendUserMessage: vi.fn(),
    sendMessage: vi.fn(),
    getSessionNameReturn: undefined,
    ui: {
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => false),
      input: vi.fn(async () => undefined),
      notify: vi.fn(),
      editor: vi.fn(async () => undefined),
      setStatus: vi.fn(),
      setTitle: vi.fn(),
      setWidget: vi.fn(),
      setWorkingMessage: vi.fn(),
    },
    host: null,
    createContext(overrides: Record<string, unknown> = {}) {
      return buildFakeContext(runtime, overrides);
    },
    forkContext(overrides: Record<string, unknown> = {}) {
      return forkCtx(null, runtime.createContext(overrides));
    },
    async emit(event: string, payload: unknown, ctx?: ExtensionContext) {
      const dispatchCtx = ctx ?? runtime.createContext();
      const list = runtime.registrations.filter((r) => r.event === event).map((r) => r.handler);
      return Promise.all(list.map((handler) => handler(payload as never, dispatchCtx)));
    },
    emitUI(event: UIEvent, ctx?: CompatExtensionContext) {
      return getSharedUIHub().emitUIEventForTests(event, ctx);
    },
    async callTool(toolName: string, params: Record<string, unknown> = {}, ctx?: ExtensionContext) {
      const tool = runtime.tools.get(toolName);
      if (!tool) throw new Error(`Tool "${toolName}" not registered`);
      return tool.execute(
        "test-call-id",
        params,
        undefined,
        undefined,
        ctx ?? runtime.createContext(),
      );
    },
    async callCommand(commandName: string, args = "", ctx?: ExtensionContext) {
      const command = runtime.commands.get(commandName);
      if (!command) throw new Error(`Command "${commandName}" not registered`);
      await command.handler(args, ctx ?? runtime.createContext());
    },
    cleanup() {
      runtime.host?.close();
      runtime.host = null;
      setSharedBridgeForTests(null);
      resetSharedUIHubForTests();
      resetCompatWarnStateForTests();
      // fork 的 runtime 级 tool operations provider 槽（bash-ext provider 分支
      // 测试注入用）——同样按进程级单例清理。
      resetCompatToolOperationsProviderForTests();
    },
  };

  runtime.pi = buildFakePi(runtime);

  if (options.bridge !== false) {
    const host = new TestExtensionHost();
    runtime.host = host;
    // 内存端点注入共享单例：compat 的 getSharedBridge() 拿到的就是这个桥，
    // 绝不探测/读写真实 fd 3（vitest worker 自己占着它，碰了会挂死）。
    setSharedBridgeForTests(new ExtensionBridge(host.endpoints()));
  } else {
    // "桥不可用"模式同样要注入单例——可用性探测恒 false。否则 compat 的
    // getSharedBridge() 会新建真实桥并探测 fd 3（vitest worker 持有 fd 3，
    // 探测可能成功并把 worker 的 IPC 当桥流量，实测会把测试进程挂死）。
    setSharedBridgeForTests(new ExtensionBridge(undefined, { isHostPipeAvailable: () => false }));
  }

  return runtime;
}
