/**
 * @vitest-environment node
 *
 * run-resume 的自动续跑策略：配置合并 + 决策。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_RESUME_POLICY,
  decideAutoResume,
  resolveResumePolicy,
} from "../../../../extensions/run-resume/policy.ts";
import type { ResumeInterrupted } from "../../../../extensions/run-resume/contract.ts";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function interrupted(overrides: Partial<ResumeInterrupted> = {}): ResumeInterrupted {
  return { kind: "crash", at: NOW - HOUR, toolCalls: [], autoResumes: 0, ...overrides };
}

describe("run-resume policy", () => {
  it("falls back to the defaults for missing, malformed or partial settings", () => {
    expect(resolveResumePolicy(undefined)).toEqual({ ...DEFAULT_RESUME_POLICY });
    expect(resolveResumePolicy({})).toEqual({ ...DEFAULT_RESUME_POLICY });
    expect(resolveResumePolicy({ runResume: "yes" })).toEqual({ ...DEFAULT_RESUME_POLICY });
    expect(resolveResumePolicy({ runResume: [1, 2] })).toEqual({ ...DEFAULT_RESUME_POLICY });
    expect(resolveResumePolicy({ runResume: { auto: false } })).toEqual({
      ...DEFAULT_RESUME_POLICY,
      auto: false,
    });
    expect(resolveResumePolicy({ runResume: { windowHours: 2, maxAutoResume: 1.9 } })).toEqual({
      auto: true,
      windowHours: 2,
      maxAutoResume: 1,
    });
  });

  it("drops negative or non-numeric values back to the defaults", () => {
    expect(resolveResumePolicy({ runResume: { windowHours: -5, maxAutoResume: "3", auto: "no" } })).toEqual({
      ...DEFAULT_RESUME_POLICY,
    });
  });

  it("auto-resumes a fresh crash", () => {
    expect(decideAutoResume(interrupted(), DEFAULT_RESUME_POLICY, NOW)).toEqual({ ok: true });
  });

  it("never auto-resumes when there is nothing to resume or auto is off", () => {
    expect(decideAutoResume(null, DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: false,
      reason: "not_interrupted",
    });
    expect(decideAutoResume(interrupted(), { ...DEFAULT_RESUME_POLICY, auto: false }, NOW)).toEqual({
      ok: false,
      reason: "disabled",
    });
  });

  it("leaves user stops and model errors to the continue button", () => {
    expect(decideAutoResume(interrupted({ kind: "aborted" }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: false,
      reason: "manual_only",
    });
    expect(decideAutoResume(interrupted({ kind: "error" }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: false,
      reason: "manual_only",
    });
  });

  it("stops auto-resuming after the attempt limit", () => {
    expect(decideAutoResume(interrupted({ autoResumes: 3 }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: false,
      reason: "max_auto_resumes",
    });
    expect(decideAutoResume(interrupted({ autoResumes: 2 }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: true,
    });
  });

  it("does not auto-resume an old interruption, but one without a timestamp is allowed", () => {
    expect(decideAutoResume(interrupted({ at: NOW - 25 * HOUR }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: false,
      reason: "window_elapsed",
    });
    expect(decideAutoResume(interrupted({ at: undefined }), DEFAULT_RESUME_POLICY, NOW)).toEqual({
      ok: true,
    });
  });
});
