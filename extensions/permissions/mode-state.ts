/**
 * 会话级权限档位状态（fork _permissionMode 的等价物）。
 *
 * fork 事实（tag fork-final-0.78.14，作为本实现的依据）：
 *  - `AgentSession._permissionMode: PermissionMode = "normal"`——**纯内存态**，
 *    默认 "normal"；`set_permission_mode` RPC 只做 normalize + 赋值 + 追加一条
 *    `approval_mode_changed` system_event 审计条目，**不落盘、会话恢复时不从
 *    JSONL 读回**（重启回到 normal）；只有 Agent frontmatter 的
 *    `permissionProfile`/`permissionMode` 会播种（applyAgentConfig）。
 *  - 本实现：进程内存（globalThis 共享槽，跨 jiti 副本与扩展工厂重执行——
 *    fork 的 AgentSession 在 agent.reload 后仍持有 _permissionMode，语义对齐）；
 *    默认 "normal"；不做 JSONL 持久化。
 *
 * 与 fork 的差异（README「权限运行时」差异表）：fork 每次切档位会往会话 JSONL
 * 追加 `approval_mode_changed` system_event（审计用途，UI 不渲染）；上游的
 * appendEntry 语义不同（custom 条目会作为 custom_entry 事件冒到 app 前端），
 * 为避免 UI 噪音这里**不写审计条目**——档位状态以 `__app` 查询为准。
 */

import {
  formatPermissionModeList,
  isPermissionProfileInput,
  normalizePermissionProfile,
} from "../_compat/permissions";

const SHARED_MODE_KEY = "__pi_agent_chat_permissions_mode__";

const globalModeContainer = globalThis as typeof globalThis & {
  [SHARED_MODE_KEY]?: string | null;
};

/** 当前档位（缺省 "normal"，与 fork _permissionMode 的默认值一致）。 */
export function getPermissionMode(): string {
  const raw = globalModeContainer[SHARED_MODE_KEY];
  return normalizePermissionProfile(raw ?? undefined);
}

/**
 * 设置档位（fork setPermissionMode / rpc set_permission_mode 的语义）。非法值
 * 返回与 fork rpc-mode 相同形状的错误文案；合法时存归一化后的档位并返回它。
 */
export function setPermissionMode(
  mode: string,
): { ok: true; mode: string } | { ok: false; error: string } {
  if (!isPermissionProfileInput(mode)) {
    return {
      ok: false,
      error: `Invalid permission mode: "${mode}". Valid modes: ${formatPermissionModeList()}`,
    };
  }
  const normalized = normalizePermissionProfile(mode);
  globalModeContainer[SHARED_MODE_KEY] = normalized;
  return { ok: true, mode: normalized };
}

/** 测试用：重置档位（回到 normal）。 */
export function resetPermissionModeForTests(): void {
  globalModeContainer[SHARED_MODE_KEY] = null;
}
