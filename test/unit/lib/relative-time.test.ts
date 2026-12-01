/** 时间 / 路径的展示小函数（lib/relative-time.ts）。 */
import { describe, expect, it } from "vitest";

import { setHomeDir } from "../../../src/mainview/lib/home-dir";
import {
  formatAbsoluteTime,
  formatRelativeTime,
  shortenPath,
  type RelativeTimeStrings,
} from "../../../src/mainview/lib/relative-time";

const strings: RelativeTimeStrings = {
  justNow: "just now",
  minutesAgo: (n) => `${n}m`,
  hoursAgo: (n) => `${n}h`,
  yesterday: "yesterday",
  daysAgo: (n) => `${n}d`,
};

describe("formatRelativeTime", () => {
  it("picks the bucket by distance", () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(formatRelativeTime(now - 10_000, strings, now)).toBe("just now");
    expect(formatRelativeTime(now - 5 * 60_000, strings, now)).toBe("5m");
    expect(formatRelativeTime(now - 3 * 3_600_000, strings, now)).toBe("3h");
    expect(formatRelativeTime(now - 30 * 3_600_000, strings, now)).toBe("yesterday");
    expect(formatRelativeTime(now - 10 * 86_400_000, strings, now)).toBe("10d");
    // 时钟回拨 / 未来时间：按"刚刚"处理，不出现负数
    expect(formatRelativeTime(now + 60_000, strings, now)).toBe("just now");
  });
});

describe("formatAbsoluteTime", () => {
  it("formats as YYYY-MM-DD HH:mm in local time", () => {
    const d = new Date(2026, 11, 1, 9, 5);
    expect(formatAbsoluteTime(d.getTime())).toBe("2026-12-01 09:05");
  });
});

describe("shortenPath", () => {
  it("uses ~ for the home directory and keeps the last two segments when long", () => {
    setHomeDir("/Users/x");
    expect(shortenPath("/Users/x/pi-space/2026-12-01")).toBe("~/pi-space/2026-12-01");
    expect(shortenPath("/Users/x/a/b/c")).toBe("~/b/c");
    expect(shortenPath("/Users/x/some/deep/proj")).toBe("~/deep/proj");
    expect(shortenPath("/srv/app")).toBe("/srv/app");
    expect(shortenPath("/Users/x")).toBe("~");
    // 没设置家目录（renderer 没初始化时）不做 ~ 替换，也不崩
    setHomeDir("");
    expect(shortenPath("/Users/x/some/deep/proj")).toBe("…/deep/proj");
    expect(shortenPath("/srv/app")).toBe("/srv/app");
    setHomeDir("/Users/x");
  });
});
