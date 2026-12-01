/**
 * 会话级智能体选择（2026-12-01，会话优先首页第 0 期）。
 *
 * 上游没有 switch_agent / 选 agent 的 RPC；fork 的 applyAgentConfig 做的是：
 * 把系统提示换成智能体定义里的那份、按 `tools` 收窄激活工具、写一条 agent_change。
 * 这里用上游公开 API 做同一件事：
 *   - `select(name)`：记下当前智能体，`tools` 非空就收窄激活工具（记住收窄前的，回默认时还原）；
 *   - `applyToPromptOptions(options)`：在 `before_agent_start` 里把 `customPrompt` 换成
 *     智能体的系统提示（替换默认前缀，工具说明 / 上下文文件 / cwd 这些段照旧）；
 *   - `restoreFromEntries(entries)`：会话切换 / 重开时，从会话文件里的 `agent_selected`
 *     条目恢复——"这个会话用的是谁"只记在会话文件里，不落旁路状态。
 *
 * 纯函数、不依赖扩展运行时，`_host/index.ts` 负责接线；单测直接打这个模块。
 */
import type { DiscoveredAgent } from "./agents.ts";

export const DEFAULT_AGENT_NAME = "build";
export const AGENT_SELECTED_ENTRY_TYPE = "agent_selected";

export interface AgentSelectorDeps {
  discoverAgents: () => DiscoveredAgent[];
  getActiveTools: () => string[];
  setActiveTools: (names: string[]) => void;
}

/** `before_agent_start` 事件里可变的提示选项（只用到 customPrompt）。 */
export interface PromptOptionsLike {
  customPrompt?: string;
}

export interface AgentSelectedEntry {
  name: string;
  tools?: string[];
  at: number;
}

export function createAgentSelector(deps: AgentSelectorDeps) {
  let current: DiscoveredAgent | null = null;
  let toolsBeforeNarrowing: string[] | null = null;

  function reset(): void {
    if (toolsBeforeNarrowing) deps.setActiveTools(toolsBeforeNarrowing);
    toolsBeforeNarrowing = null;
    current = null;
  }

  function select(name: string): DiscoveredAgent {
    const trimmed = name.trim();
    if (!trimmed || trimmed === DEFAULT_AGENT_NAME) {
      reset();
      return {
        name: DEFAULT_AGENT_NAME,
        description: "",
        systemPrompt: "",
        source: "builtin",
        filePath: "",
      };
    }
    const agent = deps.discoverAgents().find((candidate) => candidate.name === trimmed);
    if (!agent) throw new Error(`Agent "${trimmed}" not found`);
    // 先还原上一次的收窄，再记这一轮的（连续切换不会把窄集当成"原始集"）
    if (toolsBeforeNarrowing) deps.setActiveTools(toolsBeforeNarrowing);
    toolsBeforeNarrowing = null;
    if (agent.tools && agent.tools.length > 0) {
      toolsBeforeNarrowing = deps.getActiveTools();
      deps.setActiveTools(agent.tools);
    }
    current = agent;
    return agent;
  }

  return {
    currentName: () => current?.name ?? DEFAULT_AGENT_NAME,
    current: () => current,
    select,
    reset,
    /** 写进会话文件的条目；默认智能体也记一条，刷新后才知道"这个会话回默认了"。 */
    toEntry: (): AgentSelectedEntry => ({
      name: current?.name ?? DEFAULT_AGENT_NAME,
      ...(current?.tools && current.tools.length > 0 ? { tools: current.tools } : {}),
      at: Date.now(),
    }),
    restoreFromEntries: (entries: ReadonlyArray<Record<string, unknown>>): void => {
      // 上游 appendCustomEntry 写的形状：{ type:"custom", customType, data:{ name, tools?, at } }
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry.type !== "custom" || entry.customType !== AGENT_SELECTED_ENTRY_TYPE) continue;
        const data =
          entry.data && typeof entry.data === "object"
            ? (entry.data as Record<string, unknown>)
            : {};
        const name = typeof data.name === "string" ? data.name : "";
        try {
          select(name || DEFAULT_AGENT_NAME);
        } catch {
          // 定义被删了：回默认，不影响会话打开
          reset();
        }
        return;
      }
      reset();
    },
    applyToPromptOptions: (options: PromptOptionsLike): void => {
      if (current && current.systemPrompt) options.customPrompt = current.systemPrompt;
    },
  };
}

export type AgentSelector = ReturnType<typeof createAgentSelector>;
