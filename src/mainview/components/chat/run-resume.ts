export const RUN_RESUME_CUSTOM_TYPE = "run_resume";

const RUN_RESUME_TYPES = new Set([RUN_RESUME_CUSTOM_TYPE]);

export type RunResumeKind = "crash" | "aborted" | "error";
export type RunResumeTrigger = "manual" | "auto";

export interface RunResumeData {
  trigger: RunResumeTrigger;
  kind: RunResumeKind;
  /** 中断发生的近似时间（epoch ms）；取不到时省略。 */
  at?: number;
  errorDetail?: string;
}

export function isRunResumeType(customType: string): boolean {
  return RUN_RESUME_TYPES.has(customType);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function normalizeTrigger(source: Record<string, unknown>): RunResumeTrigger {
  const trigger = readString(source, "trigger");
  return trigger === "auto" ? "auto" : "manual";
}

function normalizeKind(source: Record<string, unknown>): RunResumeKind {
  const kind = readString(source, "kind");
  if (kind === "crash" || kind === "aborted" || kind === "error") return kind;
  return "crash";
}

/** 容错解析 run_resume 标记的 data 负载（字段缺失时给安全默认值）。 */
export function normalizeRunResumeData(value: unknown): RunResumeData {
  const source = asRecord(value);
  const at = typeof source.at === "number" && Number.isFinite(source.at) ? source.at : undefined;
  const errorDetail = readString(source, "errorDetail") ?? readString(source, "error_detail");
  return {
    trigger: normalizeTrigger(source),
    kind: normalizeKind(source),
    ...(at !== undefined ? { at } : {}),
    ...(errorDetail !== undefined ? { errorDetail } : {}),
  };
}

/** 胶囊文案的纯映射（返回 i18n key + 插值，组件里再走 t()），方便单测。 */
export interface RunResumeCapsuleText {
  titleKey: string;
  reasonKey?: string;
  reasonValues?: Record<string, string>;
}

function reasonTextFor(
  kind: RunResumeKind,
  errorDetail?: string,
): RunResumeCapsuleText["reasonKey"] {
  if (kind === "aborted") return "resume.reasonAborted";
  if (kind === "error") {
    return errorDetail ? "resume.reasonErrorDetail" : "resume.reasonError";
  }
  return "resume.reasonCrash";
}

export function runResumeCapsuleText(data: RunResumeData): RunResumeCapsuleText {
  const text: RunResumeCapsuleText = {
    titleKey: data.trigger === "auto" ? "resume.titleAuto" : "resume.titleManual",
  };
  const reasonKey = reasonTextFor(data.kind, data.errorDetail);
  if (reasonKey) {
    text.reasonKey = reasonKey;
    if (reasonKey === "resume.reasonErrorDetail" && data.errorDetail) {
      text.reasonValues = { detail: data.errorDetail };
    }
  }
  return text;
}
