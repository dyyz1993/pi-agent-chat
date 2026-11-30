/**
 * @vitest-environment node
 *
 * run-resume channel 的调用与回包整理：形状校验、channel 未通告时的短暂重试。
 */
import { describe, expect, it, vi } from "vitest";

import {
  callResumeChannel,
  isResumeChannelUnavailable,
  normalizeResumeResult,
  normalizeResumeStatus,
  UNSUPPORTED_RESUME_STATUS,
} from "../../../src/shared/agent/run-resume-reply";

const UNAVAILABLE =
  "upstream backend: channel resume not available (channel resume not registered by any loaded extension)";

describe("run-resume reply normalizers", () => {
  it("accepts a full status and drops the bridge's invokeId", () => {
    const status = normalizeResumeStatus({
      supported: true,
      canContinue: true,
      interrupted: { kind: "crash", toolCalls: [], autoResumes: 0 },
      invokeId: "inv_1",
    });
    expect(status).toEqual({
      supported: true,
      canContinue: true,
      interrupted: { kind: "crash", toolCalls: [], autoResumes: 0 },
    });
    expect(status).not.toHaveProperty("invokeId");
  });

  it("never reports canContinue when the backend says it is unsupported", () => {
    expect(normalizeResumeStatus({ supported: false, canContinue: true, interrupted: null })).toEqual({
      supported: false,
      canContinue: false,
      interrupted: null,
    });
  });

  it("turns malformed fields into the safe defaults", () => {
    expect(
      normalizeResumeStatus({ supported: "yes", canContinue: 1, interrupted: [], reason: 7 }),
    ).toEqual({ supported: false, canContinue: false, interrupted: null });
    expect(normalizeResumeStatus({ supported: true, interrupted: "oops" })).toEqual({
      supported: true,
      canContinue: false,
      interrupted: null,
    });
    expect(normalizeResumeResult({ started: "true", reason: "busy" })).toEqual({ started: false, reason: "busy" });
    expect(normalizeResumeResult({})).toEqual({ started: false });
  });

  it("exposes a frozen unsupported status for handler fallbacks", () => {
    expect(UNSUPPORTED_RESUME_STATUS.reason).toBe("unsupported");
    expect(Object.isFrozen(UNSUPPORTED_RESUME_STATUS)).toBe(true);
  });

  it("recognises the bridge's not-available rejection", () => {
    expect(isResumeChannelUnavailable(new Error(UNAVAILABLE))).toBe(true);
    expect(isResumeChannelUnavailable(new Error("upstream backend: channel resume.continue not available (no fd3 bridge)"))).toBe(
      true,
    );
    expect(isResumeChannelUnavailable(new Error("resume status: timed out"))).toBe(false);
    expect(isResumeChannelUnavailable("channel resume not available")).toBe(true);
  });
});

describe("callResumeChannel", () => {
  it("returns the reply object as-is", async () => {
    const call = vi.fn(async () => ({ started: true, invokeId: "x" }));
    await expect(callResumeChannel("continue", call)).resolves.toEqual({ started: true, invokeId: "x" });
    expect(call).toHaveBeenCalledWith("continue");
  });

  it("retries while the channel has not been announced yet", async () => {
    const call = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error(UNAVAILABLE))
      .mockRejectedValueOnce(new Error(UNAVAILABLE))
      .mockResolvedValueOnce({ supported: true });
    const sleep = vi.fn(async () => {});
    await expect(
      callResumeChannel("status", call, { attempts: 4, retryDelayMs: 5, sleep }),
    ).resolves.toEqual({ supported: true });
    expect(call).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last attempt with the original error", async () => {
    const call = vi.fn(async () => {
      throw new Error(UNAVAILABLE);
    });
    const sleep = vi.fn(async () => {});
    await expect(
      callResumeChannel("status", call, { attempts: 3, retryDelayMs: 1, sleep }),
    ).rejects.toThrow(UNAVAILABLE);
    expect(call).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry other failures", async () => {
    const call = vi.fn(async () => {
      throw new Error("resume status: timed out");
    });
    const sleep = vi.fn(async () => {});
    await expect(
      callResumeChannel("status", call, { attempts: 4, retryDelayMs: 1, sleep }),
    ).rejects.toThrow("timed out");
    expect(call).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rejects replies that are not objects", async () => {
    await expect(callResumeChannel("status", async () => null)).rejects.toThrow(/unexpected reply shape/);
    await expect(callResumeChannel("status", async () => [1])).rejects.toThrow(/unexpected reply shape/);
  });
});
