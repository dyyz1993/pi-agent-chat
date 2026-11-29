import { describe, expect, it } from "vitest";

import {
  buildAgentSection,
  buildContextFileSection,
  buildExtensionSection,
  buildMcpSection,
  buildPromptSection,
  buildResourceInventory,
  buildSettingsSection,
  scopeByPath,
  scopeOfAgentSource,
} from "../../../src/mainview/components/resources-panel/resource-model";

describe("resource-model", () => {
  it("scopeByPath: agent dir → global, project dir → project, anything else → external", () => {
    const roots = { agentDir: "/home/me/.pi/agent", projectPath: "/repo" };
    expect(scopeByPath("/home/me/.pi/agent/skills/a/SKILL.md", roots)).toBe("global");
    expect(scopeByPath("/repo/.pi/skills/b/SKILL.md", roots)).toBe("project");
    expect(scopeByPath("/home/me/.agents/skills/c/SKILL.md", roots)).toBe("unknown");
    // 根目录本身带不带尾斜杠、根不知道、路径不知道——都不能误判成"在根下"
    expect(scopeByPath("/repo/x.ts", { agentDir: "/repo/", projectPath: undefined })).toBe("global");
    expect(scopeByPath("/repository/x.ts", roots)).toBe("unknown");
    expect(scopeByPath(undefined, roots)).toBe("unknown");
    expect(scopeByPath("/home/me/.pi/agent/x.md", undefined)).toBe("unknown");
  });
  it("context files keep the runtime's order and carry their scope", () => {
    const section = buildContextFileSection([
      { path: "/home/me/.pi/agent/AGENTS.md", content: "# global", scope: "global" },
      { path: "/home/me/AGENTS.md", content: "# home", scope: "ancestor" },
      { path: "/repo/AGENTS.md", content: "# project", scope: "project" },
    ]);
    expect(section.items.map((item) => [item.name, item.scope, item.readable])).toEqual([
      ["AGENTS.md", "global", true],
      ["AGENTS.md", "ancestor", true],
      ["AGENTS.md", "project", true],
    ]);
  });

  it("agents: builtin ones have no file to open, user/project ones do", () => {
    expect(scopeOfAgentSource("builtin")).toBe("builtin");
    expect(scopeOfAgentSource("user")).toBe("global");
    expect(scopeOfAgentSource("project")).toBe("project");
    expect(scopeOfAgentSource("something-new")).toBe("unknown");

    const section = buildAgentSection([
      { name: "build", description: "Build", source: "builtin", filePath: "" },
      { name: "pi-expert", description: "Expert", source: "user", filePath: "/a/agents/pi-expert.md" },
    ]);
    expect(section.items.map((item) => [item.id, item.readable, item.path])).toEqual([
      ["build", false, undefined],
      ["pi-expert", true, "/a/agents/pi-expert.md"],
    ]);
  });

  it("prompts only lists prompt-template commands, with a leading slash", () => {
    const section = buildPromptSection([
      { name: "review", description: "r", source: "prompt" },
      { name: "bash", description: "b", source: "extension" },
      { name: "/goal", description: "g", source: "prompt" },
    ]);
    expect(section.items.map((item) => item.name)).toEqual(["/review", "/goal"]);
    expect(section.items.every((item) => !item.readable)).toBe(true);
  });

  it("extensions carry their registration counts and are not readable", () => {
    const section = buildExtensionSection([
      {
        path: "extensions/bash-ext/index.ts",
        resolvedPath: "/app/extensions/bash-ext/index.ts",
        toolNames: ["bash"],
        commandNames: ["bash-status", "bash-kill"],
        channelNames: [],
      },
    ]);
    expect(section.items[0]).toMatchObject({
      name: "bash-ext",
      readable: false,
      path: "/app/extensions/bash-ext/index.ts",
      counts: { tools: 1, commands: 2, channels: 0 },
    });
  });

  it("mcp servers keep scope, status error and tool counts", () => {
    const section = buildMcpSection([
      { name: "figma", status: "error", error: "401", scope: "global", tools: [], disabled: true },
      { name: "local", status: "connected", scope: "project", tools: [{ fullName: "mcp__local__a" }] },
    ]);
    expect(section.items[0]).toMatchObject({
      scope: "global",
      description: "401",
      counts: { tools: 0, disabled: true },
    });
    expect(section.items[1]?.counts?.tools).toBe(1);
  });

  it("settings files are only listed when the runtime told us where it runs", () => {
    expect(buildSettingsSection().items).toEqual([]);
    expect(buildSettingsSection("/a", "/repo").items.map((item) => item.path)).toEqual([
      "/a/settings.json",
      "/repo/.pi/settings.json",
    ]);
    expect(buildSettingsSection("/a/", undefined).items).toHaveLength(1);
  });

  it("buildResourceInventory always yields the seven sections in display order", () => {
    const sections = buildResourceInventory({
      files: [],
      agents: [],
      skills: [{ name: "s", description: "d", filePath: "/s/SKILL.md", baseDir: "/s" }],
      commands: [],
      extensions: [],
      mcpServers: [],
      agentDir: "/a",
      projectPath: "/repo",
    });
    expect(sections.map((section) => section.id)).toEqual([
      "contextFiles",
      "agents",
      "skills",
      "prompts",
      "extensions",
      "mcp",
      "settings",
    ]);
    expect(sections[2]?.items[0]?.path).toBe("/s/SKILL.md");
  });
});
