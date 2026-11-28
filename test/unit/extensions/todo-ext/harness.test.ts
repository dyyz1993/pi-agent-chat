/**
 * @vitest-environment node
 *
 * todo-ext 扩展迁移测试（来源：fork extensions/todo-ext/index.test.ts）。
 *
 * 与 fork 版的差异：fork 用真实核心类（ExtensionRunner / ChannelManager /
 * SessionManager / ModelRegistry / AuthStorage）+ session harness 搭运行时；
 * 迁移后统一用 _compat/testing 工具包（内存桥，不碰真实 fd 3）：
 *  - fork Tier 1（注册 + channel）→ runtime.host.channels / waitForPush 断言；
 *  - fork 的 "pending channels 在 flushPendingChannels 后 resolved" 用例是 fork
 *    runtime 的注册机制（上游桥没有 pending/flush 概念，注册即 hello 通告），
 *    由 channel 注册用例覆盖，不再单列；
 *  - fork Tier 2（session harness 驱动 faux LLM 工具调用）→ 直接 callTool
 *    断言返回值（同一 execute 路径，断言不放宽）；
 *  - channel push 经内存桥异步到达，push 断言一律走 waitForPush（超时即失败，
 *    不静默放宽）。
 */
import { afterEach, describe, expect, it } from "vitest";

import todoExtFactory from "../../../../extensions/todo-ext/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import type { TodoItem } from "../../../../extensions/todo-ext/contract";

let runtime: ExtensionTestRuntime | undefined;

function setup(): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime();
  todoExtFactory(runtime.pi);
  return runtime;
}

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

interface TodoToolResult {
  content: Array<{ type: string; text: string }>;
  details: {
    action: string;
    todos: TodoItem[];
    nextId: number;
    error?: string;
    added?: TodoItem[];
    modified?: TodoItem[];
    deleted?: TodoItem[];
    totalActive?: number;
  };
}

async function runTodo(params: Record<string, unknown>): Promise<TodoToolResult> {
  return (await runtime!.callTool("todo", params)) as TodoToolResult;
}

/** 收集 todo channel 上 action 匹配的 push 事件。 */
function pushesFor(rt: ExtensionTestRuntime, action: string): Array<Record<string, unknown>> {
  return rt
    .host!.pushes.filter((p) => p.channel === "todo")
    .map((p) => p.data as Record<string, unknown>)
    .filter((d) => d.action === action);
}

/**
 * channel emit 经内存桥异步到达（stream 'data' 事件），工具返回不等于帧已到。
 * 轮询等待指定 action 的 push（带超时，断言不静默放宽）。
 */
async function waitForPush(
  rt: ExtensionTestRuntime,
  action: string,
  timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = pushesFor(rt, action)[0];
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for todo push "${action}"; frames: ${JSON.stringify(rt.host!.frames).slice(0, 800)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("todo-ext registration and channel", () => {
  it("registers the todo tool", () => {
    const rt = setup();
    const tool = rt.tools.get("todo");
    expect(tool).toBeDefined();
    expect(tool!.name).toBe("todo");
    expect(tool!.description).toContain("Manage a todo list");
  });

  it("registers the /todos command", () => {
    const rt = setup();
    expect(rt.commands.has("todos")).toBe(true);
    expect(rt.commands.get("todos")!.description).toContain("todos");
  });

  it("registers the todo channel (hello announcement)", async () => {
    const rt = setup();
    // 内存桥：注册即发 hello 能力通告（fork 的 flushPendingChannels 语义由
    // 桥的 hello 通告承担）
    await rt.host!.waitForFrame((frame) => frame.t === "hello", 2_000, "hello");
    expect(rt.host!.channels.has("todo")).toBe(true);
  });

  it("emits restored event on session_start via channel", async () => {
    const rt = setup();
    await rt.emit("session_start", { type: "session_start", reason: "startup" });
    const restored = await waitForPush(rt, "restored");
    expect(restored.action).toBe("restored");
    expect(Array.isArray(restored.todos)).toBe(true);
  });

  it("restores todos from session entries on session_start (custom entry + toolResult details)", async () => {
    const rt = setup();
    const branch = [
      {
        type: "custom",
        customType: "todo",
        data: { action: "add", todos: [{ id: 1, text: "from entry", done: false }], nextId: 2 },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          details: {
            action: "add",
            todos: [{ id: 2, text: "from tool result", done: false }],
            nextId: 3,
          },
        },
      },
    ];
    const ctx = rt.createContext({
      sessionManager: {
        getSessionId: () => "test-session",
        getSessionDir: () => "/tmp/test-session-dir",
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => branch,
      },
    });
    await rt.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    // 后一条 toolResult details 覆盖前面的 custom entry（fork 的 restore 顺序）
    const restored = await waitForPush(rt, "restored");
    expect(restored.todos).toEqual([{ id: 2, text: "from tool result", done: false }]);

    // list 看到恢复出的 todo
    const result = (await rt.callTool("todo", { action: "list" }, ctx)) as TodoToolResult;
    expect(result.details.totalActive).toBe(1);
    expect(result.details.todos[0]!.text).toBe("from tool result");
    expect(result.details.nextId).toBe(3);
  });
});

describe("todo-ext tool execution", () => {
  // ── add ──

  it("add: creates a single todo", async () => {
    setup();
    const result = await runTodo({ action: "add", text: "Write tests" });

    expect(result.details.action).toBe("add");
    expect(result.details.added).toHaveLength(1);
    expect(result.details.added![0]!.text).toBe("Write tests");
    expect(result.details.todos).toHaveLength(1);
    expect(result.details.nextId).toBe(2);
    expect(result.content[0]!.text).toContain("Created 1 todo");
    expect(result.content[0]!.text).toContain("✅");
  });

  it("add: creates batch todos with newline-separated text", async () => {
    setup();
    const result = await runTodo({ action: "add", text: "Step 1\nStep 2\nStep 3" });

    expect(result.details.action).toBe("add_batch");
    expect(result.details.added).toHaveLength(3);
    expect(result.details.added!.map((t) => t.text)).toEqual(["Step 1", "Step 2", "Step 3"]);
    expect(result.content[0]!.text).toContain("Created 3 todos");
  });

  it("add: error when text is missing", async () => {
    const rt = setup();
    const result = await runTodo({ action: "add" });

    expect(result.details.error).toBe("text required");
    expect(result.content[0]!.text).toContain("Error");
    // fork 行为：add_error 也发 channel error 事件 + persist add_error
    await waitForPush(rt, "error");
    const entries = rt.entries.filter((e) => e.customType === "todo");
    expect(entries.at(-1)!.data).toMatchObject({ action: "add_error" });
  });

  it("add: respects priority parameter", async () => {
    setup();
    const result = await runTodo({ action: "add", text: "Urgent task", priority: "high" });

    expect(result.details.added![0]!.priority).toBe("high");
  });

  it("add: emits channel add event and persists a todo entry", async () => {
    const rt = setup();
    await runTodo({ action: "add", text: "persisted" });

    await waitForPush(rt, "add");
    const entries = rt.entries.filter((e) => e.customType === "todo");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data).toMatchObject({ action: "add", nextId: 2 });
    expect((entries[0]!.data as { todos: TodoItem[] }).todos[0]!.text).toBe("persisted");
  });

  // ── list ──

  it("list: returns empty when no todos", async () => {
    const rt = setup();
    const result = await runTodo({ action: "list" });

    expect(result.details.totalActive).toBe(0);
    expect(result.content[0]!.text).toContain("No todos");
    await waitForPush(rt, "list");
  });

  it("list: returns active todos after adding", async () => {
    setup();
    await runTodo({ action: "add", text: "Task A" });
    await runTodo({ action: "add", text: "Task B" });
    const result = await runTodo({ action: "list" });

    expect(result.details.totalActive).toBe(2);
    expect(result.details.todos.map((t) => t.text)).toContain("Task A");
    expect(result.details.todos.map((t) => t.text)).toContain("Task B");
  });

  // ── toggle ──

  it("toggle: marks a todo as done", async () => {
    const rt = setup();
    await runTodo({ action: "add", text: "Toggle me" });
    const result = await runTodo({ action: "toggle", id: 1 });

    expect(result.details.action).toBe("toggle");
    expect(result.details.modified).toHaveLength(1);
    expect(result.details.modified![0]!.done).toBe(true);
    await waitForPush(rt, "toggle");
  });

  it("toggle: error when id is missing", async () => {
    setup();
    const result = await runTodo({ action: "toggle" });

    expect(result.details.error).toBe("id required");
  });

  it("toggle: error when id not found", async () => {
    const rt = setup();
    const result = await runTodo({ action: "toggle", id: 999 });

    expect(result.details.error).toContain("not found");
    expect(result.content[0]!.text).toContain("Error");
    await waitForPush(rt, "error");
  });

  // ── remove ──

  it("remove: deletes a todo by id", async () => {
    const rt = setup();
    await runTodo({ action: "add", text: "Remove me" });
    const result = await runTodo({ action: "remove", id: 1 });

    expect(result.details.action).toBe("remove");
    expect(result.details.deleted).toHaveLength(1);
    expect(result.details.deleted![0]!.deleted).toBe(true);
    await waitForPush(rt, "remove");
  });

  it("remove: error when id is missing", async () => {
    setup();
    const result = await runTodo({ action: "remove" });

    expect(result.details.error).toBe("id required");
  });

  it("remove: error when id not found", async () => {
    setup();
    const result = await runTodo({ action: "remove", id: 999 });

    expect(result.details.error).toContain("not found");
  });

  // ── clear ──

  it("clear: removes all todos", async () => {
    const rt = setup();
    await runTodo({ action: "add", text: "Task 1" });
    await runTodo({ action: "add", text: "Task 2" });
    const result = await runTodo({ action: "clear" });

    expect(result.details.todos).toHaveLength(0);
    expect(result.details.nextId).toBe(1);
    expect(result.content[0]!.text).toContain("Cleared 2 todos");
    await waitForPush(rt, "clear");
    const entries = rt.entries.filter((e) => e.customType === "todo");
    expect(entries.at(-1)!.data).toMatchObject({ action: "clear", nextId: 1 });
  });

  // ── widget（fork 经 ctx.ui.setWidget 渲染；上游 ui.setWidget 走 stdout 子协议）──

  it("updates the editor widget on add (plain text when ctx.ui has no theme)", async () => {
    const rt = setup();
    const ctx = rt.createContext();
    await rt.callTool("todo", { action: "add", text: "widget me" }, ctx);

    expect(ctx.ui.setWidget).toHaveBeenCalled();
    const [key, lines] = ctx.ui.setWidget.mock.calls.at(-1)! as [string, string[] | undefined];
    expect(key).toBe("todo-todos");
    expect(lines?.[0]).toContain("widget me");
  });

  // ── multi-step workflow（fork 同款端到端）──

  it("full workflow: add, toggle, add more, list, remove, clear", async () => {
    setup();

    const addResult = await runTodo({ action: "add", text: "Task A\nTask B" });
    expect(addResult.details.action).toBe("add_batch");
    expect(addResult.details.added).toHaveLength(2);

    const toggleResult = await runTodo({ action: "toggle", id: 1 });
    expect(toggleResult.details.action).toBe("toggle");
    expect(toggleResult.details.modified![0]!.done).toBe(true);

    const addPrioResult = await runTodo({ action: "add", text: "Task C", priority: "high" });
    expect(addPrioResult.details.added![0]!.priority).toBe("high");

    const listResult = await runTodo({ action: "list" });
    expect(listResult.details.todos).toHaveLength(3);
    // totalActive 统计“未删除”（A done 也计入），fork 语义一致
    expect(listResult.details.totalActive).toBe(3);

    const removeResult = await runTodo({ action: "remove", id: 2 });
    expect(removeResult.details.deleted![0]!.id).toBe(2);

    const clearResult = await runTodo({ action: "clear" });
    expect(clearResult.details.todos).toHaveLength(0);
    expect(clearResult.details.nextId).toBe(1);
  });

  // ── /todos 命令 ──

  it("/todos command lists active todos via ctx.ui.notify", async () => {
    const rt = setup();
    const ctx = rt.createContext();
    await rt.callTool("todo", { action: "add", text: "cmd task" }, ctx);

    await rt.callCommand("todos", "", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    const message = ctx.ui.notify.mock.calls[0]![0] as string;
    expect(message).toContain("Todos (0/1)");
    expect(message).toContain("#1: cmd task");
  });

  // ── sub-agent 只读模式 ──

  it("PI_SUBAGENT mode: registers nothing and injects parent todos into context", async () => {
    const saved = { sub: process.env.PI_SUBAGENT, parent: process.env.PI_PARENT_TODOS };
    process.env.PI_SUBAGENT = "true";
    process.env.PI_PARENT_TODOS = JSON.stringify([{ id: 7, text: "parent task", done: false }]);
    try {
      setup();
      const sub = runtime!;
      expect(sub.tools.size).toBe(0);
      expect(sub.commands.size).toBe(0);
      // context 事件注入 parent todo 提示
      const ctx = sub.createContext();
      const results = await sub.emit(
        "context",
        { type: "context", messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        ctx,
      );
      expect(results).toHaveLength(1);
      const injected = (results[0] as { messages: Array<{ content: Array<{ text: string }> }> })
        .messages;
      expect(injected).toHaveLength(2);
      expect(JSON.stringify(injected[1])).toContain("parent task");
    } finally {
      if (saved.sub === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = saved.sub;
      if (saved.parent === undefined) delete process.env.PI_PARENT_TODOS;
      else process.env.PI_PARENT_TODOS = saved.parent;
    }
  });
});
