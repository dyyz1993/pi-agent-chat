import { describe, expect, it } from "vitest";
import {
  addToolBlockToCounts,
  classifyTool,
  emptyToolKindCounts,
  summarizeToolBlock,
} from "../../../src/mainview/lib/tool-row";
import { assignTurns } from "../../../src/mainview/lib/turn-grouping";
import type { ChatMessage, ContentBlock } from "../../../src/mainview/types";

describe("classifyTool", () => {
  it("maps the tool names we actually see to verbs, case / mcp-prefix insensitive", () => {
    expect(classifyTool("read")).toBe("read");
    expect(classifyTool("Edit")).toBe("edit");
    expect(classifyTool("write")).toBe("write");
    expect(classifyTool("bash")).toBe("exec");
    expect(classifyTool("bash-ext")).toBe("exec");
    expect(classifyTool("grep")).toBe("search");
    expect(classifyTool("ls")).toBe("search");
    expect(classifyTool("web-fetch")).toBe("web");
    expect(classifyTool("ask-user-question")).toBe("ask");
    expect(classifyTool("mcp__github__create_issue")).toBe("other");
    expect(classifyTool("something-new")).toBe("other");
  });
});

describe("summarizeToolBlock", () => {
  it("read → file name, image gets the image icon", () => {
    const row = summarizeToolBlock({
      type: "toolExecution",
      toolCallId: "t1",
      toolName: "read",
      args: JSON.stringify({ path: "/Users/x/Project/temporary/pi-agent-chat/README.md" }),
      status: "done",
      startedAt: 1_000,
      endedAt: 1_400,
    })!;
    expect(row).toMatchObject({ kind: "read", target: "README.md", icon: "file", status: "done", durationMs: 400 });
    const img = summarizeToolBlock({
      type: "toolExecution",
      toolCallId: "t2",
      toolName: "read",
      args: JSON.stringify({ path: "/tmp/shot.png" }),
      status: "done",
    })!;
    expect(img.icon).toBe("image");
  });

  it("bash → the model's description first, else the first line of the command", () => {
    const withDesc = summarizeToolBlock({
      type: "toolExecution",
      toolCallId: "t3",
      toolName: "bash",
      args: JSON.stringify({ command: "cd x && grep -n foo bar | head -20", description: "Find foo in bar" }),
      status: "done",
    })!;
    expect(withDesc).toMatchObject({ kind: "exec", target: "Find foo in bar", icon: "terminal" });
    const noDesc = summarizeToolBlock({
      type: "toolExecution",
      toolCallId: "t4",
      toolName: "bash",
      args: JSON.stringify({ command: "\n  echo mock-tool-ran\n  echo more" }),
      status: "done",
    })!;
    expect(noDesc.target).toBe("echo mock-tool-ran");
  });

  it("status follows the block: toolCall = running, failed toolResult = error, background stays background", () => {
    expect(summarizeToolBlock({ type: "toolCall", id: "c", name: "edit", input: JSON.stringify({ path: "/a/b.ts" }) })!).toMatchObject({
      kind: "edit",
      status: "running",
      icon: "edit",
      target: "b.ts",
    });
    expect(
      summarizeToolBlock({ type: "toolResult", toolCallId: "c", toolName: "read", args: JSON.stringify({ path: "/x.png" }), content: "boom", isError: true })!,
    ).toMatchObject({ kind: "read", status: "error", icon: "image" });
    expect(
      summarizeToolBlock({
        type: "toolExecution",
        toolCallId: "bg",
        toolName: "bash",
        args: "{}",
        status: "background",
      })!,
    ).toMatchObject({ kind: "exec", status: "background" });
  });

  it("bad JSON args and non-tool blocks do not throw", () => {
    expect(summarizeToolBlock({ type: "toolExecution", toolCallId: "x", toolName: "bash", args: "not json", status: "done" })!.target).toBe("bash");
    expect(summarizeToolBlock({ type: "text", text: "hi" })).toBeNull();
    expect(summarizeToolBlock({ type: "thinking", thinking: "hm" })).toBeNull();
  });
});

describe("turn tool counts", () => {
  it("counts each tool kind in the process (other kinds are not counted)", () => {
    let counts = emptyToolKindCounts();
    const blocks: ContentBlock[] = [
      { type: "toolCall", id: "a", name: "read", input: JSON.stringify({ path: "/x.ts" }) },
      { type: "toolCall", id: "b", name: "bash", input: JSON.stringify({ command: "ls" }) },
      { type: "toolCall", id: "c", name: "bash", input: JSON.stringify({ command: "pwd" }) },
      { type: "toolCall", id: "d", name: "edit", input: JSON.stringify({ path: "/x.ts" }) },
      { type: "toolCall", id: "e", name: "mcp__foo__bar", input: "{}" },
      { type: "text", text: "not a tool" },
    ];
    for (const block of blocks) counts = addToolBlockToCounts(counts, block);
    expect(counts).toEqual({ read: 1, exec: 2, edit: 1, write: 0, search: 0, web: 0, ask: 0 });
  });

  it("assignTurns exposes the same counts on the turn summary (intermediate rows and the final row's hidden blocks)", () => {
    const u: ChatMessage = { id: "u", role: "user", content: [{ type: "text", text: "q" }], timestamp: 0 } as ChatMessage;
    const mid: ChatMessage = {
      id: "m",
      role: "assistant",
      content: [
        { type: "toolCall", id: "1", name: "read", input: JSON.stringify({ path: "/a.md" }) },
        { type: "toolCall", id: "2", name: "bash", input: JSON.stringify({ command: "ls", description: "List files" }) },
      ],
      timestamp: 1,
    } as ChatMessage;
    const fin: ChatMessage = {
      id: "f",
      role: "assistant",
      content: [
        { type: "toolCall", id: "3", name: "edit", input: JSON.stringify({ path: "/a.md" }) },
        { type: "text", text: "done" },
      ],
      timestamp: 2,
    } as ChatMessage;
    const g = assignTurns([u, mid, fin]);
    expect(g.turns[0].toolCount).toBe(3);
    expect(g.turns[0].toolKinds).toEqual({ read: 1, exec: 1, edit: 1, write: 0, search: 0, web: 0, ask: 0 });
  });
});
