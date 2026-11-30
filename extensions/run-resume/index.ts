/**
 * Run Resume —— 一轮运行没正常收尾时，在现有上下文上续跑（2026-11-30 新增；fork 没有
 * 对应扩展。它在上游后端补上了 fork 时代 `agent.continue()` 的缺口）。
 *
 * 三种中断，上下文都是完整的（之前跑过的工具结果都还在）：
 *   - crash   ：CLI / app 进程中途死掉。进会话时按策略自动续跑（policy.ts），界面同时留「继续」。
 *   - aborted ：用户点了停止。只留「继续」按钮，不自动。
 *   - error   ：模型请求重试用尽后失败。只留「继续」按钮，不自动。
 *
 * 续跑 = `pi.sendMessage(续跑标记, { triggerTurn: true })`：在当前分支上写一条进模型上下文
 * 的说明（notice.ts），并由上游拉起一轮——不用重发用户消息。**只能由 app 在会话就绪后
 * 经 channel 触发**：实测在 `session_start` 里直接 triggerTurn，那一轮在 `switch_session`
 * 应答的同一毫秒就开始，app 还没来得及恢复权限档位、也赶不上之后的 set_model。
 *
 * 「上一轮是怎么结束的」全靠会话文件本身（analyze.ts）：每轮 `agent_start` 写一条
 * `run_resume_started`、`agent_settled` 写一条 `run_resume_settled`；开了头没收尾的就是 crash。
 * 没有「开始」这条正证就不行：app 暴死时上游的 shutdown 会把正在跑的一轮正常中止、落一条
 * stopReason:"aborted" 的消息后直接退出（收尾条目写不上），光看消息形状和用户点停止没有区别。
 * 没有旁路状态文件。
 */

import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import { createCompatApi, createTypedChannel, type ServerChannel } from "../_compat/index.ts";
import { analyzeBranch } from "./analyze.ts";
import { buildResumeNotice } from "./notice.ts";
import { decideAutoResume, resolveResumePolicy } from "./policy.ts";
import {
  RESUME_CHANNEL_NAME,
  RESUME_CUSTOM_MESSAGE_TYPE,
  RESUME_NOTICE_ENTRY_TYPE,
  SETTLED_ENTRY_TYPE,
  STARTED_ENTRY_TYPE,
  type ResumeChannelContract,
  type ResumeContinueResult,
  type ResumeNoticeDetails,
  type ResumeStatus,
  type ResumeTrigger,
  type SettledOutcome,
} from "./contract.ts";

const ERROR_DETAIL_MAX = 500;

export default function runResumeExtension(pi: ExtensionAPI) {
  // 兼容层只用来注册 channel。事件一律走上游原生 `pi.on`：兼容层的 `api.on` 只认
  // fork 时代的事件名，`agent_settled` / `agent_before_settle` 这两个上游事件会被它
  // 当未知事件静默丢弃（单测实测），收尾条目就永远写不下去。
  const api = createCompatApi(pi, undefined, "run-resume");

  /** 最近一次事件带来的 ctx：channel 方法不带 ctx，读会话分支要用它。 */
  let currentCtx: ExtensionContext | undefined;
  /** 当前进程里这一轮是否在跑（agent_start → agent_settled）。 */
  let running = false;
  /** `agent_before_settle` 给出的结局；只作为落条目时的辅助信号。 */
  let settleHint: SettledOutcome = "completed";

  const track = (ctx: ExtensionContext | undefined): void => {
    if (ctx) currentCtx = ctx;
  };

  /** 分支上最后一条助手消息的结局（agent_settled 时叶子后面可能已挂着别的扩展写的条目）。 */
  function lastAssistantOutcome(entries: readonly SessionEntry[]): {
    stopReason: string | undefined;
    errorDetail: string | undefined;
  } {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.type !== "message") continue;
      const message = (
        entry as { message?: { role?: string; stopReason?: string; errorMessage?: string } }
      ).message;
      if (message?.role === "assistant") {
        return {
          stopReason: message.stopReason,
          errorDetail:
            typeof message.errorMessage === "string" && message.errorMessage
              ? message.errorMessage.slice(0, ERROR_DETAIL_MAX)
              : undefined,
        };
      }
      // 最后一条消息不是助手消息（例如流式刚开始就被停止）：没有可读的 stopReason
      return { stopReason: undefined, errorDetail: undefined };
    }
    return { stopReason: undefined, errorDetail: undefined };
  }

  pi.on("session_start", (_event, ctx) => {
    track(ctx);
    running = false;
  });

  pi.on("agent_start", (_event, ctx) => {
    track(ctx);
    running = true;
    settleHint = "completed";
    // 开头的正证（见 contract.ts STARTED_ENTRY_TYPE）：落不了只影响之后的判定精度
    try {
      pi.appendEntry(STARTED_ENTRY_TYPE, { at: Date.now() });
    } catch {
      /* 退回按收尾条目 / 消息形状判定 */
    }
  });

  pi.on("agent_before_settle", (event, ctx) => {
    track(ctx);
    const outcome = (event as { outcome?: unknown }).outcome;
    if (outcome === "aborted" || outcome === "error") settleHint = outcome;
  });

  pi.on("agent_settled", (event, ctx) => {
    track(ctx);
    running = false;
    const aborted = Boolean((event as { aborted?: unknown }).aborted);
    const last = lastAssistantOutcome(readBranch());
    const outcome: SettledOutcome = aborted
      ? "aborted"
      : last.stopReason === "aborted"
        ? "aborted"
        : last.stopReason === "error" || settleHint === "error"
          ? "error"
          : "completed";
    const errorDetail = outcome === "error" ? last.errorDetail : undefined;
    try {
      pi.appendEntry(SETTLED_ENTRY_TYPE, {
        outcome,
        at: Date.now(),
        ...(errorDetail ? { errorDetail } : {}),
      });
    } catch {
      // 落不了收尾条目只影响之后的判定精度，不能影响这一轮收尾
    }
    settleHint = "completed";
  });

  // 这些事件不带状态变化，只用来刷新 ctx（会话切换 / 树导航后 branch 的叶子会变）
  pi.on("turn_end", (_event, ctx) => track(ctx));
  pi.on("message_end", (_event, ctx) => track(ctx));
  pi.on("tool_execution_end", (_event, ctx) => track(ctx));
  pi.on("session_tree", (_event, ctx) => track(ctx));

  function readBranch(): SessionEntry[] {
    const manager = currentCtx?.sessionManager;
    if (!manager) return [];
    try {
      const leaf = manager.getLeafId?.() ?? undefined;
      return manager.getBranch(leaf) ?? [];
    } catch {
      return [];
    }
  }

  /** 条目没有时间戳时的近似时间：会话文件最后被写入的时刻。 */
  function sessionFileTime(): number | undefined {
    try {
      const file = currentCtx?.sessionManager.getSessionFile();
      return file ? statSync(file).mtimeMs : undefined;
    } catch {
      return undefined;
    }
  }

  function currentInterrupted() {
    return analyzeBranch(readBranch(), { fallbackAt: sessionFileTime() });
  }

  const status = (): ResumeStatus => {
    if (!currentCtx) {
      return { supported: true, canContinue: false, interrupted: null, reason: "no_session" };
    }
    const interrupted = currentInterrupted();
    if (running) {
      return { supported: true, canContinue: false, interrupted, reason: "busy" };
    }
    if (!interrupted) {
      return { supported: true, canContinue: false, interrupted: null, reason: "not_interrupted" };
    }
    return { supported: true, canContinue: true, interrupted };
  };

  function resume(trigger: ResumeTrigger): ResumeContinueResult {
    if (running) return { started: false, reason: "busy" };
    const interrupted = currentInterrupted();
    if (!interrupted) return { started: false, reason: "not_interrupted" };
    const details: ResumeNoticeDetails = {
      trigger,
      kind: interrupted.kind,
      toolCalls: interrupted.toolCalls,
      ...(interrupted.at !== undefined ? { at: interrupted.at } : {}),
      ...(interrupted.errorDetail ? { errorDetail: interrupted.errorDetail } : {}),
    };
    // 界面的「已继续」胶囊读的是普通 custom 条目（历史加载走 customEntries、实时走 entry_appended）：
    // 给模型看的 custom_message 上游不投影给界面（2026-12-01 实测 getFullMessages 里没有它）。
    // 先写这条再发标记：时间戳上胶囊排在续跑的回答之前。
    try {
      pi.appendEntry(RESUME_NOTICE_ENTRY_TYPE, details);
    } catch {
      /* 胶囊显示不出来不影响续跑本身 */
    }
    pi.sendMessage(
      {
        customType: RESUME_CUSTOM_MESSAGE_TYPE,
        content: buildResumeNotice(interrupted, trigger),
        display: true,
        details,
      },
      { triggerTurn: true },
    );
    // agent_start 马上就到；先置位，同一拍里再来一次 continue/autoResume 不会重复拉起
    running = true;
    return { started: true };
  }

  function autoResume(): ResumeContinueResult {
    if (running) return { started: false, reason: "busy" };
    const interrupted = currentInterrupted();
    let policy;
    try {
      policy = resolveResumePolicy(pi.getSettings());
    } catch {
      policy = resolveResumePolicy(null);
    }
    const decision = decideAutoResume(interrupted, policy, Date.now());
    if (!decision.ok) return { started: false, reason: decision.reason };
    return resume("auto");
  }

  // 处理器抛错时桥不回包、宿主会等到超时：这里一律接住，转成显式结果
  const guarded = <T>(fallback: T, fn: () => T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  let server: ServerChannel<ResumeChannelContract> | undefined;
  try {
    server = createTypedChannel<ResumeChannelContract>(
      api.registerChannel(RESUME_CHANNEL_NAME),
    ).server;
  } catch {
    // 非 RPC 模式或桥不可用：没有 channel，只剩事件侧写收尾条目
  }

  server?.handle("status", () =>
    guarded<ResumeStatus>(
      { supported: false, canContinue: false, interrupted: null, reason: "error" },
      status,
    ),
  );
  server?.handle("continue", () =>
    guarded<ResumeContinueResult>({ started: false, reason: "error" }, () => resume("manual")),
  );
  server?.handle("autoResume", () =>
    guarded<ResumeContinueResult>({ started: false, reason: "error" }, autoResume),
  );
}
