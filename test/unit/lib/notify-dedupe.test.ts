import { describe, expect, it } from "vitest";

import { createNotifyGate } from "../../../src/mainview/lib/notify-dedupe";

describe("createNotifyGate", () => {
  it("allows the first notification and dedupes identical session+message within the window", () => {
    const gate = createNotifyGate({ duplicateWindowMs: 2_000 });
    expect(gate.shouldShow("s1", "hello", 1_000)).toBe(true);
    expect(gate.shouldShow("s1", "hello", 1_500)).toBe(false);
    expect(gate.shouldShow("s1", "hello", 2_999)).toBe(false);
    expect(gate.shouldShow("s1", "hello", 3_000)).toBe(true);
  });

  it("does not dedupe across sessions or across different messages", () => {
    const gate = createNotifyGate();
    expect(gate.shouldShow("s1", "hello", 1_000)).toBe(true);
    expect(gate.shouldShow("s2", "hello", 1_000)).toBe(true);
    expect(gate.shouldShow("s1", "world", 1_000)).toBe(true);
  });

  it("enforces the per-session per-second cap and recovers in the next window", () => {
    const gate = createNotifyGate({ maxPerSessionPerSecond: 3 });
    expect(gate.shouldShow("s1", "a", 1_000)).toBe(true);
    expect(gate.shouldShow("s1", "b", 1_010)).toBe(true);
    expect(gate.shouldShow("s1", "c", 1_020)).toBe(true);
    expect(gate.shouldShow("s1", "d", 1_030)).toBe(false);
    // 其他会话不受影响。
    expect(gate.shouldShow("s2", "a", 1_040)).toBe(true);
    // 滑动窗口滑过 1s 后恢复放行。
    expect(gate.shouldShow("s1", "d", 2_001)).toBe(true);
  });

  it("reset clears dedupe and rate-limit accounting", () => {
    const gate = createNotifyGate({ maxPerSessionPerSecond: 1 });
    expect(gate.shouldShow("s1", "a", 1_000)).toBe(true);
    expect(gate.shouldShow("s1", "b", 1_001)).toBe(false);
    gate.reset();
    expect(gate.shouldShow("s1", "b", 1_002)).toBe(true);
  });

  it("prunes the duplicate-key index when it exceeds the tracked-key cap", () => {
    const gate = createNotifyGate({
      duplicateWindowMs: 100,
      maxTrackedKeys: 8,
      maxPerSessionPerSecond: 100,
    });
    for (let i = 0; i < 40; i += 1) {
      expect(gate.shouldShow("s1", `msg-${i}`, 1_000)).toBe(true);
    }
    expect(gate.trackedKeyCount()).toBe(40);

    // 窗口滑过后下一次放行触发清剪：索引收缩到容量上限附近，不无限增长。
    expect(gate.shouldShow("s1", "fresh", 1_200)).toBe(true);
    expect(gate.trackedKeyCount()).toBeLessThanOrEqual(8);
    // 早期 key 的记账已被清理；同内容在窗口外再次到达按新通知处理。
    expect(gate.shouldShow("s1", "msg-0", 1_201)).toBe(true);
  });
});
