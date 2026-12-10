/**
 * 进程内调 coordinator 派活 / 发消息：coordinator 扩展把入口装在 `globalThis.__piAgentChat` 上
 * （每个 jiti 副本都装、幂等）。这里只 import 类型，运行时不碰 coordinator 的模块。
 *
 * 为什么不让总控自己去调 `session_delegate`：那要模型原样转抄任务、智能体名字、模型、隔离空间几个参数，
 * 实测小模型会改写任务、把名字写成不存在的（2026-12-10 真模型实跑）。派活是纯机械的事，交给代码。
 */

import type { CoordinatorInProcessApi } from "../coordinator/types.ts";

const globalApi = globalThis as typeof globalThis & {
  __piAgentChat?: Partial<CoordinatorInProcessApi>;
};

/** coordinator 扩展还没装上（或版本太旧）时返回 undefined，调用方退回到让模型自己派。 */
export function coordinatorApi(): CoordinatorInProcessApi | undefined {
  const api = globalApi.__piAgentChat;
  return typeof api?.delegateTask === "function" && typeof api.sendToSession === "function"
    ? (api as CoordinatorInProcessApi)
    : undefined;
}
