export interface ClaudeHookConfig {
  hooks?: unknown;
  disableAllHooks?: boolean;
}

export interface MatcherGroup {
  matcher?: string;
  hooks: HookHandler[];
  /** Annotated by config-loader: scope where this group was loaded from */
  __source__?: string;
}

export interface HookHandler {
  type: "command" | "http" | "mcp_tool" | "prompt" | "agent";
  command?: string;
  prompt?: string;
  url?: string;
  server?: string;
  tool?: string;
  input?: Record<string, unknown>;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  model?: string;
  timeout?: number;
  if?: string;
  async?: boolean;
  asyncRewake?: boolean;
  shell?: "bash" | "powershell";
  statusMessage?: string;
  once?: boolean;
  "x-pi-variables"?: Record<string, string>;
}

export interface HookStdinData {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  tool_output?: string;
  agent_type?: string;
  agent_id?: string;
  [key: string]: unknown;
}

export interface HookOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  parsed?: HookParsedOutput;
}

export interface HookParsedOutput {
  decision?: string;
  message?: string;
  reason?: string;
  question?: string;
  allowText?: string;
  denyText?: string;
  confirmText?: string;
  cancelText?: string;
  ok?: boolean;
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  retry?: boolean;
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: "allow" | "deny" | "ask" | "defer";
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
    modifiedToolInput?: Record<string, unknown>;
    additionalContext?: string;
    [key: string]: unknown;
  };
}

export interface IfClause {
  tool: string;
  pattern: string;
}

/**
 * fork 权限运行时类型的结构替身（上游 1.6.1 没有 ctx.permissions / PermissionRequest /
 * PermissionDecision）。字段名与 fork `PermissionRequest` / `PermissionDecision`
 * 一致；上游无权限运行时时 `ctx.permissions` 恒为 undefined，exit 3 的 ask 分支
 * 走"无 UI 可用"降级路径，这些类型只服务保留的降级代码。
 */
export interface HookPermissionRememberOption {
  id: string;
  label: string;
  subject: string;
  pattern: string;
  scope: string;
  action: string;
  metadata?: Record<string, unknown>;
}

export interface HookPermissionRequest {
  requestId: string;
  sessionId: string;
  toolCallId?: string;
  provider: string;
  subject: string;
  title: string;
  message: string;
  actions: string[];
  rememberOptions: HookPermissionRememberOption[];
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface HookPermissionDecision {
  type: "allow" | "deny" | "pass" | "mutate";
  reason?: string;
  /** type === "mutate" 时的替换工具入参（fork 语义）。 */
  input?: Record<string, unknown>;
}
