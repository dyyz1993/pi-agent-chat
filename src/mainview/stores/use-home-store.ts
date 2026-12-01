/**
 * 会话优先首页（session-first，2026-12-01 第 1 期）的界面状态。
 *
 * 首页 = 一个输入框 + 参数胶囊，没有会话；用户按下发送才建会话（`lib/home-start.ts`）。
 * 新会话默认"继承"按下「+」时所在会话的空间和参数（用户定：选中某个会话时点新增，
 * 就以它为默认空间；没选中 → 默认空间）。
 *
 * 这里只有界面状态；会话 / 项目 tab 仍在 use-session-store，消息仍在 use-chat-store。
 */
import { create } from "zustand";
import type { ProjectRuntime, RemoteProjectRef } from "../../shared/modules/project";

export type HomeSpace =
  /** 沿用来源会话的项目目录；没有来源会话时等于 default */
  | { kind: "inherit" }
  /** 用户点了一下选的项目（SSH 机器上的项目带 runtime / remote：path 是本地影子目录） */
  | {
      kind: "project";
      path: string;
      name: string;
      runtime?: ProjectRuntime;
      remote?: RemoteProjectRef;
    }
  /** 默认空间 ~/pi-space/<日期>（没选项目的轻量会话） */
  | { kind: "default" };

/** 在哪台机器上跑：本机，或某个 SSH 机器（host = `user@host`，和 SshProfile.host 一样） */
export type HomeMachine = { kind: "local" } | { kind: "ssh"; host: string; name: string };

export type HomePermission = "normal" | "autopilot" | "readonly" | "yolo";
export type HomeTier = "fast" | "pro" | "max";

export interface HomeSessionParams {
  space: HomeSpace;
  machine: HomeMachine;
  /** 隔离环境：在项目的一个新 git worktree 里跑（默认空间 / SSH 机器上不可用） */
  isolated: boolean;
  /** null = 默认智能体（build） */
  agent: string | null;
  /** null = 沿用来源会话的权限档位（没有来源 = normal） */
  permission: HomePermission | null;
  /** null = 沿用来源会话的思考等级 */
  thinking: string | null;
  /** null = 沿用来源会话的档位 */
  tier: HomeTier | null;
  /** "provider/model"；null = 沿用来源会话的模型 */
  model: string | null;
}

export const DEFAULT_HOME_PARAMS: HomeSessionParams = {
  space: { kind: "inherit" },
  machine: { kind: "local" },
  isolated: false,
  agent: null,
  permission: null,
  thinking: null,
  tier: null,
  model: null,
};

interface HomeStore {
  /** 首页正在显示（覆盖聊天视图）；任何会话被激活时自动退出 */
  active: boolean;
  /** 按下「+」时所在的会话——新会话从它继承空间和参数 */
  contextSessionId: string | null;
  params: HomeSessionParams;
  /** 正在建会话 → 起智能体 → 发送（输入框这期间锁住） */
  starting: boolean;
  error: string | null;

  openHome: (options?: { contextSessionId?: string | null }) => void;
  setParams: (patch: Partial<HomeSessionParams>) => void;
  setStarting: (starting: boolean) => void;
  setError: (error: string | null) => void;
  closeHome: () => void;
}

export const useHomeStore = create<HomeStore>((set) => ({
  active: false,
  contextSessionId: null,
  params: DEFAULT_HOME_PARAMS,
  starting: false,
  error: null,

  openHome: (options) =>
    set({
      active: true,
      contextSessionId: options?.contextSessionId ?? null,
      params: DEFAULT_HOME_PARAMS,
      starting: false,
      error: null,
    }),
  setParams: (patch) => set((s) => ({ params: { ...s.params, ...patch }, error: null })),
  setStarting: (starting) => set({ starting }),
  setError: (error) => set({ error, starting: false }),
  closeHome: () => set({ active: false, starting: false, error: null }),
}));

/** 参数胶囊上的一个选项（空间 / 智能体 / 权限 / 思考 / 档位 / 模型共用）。 */
export interface HomeChipOption {
  value: string;
  label: string;
  description?: string;
}
