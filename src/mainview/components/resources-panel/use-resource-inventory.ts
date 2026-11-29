import { useCallback, useEffect, useRef, useState } from "react";

import { apiClient } from "../../lib/api-client";
import { createLogger } from "../../../shared/lib/logger";
import {
  buildResourceInventory,
  type ResourceSection,
  type ResourceInventoryInput,
} from "./resource-model";

const log = createLogger("resources");

export interface ResourceInventoryState {
  sections: ResourceSection[];
  /** 至少有一项查询成功返回过 */
  loaded: boolean;
  loading: boolean;
  /** 第一条失败的查询的错误文案；全部失败时界面提示"没有运行中的会话" */
  error: string | null;
}

const EMPTY: ResourceInventoryState = { sections: [], loaded: false, loading: false, error: null };

async function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

/**
 * 拉一个会话实际加载到的资源（上下文文件 / Agents / Skills / 提示词 / 扩展 / MCP）。
 * 每一项单独兜底：任何一条查询失败都不拖垮其它分区。会话切换时重新拉。
 */
export function useResourceInventory(sessionId: string | null): ResourceInventoryState & {
  refresh: () => void;
} {
  const [state, setState] = useState<ResourceInventoryState>(EMPTY);
  const [nonce, setNonce] = useState(0);
  const requestSeq = useRef(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!sessionId) {
      setState(EMPTY);
      return;
    }
    const seq = ++requestSeq.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    void (async () => {
      const [context, agents, skills, commands, extensions, mcp] = await Promise.all([
        settle(apiClient.call("agent.getContextFiles", { sessionId }), null),
        settle(apiClient.call("agent.getAgents", { sessionId }), null),
        settle(apiClient.call("agent.getSkills", { sessionId }), null),
        settle(apiClient.call("agent.getCommands", { sessionId }), null),
        settle(apiClient.call("agent.getExtensions", { sessionId }), null),
        settle(apiClient.call("agent.getMcpServers", { sessionId }), null),
      ]);
      if (seq !== requestSeq.current) return;
      const failed = [context, agents, skills, extensions, mcp].filter((result) => result === null).length;
      if (failed > 0) {
        log.warn("resource inventory: some queries failed", { failed });
      }
      const input: ResourceInventoryInput = {
        files: context?.files ?? [],
        agents: agents?.agents ?? [],
        skills: skills?.skills ?? [],
        commands: Array.isArray(commands) ? commands : [],
        extensions: extensions?.extensions ?? [],
        mcpServers: mcp?.servers ?? [],
        agentDir: context?.agentDir,
        projectPath: context?.projectPath,
      };
      setState({
        sections: buildResourceInventory(input),
        loaded: failed === 0,
        loading: false,
        // Agent 没启动时每条查询都会失败（"Agent not started"）：按"没有可看的资源"提示
        error: failed >= 5 ? "notStarted" : null,
      });
    })();
  }, [sessionId, nonce]);

  return { ...state, refresh };
}
