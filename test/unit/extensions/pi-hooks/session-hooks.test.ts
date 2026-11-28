/**
 * pi-hooks session-hooks 模块测试（`extensions/pi-hooks/session-hooks.ts`，
 * fork `src/core/session-hooks.ts` 的逐字节搬运；fork 核心层没有该模块的独立单测，
 * 这里补上搬运后的行为钉子：parse / normalize / 注册表 / 清理）。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  clearSessionHooks,
  clearSessionHooksBySource,
  getAllSessionHookGroups,
  getSessionHookGroups,
  normalizeSessionHooks,
  parseSessionHooks,
  registerSessionHooks,
} from "../../../../extensions/pi-hooks/session-hooks.ts";

const sessionId = `sess-hooks-${Date.now()}`;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  clearSessionHooks(sessionId);
});

describe("parseSessionHooks", () => {
  it("parses matcher groups and bare handlers", () => {
    const hooks = parseSessionHooks({
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo a" }] },
        { type: "command", command: "echo b" },
      ],
    });
    expect(hooks?.PreToolUse).toHaveLength(2);
    expect(hooks?.PreToolUse?.[0]).toMatchObject({ matcher: "Bash" });
    expect(hooks?.PreToolUse?.[1]?.command).toBe("echo b");
  });

  it("rejects invalid handlers", () => {
    const hooks = parseSessionHooks({
      PreToolUse: [{ type: "command" }, { type: "bogus", command: "x" }],
    });
    expect(hooks).toBeUndefined();
  });

  it("returns undefined for non-object input", () => {
    expect(parseSessionHooks("nope")).toBeUndefined();
    expect(parseSessionHooks(null)).toBeUndefined();
  });
});

describe("normalizeSessionHooks", () => {
  it("annotates __source__ and keeps group matcher", () => {
    const parsed = parseSessionHooks({
      Stop: [{ matcher: "*", hooks: [{ type: "command", command: "echo stop" }] }],
    });
    const normalized = normalizeSessionHooks(parsed, "agent:reviewer");
    const groups = normalized.get("Stop")!;
    expect(groups).toHaveLength(1);
    expect(groups[0]?.__source__).toBe("agent:reviewer");
    expect(groups[0]?.matcher).toBe("*");
  });

  it("maps Stop → SubagentStop when mapAgentStop is set", () => {
    const parsed = parseSessionHooks({
      Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
    });
    const normalized = normalizeSessionHooks(parsed, "src", { mapAgentStop: true });
    expect(normalized.has("Stop")).toBe(false);
    expect(normalized.has("SubagentStop")).toBe(true);
  });
});

describe("session hook registry", () => {
  it("registerSessionHooks exposes groups per event, per session", () => {
    const unregister = registerSessionHooks(sessionId, "skill:test", {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo sess" }] }],
    });
    cleanups.push(unregister);

    expect(getSessionHookGroups(sessionId, "PreToolUse")).toHaveLength(1);
    expect(getSessionHookGroups(sessionId, "Stop")).toEqual([]);
    expect(getSessionHookGroups(undefined, "PreToolUse")).toEqual([]);

    const all = getAllSessionHookGroups(sessionId);
    expect(all.get("PreToolUse")).toHaveLength(1);
  });

  it("clearSessionHooksBySource removes only that source", () => {
    const unregisterA = registerSessionHooks(sessionId, "src-a", {
      Stop: [{ hooks: [{ type: "command", command: "echo a" }] }],
    });
    cleanups.push(unregisterA);
    const unregisterB = registerSessionHooks(sessionId, "src-b", {
      Stop: [{ hooks: [{ type: "command", command: "echo b" }] }],
    });
    cleanups.push(unregisterB);
    expect(getSessionHookGroups(sessionId, "Stop")).toHaveLength(2);

    clearSessionHooksBySource(sessionId, "src-a");
    const remaining = getSessionHookGroups(sessionId, "Stop");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.__source__).toBe("src-b");
  });

  it("clearSessionHooks removes everything for the session", () => {
    registerSessionHooks(sessionId, "src-a", {
      Stop: [{ hooks: [{ type: "command", command: "echo a" }] }],
    });
    registerSessionHooks(sessionId, "src-b", {
      PreToolUse: [{ hooks: [{ type: "command", command: "echo b" }] }],
    });
    clearSessionHooks(sessionId);
    expect(getAllSessionHookGroups(sessionId).size).toBe(0);
  });
});
