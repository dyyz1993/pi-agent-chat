/**
 * 远程项目表（第 4 期 PR-J）：本地影子目录 / 远程目录路径 → 它在哪台 SSH 机器上。
 * 侧栏会话行和会话头的「机器」胶囊靠它显示机器名（原型 v7：SSH 会话标 `xyz-mac`，不是一律「本机」）。
 *
 * 来源两处：`project.listRecent`（服务端 remoteProjects 记录，刷新后也在）和打开远程项目时的 tab（`openProjectTab`）。
 * 按路径记、封顶 MAX_ENTRIES（防内存无限长）。
 */
import { create } from "zustand";
import { apiClient } from "../lib/api-client";
import { createLogger } from "../../shared/lib/logger";
import type { RemoteProjectRef } from "../../shared/modules/project";

const log = createLogger("home");
const MAX_ENTRIES = 200;

export interface RemoteProjectsState {
  byLocalPath: Record<string, RemoteProjectRef | undefined>;
  loading: boolean;
  /** 向 server 要最近的远程项目记录（没有远程项目就是空表，不报错） */
  load: () => Promise<void>;
  /** 打开远程项目时记一笔（tab 上的 remote 就是它） */
  remember: (localPath: string, remote: RemoteProjectRef) => void;
}

export const useRemoteProjectsStore = create<RemoteProjectsState>((set) => ({
  byLocalPath: {},
  loading: false,

  load: async () => {
    set({ loading: true });
    try {
      const res = await apiClient.call("project.listRecent", {});
      const byLocalPath: Record<string, RemoteProjectRef> = {};
      for (const project of Array.isArray(res?.projects) ? res.projects : []) {
        if (!project.remote) continue;
        // 影子目录（会话的 projectPath）和远端路径都记，查哪边都能查到
        if (project.path) byLocalPath[project.path] = project.remote;
        if (project.remote.localPath) byLocalPath[project.remote.localPath] = project.remote;
      }
      const keys = Object.keys(byLocalPath);
      if (keys.length > MAX_ENTRIES) {
        for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) delete byLocalPath[key];
      }
      set((s) => ({ byLocalPath: { ...s.byLocalPath, ...byLocalPath } }));
    } catch (err) {
      log.warn("load remote projects failed", { err: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loading: false });
    }
  },

  remember: (localPath, remote) =>
    set((s) => {
      const byLocalPath = { ...s.byLocalPath, [localPath]: remote };
      if (remote.localPath && remote.localPath !== localPath) byLocalPath[remote.localPath] = remote;
      const keys = Object.keys(byLocalPath);
      if (keys.length > MAX_ENTRIES) {
        for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) delete byLocalPath[key];
      }
      return { byLocalPath };
    }),
}));

/** 这个路径对应的 SSH 机器（不是远程项目 → null）。hook 形式，组件直接订阅。 */
export function useRemoteHostOf(projectPath: string | undefined | null): RemoteProjectRef | null {
  return useRemoteProjectsStore((s) => (projectPath ? (s.byLocalPath[projectPath] ?? null) : null));
}
