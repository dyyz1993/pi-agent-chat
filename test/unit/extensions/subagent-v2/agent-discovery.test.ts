/**
 * @vitest-environment node
 *
 * agent-discovery（fork src/core/agent-types.ts discoverAgents 的扩展私有移植）：
 *  - builtin agents 名字与顺序（build → explore → plan，默认解析依赖此顺序）；
 *  - user/project 目录发现、合并优先级（user/project 覆盖同名 builtin）；
 *  - frontmatter 缺 name/description 的 agent 被跳过（fork 语义）；
 *  - scope 门控（project scope 不读 user 目录，user scope 不读 project 目录）；
 *  - runtime policy env fallback（ssh-command 全关 → 只剩 builtin）。
 *
 * 隔离：PI_CODING_AGENT_DIR 指到临时目录，项目目录用临时 git 外普通目录；
 * 每个用例保存/恢复环境变量。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	discoverAgents,
	getBuiltinAgents,
	mergeAgentsByPriority,
} from "../../../../extensions/subagent-v2/agent-discovery.ts";

const tempDirs: string[] = [];
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

function makeTemp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	process.env.PI_CODING_AGENT_DIR = makeTemp("pi-agent-discovery-");
});

afterEach(() => {
	if (savedAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
	delete process.env.PI_RUNTIME_KIND;
	delete process.env.PI_REMOTE_SSH_TOOL_PROXY;
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function writeAgent(dir: string, name: string, frontmatter: string, body = "Body"): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), ["---", frontmatter, "---", body].join("\n"));
}

describe("getBuiltinAgents", () => {
	it("returns build → explore → plan in fork order", () => {
		expect(getBuiltinAgents().map((agent) => agent.name)).toEqual(["build", "explore", "plan"]);
		expect(getBuiltinAgents().every((agent) => agent.source === "builtin")).toBe(true);
	});
});

describe("discoverAgents", () => {
	it("returns only builtins when no agent dirs exist", () => {
		const cwd = makeTemp("pi-discovery-cwd-");
		const result = discoverAgents(cwd, "user");
		expect(result.agents.map((agent) => agent.name)).toEqual(["build", "explore", "plan"]);
		expect(result.projectAgentsDir).toBeNull();
	});

	it("discovers user agents from <agentDir>/agents and merges over builtins", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeAgent(
			join(agentDir, "agents"),
			"worker",
			"name: worker\ndescription: Does the work",
		);
		const cwd = makeTemp("pi-discovery-cwd-");
		const result = discoverAgents(cwd, "user");
		// fork mergeAgentsByPriority：同名覆盖、新名字追加在内置之后
		const worker = result.agents.find((agent) => agent.name === "worker");
		expect(worker).toMatchObject({ name: "worker", source: "user" });
		expect(result.agents.map((agent) => agent.name)).toEqual([
			"build",
			"explore",
			"plan",
			"worker",
		]);
		expect(result.projectAgentsDir).toBeNull();
	});

	it("discovers project agents from the nearest .pi/agents and overrides same-name user agents", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeAgent(
			join(agentDir, "agents"),
			"worker",
			"name: worker\ndescription: user-level worker",
		);
		const project = makeTemp("pi-discovery-proj-");
		writeAgent(
			join(project, ".pi", "agents"),
			"worker",
			"name: worker\ndescription: project-level worker",
		);
		const result = discoverAgents(project, "both");
		expect(result.projectAgentsDir).toBe(join(project, ".pi", "agents"));
		const worker = result.agents.find((agent) => agent.name === "worker");
		expect(worker).toMatchObject({ source: "project", description: "project-level worker" });
	});

	it("skips agent files without name or description frontmatter (fork loader semantics)", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeAgent(join(agentDir, "agents"), "no-name", "description: has description only");
		writeAgent(join(agentDir, "agents"), "no-desc", "name: no-desc");
		writeAgent(join(agentDir, "agents"), "ok", "name: ok\ndescription: fine");
		const result = discoverAgents(makeTemp("pi-discovery-cwd-"), "user");
		const names = result.agents.map((agent) => agent.name);
		expect(names).toContain("ok");
		expect(names).not.toContain("no-name");
		expect(names).not.toContain("no-desc");
	});

	it("scope=user ignores project agents; scope=project ignores user agents", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeAgent(join(agentDir, "agents"), "user-only", "name: user-only\ndescription: u");
		const project = makeTemp("pi-discovery-proj2-");
		writeAgent(join(project, ".pi", "agents"), "proj-only", "name: proj-only\ndescription: p");

		const userResult = discoverAgents(project, "user");
		expect(userResult.agents.map((agent) => agent.name)).toContain("user-only");
		expect(userResult.agents.map((agent) => agent.name)).not.toContain("proj-only");

		const projectResult = discoverAgents(project, "project");
		expect(projectResult.agents.map((agent) => agent.name)).toContain("proj-only");
		expect(projectResult.agents.map((agent) => agent.name)).not.toContain("user-only");
	});

	it("PI_RUNTIME_KIND=ssh-command disables user/project agents (builtin fallback)", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeAgent(join(agentDir, "agents"), "worker", "name: worker\ndescription: w");
		process.env.PI_RUNTIME_KIND = "ssh-command";
		const result = discoverAgents(makeTemp("pi-discovery-cwd2-"), "both");
		expect(result.agents.map((agent) => agent.name)).toEqual(["build", "explore", "plan"]);
		expect(result.projectAgentsDir).toBeNull();
	});

	it("bad YAML frontmatter degrades to no-frontmatter (agent skipped, no throw)", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		writeFileSync(
			join(agentDir, "agents", "broken.md"),
			["---", "name: [unclosed", "description: ::: bad", "---", "Body"].join("\n"),
		);
		expect(() => discoverAgents(makeTemp("pi-discovery-cwd3-"), "user")).not.toThrow();
	});
});

describe("mergeAgentsByPriority", () => {
	it("later groups override by name, first-seen order preserved", () => {
		const merged = mergeAgentsByPriority(
			getBuiltinAgents(),
			[{ name: "build", description: "user build", source: "user", filePath: "/x" }],
		);
		expect(merged.map((agent) => agent.name)).toEqual(["build", "explore", "plan"]);
		expect(merged[0]).toMatchObject({ source: "user", description: "user build" });
	});
});
