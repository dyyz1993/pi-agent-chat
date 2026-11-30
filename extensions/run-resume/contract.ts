/**
 * run-resume 扩展 ↔ app 的契约：channel `resume` 的方法面，以及写进会话的两种标记。
 *
 * app 侧的同名类型在 `src/shared/agent/run-resume-types.ts`——扩展随 CLI 进程加载、
 * 不 import app 源码，所以两边各写一份，字段必须保持一致。
 */

import type { ChannelContract } from "../_compat/index.ts";

export const RESUME_CHANNEL_NAME = "resume";

/**
 * 续跑时写进会话的自定义消息：进模型上下文（告诉模型上次停在哪）。
 * `details`（trigger / kind / at / toolCalls / errorDetail）不进模型上下文。
 */
export const RESUME_CUSTOM_MESSAGE_TYPE = "run_resume";

/**
 * 续跑时同时写进会话的**普通** custom 条目（不进模型上下文）：界面上的「已继续」胶囊读的是它
 * （历史加载经 getFullMessages 的 customEntries、实时经 entry_appended）。上游不把 custom_message
 * 投影给界面——2026-12-01 实测 getFullMessages 里没有那条标记，胶囊刷新后就消失。
 * data 和 custom_message 的 details 一致。两条条目的 customType 同名，靠 entry.type 区分。
 */
export const RESUME_NOTICE_ENTRY_TYPE = "run_resume";

/**
 * 每轮运行收尾时写进会话的自定义条目（不进模型上下文，界面不显示）：
 * `{ outcome: "completed" | "aborted" | "error", at }`。有了它，"上一轮是怎么结束的"
 * 不依赖上游对 aborted / error 消息的落盘细节，也不需要任何旁路状态文件。
 */
export const SETTLED_ENTRY_TYPE = "run_resume_settled";

/**
 * 每轮运行**开始**时写进会话的自定义条目（同样不进模型上下文、界面不显示）：`{ at }`。
 *
 * 它是"这一轮开了头"的正证。app 暴死（CLI 的 stdin 断开）时，上游的 shutdown 会把正在跑的
 * 一轮**正常中止**并落一条 stopReason:"aborted" 的助手消息——和用户点停止长得一模一样，
 * 唯一的差别是进程随即退出、收尾条目写不上（2026-11-30 实测：强杀 app server → 重开判定成
 * "被你停止"、不自动续跑）。用户点停止、app 主动停 agent 都会写收尾条目。所以：
 * 有开始条目、没收尾条目、末尾却是 aborted ⇒ 进程是被 shutdown 带走的 ⇒ crash。
 */
export const STARTED_ENTRY_TYPE = "run_resume_started";

/** crash = 进程中途死掉（含 app 被关）；aborted = 用户点了停止；error = 模型请求最终失败。 */
export type ResumeInterruptedKind = "crash" | "aborted" | "error";

/** 发出了但没有结果的工具调用（被中断时正在执行）。 */
export interface ResumeInterruptedToolCall {
  id: string;
  name: string;
  /** 参数的短预览（截断过），只用于展示和提示模型。 */
  argsPreview: string;
}

export interface ResumeInterrupted {
  kind: ResumeInterruptedKind;
  /** 中断发生的近似时间（epoch ms）；取不到时省略。 */
  at?: number;
  toolCalls: ResumeInterruptedToolCall[];
  /** kind === "error" 时的错误摘要。 */
  errorDetail?: string;
  /** 当前这段中断之前已经自动续跑过几次（同一轮里连续的自动标记数）。 */
  autoResumes: number;
}

export interface ResumeStatus {
  /** false = 运行时不支持（这个扩展没加载 / 后端没有等价能力）。 */
  supported: boolean;
  /** true = 上一轮没正常收尾，且现在空闲，可以续跑。 */
  canContinue: boolean;
  interrupted: ResumeInterrupted | null;
  /** canContinue 为 false 时的原因（busy / not_interrupted / no_session）。 */
  reason?: string;
}

export interface ResumeContinueResult {
  started: boolean;
  /** 没续跑时的原因（busy / not_interrupted / disabled / manual_only / max_auto_resumes / window_elapsed）。 */
  reason?: string;
}

/** 自动续跑策略：全局 settings.json 的 `runResume` 键，缺省值见 policy.ts。 */
export interface ResumePolicy {
  /** 进会话时，进程中途死掉留下的中断要不要自动续跑。 */
  auto: boolean;
  /** 只有这么长时间内的中断才自动续跑；更早的只留「继续」按钮。 */
  windowHours: number;
  /** 同一段中断最多自动续跑几次（防反复烧 token）。 */
  maxAutoResume: number;
}

export type ResumeTrigger = "manual" | "auto";

export interface ResumeNoticeDetails {
  trigger: ResumeTrigger;
  kind: ResumeInterruptedKind;
  at?: number;
  toolCalls: ResumeInterruptedToolCall[];
  errorDetail?: string;
}

export type SettledOutcome = "completed" | "aborted" | "error";

export interface ResumeChannelContract extends ChannelContract {
  methods?: {
    status: { params: Record<string, never>; return: ResumeStatus };
    continue: { params: Record<string, never>; return: ResumeContinueResult };
    autoResume: { params: Record<string, never>; return: ResumeContinueResult };
  };
}
