/**
 * 一问一答的归组纯函数（lib/turn-grouping.ts）：按轮归组、最终一条露哪些块、轮状态、更早的轮。
 */
import { describe, expect, it } from "vitest";
import {
  assignTurns,
  deriveTurnStatus,
  hiddenBlockIndexesForFinal,
  isOlderTurn,
  KEEP_RECENT_TURNS,
} from "../../../src/mainview/lib/turn-grouping";
import type { ChatMessage, ContentBlock } from "../../../src/mainview/types";

let counter = 0;
function msg(role: ChatMessage["role"], content: ContentBlock[], extra: Partial<ChatMessage> = {}): ChatMessage {
  counter += 1;
  return {
    id: `m${counter}`,
    role,
    content,
    timestamp: counter,
    ...extra,
  } as ChatMessage;
}
const text = (value: string): ContentBlock => ({ type: "text", text: value } as ContentBlock);
const tool = (id: string, status: "running" | "done" | "error" = "done"): ContentBlock =>
  ({ type: "toolExecution", toolCallId: id, toolName: "bash", status, args: "", output: "" }) as ContentBlock;
const thinking = (value: string): ContentBlock => ({ type: "thinking", thinking: value } as ContentBlock);
const ui = (method: string): ContentBlock =>
  ({ type: "uiInteraction", method, title: "ok?", status: "pending" }) as ContentBlock;

describe("assignTurns", () => {
  it("groups a user message with the assistant messages that follow it, until the next user message", () => {
    const u1 = msg("user", [text("hi")]);
    const a1 = msg("assistant", [tool("t1")]);
    const a2 = msg("assistant", [text("done")]);
    const u2 = msg("user", [text("again")]);
    const a3 = msg("assistant", [text("sure")]);
    const g = assignTurns([u1, a1, a2, u2, a3]);

    expect(g.turns.map((t) => t.id)).toEqual([`turn_${u1.id}`, `turn_${u2.id}`]);
    expect(g.turns[0].assistantMessageIds).toEqual([a1.id, a2.id]);
    expect(g.turns[0].userMessageId).toBe(u1.id);
    // 步数 = 中间消息数 + 最终一条里折掉的块数；工具数只数折掉的
    expect(g.turns[0].stepCount).toBe(1);
    expect(g.turns[0].toolCount).toBe(1);
    expect(g.byMessage.get(a1.id)).toMatchObject({ role: "assistant", isIntermediate: true, isFirstAssistant: true });
    expect(g.byMessage.get(a2.id)).toMatchObject({ role: "assistant", isFinal: true, isFirstAssistant: false });
    expect(g.byMessage.get(u1.id)).toMatchObject({ role: "user", turnIndex: 0 });
    expect(g.byMessage.get(u2.id)).toMatchObject({ role: "user", turnIndex: 1 });
  });

  it("keeps custom / compaction / error / toolResult messages standalone (no turn)", () => {
    const u = msg("user", [text("hi")]);
    const a = msg("assistant", [text("x")]);
    const capsule = msg("custom", [{ type: "custom", customType: "run_resume", data: {} } as ContentBlock]);
    const g = assignTurns([u, a, capsule]);
    expect(g.byMessage.get(capsule.id)).toMatchObject({ role: "standalone", turnId: null });
    expect(g.turns).toHaveLength(1);
  });

  it("assistant messages before any user message form an orphan turn", () => {
    const a = msg("assistant", [text("hello")]);
    const g = assignTurns([a]);
    expect(g.turns[0].id).toBe(`turn_orphan_${a.id}`);
    expect(g.turns[0].userMessageId).toBeNull();
    expect(g.byMessage.get(a.id)?.isFinal).toBe(true);
  });

  it("counts hidden blocks of the final message as steps and only tool-like ones as tools", () => {
    const u = msg("user", [text("hi")]);
    const a = msg("assistant", [thinking("hmm"), tool("t1"), tool("t2"), text("answer")]);
    const g = assignTurns([u, a]);
    expect(g.turns[0].stepCount).toBe(3);
    expect(g.turns[0].toolCount).toBe(2);
    expect([...(g.byMessage.get(a.id)?.hiddenBlockIndexes ?? [])]).toEqual([0, 1, 2]);
  });

  it("marks intermediate messages that carry an interaction card as force-visible", () => {
    const u = msg("user", [text("hi")]);
    const pending = msg("assistant", [ui("confirm")]);
    const a = msg("assistant", [text("after")]);
    const g = assignTurns([u, pending, a]);
    expect(g.byMessage.get(pending.id)).toMatchObject({ isIntermediate: true, forceVisible: true });
    expect(g.byMessage.get(a.id)?.forceVisible).toBe(false);
  });
});

describe("hiddenBlockIndexesForFinal", () => {
  it("hides everything before the trailing text run", () => {
    const content = [thinking("a"), tool("t1"), text(""), text("final"), text("more")];
    expect([...hiddenBlockIndexesForFinal(content)]).toEqual([0, 1, 2]);
  });

  it("keeps images and interaction cards in the trailing run", () => {
    const content = [tool("t1"), ui("confirm"), text("answer")];
    expect([...hiddenBlockIndexesForFinal(content)]).toEqual([0]);
  });

  it("hides nothing when there is no text (tools still running / interrupted)", () => {
    expect([...hiddenBlockIndexesForFinal([tool("t1", "running")])]).toEqual([]);
    expect([...hiddenBlockIndexesForFinal([thinking("x"), tool("t1")])]).toEqual([]);
    expect([...hiddenBlockIndexesForFinal([text("   "), tool("t1")])]).toEqual([]);
  });

  it("hides nothing when text starts the message; earlier text before a tool is part of the process", () => {
    expect([...hiddenBlockIndexesForFinal([text("answer")])]).toEqual([]);
    expect([...hiddenBlockIndexesForFinal([text("a"), tool("t1"), text("b")])]).toEqual([0, 1]);
  });
});

describe("deriveTurnStatus", () => {
  const base = { isLastTurn: true, sessionStatus: "idle", finalMessage: undefined };
  it("waiting beats running, and asks are a choice while confirms / permissions are an approval", () => {
    expect(deriveTurnStatus({ ...base, pendingRequestMethods: ["confirm"], sessionStatus: "streaming" })).toEqual({
      kind: "waiting",
      choice: false,
    });
    expect(deriveTurnStatus({ ...base, pendingRequestMethods: ["askUserQuestion"] })).toEqual({
      kind: "waiting",
      choice: true,
    });
    expect(deriveTurnStatus({ ...base, pendingRequestMethods: ["select"] })).toEqual({ kind: "waiting", choice: true });
    // 权限审批也是 askUserQuestion 发的，带 permissionMeta → 待审批
    expect(deriveTurnStatus({ ...base, pendingRequestMethods: ["permission"] })).toEqual({
      kind: "waiting",
      choice: false,
    });
    expect(deriveTurnStatus({ ...base, pendingRequestMethods: ["permission", "askUserQuestion"] })).toEqual({
      kind: "waiting",
      choice: false,
    });
    expect(deriveTurnStatus({ ...base, sessionStatus: "permission" })).toEqual({ kind: "waiting", choice: false });
  });

  it("running only for the last turn while streaming / retrying / compacting", () => {
    expect(deriveTurnStatus({ ...base, sessionStatus: "streaming" })).toEqual({ kind: "running" });
    expect(deriveTurnStatus({ ...base, sessionStatus: "retrying" })).toEqual({ kind: "running" });
    expect(deriveTurnStatus({ ...base, sessionStatus: "compacting" })).toEqual({ kind: "running" });
    expect(deriveTurnStatus({ ...base, isLastTurn: false, sessionStatus: "streaming" })).toEqual({ kind: "done" });
  });

  it("interrupted / error come from the final message's stop reason", () => {
    const final = msg("assistant", [text("x")], { stopReason: "aborted" });
    expect(deriveTurnStatus({ ...base, finalMessage: final })).toEqual({ kind: "interrupted" });
    expect(deriveTurnStatus({ ...base, finalMessage: { ...final, stopReason: "error" } })).toEqual({ kind: "error" });
    expect(deriveTurnStatus({ ...base, finalMessage: { ...final, stopReason: "stop" } })).toEqual({ kind: "done" });
  });
});

describe("isOlderTurn", () => {
  it("folds every turn before the last KEEP_RECENT_TURNS ones, never standalone rows", () => {
    const info = { turnId: "t", role: "assistant", turnIndex: 0, isIntermediate: false, isFinal: true, isFirstAssistant: true, hiddenBlockIndexes: new Set<number>(), forceVisible: false } as const;
    expect(isOlderTurn(info, 3)).toBe(true);
    expect(isOlderTurn({ ...info, turnIndex: 1 }, 3)).toBe(false);
    expect(isOlderTurn({ ...info, turnIndex: 2 }, 3)).toBe(false);
    expect(isOlderTurn({ ...info, turnIndex: 0 }, KEEP_RECENT_TURNS)).toBe(false);
    expect(isOlderTurn({ ...info, role: "standalone" }, 9)).toBe(false);
    expect(isOlderTurn(undefined, 9)).toBe(false);
  });
});
