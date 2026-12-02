/**
 * 一问一答：MessageListView 每一行的显示决定（decideTurnRow）——哪行不渲染、轮头部画在哪、最终一条露哪些块。
 */
import { describe, expect, it } from "vitest";
import { decideTurnRow } from "../../../src/mainview/components/chat/MessageListView";
import { assignTurns } from "../../../src/mainview/lib/turn-grouping";
import type { ChatMessage, ContentBlock } from "../../../src/mainview/types";

let counter = 0;
function msg(role: ChatMessage["role"], content: ContentBlock[]): ChatMessage {
  counter += 1;
  return { id: `m${counter}`, role, content, timestamp: counter } as ChatMessage;
}
const text = (value: string): ContentBlock => ({ type: "text", text: value } as ContentBlock);
const tool = (id: string): ContentBlock =>
  ({ type: "toolExecution", toolCallId: id, toolName: "bash", status: "done", args: "", output: "" }) as ContentBlock;

const done = { kind: "done" } as const;

describe("decideTurnRow", () => {
  // 一轮：用户 + [工具消息, 最终消息(工具 + 文本)]
  const u = msg("user", [text("hi")]);
  const mid = msg("assistant", [tool("t1")]);
  const fin = msg("assistant", [tool("t2"), text("answer")]);
  const g = assignTurns([u, mid, fin]);
  const turn = g.turns[0];
  const infoOf = (m: ChatMessage) => g.byMessage.get(m.id)!;

  it("standalone rows render as before (null decision)", () => {
    const capsule = msg("custom", [{ type: "custom", customType: "run_resume", data: {} } as ContentBlock]);
    const g2 = assignTurns([capsule]);
    expect(decideTurnRow({ info: g2.byMessage.get(capsule.id)!, turn: null, turnCount: 1, processExpanded: false, olderTurnsOpen: false, status: done })).toBeNull();
  });

  it("collapsed: the intermediate row is hidden, the final row carries the header and hides its process blocks", () => {
    const dMid = decideTurnRow({ info: infoOf(mid), turn, turnCount: 1, processExpanded: false, olderTurnsOpen: false, status: done });
    const dFin = decideTurnRow({ info: infoOf(fin), turn, turnCount: 1, processExpanded: false, olderTurnsOpen: false, status: done });
    expect(dMid?.hideRow).toBe(true);
    expect(dFin?.hideRow).toBe(false);
    expect(dFin?.header).toMatchObject({ status: done, stepCount: 2, toolCount: 2, processExpanded: false });
    expect([...(dFin?.hiddenBlockIndexes ?? [])]).toEqual([0]);
    // 第 4 期 K3d：最终回答 = 气泡卡，中间步骤 = 不套气泡
    expect(dFin?.part).toBe("final");
    expect(dMid?.part).toBe("step");
    // 第 4 期 K6：过程开关上按类别的计数（这个 fixture 里全是 bash）
    expect(dFin?.header?.kinds).toEqual({ read: 0, exec: 2, edit: 0, write: 0, search: 0, web: 0, ask: 0 });
  });

  it("expanded: the header moves to the first intermediate row, the final row shows every block", () => {
    const dMid = decideTurnRow({ info: infoOf(mid), turn, turnCount: 1, processExpanded: true, olderTurnsOpen: false, status: done });
    const dFin = decideTurnRow({ info: infoOf(fin), turn, turnCount: 1, processExpanded: true, olderTurnsOpen: false, status: done });
    expect(dMid?.hideRow).toBe(false);
    expect(dMid?.header).toMatchObject({ status: done, stepCount: 2, toolCount: 2, processExpanded: true });
    expect(dFin?.header).toBeNull();
    expect(dFin?.hiddenBlockIndexes.size).toBe(0);
  });

  it("a single-assistant turn keeps the header on its final row even when expanded", () => {
    const u2 = msg("user", [text("q")]);
    const fin2 = msg("assistant", [tool("t1"), text("a")]);
    const g2 = assignTurns([u2, fin2]);
    const d = decideTurnRow({ info: g2.byMessage.get(fin2.id)!, turn: g2.turns[0], turnCount: 1, processExpanded: true, olderTurnsOpen: false, status: done });
    expect(d?.header).toMatchObject({ status: done, stepCount: 1, toolCount: 1, processExpanded: true });
    expect(d?.hiddenBlockIndexes.size).toBe(0);
  });

  it("older turns are hidden entirely (user rows too) until the fold is opened", () => {
    const messages = [
      msg("user", [text("1")]),
      msg("assistant", [text("a1")]),
      msg("user", [text("2")]),
      msg("assistant", [text("a2")]),
      msg("user", [text("3")]),
      msg("assistant", [text("a3")]),
    ];
    const g3 = assignTurns(messages);
    const olderUser = g3.byMessage.get(messages[0].id)!;
    const olderAssistant = g3.byMessage.get(messages[1].id)!;
    const latest = g3.byMessage.get(messages[5].id)!;
    const hidden = decideTurnRow({ info: olderUser, turn: g3.turns[0], turnCount: 3, processExpanded: false, olderTurnsOpen: false, status: done });
    expect(hidden?.hideRow).toBe(true);
    expect(hidden?.part).toBeNull();
    const shown = decideTurnRow({ info: olderAssistant, turn: g3.turns[0], turnCount: 3, processExpanded: false, olderTurnsOpen: true, status: done });
    expect(shown?.hideRow).toBe(false);
    expect(shown?.header).toMatchObject({ status: done, stepCount: 0, toolCount: 0, processExpanded: false });
    expect(decideTurnRow({ info: latest, turn: g3.turns[2], turnCount: 3, processExpanded: false, olderTurnsOpen: false, status: done })?.hideRow).toBe(false);
  });
});

describe("decideTurnRow · 过程分页（用户 2026-12-02：不要一次性把所有工具全部展开）", () => {
  const done = { kind: "done" } as const;
  // 一轮：用户 + 12 条中间步骤 + 最终
  const u = msg("user", [text("go")]);
  const mids = Array.from({ length: 12 }, (_, i) => msg("assistant", [tool(`t${i}`)]));
  const fin = msg("assistant", [text("done")]);
  const g = assignTurns([u, ...mids, fin]);
  const turn = g.turns[0];
  const infoOf = (m: ChatMessage) => g.byMessage.get(m.id)!;
  const decide = (m: ChatMessage, stepIndex: number | undefined, stepLimit?: number) =>
    decideTurnRow({
      info: infoOf(m),
      turn,
      turnCount: 1,
      processExpanded: true,
      olderTurnsOpen: false,
      status: done,
      stepIndex,
      stepLimit,
    });

  it("without a limit every step shows and the final row does not offer more", () => {
    expect(decide(mids[11], 11).hideRow).toBe(false);
    expect(decide(fin, undefined).hiddenSteps).toBe(0);
  });

  it("with a limit of 10: steps 0..9 show, 10 and 11 hide, the final row says 2 are hidden", () => {
    expect(decide(mids[0], 0, 10)).toMatchObject({ hideRow: false, header: { processExpanded: true } });
    expect(decide(mids[9], 9, 10).hideRow).toBe(false);
    expect(decide(mids[10], 10, 10).hideRow).toBe(true);
    expect(decide(mids[11], 11, 10).hideRow).toBe(true);
    expect(decide(fin, undefined, 10).hiddenSteps).toBe(2);
  });

  it("a step carrying an interaction card (待审批 / 待选择) ignores the limit", () => {
    const ask = msg("assistant", [{ type: "uiInteraction", title: "Confirm", method: "askUserQuestion" } as ContentBlock]);
    const g2 = assignTurns([u, ...mids.slice(0, 10), ask, fin]);
    const turn2 = g2.turns[0];
    const d = decideTurnRow({
      info: g2.byMessage.get(ask.id)!,
      turn: turn2,
      turnCount: 1,
      processExpanded: true,
      olderTurnsOpen: false,
      status: done,
      stepIndex: 10,
      stepLimit: 10,
    });
    expect(g2.byMessage.get(ask.id)!.forceVisible).toBe(true);
    expect(d?.hideRow).toBe(false);
  });
});
