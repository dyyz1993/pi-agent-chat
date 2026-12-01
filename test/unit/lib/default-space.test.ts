/** 默认空间目录：按日期分目录、根目录可配（~ 展开、相对路径按家目录）。 */
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_SPACE_BASE,
  defaultSpaceDateKey,
  isInsideDefaultSpace,
  resolveDefaultSpaceDir,
} from "../../../src/shared/lib/default-space";

describe("default space dir", () => {
  const now = new Date(2026, 11, 1, 9, 30); // 2026-12-01 本地时间

  it("uses ~/pi-space/<YYYY-MM-DD> when nothing is configured", () => {
    expect(DEFAULT_SPACE_BASE).toBe("~/pi-space");
    expect(defaultSpaceDateKey(now)).toBe("2026-12-01");
    expect(resolveDefaultSpaceDir(undefined, now)).toBe(join(homedir(), "pi-space", "2026-12-01"));
    expect(resolveDefaultSpaceDir("   ", now)).toBe(join(homedir(), "pi-space", "2026-12-01"));
  });

  it("honours a configured root (~, relative, absolute) and always ends with the date folder", () => {
    expect(resolveDefaultSpaceDir("~/scratch", now)).toBe(join(homedir(), "scratch", "2026-12-01"));
    expect(resolveDefaultSpaceDir("scratch", now)).toBe(join(homedir(), "scratch", "2026-12-01"));
    expect(resolveDefaultSpaceDir("/tmp/space", now)).toBe("/tmp/space/2026-12-01");
  });

  it("detects whether a path lives inside the configured default space", () => {
    expect(isInsideDefaultSpace("/tmp/space/2026-12-01", "/tmp/space")).toBe(true);
    expect(isInsideDefaultSpace("/tmp/space/2026-12-02/x", "/tmp/space")).toBe(true);
    expect(isInsideDefaultSpace("/tmp/space-other", "/tmp/space")).toBe(false);
    expect(isInsideDefaultSpace(join(homedir(), "pi-space", "2026-12-01"), undefined)).toBe(true);
  });
});
