/**
 * output-guard loadConfig 迁移测试（来源：fork
 * extensions/output-guard/__tests__/loadConfig.test.ts）。
 *
 * 与 fork 版的差异：fork 的 loadConfig(ctx) 读 ctx.getSettings()；迁移后
 * loadConfig(settings) 直接接收 settings 对象（上游读设置在 pi.getSettings()），
 * 所以断言对象从 makeCtx(settings) 换成 settings 本身，断言值全部不变。
 */
import { describe, expect, it } from "vitest";

import { loadConfig } from "../../../../extensions/output-guard/index.ts";

describe("output-guard loadConfig", () => {
  it("returns defaults when settings has no outputGuard key", () => {
    const config = loadConfig({});
    expect(config.maxLines).toBe(2000);
    expect(config.maxBytes).toBe(50 * 1024);
    expect(config.findLimit).toBe(100);
    expect(config.lsLimit).toBe(100);
    expect(config.saveToFile).toBe(true);
  });

  it("returns defaults when outputGuard is empty object", () => {
    const config = loadConfig({ outputGuard: {} });
    expect(config.maxLines).toBe(2000);
    expect(config.maxBytes).toBe(50 * 1024);
  });

  it("returns defaults when settings is undefined", () => {
    const config = loadConfig(undefined);
    expect(config.maxLines).toBe(2000);
  });

  it("overrides maxLines when provided", () => {
    const config = loadConfig({ outputGuard: { maxLines: 5000 } });
    expect(config.maxLines).toBe(5000);
    expect(config.maxBytes).toBe(50 * 1024);
  });

  it("overrides maxBytes when provided", () => {
    const config = loadConfig({ outputGuard: { maxBytes: 102400 } });
    expect(config.maxBytes).toBe(102400);
  });

  it("overrides all fields when all provided", () => {
    const config = loadConfig({
      outputGuard: {
        maxLines: 3000,
        maxBytes: 102400,
        findLimit: 200,
        lsLimit: 50,
        saveToFile: false,
      },
    });
    expect(config).toEqual({
      maxLines: 3000,
      maxBytes: 102400,
      findLimit: 200,
      lsLimit: 50,
      saveToFile: false,
    });
  });

  it("ignores unknown keys in outputGuard", () => {
    const config = loadConfig({ outputGuard: { unknownKey: "ignored", maxLines: 999 } });
    expect(config.maxLines).toBe(999);
  });

  it("respects saveToFile: false override", () => {
    const config = loadConfig({ outputGuard: { saveToFile: false } });
    expect(config.saveToFile).toBe(false);
  });

  it("handles undefined outputGuard explicitly", () => {
    const config = loadConfig({ outputGuard: undefined });
    expect(config.maxLines).toBe(2000);
  });
});
