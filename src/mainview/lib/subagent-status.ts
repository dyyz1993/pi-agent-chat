/**
 * 子任务（subagent-v2 的子会话）在侧栏里的状态 / 排序 / 时长——纯函数。
 * 从老 SessionSidebar.tsx 搬出来（那个文件随第 1 期 PR-B 删除）；语义不变，老测试改 import 继续盖着。
 */
import type { SessionStatus } from "../../shared/modules/project";
import type { SubagentSessionInfo } from "../types";

export type SubagentSidebarStatus = "running" | "permission" | "retrying" | "idle" | "error";

export function getSubagentSidebarStatus(
  sub: SubagentSessionInfo,
  runtimeStatus?: SessionStatus,
  sessionRuntimeStatus?: SessionStatus,
): SubagentSidebarStatus {
  if (sessionRuntimeStatus === "permission") return "permission";
  if (sessionRuntimeStatus === "retrying") return "retrying";
  if (
    sessionRuntimeStatus === "idle" &&
    (runtimeStatus === "streaming" || runtimeStatus === "compacting")
  ) {
    return "idle";
  }
  if (runtimeStatus === "permission") return "permission";
  if (runtimeStatus === "retrying") return "retrying";
  if (runtimeStatus === "streaming" || runtimeStatus === "compacting") return "running";
  if (sessionRuntimeStatus === "streaming" || sessionRuntimeStatus === "compacting") {
    return "running";
  }
  if (sub.error || (sub.exitCode !== undefined && sub.exitCode !== 0)) return "error";
  if (
    sessionRuntimeStatus === "idle" ||
    runtimeStatus === "idle" ||
    sub.completedAt ||
    sub.exitCode === 0
  ) {
    return "idle";
  }
  return "running";
}

export function getSubagentSidebarSortPriority(status: SubagentSidebarStatus): number {
  switch (status) {
    case "permission":
      return 0;
    case "retrying":
      return 1;
    case "running":
      return 2;
    case "error":
      return 3;
    case "idle":
      return 4;
  }
}

export function sortSubagentsForSidebar(
  subsessions: SubagentSessionInfo[] | undefined,
  subagentStatusMap: Record<string, SessionStatus | undefined> = {},
  sessionStatusMap: Record<string, SessionStatus | undefined> = {},
): SubagentSessionInfo[] {
  return [...(subsessions ?? [])].sort((a, b) => {
    const aStatus = getSubagentSidebarStatus(
      a,
      subagentStatusMap[a.sessionId],
      sessionStatusMap[a.sessionId],
    );
    const bStatus = getSubagentSidebarStatus(
      b,
      subagentStatusMap[b.sessionId],
      sessionStatusMap[b.sessionId],
    );
    const priorityDiff =
      getSubagentSidebarSortPriority(aStatus) - getSubagentSidebarSortPriority(bStatus);
    if (priorityDiff !== 0) return priorityDiff;
    return b.startedAt - a.startedAt;
  });
}

export function isSubagentSidebarItemActive(options: {
  activeSessionId: string | null | undefined;
  activeSubsessionId: string | null | undefined;
  subSessionId: string;
}): boolean {
  return (
    options.activeSubsessionId === options.subSessionId ||
    options.activeSessionId === options.subSessionId
  );
}

export function formatDuration(startMs: number, endMs: number): string {
  const diffMs = endMs - startMs;
  if (diffMs < 0) return "0s";
  if (diffMs < 1000) return `${Math.round(diffMs)}ms`;
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remainSec = sec % 60;
  return remainSec > 0 ? `${min}m${remainSec}s` : `${min}m`;
}
