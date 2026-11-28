/**
 * Loop Scheduler Channel Contract
 *
 * 前端 (UI) 和 Agent (tool) 共用这套 channel 方法来 CRUD 定时任务。
 *
 * fork 原文件用的是 `request`/`response` 键（且不 extend ChannelContract）——
 * fork 构建直接复制 extensions 源码、从不做类型检查，这个形状从未通过
 * createTypedChannel 的类型约束。迁移后按 fork ChannelContract 的规范形状
 * （methods: { params, return }）声明；方法名、参数、返回值逐项不变，
 * 运行时分发按方法名，行为零差异。
 */

import type { ChannelContract } from "../_compat/index.ts";

export const LOOP_SCHEDULER_CHANNEL_NAME = "loop-scheduler";

/** 单个定时任务配置 */
export interface LoopConfig {
  id: string;
  name: string;
  enabled: boolean;
  cron: string; // 标准 5-field cron: "*/5 * * * *"
  prompt: string; // cron 触发时发给 Agent 的 prompt
  deliverAs: "followUp" | "steer";
}

/** 单个定时任务运行状态 */
export interface LoopStatus {
  id: string;
  isRunning: boolean;
  lastRun: number | null; // timestamp ms
  nextRun: number | null; // timestamp ms
  runCount: number;
  lastError: string | null;
}

/** channel emit 的 status 事件 payload */
export interface LoopSchedulerStatusEvent {
  type: "status";
  loops: LoopStatus[];
}

/** Channel 方法契约 */
export interface LoopSchedulerChannelContract extends ChannelContract {
  methods: {
    list: {
      params: Record<string, never>;
      return: { loops: LoopConfig[]; isScheduler: boolean };
    };

    create: {
      params: {
        name: string;
        cron: string;
        prompt: string;
        deliverAs?: "followUp" | "steer";
      };
      return: { ok: boolean; id?: string; error?: string };
    };

    update: {
      params: {
        id: string;
        name?: string;
        cron?: string;
        prompt?: string;
        deliverAs?: "followUp" | "steer";
      };
      return: { ok: boolean; error?: string };
    };

    toggle: {
      params: { id: string; enabled: boolean };
      return: { ok: boolean; error?: string };
    };

    remove: {
      params: { id: string };
      return: { ok: boolean; error?: string };
    };

    getStatus: {
      params: Record<string, never>;
      return: LoopSchedulerStatusEvent;
    };

    /** 用户切回本 session 时强制成为 active scheduler（lease 抢占）。
     *  synced = 拿锁后从 settings 补齐进 jobs 的 loop 数（诊断用）。 */
    becomeScheduler: {
      params: Record<string, never>;
      return: { ok: boolean; already?: boolean; synced?: number };
    };
  };
}
