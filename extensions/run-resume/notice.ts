/**
 * 续跑时发给模型的说明（进模型上下文；界面上显示的是按 details 本地化的胶囊）。
 *
 * 原则：说清楚上次停在哪、为什么停、哪些工具调用没有结果，让模型自己决定要不要重跑——
 * 尤其是进程被杀的那种，旧的工具进程可能还在跑，命令也可能已经执行了一半。
 */
import type { ResumeInterrupted, ResumeTrigger } from "./contract.ts";

const SYSTEM_NOTICE = "[system notice]";

function toolCallLines(toolCalls: ResumeInterrupted["toolCalls"]): string {
  return toolCalls.map((call) => `- ${call.name}(${call.argsPreview})`).join("\n");
}

export function buildResumeNotice(interrupted: ResumeInterrupted, trigger: ResumeTrigger): string {
  const asked =
    trigger === "auto" ? "The app is resuming it automatically" : "The user has asked to continue";
  switch (interrupted.kind) {
    case "crash":
      if (interrupted.toolCalls.length > 0) {
        return [
          `${SYSTEM_NOTICE} The previous run was interrupted while these tool calls were executing (the agent process died).`,
          "Their results were lost, and they MAY have run partially or may still be running:",
          toolCallLines(interrupted.toolCalls),
          "Check the current state before re-running anything that has side effects, then continue the task.",
        ].join("\n");
      }
      return [
        `${SYSTEM_NOTICE} The previous run was interrupted before it finished (the agent process died).`,
        `Earlier results in this conversation are intact. ${asked}: continue the task from where it left off.`,
      ].join("\n");
    case "aborted":
      return [
        `${SYSTEM_NOTICE} The user stopped the previous run before it finished. ${asked}.`,
        "Everything before the stop is intact. Tool calls that were still running were aborted (their results say so).",
        "Pick up where the run left off and re-run only what is needed.",
      ].join("\n");
    case "error":
      return [
        `${SYSTEM_NOTICE} The previous run stopped with an error before it finished${
          interrupted.errorDetail ? `: ${interrupted.errorDetail}` : "."
        }`,
        `Everything before the error is intact. ${asked}: continue the task from where it left off.`,
      ].join("\n");
  }
}
