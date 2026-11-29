/**
 * 「资源」面板的纯数据层：把各条 RPC 的返回整理成可渲染的分区。
 * 不碰 React / 网络，单测直接喂 RPC 形状的数据。
 */

export type SectionId =
  | "contextFiles"
  | "agents"
  | "skills"
  | "prompts"
  | "extensions"
  | "mcp"
  | "settings";

/** 一项资源的归属；只用于显示标签 */
export type ResourceScope = "global" | "project" | "ancestor" | "builtin" | "user" | "unknown";

export interface ResourceItem {
  /** 分区内唯一 */
  id: string;
  name: string;
  description?: string;
  /** 归属徽标；不说明显归属的分区（扩展 / 提示词）不设 */
  scope?: ResourceScope;
  /** 这项对应的文件；内置项 / 斜杠命令没有 */
  path?: string;
  /** 能不能用 agent.readResourceFile 看内容（范围由运行时把关） */
  readable: boolean;
  /** 条目数（扩展：工具 / 命令 / channel；MCP：工具）；文案在界面里拼 */
  counts?: { tools: number; commands: number; channels: number; disabled?: boolean };
}

/** 按路径判断归属时用的两个根（运行时经 agent.getContextFiles 告诉界面的） */
export interface ResourceRoots {
  agentDir?: string;
  projectPath?: string;
}

function isUnder(filePath: string | undefined, root: string | undefined): boolean {
  if (!filePath || !root) return false;
  const normalizedRoot = root.endsWith("/") ? root : `${root}/`;
  return filePath.startsWith(normalizedRoot);
}

/** 技能 / 扩展这类"只知道路径"的资源：agent 目录下 = 全局，项目目录下 = 项目，其余 = 外部（如 ~/.agents/skills） */
export function scopeByPath(
  filePath: string | undefined,
  roots: ResourceRoots | undefined,
): ResourceScope {
  if (isUnder(filePath, roots?.agentDir)) return "global";
  if (isUnder(filePath, roots?.projectPath)) return "project";
  return "unknown";
}

export interface ResourceSection {
  id: SectionId;
  items: ResourceItem[];
}

export interface ContextFileLike {
  path: string;
  content: string;
  scope: "global" | "project" | "ancestor";
}

export interface AgentSummaryLike {
  name: string;
  description?: string;
  source: string;
  filePath: string;
}

export interface SkillLike {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
}

export interface CommandLike {
  name: string;
  description: string;
  source: string;
}

export interface ExtensionLike {
  path: string;
  resolvedPath: string;
  toolNames: string[];
  commandNames: string[];
  channelNames: string[];
}

export interface McpServerLike {
  name: string;
  status: string;
  scope: "global" | "project";
  tools: Array<{ fullName?: string; originalName?: string }>;
  disabled?: boolean;
  error?: string;
}

export interface ResourceInventoryInput {
  files: ContextFileLike[];
  agents: AgentSummaryLike[];
  skills: SkillLike[];
  commands: CommandLike[];
  extensions: ExtensionLike[];
  mcpServers: McpServerLike[];
  /** 运行时的 agent 目录与当前项目根（来自 agent.getContextFiles）；没有就不列设置文件 */
  agentDir?: string;
  projectPath?: string;
}

const AGENT_SOURCE_SCOPE: Record<string, ResourceScope> = {
  builtin: "builtin",
  user: "global",
  project: "project",
  parent: "project",
};

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function lastSegment(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function scopeOfAgentSource(source: string): ResourceScope {
  return AGENT_SOURCE_SCOPE[source] ?? "unknown";
}

export function buildContextFileSection(files: ContextFileLike[]): ResourceSection {
  return {
    id: "contextFiles",
    items: files.map((file) => ({
      id: file.path,
      name: lastSegment(file.path),
      scope: file.scope,
      path: file.path,
      readable: true,
    })),
  };
}

export function buildAgentSection(agents: AgentSummaryLike[]): ResourceSection {
  return {
    id: "agents",
    items: agents.map((agent) => ({
      id: agent.name,
      name: agent.name,
      description: agent.description,
      scope: scopeOfAgentSource(agent.source),
      path: agent.filePath || undefined,
      // 内置 Agent 没有文件；它的提示词在 Agent 面板里看
      readable: agent.filePath.length > 0,
    })),
  };
}

export function buildSkillSection(
  skills: SkillLike[],
  roots?: ResourceRoots,
): ResourceSection {
  return {
    id: "skills",
    items: skills.map((skill) => ({
      id: skill.filePath,
      name: skill.name,
      description: skill.description,
      scope: scopeByPath(skill.filePath, roots),
      path: skill.filePath,
      readable: true,
    })),
  };
}

/** 斜杠命令里只列"提示词模板"来源的；扩展和技能带的命令已经在各自分区里 */
export function buildPromptSection(commands: CommandLike[]): ResourceSection {
  return {
    id: "prompts",
    items: commands
      .filter((command) => command.source === "prompt")
      .map((command) => ({
        id: `prompt:${command.name}`,
        name: command.name.startsWith("/") ? command.name : `/${command.name}`,
        description: command.description,
        readable: false,
      })),
  };
}

export function buildExtensionSection(extensions: ExtensionLike[]): ResourceSection {
  return {
    id: "extensions",
    items: extensions.map((extension) => {
      const dir = extension.path.replace(/[\\/][^\\/]*$/, "");
      return {
        id: extension.path,
        name: lastSegment(dir) || lastSegment(extension.path),
        description: extension.path,
        path: extension.resolvedPath || extension.path,
        // 扩展入口不在 read_resource_file 的放行范围里（它只放行上下文文件 / Agent / 技能 / 设置）
        readable: false,
        counts: {
          tools: extension.toolNames.length,
          commands: extension.commandNames.length,
          channels: extension.channelNames.length,
        },
      };
    }),
  };
}

export function buildMcpSection(servers: McpServerLike[]): ResourceSection {
  return {
    id: "mcp",
    items: servers.map((server) => ({
      id: `mcp:${server.scope}:${server.name}`,
      name: server.name,
      description: server.error,
      scope: server.scope,
      readable: false,
      counts: { tools: server.tools.length, commands: 0, channels: 0, disabled: server.disabled },
    })),
  };
}

export function buildSettingsSection(agentDir?: string, projectPath?: string): ResourceSection {
  const items: ResourceItem[] = [];
  if (agentDir) {
    items.push({
      id: "settings:global",
      name: "settings.json",
      scope: "global",
      path: joinPath(agentDir, "settings.json"),
      readable: true,
    });
  }
  if (projectPath) {
    items.push({
      id: "settings:project",
      name: ".pi/settings.json",
      scope: "project",
      path: joinPath(projectPath, ".pi/settings.json"),
      readable: true,
    });
  }
  return { id: "settings", items };
}

export function buildResourceInventory(input: ResourceInventoryInput): ResourceSection[] {
  const roots: ResourceRoots = { agentDir: input.agentDir, projectPath: input.projectPath };
  return [
    buildContextFileSection(input.files),
    buildAgentSection(input.agents),
    buildSkillSection(input.skills, roots),
    buildPromptSection(input.commands),
    buildExtensionSection(input.extensions),
    buildMcpSection(input.mcpServers),
    buildSettingsSection(input.agentDir, input.projectPath),
  ];
}
