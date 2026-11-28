/**
 * @vitest-environment node
 *
 * ask-tools 扩展迁移测试（来源：fork extensions/ask-tools/__tests__/harness.test.ts）。
 *
 * 与 fork 版的差异：fork 直接 mock ctx.ui.askUserQuestion；迁移后
 * askUserQuestion 走 _compat UI hub（forkCtx 挂载，不能在 ctx.ui 上覆盖），
 * 所以回答用 hub 的 ui 处理器注入（fork wrapUIForInterception 语义：
 * 处理器回包先到先得），"未回答"路径走真实桥请求 + 1ms 超时。
 */
import { afterEach, describe, expect, it } from "vitest";

import askToolsExtension from "../../../../extensions/ask-tools/index.ts";
import {
  getSharedUIHub,
  type AskUserQuestionResponse,
  type UIEvent,
} from "../../../../extensions/_compat/index";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;

function setup(): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime();
  askToolsExtension(runtime.pi);
  return runtime;
}

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

describe("ask-tools extension", () => {
  it("registers exactly 2 tools", () => {
    const rt = setup();
    expect(Array.from(rt.tools.keys())).toEqual(["ask-user-question", "ask-notify"]);
  });

  describe("ask-user-question tool", () => {
    it("delegates to the fork UI mechanism and returns answers", async () => {
      const rt = setup();
      const fakeAnswers: AskUserQuestionResponse = {
        action: "responded",
        answers: { scope: { selected: ["backend"], text: undefined } },
      };
      const seen: UIEvent[] = [];
      const off = getSharedUIHub().onUI((event) => {
        seen.push(event);
        return fakeAnswers;
      });

      const result = await rt.callTool("ask-user-question", {
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            options: [{ label: "frontend" }, { label: "backend" }],
          },
        ],
      });
      off();

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        type: "ui",
        method: "askUserQuestion",
        toolCallId: "test-call-id",
      });
      expect(seen[0].questions).toEqual([
        expect.objectContaining({ id: "scope", header: "Scope" }),
      ]);
      expect(result).toEqual({
        content: [{ type: "text", text: `User answered: ${JSON.stringify(fakeAnswers.answers)}` }],
        details: fakeAnswers,
      });
    });

    it("returns 'User did not answer' when the dialog resolves undefined (real bridge round + timeout)", async () => {
      const rt = setup();
      const off = getSharedUIHub().onUI(() => undefined);

      const result = (await rt.callTool("ask-user-question", {
        questions: [
          {
            id: "q",
            header: "Q",
            question: "?",
            options: [{ label: "a" }, { label: "b" }],
          },
        ],
        timeout: 1,
      })) as { content: Array<{ type: string; text: string }> };
      off();

      expect(result.content[0].text).toBe("User did not answer.");
      // 请求确实经桥发到了宿主（app 收到 extension_ui_request）
      const request = await rt.host!.waitForFrame(
        (frame) =>
          frame.t === "push" && (frame.data as { method?: string })?.method === "askUserQuestion",
        2_000,
        "askUserQuestion bridge request",
      );
      expect((request.data as Record<string, unknown>).type).toBe("extension_ui_request");
    });

    it("passes title and timeout through to the UI request", async () => {
      const rt = setup();
      const seen: UIEvent[] = [];
      const off = getSharedUIHub().onUI((event) => {
        seen.push(event);
        return undefined;
      });

      await rt.callTool("ask-user-question", {
        title: "Choose strategy",
        questions: [
          {
            id: "s",
            header: "Strategy",
            question: "Which?",
            options: [{ label: "x" }, { label: "y" }],
          },
        ],
        timeout: 1,
      });
      off();
      // 等 1ms 超时落定，避免悬挂的 pending 进入下一个用例
      await rt.host!.waitForFrame(
        (frame) =>
          frame.t === "push" && (frame.data as { type?: string })?.type === "extension_ui_resolved",
        2_000,
        "extension_ui_resolved",
      );

      expect(seen[0]).toMatchObject({ title: "Choose strategy", timeout: 1 });
    });
  });

  describe("ask-notify tool", () => {
    it("delegates to upstream ctx.ui.notify with message and type", async () => {
      const rt = setup();
      const ctx = rt.createContext();

      await rt.callTool("ask-notify", { message: "Build complete", type: "info" }, ctx);

      expect(rt.ui.notify).toHaveBeenCalledWith("Build complete", "info");
    });

    it("returns 'Notified user' content", async () => {
      const rt = setup();

      const result = (await rt.callTool("ask-notify", { message: "Done" })) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0].text).toBe("Notified user");
    });

    it("defaults type to undefined when not provided", async () => {
      const rt = setup();

      await rt.callTool("ask-notify", { message: "hi" });

      expect(rt.ui.notify).toHaveBeenCalledWith("hi", undefined);
    });
  });
});
