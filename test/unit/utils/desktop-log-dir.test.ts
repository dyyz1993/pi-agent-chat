import { describe, expect, it } from "vitest";

import { resolveDesktopLogDir } from "../../../src/shared/lib/desktop-log-dir";

// 桌面主进程的工作目录在 .app 包内部：公证过的包禁止改动包内容，往里写日志会 EPERM、启动即崩
// （2026-11-29 首个公证包冒烟抓到）。日志目录必须是包外的绝对路径。
describe("resolveDesktopLogDir", () => {
  it("defaults to <app config dir>/logs, outside the bundle", () => {
    expect(resolveDesktopLogDir({}, "/home/me/.pi/chat")).toBe("/home/me/.pi/chat/logs");
  });

  it("honours LOG_DIR and always returns an absolute path", () => {
    expect(resolveDesktopLogDir({ LOG_DIR: "/var/log/pi" }, "/home/me/.pi/chat")).toBe(
      "/var/log/pi",
    );
    expect(resolveDesktopLogDir({ LOG_DIR: "/var/log/pi/" }, "/home/me/.pi/chat")).toBe(
      "/var/log/pi",
    );
    // 相对值按工作目录解析成绝对路径，而不是原样交给 mkdir
    const relative = resolveDesktopLogDir({ LOG_DIR: "./logs" }, "/home/me/.pi/chat");
    expect(relative.endsWith("/logs")).toBe(true);
    expect(relative.startsWith("/")).toBe(true);
  });

  it("ignores a blank LOG_DIR", () => {
    expect(resolveDesktopLogDir({ LOG_DIR: "  " }, "/cfg")).toBe("/cfg/logs");
  });
});
