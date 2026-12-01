/** 会话级智能体选择（_host/agent-select.ts）：选 / 回默认 / 从会话文件恢复 / 换系统提示 / 工具收窄。 */
import { describe, expect, it } from "vitest";

import {
  AGENT_SELECTED_ENTRY_TYPE,
  DEFAULT_AGENT_NAME,
  createAgentSelector,
} from "../../../../extensions/_host/agent-select";
import type { DiscoveredAgent } from "../../../../extensions/_host/agents";

function agent(name: string, extra: Partial<DiscoveredAgent> = {}): DiscoveredAgent {
  return {
    name,
    description: `${name} agent`,
    systemPrompt: `PROMPT_OF_${name}`,
    source: "user",
    filePath: `/agents/${name}.md`,
    ...extra,
  };
}

/** 上游 `sessionManager.appendCustomEntry(customType, data)` 写进 JSONL 的条目形状（数据在 `data` 下）。 */
function upstreamEntry(name: string, tools?: string[]): Record<string, unknown> {
  return {
    type: "custom",
    customType: AGENT_SELECTED_ENTRY_TYPE,
    data: { name, ...(tools ? { tools } : {}), at: Date.now() },
    id: `e-${name}`,
    parentId: null,
    timestamp: new Date().toISOString(),
  };
}

function setup(agents: DiscoveredAgent[]) {
  let active = ["read", "bash", "edit", "write"];
  const setCalls: string[][] = [];
  const selector = createAgentSelector({
    discoverAgents: () => agents,
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names;
      setCalls.push(names);
    },
  });
  return { selector, active: () => active, setCalls };
}

describe("agent selector", () => {
  it("defaults to build and leaves the prompt alone", () => {
    const { selector } = setup([agent("reviewer")]);
    expect(selector.currentName()).toBe(DEFAULT_AGENT_NAME);
    const options: { customPrompt?: string } = {};
    selector.applyToPromptOptions(options);
    expect(options.customPrompt).toBeUndefined();
  });

  it("selects a known agent: prompt override + optional tool narrowing, entry records it", () => {
    const { selector, active } = setup([agent("reviewer", { tools: ["read"] }), agent("planner")]);
    selector.select("reviewer");
    expect(selector.currentName()).toBe("reviewer");
    expect(active()).toEqual(["read"]);
    const options: { customPrompt?: string } = {};
    selector.applyToPromptOptions(options);
    expect(options.customPrompt).toBe("PROMPT_OF_reviewer");
    const entry = selector.toEntry();
    expect(entry).toMatchObject({ name: "reviewer", tools: ["read"] });
    expect(typeof entry.at).toBe("number");
  });

  it("switching back to build restores the original tools and stops overriding", () => {
    const { selector, active } = setup([agent("reviewer", { tools: ["read"] })]);
    selector.select("reviewer");
    selector.select("build");
    expect(active()).toEqual(["read", "bash", "edit", "write"]);
    const options: { customPrompt?: string } = {};
    selector.applyToPromptOptions(options);
    expect(options.customPrompt).toBeUndefined();
    expect(selector.toEntry().name).toBe("build");
  });

  it("narrowing twice never treats the narrowed set as the original", () => {
    const { selector, active } = setup([
      agent("a", { tools: ["read"] }),
      agent("b", { tools: ["bash"] }),
    ]);
    selector.select("a");
    selector.select("b");
    expect(active()).toEqual(["bash"]);
    selector.select("build");
    expect(active()).toEqual(["read", "bash", "edit", "write"]);
  });

  it("unknown names throw; restoring from a deleted definition falls back to build", () => {
    const { selector } = setup([agent("reviewer")]);
    expect(() => selector.select("ghost")).toThrow(/ghost/);
    selector.restoreFromEntries([upstreamEntry("ghost")]);
    expect(selector.currentName()).toBe(DEFAULT_AGENT_NAME);
  });

  it("restores the last agent_selected entry from a session file (real upstream entry shape)", () => {
    const { selector, active } = setup([agent("reviewer", { tools: ["read"] })]);
    selector.restoreFromEntries([
      upstreamEntry("planner"),
      { type: "message", message: { role: "user" } },
      upstreamEntry("reviewer", ["read"]),
    ]);
    expect(selector.currentName()).toBe("reviewer");
    expect(active()).toEqual(["read"]);
  });

  it("round-trips through toEntry(): what select() writes is what restoreFromEntries() reads", () => {
    const { selector, active } = setup([agent("reviewer", { tools: ["read"] })]);
    selector.select("reviewer");
    // 上游 sessionManager.appendCustomEntry(customType, data) 的形状：数据在 data 下
    const written = {
      type: "custom",
      customType: AGENT_SELECTED_ENTRY_TYPE,
      data: selector.toEntry(),
      id: "e1",
      parentId: null,
      timestamp: new Date().toISOString(),
    };
    selector.reset();
    expect(active()).toEqual(["read", "bash", "edit", "write"]);
    selector.restoreFromEntries([written]);
    expect(selector.currentName()).toBe("reviewer");
    expect(active()).toEqual(["read"]);
  });
});
