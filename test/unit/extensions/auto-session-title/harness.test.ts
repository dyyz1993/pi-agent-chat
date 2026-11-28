/**
 * @vitest-environment node
 *
 * auto-session-title 扩展迁移测试（来源：fork
 * extensions/auto-session-title/__tests__/harness.test.ts）。
 *
 * 与 fork 版的差异：fork mock pi.callLLM；迁移后 callLLM 走 compat 的
 * ctx.modelRegistry.streamSimple 路径，所以注入点是 runtime.llm.responses
 * 队列，调用记录断言 runtime.llm.calls（systemPrompt / messages / maxTokens）。
 */
import { afterEach, describe, expect, it } from "vitest";

import autoSessionTitle from "../../../../extensions/auto-session-title/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;

function setup(getSessionNameReturn: string | undefined = undefined): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime();
  runtime.getSessionNameReturn = getSessionNameReturn;
  autoSessionTitle(runtime.pi);
  return runtime;
}

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

/** Create a mock SessionEntry that looks like a user message. */
function makeUserEntry(text: string) {
  return {
    type: "message",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

/** Create a mock SessionEntry that looks like an assistant message. */
function makeAssistantEntry(text: string) {
  return {
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

describe("auto-session-title extension", () => {
  it("registers a turn_end handler (on the upstream event name)", () => {
    const rt = setup();
    expect(rt.registrations.map((r) => r.event)).toEqual(["turn_end"]);
  });

  it("generates and sets session title on first turn_end (turnIndex === 0)", async () => {
    const rt = setup();
    rt.llm.responses.push("Fix login bug");

    const ctx = rt.createContext({
      sessionManager: {
        getSessionId: () => "sess",
        getSessionDir: () => "/tmp/sess",
        getEntries: () => [makeUserEntry("fix the login bug")],
      },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.llm.calls).toHaveLength(1);
    expect(String(rt.llm.calls[0].context.systemPrompt)).toContain("Generate a very short title");
    expect(rt.llm.calls[0].context.messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "fix the login bug" }],
      }),
    ]);
    expect(rt.llm.calls[0].options.maxTokens).toBe(30);
    expect(rt.setSessionName).toHaveBeenCalledWith("Fix login bug");
    expect(rt.appendEntry).toHaveBeenCalledWith(
      "auto_session_title",
      expect.objectContaining({ title: "Fix login bug" }),
    );
    expect(rt.entries).toHaveLength(1);
  });

  it("skips when turnIndex > 0", async () => {
    const rt = setup();
    const ctx = rt.createContext();

    await rt.emit("turn_end", { turnIndex: 1 }, ctx);

    expect(rt.llm.calls).toHaveLength(0);
    expect(rt.setSessionName).not.toHaveBeenCalled();
  });

  it("skips when session already has a name", async () => {
    const rt = setup("Existing Name");
    const ctx = rt.createContext({
      sessionManager: {
        getEntries: () => [makeUserEntry("hello")],
      },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.llm.calls).toHaveLength(0);
    expect(rt.setSessionName).not.toHaveBeenCalled();
  });

  it("skips when first user message is empty", async () => {
    const rt = setup();
    const ctx = rt.createContext({
      sessionManager: {
        getEntries: () => [makeAssistantEntry("hi")],
      },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.llm.calls).toHaveLength(0);
  });

  it("handles string content in user messages", async () => {
    const rt = setup();
    rt.llm.responses.push("Test title");

    const ctx = rt.createContext({
      sessionManager: {
        getEntries: () => [
          {
            type: "message",
            message: { role: "user", content: "plain string content" },
          },
        ],
      },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.llm.calls[0].context.messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: [{ type: "text", text: "plain string content" }],
      }),
    ]);
    expect(rt.setSessionName).toHaveBeenCalledWith("Test title");
  });

  it("cleans think tags from LLM output", async () => {
    const rt = setup();
    rt.llm.responses.push("<think>reasoning here</think>Actual Title");

    const ctx = rt.createContext({
      sessionManager: { getEntries: () => [makeUserEntry("test")] },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.setSessionName).toHaveBeenCalledWith("Actual Title");
  });

  it("truncates long titles to 100 characters", async () => {
    const rt = setup();
    rt.llm.responses.push("A".repeat(200));

    const ctx = rt.createContext({
      sessionManager: { getEntries: () => [makeUserEntry("test")] },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    const calledTitle = rt.setSessionName.mock.calls[0]?.[0] as string;
    expect(calledTitle.length).toBeLessThanOrEqual(100);
  });

  it("takes first non-empty line of LLM output", async () => {
    const rt = setup();
    rt.llm.responses.push("First Line\nSecond Line\nThird Line");

    const ctx = rt.createContext({
      sessionManager: { getEntries: () => [makeUserEntry("test")] },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.setSessionName).toHaveBeenCalledWith("First Line");
  });

  it("silently ignores LLM failures (does not throw)", async () => {
    const rt = setup();
    // streamSimple.result() 按队列 reject → compat callLLM reject → 扩展吞掉
    rt.llm.errors.push(new Error("LLM unavailable"));

    const ctx = rt.createContext({
      sessionManager: { getEntries: () => [makeUserEntry("test")] },
    });

    // Should not throw
    await expect(rt.emit("turn_end", { turnIndex: 0 }, ctx)).resolves.toBeDefined();
    expect(rt.setSessionName).not.toHaveBeenCalled();
  });

  it("does not set title when cleaned title is empty", async () => {
    const rt = setup();
    rt.llm.responses.push("<think>all thinking</think>");

    const ctx = rt.createContext({
      sessionManager: { getEntries: () => [makeUserEntry("test")] },
    });

    await rt.emit("turn_end", { turnIndex: 0 }, ctx);

    expect(rt.setSessionName).not.toHaveBeenCalled();
  });
});
