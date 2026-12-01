/**
 * 项目 tab 封顶（第 4 期 PR-I）：顶部没有项目页签、也没有关 tab 的界面了，项目 tab 只会越积越多——
 * 超过 MAX_PROJECT_TABS 时从最旧的开始淘汰，但当前会话所在的、有会话在跑的、刚加的那个永不淘汰。
 */
import { describe, expect, it } from "vitest";
import { capProjectTabs, MAX_PROJECT_TABS } from "../../../src/mainview/stores/use-session-store";
import type { SessionMeta } from "../../../src/shared/modules/project";

const tab = (n: number) => ({ id: `p${n}`, path: `/proj/${n}` });
const meta = (sessionId: string, projectPath: string): SessionMeta => ({
  sessionId,
  name: sessionId,
  sessionPath: "",
  projectPath,
  parentSessionPath: null,
  delegateParentSessionId: null,
  delegateType: null,
  messageCount: 0,
  firstMessage: "",
  createdAt: 0,
  updatedAt: 0,
  status: "idle",
});

describe("capProjectTabs", () => {
  it("is a no-op at or under the cap", () => {
    const tabs = Array.from({ length: MAX_PROJECT_TABS }, (_, i) => tab(i + 1));
    expect(capProjectTabs(tabs, { sessionsByProject: {}, sessionStatusMap: {}, activeSessionId: null }, "p1")).toEqual(tabs);
  });

  it("evicts the oldest idle, non-active tabs down to the cap and keeps the one just added", () => {
    const tabs = Array.from({ length: MAX_PROJECT_TABS + 3 }, (_, i) => tab(i + 1));
    const state = {
      sessionsByProject: { "/proj/1": [meta("s-old", "/proj/1")] },
      sessionStatusMap: {},
      activeSessionId: null,
    };
    const result = capProjectTabs(tabs, state, `p${MAX_PROJECT_TABS + 3}`);
    expect(result).toHaveLength(MAX_PROJECT_TABS);
    // p1 / p2 / p3 最旧且空闲（p1 有会话但不在跑、也不是当前会话）→ 淘汰；刚加的那个留着
    expect(result.map((t) => t.id)).not.toContain("p1");
    expect(result.map((t) => t.id)).not.toContain("p2");
    expect(result.map((t) => t.id)).not.toContain("p3");
    expect(result.map((t) => t.id)).toContain(`p${MAX_PROJECT_TABS + 3}`);
  });

  it("never evicts the tab holding the active session or a streaming one, even if that means staying over the cap", () => {
    const tabs = Array.from({ length: MAX_PROJECT_TABS + 2 }, (_, i) => tab(i + 1));
    const state = {
      sessionsByProject: {
        "/proj/1": [meta("s-active", "/proj/1")],
        "/proj/2": [meta("s-busy", "/proj/2")],
      },
      sessionStatusMap: { "s-busy": "streaming" },
      activeSessionId: "s-active",
    };
    const result = capProjectTabs(tabs, state, `p${MAX_PROJECT_TABS + 2}`);
    expect(result.map((t) => t.id)).toContain("p1");
    expect(result.map((t) => t.id)).toContain("p2");
    expect(result).toHaveLength(MAX_PROJECT_TABS);
    // 淘汰的是 p3、p4（空闲、非当前）
    expect(result.map((t) => t.id)).not.toContain("p3");
    expect(result.map((t) => t.id)).not.toContain("p4");
  });

  it("returns the input untouched when everything is busy", () => {
    const tabs = Array.from({ length: MAX_PROJECT_TABS + 1 }, (_, i) => tab(i + 1));
    const sessionsByProject: Record<string, SessionMeta[]> = {};
    const sessionStatusMap: Record<string, string> = {};
    for (const t of tabs) {
      sessionsByProject[t.path] = [meta(`s-${t.id}`, t.path)];
      sessionStatusMap[`s-${t.id}`] = "streaming";
    }
    const result = capProjectTabs(tabs, { sessionsByProject, sessionStatusMap, activeSessionId: null }, "p1");
    expect(result).toEqual(tabs);
  });
});
