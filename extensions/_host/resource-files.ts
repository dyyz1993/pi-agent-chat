/**
 * `__host read_resource_file`：只读地返回一份"运行时确实当作资源加载过"的文件内容。
 * 给界面的「资源」面板看 AGENTS.md / Agent 定义 / 技能 / 设置文件用。
 *
 * 为什么不让前端直接走 `file.readFile`：网关的路径白名单不覆盖 `<PI_AGENT_DIR>` 下的
 * 资源目录（那一层还有 auth.json / models.json 这类机密）。这里按"运行时已加载的资源"
 * 来放行，范围是闭合的：
 *   - 上下文文件：`loadProjectContextFiles()` 报出来的那几份（全局 + cwd 向上每一级目录）；
 *   - Agent 定义：`discoverAgents(cwd)` 报出来的 filePath（builtin 的没有文件）；
 *   - 技能：`loadSkills()` 报出来的每个技能的 baseDir 之下；
 *   - 设置文件：全局 `<agentDir>/settings.json` 与项目 `<cwd>/.pi/settings.json`。
 *
 * 比较之前目录和文件都做 realpath（macOS 的 /tmp → /private/tmp、软链进来的技能目录）；
 * 文件必须真实存在、是普通文件、不超过 RESOURCE_FILE_MAX_BYTES。机密文件名在任何目录下一律拒绝。
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, sep } from "node:path";

export interface ResourceFileScope {
  cwd: string;
  agentDir: string;
  contextFilePaths: string[];
  agentFilePaths: string[];
  skillBaseDirs: string[];
}

export interface ResourceFile {
  path: string;
  content: string;
  size: number;
}

/** 资源文件（AGENTS.md / SKILL.md / Agent 定义 / settings.json）的合理上限 */
export const RESOURCE_FILE_MAX_BYTES = 1024 * 1024;

/** 任何目录下都不允许经这个通道读出来的文件名 */
const DENIED_BASENAMES = new Set([
  "auth.json",
  "oauth.json",
  "models.json",
  "models-store.json",
  ".env",
]);

export class ResourceFileNotAllowedError extends Error {
  constructor(path: string, reason: string) {
    super(`read_resource_file: not an allowed resource file (${reason}): ${path}`);
    this.name = "ResourceFileNotAllowedError";
  }
}

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isUnderDir(resolved: string, dir: string): boolean {
  const root = realPathOrNull(dir);
  return root !== null && (resolved === root || resolved.startsWith(root + sep));
}

/** 请求的路径是否落在运行时已加载的资源范围内；返回 realpath 后的路径，不在范围内返回 null */
export function resolveReadableResourcePath(
  requested: string,
  scope: ResourceFileScope,
): string | null {
  if (typeof requested !== "string" || requested.length === 0) return null;
  const resolved = realPathOrNull(requested);
  if (resolved === null) return null;
  if (DENIED_BASENAMES.has(basename(resolved).toLowerCase())) return null;

  let isFile = false;
  try {
    isFile = statSync(resolved).isFile();
  } catch {
    return null;
  }
  if (!isFile) return null;

  const exact = [...scope.contextFilePaths, ...scope.agentFilePaths];
  for (const candidate of exact) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    if (realPathOrNull(candidate) === resolved) return resolved;
  }
  if (
    realPathOrNull(`${scope.agentDir}${sep}settings.json`) === resolved ||
    realPathOrNull(`${scope.cwd}${sep}.pi${sep}settings.json`) === resolved
  ) {
    return resolved;
  }
  for (const baseDir of scope.skillBaseDirs) {
    if (typeof baseDir === "string" && baseDir.length > 0 && isUnderDir(resolved, baseDir))
      return resolved;
  }
  return null;
}

/** 读一份资源文件；不在范围内 / 不存在 / 过大都抛错（错误信息里带原因，不给内容） */
export function readResourceFile(requested: string, scope: ResourceFileScope): ResourceFile {
  const resolved = resolveReadableResourcePath(requested, scope);
  if (resolved === null) {
    throw new ResourceFileNotAllowedError(String(requested), "not a loaded resource file");
  }
  const stat = statSync(resolved);
  if (stat.size > RESOURCE_FILE_MAX_BYTES) {
    throw new ResourceFileNotAllowedError(resolved, `over ${RESOURCE_FILE_MAX_BYTES} bytes`);
  }
  const content = readFileSync(resolved, "utf-8");
  return { path: resolved, content, size: stat.size };
}
