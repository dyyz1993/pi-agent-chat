import { describe, expect, it } from "vitest";
import { resolveToolPath } from "../../../src/mainview/lib/open-file-in-panel";

describe("resolveToolPath", () => {
  it("keeps absolute paths (posix / windows drive / UNC) and joins relative ones onto the project dir", () => {
    expect(resolveToolPath("/tmp/a.md", "/proj")).toBe("/tmp/a.md");
    expect(resolveToolPath("C:\\work\\a.md", "/proj")).toBe("C:\\work\\a.md");
    expect(resolveToolPath("\\\\server\\share\\a.md", "/proj")).toBe("\\\\server\\share\\a.md");
    expect(resolveToolPath("README.md", "/proj/")).toBe("/proj/README.md");
    expect(resolveToolPath("./src/a.ts", "/proj")).toBe("/proj/src/a.ts");
    // 没有项目目录就原样给（让后端 / 面板去报找不到）
    expect(resolveToolPath("README.md", null)).toBe("README.md");
    expect(resolveToolPath("  ", "/proj")).toBe("");
  });
});
