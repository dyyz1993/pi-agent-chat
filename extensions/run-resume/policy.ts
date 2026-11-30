/**
 * 自动续跑策略（纯函数）。配置在全局 settings.json 的 `runResume` 键：
 *
 *   { "runResume": { "auto": true, "windowHours": 24, "maxAutoResume": 3 } }
 *
 *  - auto：进会话时，进程中途死掉留下的中断要不要自动续跑（用户主动停止、模型出错
 *    永远只留「继续」按钮，不自动）；
 *  - windowHours：只有这么长时间内的中断才自动续跑——打开一周前的旧会话不该自己开跑；
 *  - maxAutoResume：同一段中断最多自动续跑几次，防"续跑 → 又被杀 → 再续跑"反复烧 token。
 */
import type { ResumeInterrupted, ResumePolicy } from "./contract.ts";

const HOUR_MS = 60 * 60 * 1000;

export const DEFAULT_RESUME_POLICY: Readonly<ResumePolicy> = Object.freeze({
  auto: true,
  windowHours: 24,
  maxAutoResume: 3,
});

/** 把 settings.json 里的 `runResume`（可以只写一部分键）并到缺省策略上；非法值回落缺省。 */
export function resolveResumePolicy(settings: unknown): ResumePolicy {
  const raw = (settings as { runResume?: unknown } | null | undefined)?.runResume;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_RESUME_POLICY };
  }
  const partial = raw as Record<string, unknown>;
  const positive = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    auto: typeof partial.auto === "boolean" ? partial.auto : DEFAULT_RESUME_POLICY.auto,
    windowHours: positive(partial.windowHours, DEFAULT_RESUME_POLICY.windowHours),
    maxAutoResume: Math.floor(positive(partial.maxAutoResume, DEFAULT_RESUME_POLICY.maxAutoResume)),
  };
}

export type AutoResumeDecision = { ok: true } | { ok: false; reason: string };

/** 要不要自动续跑（纯函数）：只有 crash、在时间窗内、没超过次数上限才自动。 */
export function decideAutoResume(
  interrupted: ResumeInterrupted | null,
  policy: ResumePolicy,
  now: number,
): AutoResumeDecision {
  if (!interrupted) return { ok: false, reason: "not_interrupted" };
  if (!policy.auto) return { ok: false, reason: "disabled" };
  if (interrupted.kind !== "crash") return { ok: false, reason: "manual_only" };
  if (interrupted.autoResumes >= policy.maxAutoResume) {
    return { ok: false, reason: "max_auto_resumes" };
  }
  if (interrupted.at !== undefined && now - interrupted.at > policy.windowHours * HOUR_MS) {
    return { ok: false, reason: "window_elapsed" };
  }
  return { ok: true };
}
