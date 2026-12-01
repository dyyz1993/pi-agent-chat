/**
 * Loop Scheduler Store — 管理 cron 定时任务的配置和运行状态。
 *
 * 数据来源:
 * - loop-scheduler.event 广播（channel data → broadcast）
 * - loop-scheduler.callChannel({ method: "list" | "getStatus" }) 初始加载
 * - CRUD 操作通过 callChannel + agent.setSettings 持久化
 */

import { create } from "zustand";
import { apiClient } from "../lib/api-client";
import type { LoopConfig, LoopStatus } from "../../shared/modules/loop-scheduler";

interface LoopState {
  /** 按 session 隔离的配置列表 */
  configsBySession: Record<string, LoopConfig[] | undefined>;
  /** 按 session 隔离的运行状态 */
  statusBySession: Record<string, LoopStatus[] | undefined>;
  /** 加载状态 */
  loadingBySession: Record<string, boolean>;

  /** 处理 channel 事件（status 更新） */
  handleEvent: (sessionId: string, event: Record<string, unknown>) => void;

  /** 加载配置 + 状态 */
  load: (sessionId: string) => Promise<void>;

  /** 创建任务 */
  create: (sessionId: string, loop: { name: string; cron: string; prompt: string; deliverAs?: "followUp" | "steer" }) => Promise<void>;

  /** 更新任务 */
  update: (sessionId: string, id: string, updates: Partial<LoopConfig>) => Promise<void>;

  /** 开关任务 */
  toggle: (sessionId: string, id: string, enabled: boolean) => Promise<void>;

  /** 删除任务 */
  remove: (sessionId: string, id: string) => Promise<void>;

  /** 清除 session 状态 */
  clearSession: (sessionId: string) => void;
}

/**
 * 扩展各个方法的真实回包形状（extensions/loop-scheduler/contract.ts，2026-12-02 真 CLI 复核）：
 *   list → `{ loops, isScheduler }`（没有 ok）；getStatus → `{ type:"status", loops }`；
 *   create → `{ ok:true, id }` / `{ ok:false, error }`；update / toggle / remove / becomeScheduler → `{ ok:true }`。
 * 以前这里写的是 `if (!result.ok) throw`——list 根本没有 ok 字段，所以 load() 永远在抛、列表永远空，
 * 新建也卡在创建后的那次 list 上（抛了个 message 为空的 Error，界面上连报错都看不见）。
 */
type LoopReply = Record<string, unknown>;

async function callLoop(
  sessionId: string,
  method: "list" | "create" | "update" | "toggle" | "remove" | "getStatus" | "becomeScheduler",
  args?: Record<string, unknown>,
): Promise<LoopReply> {
  const result = (await apiClient.call("loop-scheduler.callChannel", { sessionId, method, args })) as LoopReply;
  if (result.ok === false) {
    throw new Error(typeof result.error === "string" && result.error ? result.error : `loop-scheduler ${method} failed`);
  }
  return result;
}

/** getStatus 的两种形状：真的 `{ type:"status", loops }`，以及类型声明里写的 `{ status:{ loops } }` */
function statusLoopsOf(reply: LoopReply): LoopStatus[] {
  const nested = reply.status as { loops?: LoopStatus[] } | undefined;
  if (Array.isArray(nested?.loops)) return nested.loops;
  return Array.isArray(reply.loops) ? (reply.loops as LoopStatus[]) : [];
}

export const useLoopStore = create<LoopState>((set, get) => ({
  configsBySession: {},
  statusBySession: {},
  loadingBySession: {},

  handleEvent: (sessionId, event) => {
    if (event.type === "status" && Array.isArray(event.loops)) {
      set((s) => ({
        statusBySession: { ...s.statusBySession, [sessionId]: event.loops as LoopStatus[] },
      }));
    }
  },

  load: async (sessionId) => {
    set((s) => ({ loadingBySession: { ...s.loadingBySession, [sessionId]: true } }));
    try {
      const [listRes, statusRes] = await Promise.all([
        callLoop(sessionId, "list"),
        callLoop(sessionId, "getStatus"),
      ]);
      const loops = Array.isArray(listRes.loops) ? (listRes.loops as LoopConfig[]) : [];
      set((s) => ({
        configsBySession: {
          ...s.configsBySession,
          [sessionId]: loops,
        },
        statusBySession: {
          ...s.statusBySession,
          [sessionId]: statusLoopsOf(statusRes),
        },
      }));
      // 用户切回本 session：让它成为 active scheduler（lease 抢占，
      // 旧持有者心跳退位）。仅当该 session 有 loop 配置时才抢。
      if (loops.length > 0 && !listRes.isScheduler) {
        await callLoop(sessionId, "becomeScheduler").catch(() => {});
      }
    } catch {
      // extension not running
    } finally {
      set((s) => ({ loadingBySession: { ...s.loadingBySession, [sessionId]: false } }));
    }
  },

  create: (sessionId, loop) =>
    runQueued(sessionId, async () => {
      // callLoop 在 ok:false 时已经抛错（扩展的拒绝文案原样给用户）
      const created = (await callLoop(sessionId, "create", loop)) as { id?: string };
    // 持久化到 settings.json 的必须是**包含新任务**的列表：扩展自己的 persistLoops 是空操作（持久化归前端），
    // 而这里 store 里的列表还是创建前的旧值——以前直接拿它去写，settings.json 被旧列表盖掉，紧接着的
    // agent.reload 让扩展按 settings 重建，新任务当场消失（2026-12-02 实测：新建 → 列表为空）。
    // 所以先向扩展要一次最新列表再落盘。
    const fresh = await callLoop(sessionId, "list");
    const loops: LoopConfig[] = Array.isArray(fresh.loops)
      ? (fresh.loops as LoopConfig[])
      : [
          ...(get().configsBySession[sessionId] ?? []),
          {
            id: created.id ?? "",
            enabled: true,
            name: loop.name,
            cron: loop.cron,
            prompt: loop.prompt,
            deliverAs: loop.deliverAs ?? "followUp",
          },
        ];
    set((s) => ({ configsBySession: { ...s.configsBySession, [sessionId]: loops } }));
    await persistLoops(sessionId, loops);
    await get().load(sessionId);
    }),

  update: (sessionId, id, updates) =>
    runQueued(sessionId, async () => {
      // 乐观更新
      const current = get().configsBySession[sessionId] ?? [];
      set((s) => ({
        configsBySession: {
          ...s.configsBySession,
          [sessionId]: current.map((l) => (l.id === id ? { ...l, ...updates } : l)),
        },
      }));
      await callLoop(sessionId, "update", { id, ...updates });
      await persistLoops(sessionId, get().configsBySession[sessionId]);
    }),

  toggle: (sessionId, id, enabled) =>
    runQueued(sessionId, async () => {
      // 乐观更新
      const current = get().configsBySession[sessionId] ?? [];
      set((s) => ({
        configsBySession: {
          ...s.configsBySession,
          [sessionId]: current.map((l) => (l.id === id ? { ...l, enabled } : l)),
        },
      }));
      await callLoop(sessionId, "toggle", { id, enabled });
      await persistLoops(sessionId, get().configsBySession[sessionId]);
    }),

  remove: (sessionId, id) =>
    runQueued(sessionId, async () => {
      // 乐观更新
      const current = get().configsBySession[sessionId] ?? [];
      set((s) => ({
        configsBySession: {
          ...s.configsBySession,
          [sessionId]: current.filter((l) => l.id !== id),
        },
      }));
      try {
        await callLoop(sessionId, "remove", { id });
      } catch (err) {
        // 内存里已经没有（上一次操作触发的 reload 刚把扩展重建、或别处已删）：目的已达，照常落盘
        if (!String(err instanceof Error ? err.message : err).includes("not found")) throw err;
      }
      await persistLoops(sessionId, get().configsBySession[sessionId]);
    }),

  clearSession: (sessionId) =>
    set((s) => {
      const { [sessionId]: _c, ...restConfigs } = s.configsBySession;
      const { [sessionId]: _st, ...restStatus } = s.statusBySession;
      const { [sessionId]: _l, ...restLoading } = s.loadingBySession;
      return {
        configsBySession: restConfigs,
        statusBySession: restStatus,
        loadingBySession: restLoading,
      };
    }),
}));

/**
 * 同一会话的 loop 操作排队执行。每个操作末尾的 `agent.reload` 会让扩展工厂重跑、jobs 按 settings 重建；
 * 上一个操作的 reload 还在路上时下一个 channel 调用会撞上还没重建好的 jobs（2026-12-02 实测：改名后立刻删除 →
 * `remove` 回 "Loop not found" → 不落盘，界面却已经没了）。串起来之后下一个操作等上一个的 reload 回包再开始。
 */
const opChains = new Map<string, Promise<unknown>>();

function runQueued<T>(sessionId: string, op: () => Promise<T>): Promise<T> {
  const prev = opChains.get(sessionId) ?? Promise.resolve();
  const next = prev.then(op);
  // 链上只放"已吞掉拒绝"的那份：排队的下一个操作要等它，但它的失败由各自的调用方处理；
  // 直接存 next.finally(…) 会多出一个没人接的拒绝 → unhandled rejection（CI 的 vitest 把它记成 Errors 1）
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  opChains.set(
    sessionId,
    settled.then(() => {
      if (opChains.get(sessionId) === settled) opChains.delete(sessionId);
    }),
  );
  return next;
}

/** 将最新 loops 列表持久化到 settings.json + reload agent */
async function persistLoops(sessionId: string, loops?: LoopConfig[]): Promise<void> {
  if (!loops) return;
  try {
    const settings = await apiClient.call("agent.getSettings", { sessionId, scope: "global" });
    const merged = {
      ...(settings as Record<string, unknown>),
      loopScheduler: { loops },
    };
    await apiClient.call("agent.setSettings", { sessionId, scope: "global", settings: merged });
    await apiClient.call("agent.reload", { sessionId });
  } catch {
    // persist failure — optimistic update already in store
  }
}
