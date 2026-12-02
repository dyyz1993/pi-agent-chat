/**
 * 聊天里的一个文件 → 右侧「文件」面板里打开（用户 2026-12-02：「可能有一些点击是会联动右侧面板，有一些点击就是直接展开」）。
 * 过程里的「已读取 / 已编辑 / 已写入 文件名」点一下就走这里；相对路径按会话的项目目录补成绝对路径。
 */
import { useExplorerStore } from "../stores/use-explorer-store";
import { useSessionStore } from "../stores/use-session-store";
import { useWorkspaceTabsStore } from "../stores/use-workspace-tabs-store";

/** 当前会话的项目目录（会话列表按项目分组，这里按 sessionId 找） */
export function activeProjectPath(): string | null {
  const state = useSessionStore.getState();
  const sessionId = state.activeSessionId;
  if (!sessionId) return null;
  for (const sessions of Object.values(state.sessionsByProject ?? {})) {
    const found = sessions.find((sess) => sess.sessionId === sessionId);
    if (found) return found.projectPath;
  }
  return null;
}

/** 工具参数里的 path 可能是相对的：按项目目录补全；绝对路径原样；Windows 盘符 / UNC 也算绝对 */
export function resolveToolPath(path: string, projectPath: string | null): string {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;
  const isAbsolute = trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  if (isAbsolute || !projectPath) return trimmed;
  const relative = trimmed.replace(/^(?:\.\/|\.\\)+/, "").replace(/^[\\/]+/, "");
  return `${projectPath.replace(/[\\/]+$/, "")}/${relative}`;
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 在右侧「文件」面板里打开这个文件：没有面板就先加上页签，再让资源管理器读它 */
export async function openFileInPanel(rawPath: string): Promise<void> {
  const sessionId = useSessionStore.getState().activeSessionId;
  if (!sessionId) return;
  const path = resolveToolPath(rawPath, activeProjectPath());
  useWorkspaceTabsStore.getState().openPanel(sessionId, "files");
  // 面板挂上（React 提交）后 filesPanelActive 才为 true，openFile 才会把预览画在右边而不是盖住聊天区：
  // 等它变 true（最多 500ms），等不到也照常打开（这时会盖在聊天区上，总比打不开好）
  const deadline = Date.now() + 500;
  while (!useWorkspaceTabsStore.getState().filesPanelActive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  await useExplorerStore.getState().openFile({ name: basename(path), path, type: "file" });
}
