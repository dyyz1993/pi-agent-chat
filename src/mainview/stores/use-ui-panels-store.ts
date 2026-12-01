/**
 * 插件 UI 面板 store（会话优先第 4 期 PR-H）：扩展声明的工作区面板（沙箱 iframe）的清单、
 * 替面板脚本调扩展方法、扩展推来的事件分发。
 *
 * 清单按会话记（和页签一样封顶 50 个会话，防内存无限长）；事件订阅全进程只建一条
 * （rpc-core 对同一 eventType 的 subscribe 是"替换处理器"，各自 subscribe 会互相顶掉——见
 * session-subscriptions.ts 的注释），按 payload.sessionId 分发给旁听者。
 */
import { create } from "zustand";
import { apiClient } from "../lib/api-client";
import { createLogger } from "../../shared/lib/logger";
import type { UiPanelCallResult, UiPanelDescriptor } from "../../shared/modules/ui-panels";

const log = createLogger("ui-panels");

const MAX_SESSIONS = 50;

export type UiPanelEventPayload = { sessionId: string; panelId: string; data: unknown };
export type UiPanelEventListener = (payload: UiPanelEventPayload) => void;

const eventListeners = new Set<UiPanelEventListener>();
let eventSubId: string | null = null;
let eventSubPending = false;

function ensureEventSubscription(): void {
  if (eventSubId || eventSubPending) return;
  eventSubPending = true;
  apiClient
    .subscribe("ui-panels.event", (payload: UiPanelEventPayload) => {
      for (const listener of [...eventListeners]) {
        try {
          listener(payload);
        } catch (err) {
          log.warn("ui panel event listener failed", { err: err instanceof Error ? err.message : String(err) });
        }
      }
    })
    .then((subId) => {
      eventSubId = subId;
    })
    .catch((err: unknown) => {
      eventSubPending = false;
      log.warn("subscribe ui-panels.event failed", { err: err instanceof Error ? err.message : String(err) });
    });
}

/** 旁听扩展推给面板的事件（PluginPanelFrame 用）；返回的函数用来退出旁听 */
export function onUiPanelEvent(listener: UiPanelEventListener): () => void {
  eventListeners.add(listener);
  ensureEventSubscription();
  return () => {
    eventListeners.delete(listener);
  };
}

/** 测试用：重置订阅状态 */
export function resetUiPanelEventSubscriptionForTests(): void {
  eventListeners.clear();
  eventSubId = null;
  eventSubPending = false;
}

function capSessions<T>(map: Record<string, T>): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= MAX_SESSIONS) return map;
  const next = { ...map };
  for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) delete next[key];
  return next;
}

interface UiPanelsState {
  panelsBySession: Record<string, UiPanelDescriptor[] | undefined>;
  loadingBySession: Record<string, boolean>;
  /** 向 server 要这个会话的面板清单（agent 没起 / 没有面板 → 空数组） */
  load: (sessionId: string) => Promise<UiPanelDescriptor[]>;
  /** 面板脚本 → 扩展方法 */
  call: (
    sessionId: string,
    panelId: string,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<UiPanelCallResult>;
  clearSession: (sessionId: string) => void;
}

export const useUiPanelsStore = create<UiPanelsState>((set) => ({
  panelsBySession: {},
  loadingBySession: {},

  load: async (sessionId) => {
    set((s) => ({ loadingBySession: { ...s.loadingBySession, [sessionId]: true } }));
    try {
      const res = await apiClient.call("ui-panels.list", { sessionId });
      const panels = Array.isArray(res?.panels) ? res.panels : [];
      set((s) => ({ panelsBySession: capSessions({ ...s.panelsBySession, [sessionId]: panels }) }));
      return panels;
    } catch (err) {
      log.warn("load ui panels failed", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return [];
    } finally {
      set((s) => ({ loadingBySession: capSessions({ ...s.loadingBySession, [sessionId]: false }) }));
    }
  },

  call: async (sessionId, panelId, method, params, timeoutMs) => {
    return apiClient.call("ui-panels.call", { sessionId, panelId, method, params, timeoutMs });
  },

  clearSession: (sessionId) =>
    set((s) => {
      const { [sessionId]: _p, ...restPanels } = s.panelsBySession;
      const { [sessionId]: _l, ...restLoading } = s.loadingBySession;
      return { panelsBySession: restPanels, loadingBySession: restLoading };
    }),
}));
