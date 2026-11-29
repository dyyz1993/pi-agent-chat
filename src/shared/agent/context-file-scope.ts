import { dirname, resolve } from "node:path";

/**
 * 上下文文件（AGENTS.md / CLAUDE.md）的归属，给界面「资源」面板分栏用。
 *
 * 上游 `loadProjectContextFiles()` 的生效顺序是：全局（agent 目录）→ cwd 向上每一级目录
 * （根方向在前）。这里只按"文件所在目录"归类，不重复上游的发现逻辑：
 *   - global：在 agent 目录下（对所有项目生效）；
 *   - project：在当前项目根下；
 *   - ancestor：在项目根的上级目录（这一份会对它下面的所有项目生效，容易被忽略，单独标出来）。
 */
export type ContextFileScope = "global" | "project" | "ancestor";

export function classifyContextFilePath(
  filePath: string,
  options: { agentDir: string; projectPath: string },
): ContextFileScope {
  const dir = resolve(dirname(filePath));
  if (dir === resolve(options.agentDir)) return "global";
  if (dir === resolve(options.projectPath)) return "project";
  return "ancestor";
}
