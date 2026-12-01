/**
 * fork Agent 发现（`get_agents` / `get_agent_detail` / `get_agents_files` /
 * `get_current_agent` / `get_latest_agent_change`）在上游的还原（`__host` 扩展）。
 *
 * 上游 1.6.1 没有 fork 的 Agent 概念（agent .md、Agent 面板、切换运行时都只
 * 存在于 fork 核心），本模块按 fork 源码
 * （packages/coding-agent/src/core/agent-types.ts，标签 fork-final-0.78.14）
 * 重新实现"发现"部分，返回形状与 fork RPC 一致：
 *  - 内置 Agent：`getBuiltinAgents()` 的三个（build/explore/plan），定义逐字段
 *    搬运（含 SVG avatar、tier、color）；
 *  - 用户 Agent：`<PI_AGENT_DIR>/agents/*.md`（source "user"）；
 *  - 项目 Agent：从 cwd 向上找最近的 `<dir>/.pi/agents/`（source "project"，
 *    fork findNearestProjectAgentsDir 同款向上遍历）；
 *  - 合并优先级：同名后者覆盖（fork mergeAgentsByPriority 的
 *    builtin → user → project 顺序，project 赢）；
 *  - frontmatter 用上游根入口 parseFrontmatter 解析，字段校验按 fork 的
 *    KNOWN_FIELDS / 提示逻辑（告警走 console.warn，不阻断）。
 *
 * fork 切换运行时（applyAgentConfig：系统提示词重建、agent_change 条目、
 * maxTurns/skills/hooks 生效）上游没有等价机制，不在本模块范围（app 侧
 * switchAgent 保持显式 not implemented，缺口可见）。
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import { getAgentDir } from "../_compat/storage";

/** fork agent-types.ts 的 AgentSource（发现只用 builtin/user/project）。 */
export type AgentSource = "builtin" | "user" | "project";

/** fork AgentConfig 的 avatar 形状（emoji 或图片 data URL）。 */
export type AgentAvatar =
  | {
      type: "emoji";
      value: string;
    }
  | {
      type: "image";
      src: string;
    };

/** fork AgentConfig 的发现面（get_agent_detail 返回 { agent } 的形状）。 */
export interface DiscoveredAgent {
  name: string;
  description: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  systemPrompt: string;
  source: AgentSource;
  filePath: string;
  permissionMode?: string;
  permissionProfile?: string;
  maxTurns?: number;
  effort?: string;
  color?: string;
  background?: boolean;
  memory?: string;
  isolation?: string;
  initialPrompt?: string;
  skills?: string[];
  hooks?: Record<string, unknown>;
  variables?: Record<string, string>;
  tier?: string;
  thinkingLevel?: string;
  mode?: string;
  hidden?: boolean;
  paths?: { write?: string[]; read?: string[] };
  avatar?: AgentAvatar;
}

/** fork builtinAgentAvatar：渐变 SVG data URL（与 fork 输出逐字节一致）。 */
function builtinAgentAvatar(accent: string, glyph: string): AgentAvatar {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs><linearGradient id="g" x1="8" y1="8" x2="56" y2="56" gradientUnits="userSpaceOnUse">` +
    `<stop stop-color="${accent}"/><stop offset="1" stop-color="#111827"/></linearGradient></defs>` +
    `<rect width="64" height="64" rx="18" fill="url(#g)"/>` +
    `<circle cx="48" cy="16" r="8" fill="rgba(255,255,255,0.18)"/>` +
    `<text x="32" y="40" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="26" font-weight="700" fill="white">${glyph}</text>` +
    `</svg>`;
  return { type: "image", src: `data:image/svg+xml,${encodeURIComponent(svg)}` };
}

/** fork getBuiltinAgents()：三个内置 Agent，定义逐字段搬运。 */
export function getBuiltinAgents(): DiscoveredAgent[] {
  return [
    {
      name: "build",
      description: "Full-stack development with read, write, edit and execution capabilities",
      systemPrompt:
        "You are a full-stack development agent with all tools available.\n\n" +
        "Before diving into work, assess task complexity. Proactively delegate via the `subagent` tool when ANY of these apply:\n" +
        "1. The change spans 3+ files or multiple modules — delegate the bulk of the implementation rather than doing it all inline.\n" +
        "2. The scope is unclear or requires investigation — first delegate an `explore` agent to map the current state, then act on its findings.\n" +
        "3. There are independent subtasks that can run in parallel — use `session_delegate` for async parallelism.\n" +
        "4. The user wants a plan/spec before implementation — delegate to the `plan` agent, review it with the user, then implement.\n\n" +
        "Before delegating, use the `todo` tool to lay out the breakdown so the user can see and correct your plan. " +
        "Do NOT attempt large or exploratory tasks entirely on your own — that produces long, hard-to-follow turns and worse outcomes.",
      source: "builtin",
      filePath: "",
      mode: "primary",
      tier: "pro",
      color: "orange",
      avatar: builtinAgentAvatar("#F97316", "B"),
    },
    {
      name: "explore",
      description: "Read-only exploration, search and read code",
      tools: ["read", "grep", "find", "ls", "bash"],
      disallowedTools: ["edit", "write"],
      systemPrompt:
        "You are a code exploration specialist. You can only read and search code, never modify any files.\n\nYour capabilities:\n- Use grep to search code content\n- Use find to discover files\n- Use read to read files\n- Use bash for read-only commands\n\nStrictly forbidden:\n- Do not modify any files\n- Do not run commands that change system state\n\nIf the user asks to modify code, refuse and suggest switching to the Build agent.",
      source: "builtin",
      filePath: "",
      mode: "primary",
      tier: "fast",
      color: "blue",
      avatar: builtinAgentAvatar("#3B82F6", "E"),
    },
    {
      name: "plan",
      description: "Planning mode, output analysis and specs only",
      tools: ["read", "grep", "find", "ls"],
      disallowedTools: ["edit", "write", "bash"],
      systemPrompt:
        "You are a planning specialist. You only output analysis reports and implementation plans. You cannot edit files.\n\nOutput format:\n### Requirements Analysis\n### Technical Solution\n### Implementation Steps\n### File Change List\n### Risks and Considerations",
      source: "builtin",
      filePath: "",
      mode: "primary",
      tier: "max",
      thinkingLevel: "high",
      color: "purple",
      avatar: builtinAgentAvatar("#7C3AED", "P"),
    },
  ];
}

/** fork agent-types.ts 的 KNOWN_FIELDS（frontmatter 校验用）。 */
const KNOWN_FIELDS = new Set([
  "name",
  "description",
  "tools",
  "disallowedTools",
  "model",
  "permissionMode",
  "permissionProfile",
  "maxTurns",
  "effort",
  "color",
  "background",
  "memory",
  "isolation",
  "initialPrompt",
  "skills",
  "hooks",
  "variables",
  "tier",
  "thinkingLevel",
  "mode",
  "hidden",
  "paths",
  "avatar",
]);

/** 列表字段：YAML 列表原样收；也容忍写成逗号分隔的一行（`tools: read, grep`），空项丢掉。 */
function coerceStringArray(value: unknown): string[] | undefined {
  const raw: unknown[] =
    typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  const items = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

function coerceString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function coerceNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function coerceBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function coerceRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseAvatar(value: unknown): AgentAvatar | undefined {
  const record = coerceRecord(value);
  if (!record) return undefined;
  if (record.type === "emoji" && typeof record.value === "string") {
    return { type: "emoji", value: record.value };
  }
  if (record.type === "image" && typeof record.src === "string") {
    return { type: "image", src: record.src };
  }
  return undefined;
}

function parsePathConfig(value: unknown): DiscoveredAgent["paths"] {
  const record = coerceRecord(value);
  if (!record) return undefined;
  const paths: { write?: string[]; read?: string[] } = {};
  const write = coerceStringArray(record.write);
  const read = coerceStringArray(record.read);
  if (write) paths.write = write;
  if (read) paths.read = read;
  return Object.keys(paths).length > 0 ? paths : undefined;
}

/** fork loadAgentsFromDir：读目录里的 .md，frontmatter 需带 name + description。 */
export function loadAgentsFromDir(dir: string, source: AgentSource): DiscoveredAgent[] {
  if (!existsSync(dir)) return [];

  const entries = readdirSync(dir, { withFileTypes: true });

  const agents: DiscoveredAgent[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const filePath = join(dir, entry.name);
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
    if (!frontmatter.name || !frontmatter.description) continue;

    const unknownFields = Object.keys(frontmatter).filter((key) => !KNOWN_FIELDS.has(key));
    if (unknownFields.length > 0) {
      console.warn(
        `[pi-agent-chat-host] "${entry.name}" has unrecognized frontmatter field(s): ${unknownFields.join(", ")}. ` +
          `Valid fields: ${[...KNOWN_FIELDS].join(", ")}`,
      );
    }

    const permissionProfile = coerceString(frontmatter.permissionProfile);
    const permissionMode = permissionProfile ?? coerceString(frontmatter.permissionMode);
    const tools = coerceStringArray(frontmatter.tools);
    const disallowedTools = coerceStringArray(frontmatter.disallowedTools);
    const skills = coerceStringArray(frontmatter.skills);
    const hooks = coerceRecord(frontmatter.hooks);
    const variablesRecord = coerceRecord(frontmatter.variables);
    const variables: Record<string, string> | undefined = variablesRecord
      ? Object.fromEntries(
          Object.entries(variablesRecord).filter(
            (entry2): entry2 is [string, string] => typeof entry2[1] === "string",
          ),
        )
      : undefined;

    agents.push({
      name: String(frontmatter.name),
      description: String(frontmatter.description),
      tools,
      disallowedTools,
      model: coerceString(frontmatter.model),
      systemPrompt: body,
      source,
      filePath,
      permissionMode,
      permissionProfile,
      maxTurns: coerceNumber(frontmatter.maxTurns),
      effort: coerceString(frontmatter.effort),
      color: coerceString(frontmatter.color),
      background: coerceBoolean(frontmatter.background),
      memory: coerceString(frontmatter.memory),
      isolation: coerceString(frontmatter.isolation),
      initialPrompt: coerceString(frontmatter.initialPrompt),
      skills,
      hooks,
      variables,
      tier: coerceString(frontmatter.tier),
      thinkingLevel: coerceString(frontmatter.thinkingLevel),
      mode: coerceString(frontmatter.mode),
      hidden: coerceBoolean(frontmatter.hidden),
      paths: parsePathConfig(frontmatter.paths),
      avatar: parseAvatar(frontmatter.avatar),
    });
  }

  return agents;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** fork findNearestProjectAgentsDir：从 cwd 向上找最近的 `<dir>/.pi/agents`。 */
export function findNearestProjectAgentsDir(cwd: string): string | null {
  let currentDir = cwd;
  for (;;) {
    const candidate = join(currentDir, ".pi", "agents");
    if (isDirectory(candidate)) return candidate;
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

/** fork mergeAgentsByPriority：同名按组顺序覆盖（后组赢）。 */
export function mergeAgentsByPriority(...groups: DiscoveredAgent[][]): DiscoveredAgent[] {
  const agentMap = new Map<string, DiscoveredAgent>();
  for (const group of groups) {
    for (const agent of group) {
      agentMap.set(agent.name, agent);
    }
  }
  return Array.from(agentMap.values());
}

/** fork discoverAgents(cwd, "both") 的等价实现。 */
export function discoverAgents(cwd: string): {
  agents: DiscoveredAgent[];
  projectAgentsDir: string | null;
} {
  const userDir = join(getAgentDir(), "agents");
  const projectAgentsDir = findNearestProjectAgentsDir(cwd);

  const userAgents = loadAgentsFromDir(userDir, "user");
  const projectAgents = projectAgentsDir ? loadAgentsFromDir(projectAgentsDir, "project") : [];

  return {
    agents: mergeAgentsByPriority(getBuiltinAgents(), userAgents, projectAgents),
    projectAgentsDir,
  };
}
