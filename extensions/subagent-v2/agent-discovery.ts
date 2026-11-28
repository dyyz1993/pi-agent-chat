/**
 * fork 核心 agent 发现的最小移植（上游原装 pi 1.6.1 没有对应导出）。
 *
 * 来源（fork，@dyyz1993/pi-coding-agent，标签 fork-final-0.78.14）：
 *   - src/core/agent-types.ts：AgentScope / discoverAgents / loadAgentsFromDir /
 *     findNearestProjectAgentsDir / mergeAgentsByPriority / getBuiltinAgents
 *   - src/config.ts：getAgentDir（经 _compat 的 fork 兼容实现，
 *     PI_CODING_AGENT_DIR ?? ~/.pi/agent，与 fork 逐字节兼容）
 *   - extensions/runtime-policy.ts：getExtensionRuntimeResourcePolicy 的
 *     env fallback（上游没有 getRuntimeResourcePolicy 导出，"exported" 分支
 *     恒缺省，只剩 env fallback）
 *
 * 与 fork 的裁剪差异（只保留 subagent-v2 消费的字段）：
 *   AgentConfig 精简为 { name, description, source, filePath }（扩展只用
 *   name / source；description 是 fork loader "缺 description 跳过该 agent"
 *   语义所必需，filePath/顺序用于与 fork 相同的合并结果）。frontmatter 的
 *   其余字段解析、coercion、console.warn 提示都不搬运——不影响本扩展行为
 *   （详见本目录 MIGRATION.md）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import { getAgentDir } from "../_compat/index.ts";

export type AgentScope = "user" | "project" | "both";

export type AgentSource = "builtin" | "plugin" | "user" | "project" | "flag" | "policy";

export interface DiscoveredAgent {
  name: string;
  description: string;
  source: AgentSource;
  filePath: string;
}

export interface AgentDiscoveryResult {
  agents: DiscoveredAgent[];
  projectAgentsDir: string | null;
}

// ── runtime policy（fork extensions/runtime-policy.ts 的 env fallback）────

export interface ExtensionRuntimeResourcePolicy {
  canLoadUserSkills: boolean;
  canLoadProjectSkills: boolean;
  canLoadUserAgents: boolean;
  canLoadProjectAgents: boolean;
  canLoadUserMemory: boolean;
  canLoadProjectMemory: boolean;
  canLoadPlugins: boolean;
  canLoadHooks: boolean;
  promptMayMentionLocalPaths: boolean;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function getFallbackRuntimeKind(): "local" | "ssh-command" | "remote-agent-child" | "remote-server" {
  const kind = process.env.PI_RUNTIME_KIND?.trim();
  if (kind === "ssh-command" || kind === "remote-agent-child" || kind === "remote-server" || kind === "local") {
    return kind;
  }
  return isTruthyEnv(process.env.PI_REMOTE_SSH_TOOL_PROXY) ? "ssh-command" : "local";
}

function fallbackRuntimeResourcePolicy(): ExtensionRuntimeResourcePolicy {
  if (getFallbackRuntimeKind() === "ssh-command") {
    return {
      canLoadUserSkills: false,
      canLoadProjectSkills: false,
      canLoadUserAgents: false,
      canLoadProjectAgents: false,
      canLoadUserMemory: false,
      canLoadProjectMemory: false,
      canLoadPlugins: false,
      canLoadHooks: false,
      promptMayMentionLocalPaths: false,
    };
  }
  const promptMayMentionLocalPaths = getFallbackRuntimeKind() === "local";
  return {
    canLoadUserSkills: true,
    canLoadProjectSkills: true,
    canLoadUserAgents: true,
    canLoadProjectAgents: true,
    canLoadUserMemory: true,
    canLoadProjectMemory: true,
    canLoadPlugins: true,
    canLoadHooks: true,
    promptMayMentionLocalPaths,
  };
}

export function getExtensionRuntimeResourcePolicy(): ExtensionRuntimeResourcePolicy {
  // fork 会先探测核心包的 getRuntimeResourcePolicy 导出；上游 1.6.1 没有，
  // 恒走 env fallback（与 fork 在无导出环境下的行为一致）。
  return fallbackRuntimeResourcePolicy();
}

// ── frontmatter（fork src/utils/frontmatter.ts 的最小版本）────────────────

function extractFrontmatter(content: string): { yamlString: string | null; body: string } {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) {
    return { yamlString: null, body: normalized };
  }
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) {
    return { yamlString: null, body: normalized };
  }
  return {
    yamlString: normalized.slice(4, endIndex),
    body: normalized.slice(endIndex + 4).trim(),
  };
}

function parseAgentFrontmatter(content: string): Record<string, unknown> {
  const { yamlString } = extractFrontmatter(content);
  if (!yamlString) return {};
  try {
    const parsed = parseYaml(yamlString);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// ── fork agent-types.ts 的发现逻辑（最小裁剪）─────────────────────────────

/** fork loadAgentsFromDir：只保留 .md（文件或软链），frontmatter 缺 name 或 description 跳过。 */
export function loadAgentsFromDir(dir: string, source: AgentSource): DiscoveredAgent[] {
  if (!fs.existsSync(dir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const agents: DiscoveredAgent[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const filePath = path.join(dir, entry.name);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

    const frontmatter = parseAgentFrontmatter(content);
    const name = frontmatter.name;
    const description = frontmatter.description;
    if (!name || !description) continue;

    agents.push({
      name: typeof name === "string" ? name : String(name),
      description: typeof description === "string" ? description : String(description),
      source,
      filePath,
    });
  }

  return agents;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function findNearestProjectAgentsDir(cwd: string): string | null {
  let currentDir = cwd;
  while (true) {
    const candidate = path.join(currentDir, ".pi", "agents");
    if (isDirectory(candidate)) return candidate;

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

/** fork mergeAgentsByPriority：后组按 name 覆盖前组，首次出现顺序保持。 */
export function mergeAgentsByPriority(...groups: DiscoveredAgent[][]): DiscoveredAgent[] {
  const agentMap = new Map<string, DiscoveredAgent>();
  for (const group of groups) {
    for (const agent of group) {
      agentMap.set(agent.name, agent);
    }
  }
  return Array.from(agentMap.values());
}

/** fork getBuiltinAgents 的名字/描述/顺序（build → explore → plan）；avatar/工具/systemPrompt 等本扩展不消费，不搬运。 */
export function getBuiltinAgents(): DiscoveredAgent[] {
  return [
    {
      name: "build",
      description: "Full-stack development with read, write, edit and execution capabilities",
      source: "builtin",
      filePath: "",
    },
    {
      name: "explore",
      description: "Read-only exploration, search and read code",
      source: "builtin",
      filePath: "",
    },
    {
      name: "plan",
      description: "Planning mode, output analysis and specs only",
      source: "builtin",
      filePath: "",
    },
  ];
}

/** fork discoverAgents（无 overrideAgents / flag agents 分支——subagent-v2 不传）。 */
export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
  const runtimePolicy = getExtensionRuntimeResourcePolicy();
  if (!runtimePolicy.canLoadUserAgents && !runtimePolicy.canLoadProjectAgents) {
    return {
      agents: getBuiltinAgents(),
      projectAgentsDir: null,
    };
  }

  const userDir = path.join(getAgentDir(), "agents");
  const projectAgentsDir = findNearestProjectAgentsDir(cwd);

  const userAgents = scope === "project" || !runtimePolicy.canLoadUserAgents ? [] : loadAgentsFromDir(userDir, "user");
  const projectAgents =
    scope === "user" || !projectAgentsDir || !runtimePolicy.canLoadProjectAgents
      ? []
      : loadAgentsFromDir(projectAgentsDir, "project");

  return {
    agents: mergeAgentsByPriority(getBuiltinAgents(), userAgents, projectAgents),
    projectAgentsDir,
  };
}
