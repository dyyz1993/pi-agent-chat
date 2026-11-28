/**
 * 路径边界检查（搬运自 fork agent-session，参数化）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/agent-session.ts 的 _checkPathBoundary / normalizeAgentPath /
 *   resolvePathAgainstCwd / _isSensitiveReadPath / _SYSTEM_PATH_ALLOWLIST /
 *   _READ_ONLY_PATH_TOOLS / _WRITE_PATH_TOOLS / _SENSITIVE_READ_PATHS。
 *
 * fork 里 _checkPathBoundary 在 beforeToolCall 的权限评估**之后**跑（同一个
 * 钩子内）：文件类工具的路径在 cwd 之外、且档位不跳过边界审批时，对"写"和
 * "敏感读"发 ask（remember 走 PermissionStore → 项目 settings）。这里的移植
 * 把"构建请求"与"发询问"拆开：checkPathBoundary 返回 PermissionRequest 或
 * undefined，调用方（权限扩展）用 askPermission 落定。逻辑逐行对应；格式按
 * 本仓 prettier 重排。
 */

import { randomUUID } from "node:crypto";

import { getPathArg, asRecord } from "./helpers";
import { matchPathGlob } from "./path-patterns";
import type { PermissionProfile } from "./profiles";
import type { PermissionRequest } from "./types";

const SYSTEM_PATH_ALLOWLIST = ["/tmp/**", "/private/tmp/**", "/var/folders/**", "/dev/null"];
const READ_ONLY_PATH_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);
const WRITE_PATH_TOOLS = new Set(["edit", "write", "multiedit", "patch"]);
const SENSITIVE_READ_PATHS = [
  "/etc/passwd",
  "/etc/shadow",
  "/etc/sudoers",
  "/private/etc/passwd",
  "/private/etc/shadow",
  "/private/etc/sudoers",
  "**/.aws/**",
  "**/.config/opencode/**",
  "**/.docker/**",
  "**/.gnupg/**",
  "**/.kube/**",
  "**/.netrc",
  "**/.npmrc",
  "**/.ssh/**",
  "**/*credentials*",
  "**/id_ed25519",
  "**/id_rsa",
  "**/*.key",
  "**/*.pem",
];

function normalizeAgentPath(filePath: string): string {
  let normalized = filePath.startsWith("file://") ? filePath.slice("file://".length) : filePath;
  normalized = normalized.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "") {
        resolved.pop();
      }
    } else if (part !== "." && part !== "") {
      resolved.push(part);
    } else if (part === "" && resolved.length === 0) {
      resolved.push("");
    }
  }
  if (normalized.startsWith("/")) {
    return `/${resolved.filter((part) => part !== "").join("/")}`;
  }
  return resolved.join("/") || ".";
}

/** Resolve a path (relative or absolute) against cwd, returning an absolute path. */
function resolvePathAgainstCwd(filePath: string, cwd: string): string {
  if (filePath.startsWith("/")) return filePath;
  // Relative path — join with cwd
  const parts = [
    ...cwd.split("/").filter((p) => p !== ""),
    ...filePath.split("/").filter((p) => p !== "." && p !== ""),
  ];
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      if (resolved.length > 0) resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return `/${resolved.join("/")}`;
}

function isSensitiveReadPath(normalizedPath: string): boolean {
  return SENSITIVE_READ_PATHS.some((pattern) => matchPathGlob(normalizedPath, pattern));
}

export interface PathBoundaryCheckInput {
  toolName: string;
  /** 原始工具入参（fork 的 args）。 */
  args: unknown;
  cwd: string;
  sessionId: string;
  toolCallId?: string;
  /** 当前档位（决定 skipPathBoundaryApproval）。 */
  profile: PermissionProfile;
}

/**
 * fork beforeToolCall 的边界检查段（权限评估之后）。返回 undefined 表示放行
 * （不询问）；返回 PermissionRequest 时由调用方走 askPermission 落定——落定为
 * allow/pass 则放行，deny 则 block，mutate 则替换输入后放行。
 */
export function checkPathBoundary(input: PathBoundaryCheckInput): PermissionRequest | undefined {
  const FILE_TOOLS = new Set([...READ_ONLY_PATH_TOOLS, ...WRITE_PATH_TOOLS]);
  if (!FILE_TOOLS.has(input.toolName)) return undefined;

  const rawPath = getPathArg(input.args);
  if (!rawPath) return undefined;

  // Resolve relative paths against cwd before checking
  const normalizedPath = resolvePathAgainstCwd(normalizeAgentPath(rawPath), input.cwd);

  // Is path inside cwd?
  if (normalizedPath === input.cwd || normalizedPath.startsWith(`${input.cwd}/`)) {
    return undefined;
  }

  // System paths: always allow (tmp, var/folders, etc.)
  for (const pattern of SYSTEM_PATH_ALLOWLIST) {
    if (matchPathGlob(normalizedPath, pattern)) return undefined;
  }

  if (input.profile.skipPathBoundaryApproval) return undefined;

  const scope = WRITE_PATH_TOOLS.has(input.toolName) ? "write" : "read";
  if (scope === "read" && !isSensitiveReadPath(normalizedPath)) {
    return undefined;
  }
  const subject = scope === "write" ? "file.write" : "file.read";
  const parentDir = `${normalizedPath.split("/").slice(0, -1).join("/")}/**`;
  return {
    requestId: `perm_${randomUUID()}`,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    provider: "path-access",
    subject,
    title: "Path outside project",
    message: `Allow ${input.toolName} to ${scope} ${normalizedPath} outside ${input.cwd}?`,
    actions: ["allow_once", "always_allow_project", "deny_once", "always_deny_project"],
    rememberOptions: [
      {
        id: "path-allow-parent",
        label: "This parent directory",
        subject,
        pattern: parentDir,
        scope: "project",
        action: "allow",
        metadata: { provider: "path-access", type: "path_boundary" },
      },
      {
        id: "path-deny-exact",
        label: "This exact path",
        subject,
        pattern: normalizedPath,
        scope: "project",
        action: "deny",
        metadata: { provider: "path-access", type: "path_boundary" },
      },
    ],
    metadata: {
      type: "path_boundary",
      path: normalizedPath,
      cwd: input.cwd,
      toolName: input.toolName,
      scope,
      relativeTo: "outside project directory",
    },
    createdAt: new Date().toISOString(),
  };
}

/** fork _applyPermissionDecision 的 mutate 分支使用的输入替换辅助（导出给引擎复用）。 */
export function replaceInputInPlace(
  input: Record<string, unknown>,
  next: Record<string, unknown>,
): void {
  for (const key of Object.keys(input)) {
    delete input[key];
  }
  Object.assign(input, next);
}

/** fork beforeToolCall 入参的 asRecord（引擎用它把 args 变成 input）。 */
export function asInputRecord(args: unknown): Record<string, unknown> {
  return asRecord(args);
}
