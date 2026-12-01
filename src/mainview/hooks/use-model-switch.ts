/**
 * 给某个会话切模型（左栏底部的模型选择器、会话头的模型胶囊共用——第 4 期 PR-I 抽出来）。
 *
 * 语义（从 SidebarBottomControls 原样搬出，别改）：
 *  - `agent.setModel` 自己校验 auth、自己落盘，所以立刻切；不等运行时资源 reload（可能 10s+）。
 *  - 和 20 s 超时赛跑： hung RPC 不能把 switching 卡死、把之后的切换全禁掉（服务端自己有 15 s 超时）。
 *  - 切完对一次档位表：不匹配任何档位就清掉选中态（残留高亮会误导当前档位）。
 *  - 不自动 agent.reload：reload 会打断正在跑的一轮，而且和切换后紧跟着发的消息赛跑过。
 */
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../lib/api-client";
import { createLogger } from "../../shared/lib/logger";
import { useNotificationStore } from "../stores/use-notification-store";
import { useSessionStore, type ModelInfo } from "../stores/use-session-store";
import { useTierStore, TIER_KEYS } from "../stores/use-tier-store";

const log = createLogger("chat");

export interface ModelSwitchOptions {
  sessionId: string | null;
  projectPath: string | null;
  /** 当前模型（和要切的相同就不切） */
  currentModel: ModelInfo | null;
  /** 切换开始 / 结束时回调（左栏底部拿它同步自己那份和思考等级共用的 switching 状态） */
  onSwitchingChange?: (switching: boolean) => void;
}

export function useModelSwitch({ sessionId, projectPath, currentModel, onSwitchingChange }: ModelSwitchOptions) {
  const { t } = useTranslation("status");
  const setModelForSession = useSessionStore((s) => s.setModelForSession);
  const fetchModelState = useSessionStore((s) => s.fetchModelState);
  const switchingRef = useRef(false);
  const [switching, setSwitching] = useState(false);
  const onSwitchingChangeRef = useRef(onSwitchingChange);
  onSwitchingChangeRef.current = onSwitchingChange;

  const begin = useCallback(() => {
    setSwitching(true);
    onSwitchingChangeRef.current?.(true);
  }, []);
  const end = useCallback(() => {
    setSwitching(false);
    onSwitchingChangeRef.current?.(false);
  }, []);

  const select = useCallback(
    async (key: string) => {
      if (!sessionId || switchingRef.current) return;
      const [provider, ...rest] = key.split("/");
      const modelId = rest.join("/");
      if (currentModel?.id === modelId && currentModel?.provider === provider) return;
      switchingRef.current = true;
      begin();
      const sid = sessionId;
      try {
        await Promise.race([
          apiClient.call("agent.setModel", { sessionId: sid, model: key }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("setModel timed out")), 20_000),
          ),
        ]);
        setModelForSession(sid, provider, modelId);
        if (projectPath) {
          const tierStore = useTierStore.getState();
          const models = tierStore.getTierModelsForSession(sid, projectPath);
          const matchedTier = TIER_KEYS.find(
            (tier) => models[tier]?.toLowerCase() === `${provider}/${modelId}`.toLowerCase(),
          );
          tierStore.setSessionCurrentTier(sid, projectPath, matchedTier ?? null);
        }
        fetchModelState(sid);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("setModel failed", { error: message });
        useNotificationStore.getState().push({
          message: t("modelSwitchFailed"),
          level: "error",
          sessionId,
        });
      }
      switchingRef.current = false;
      end();
    },
    [sessionId, currentModel, setModelForSession, projectPath, fetchModelState, t, begin, end],
  );

  return { switching, select };
}
