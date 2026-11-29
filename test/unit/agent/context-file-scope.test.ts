import { describe, expect, it } from "vitest";

import { classifyContextFilePath } from "../../../src/shared/agent/context-file-scope";

describe("classifyContextFilePath", () => {
  const options = { agentDir: "/home/me/.pi/agent", projectPath: "/home/me/work/app" };

  it("文件在 agent 目录下 → global", () => {
    expect(classifyContextFilePath("/home/me/.pi/agent/AGENTS.md", options)).toBe("global");
    expect(classifyContextFilePath("/home/me/.pi/agent/CLAUDE.md", options)).toBe("global");
  });

  it("文件在项目根下 → project", () => {
    expect(classifyContextFilePath("/home/me/work/app/AGENTS.md", options)).toBe("project");
  });

  it("文件在项目根的上级目录 → ancestor（家目录那一份也算）", () => {
    expect(classifyContextFilePath("/home/me/work/AGENTS.md", options)).toBe("ancestor");
    expect(classifyContextFilePath("/home/me/AGENTS.md", options)).toBe("ancestor");
  });

  it("路径里的多余分隔符和 . 段不影响判断", () => {
    expect(classifyContextFilePath("/home/me/work/app/./AGENTS.md", options)).toBe("project");
    expect(
      classifyContextFilePath("/home/me/work/app/src/AGENTS.md", {
        agentDir: options.agentDir,
        projectPath: "/home/me/work/app/src/",
      }),
    ).toBe("project");
  });
});
