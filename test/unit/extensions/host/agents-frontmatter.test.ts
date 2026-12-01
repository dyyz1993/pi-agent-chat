/** `_host/agents.ts`：智能体定义的 frontmatter 解析——列表字段写成 YAML 列表或逗号分隔一行都认。 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadAgentsFromDir } from "../../../../extensions/_host/agents";

describe("_host agents · frontmatter list fields", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "pi-host-agents-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, frontmatter: string[], body = "PROMPT") => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${name}.md`), `---\n${frontmatter.join("\n")}\n---\n\n${body}\n`);
  };

  it("tools as a YAML list, a flow list, or a comma-separated string all become a list", () => {
    write("block", ["name: block", "description: block list", "tools:", "  - read", "  - grep"]);
    write("flow", ["name: flow", "description: flow list", "tools: [read, grep]"]);
    write("comma", ["name: comma", "description: comma string", "tools: read, grep ,"]);
    const agents = loadAgentsFromDir(dir, "user");
    const byName = new Map(agents.map((agent) => [agent.name, agent]));
    expect(byName.get("block")?.tools).toEqual(["read", "grep"]);
    expect(byName.get("flow")?.tools).toEqual(["read", "grep"]);
    // 逗号写法：按逗号切开、去空白、丢空项
    expect(byName.get("comma")?.tools).toEqual(["read", "grep"]);
    expect(byName.get("comma")?.systemPrompt).toBe("PROMPT");
  });

  it("no tools field → undefined (the agent keeps the full tool set)", () => {
    write("plain", ["name: plain", "description: no tools"]);
    const agent = loadAgentsFromDir(dir, "user").find((candidate) => candidate.name === "plain");
    expect(agent?.tools).toBeUndefined();
    expect(agent?.source).toBe("user");
  });

  it("entries without name + description are skipped", () => {
    write("noname", ["description: no name here"]);
    expect(loadAgentsFromDir(dir, "user").some((candidate) => candidate.name === "noname")).toBe(
      false,
    );
  });
});
