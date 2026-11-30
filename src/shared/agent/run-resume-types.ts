/**
 * 「中断后续跑」的 app 侧形状（run-resume 扩展 ↔ app server ↔ 前端共用的契约）。
 *
 * 扩展侧的同名类型在 `extensions/run-resume/contract.ts`——扩展随 CLI 进程加载、
 * 不 import app 源码，所以两边各写一份，字段必须保持一致。
 *
 * 一轮运行没正常收尾（进程中途死掉 / 用户点了停止 / 模型出错）时，会话上下文是
 * 完整的：之前跑过的工具结果都还在。「续跑」= 在这份上下文上再拉起一轮，不重发
 * 用户消息；模型会被告知上次停在哪、哪些工具调用没有结果。
 */

/** crash = 进程中途死掉（含 app 被关）；aborted = 用户点了停止；error = 模型请求最终失败。 */
export type ResumeInterruptedKind = "crash" | "aborted" | "error";

/** 发出了但没有结果的工具调用（被中断时正在执行）。 */
export interface ResumeInterruptedToolCall {
  id: string;
  name: string;
  /** 参数的短预览（截断过），只用于展示。 */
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
  /** false = 运行时后端不支持（run-resume 扩展未加载 / ion 后端），界面不显示续跑入口。 */
  supported: boolean;
  /** true = 上一轮没正常收尾，且现在空闲，可以续跑。 */
  canContinue: boolean;
  interrupted: ResumeInterrupted | null;
  /** canContinue 为 false 时的原因（busy / not_interrupted / unsupported）。 */
  reason?: string;
}

export interface ResumeContinueResult {
  started: boolean;
  /** 没续跑时的原因（busy / not_interrupted / window_elapsed / max_auto_resumes / unsupported）。 */
  reason?: string;
}
