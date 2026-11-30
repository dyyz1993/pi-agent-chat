import { describe, it, expect } from "vitest";

import {
  RUN_RESUME_CUSTOM_TYPE,
  isRunResumeType,
  normalizeRunResumeData,
  runResumeCapsuleText,
} from "../../../src/mainview/components/chat/run-resume";

describe("run-resume capsule helpers", () => {
  it("customType 常量与判定", () => {
    expect(RUN_RESUME_CUSTOM_TYPE).toBe("run_resume");
    expect(isRunResumeType("run_resume")).toBe(true);
    expect(isRunResumeType("bash_background_process")).toBe(false);
    expect(isRunResumeType("memory_inject")).toBe(false);
    expect(isRunResumeType("")).toBe(false);
  });

  it("normalizeRunResumeData 解析标准负载", () => {
    expect(
      normalizeRunResumeData({
        trigger: "auto",
        kind: "error",
        at: 1_760_000_000_000,
        errorDetail: "boom",
      }),
    ).toEqual({
      trigger: "auto",
      kind: "error",
      at: 1_760_000_000_000,
      errorDetail: "boom",
    });
  });

  it("normalizeRunResumeData 对缺失/非法字段给安全默认值", () => {
    expect(normalizeRunResumeData(undefined)).toEqual({ trigger: "manual", kind: "crash" });
    expect(normalizeRunResumeData({ trigger: "weird", kind: 42 })).toEqual({
      trigger: "manual",
      kind: "crash",
    });
    // snake_case 的错误详情也要能读到
    expect(normalizeRunResumeData({ kind: "error", error_detail: "x" })).toEqual({
      trigger: "manual",
      kind: "error",
      errorDetail: "x",
    });
    // 非有限数的 at 丢弃
    expect(normalizeRunResumeData({ at: Number.NaN })).toEqual({ trigger: "manual", kind: "crash" });
  });

  it("runResumeCapsuleText: 手动续跑 + 各中断原因", () => {
    expect(runResumeCapsuleText({ trigger: "manual", kind: "crash" })).toEqual({
      titleKey: "resume.titleManual",
      reasonKey: "resume.reasonCrash",
    });
    expect(runResumeCapsuleText({ trigger: "manual", kind: "aborted" })).toEqual({
      titleKey: "resume.titleManual",
      reasonKey: "resume.reasonAborted",
    });
    expect(runResumeCapsuleText({ trigger: "manual", kind: "error" })).toEqual({
      titleKey: "resume.titleManual",
      reasonKey: "resume.reasonError",
    });
    expect(runResumeCapsuleText({ trigger: "manual", kind: "error", errorDetail: "boom" })).toEqual(
      {
        titleKey: "resume.titleManual",
        reasonKey: "resume.reasonErrorDetail",
        reasonValues: { detail: "boom" },
      },
    );
  });

  it("runResumeCapsuleText: 自动续跑标题", () => {
    expect(runResumeCapsuleText({ trigger: "auto", kind: "crash" })).toEqual({
      titleKey: "resume.titleAuto",
      reasonKey: "resume.reasonCrash",
    });
  });
});
