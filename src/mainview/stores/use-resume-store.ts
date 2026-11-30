import { create } from "zustand";
import type { ResumeContinueResult, ResumeStatus } from "../../shared/agent/run-resume-types";
import { createLogger } from "../../shared/lib/logger";
import { apiClient } from "../lib/api-client";

const log = createLogger("resume");

/** 拿不到状态时的兜底：界面不显示续跑入口（与 refresh 失败的语义一致）。 */
const UNSUPPORTED_STATUS: ResumeStatus = {
  supported: false,
  canContinue: false,
  interrupted: null,
};

// 会话打开代际：每次该会话完成一次新的 agent.start 就 +1。
// maybeAutoResume 只在「没有对当前代际调用过」时发一次 agent.autoResume，
// 保证每个会话打开至多自动续跑一次。代际与在飞请求都放在模块级，
// 不进 store 状态（渲染层只需要 statusBySession）。
const openGenerationBySession = new Map<string, number>();
const autoResumedGenerationBySession = new Map<string, number>();

// refresh 合并：同一会话同时至多一个在飞 getResumeStatus；请求按序号排队，
// 回包时序号已过期（期间有更新的 refresh 排过队）就丢掉，旧回包不覆盖新状态。
const refreshSeqBySession = new Map<string, number>();
const refreshInflightBySession = new Map<string, Promise<void>>();

interface ResumeState {
  statusBySession: Record<string, ResumeStatus>;

  /** 该会话完成了一次新的 agent.start（会话打开/重连重启）。 */
  markSessionOpened: (sessionId: string) => void;
  /** 查询续跑状态；失败时安静地置为不支持（只留 debug 日志）。 */
  refresh: (sessionId: string) => Promise<void>;
  /** 用户点「继续」：乐观清掉可续跑态，没续起来就回查真实状态。 */
  continueRun: (sessionId: string) => Promise<ResumeContinueResult>;
  /** 每次会话打开至多发一次 agent.autoResume，由服务端策略决定是否真的续跑。 */
  maybeAutoResume: (sessionId: string) => void;
}

export const useResumeStore = create<ResumeState>()((set, get) => ({
  statusBySession: {},

  markSessionOpened: (sessionId) => {
    openGenerationBySession.set(sessionId, (openGenerationBySession.get(sessionId) ?? 0) + 1);
  },

  refresh: (sessionId) => {
    const seq = (refreshSeqBySession.get(sessionId) ?? 0) + 1;
    refreshSeqBySession.set(sessionId, seq);
    // 已有在飞请求时排队在它后面，保证任一时刻同会话至多一个在飞请求。
    const prev = refreshInflightBySession.get(sessionId) ?? Promise.resolve();
    const promise = prev.then(async () => {
      try {
        const status = await apiClient.call("agent.getResumeStatus", { sessionId });
        // 排队期间有更新的 refresh 进来：这份旧回包丢掉，不覆盖新状态。
        if (refreshSeqBySession.get(sessionId) !== seq) return;
        set((s) => ({ statusBySession: { ...s.statusBySession, [sessionId]: status } }));
      } catch (err) {
        log.debug("getResumeStatus failed; hiding resume entry", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (refreshSeqBySession.get(sessionId) !== seq) return;
        set((s) => ({
          statusBySession: { ...s.statusBySession, [sessionId]: UNSUPPORTED_STATUS },
        }));
      }
    });
    refreshInflightBySession.set(sessionId, promise);
    void promise.finally(() => {
      // 只清掉自己这条；期间已经有新的排队请求接管了 map 槽位就不动。
      if (refreshInflightBySession.get(sessionId) === promise) {
        refreshInflightBySession.delete(sessionId);
      }
    });
    return promise;
  },

  continueRun: async (sessionId) => {
    // 乐观清掉 canContinue：按钮立刻回退成发送态，防双击重复续跑。
    set((s) => {
      const current = s.statusBySession[sessionId];
      if (!current?.canContinue) return {};
      return {
        statusBySession: {
          ...s.statusBySession,
          [sessionId]: { ...current, canContinue: false },
        },
      };
    });
    try {
      const result = await apiClient.call("agent.continue", { sessionId });
      if (!result.started) {
        await get().refresh(sessionId);
      }
      return result;
    } catch (err) {
      log.debug("agent.continue failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      await get().refresh(sessionId);
      return { started: false };
    }
  },

  maybeAutoResume: (sessionId) => {
    const generation = openGenerationBySession.get(sessionId) ?? 0;
    // 没有过打开记录（防御）：不自动续跑。
    if (generation === 0) return;
    if (autoResumedGenerationBySession.get(sessionId) === generation) return;
    // 先记账再发请求：调用失败也不重试，保持「每次打开至多一次」。
    autoResumedGenerationBySession.set(sessionId, generation);
    void apiClient
      .call("agent.autoResume", { sessionId })
      .then((result) => {
        // started = 服务端按策略真的续跑了；正常事件流会把这一轮画出来。
        if (result.started) {
          log.info("auto-resume started", { sessionId });
        }
      })
      .catch((err) => {
        log.debug("agent.autoResume failed", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  },
}));
