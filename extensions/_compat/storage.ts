/**
 * fork 的扩展数据目录函数 —— 逐字节兼容搬运。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78）
 *   src/core/storage.ts      （encodeProjectPath / get*DataDir / resolveProjectIdentity）
 *   src/config.ts            （findCanonicalGitRoot / getAgentDir）
 *
 * 兼容要求：`encodeProjectPath()` 与 fork 逐字节一致（fnv1a32 + 可读后缀），
 * 单测用 fork 实现生成的基准值钉死（见 test/unit/extensions/storage.test.ts）。
 * 目录名对不上会丢历史扩展数据（file-review 审批记录、todo、learning 等）。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** fork config.ts 的 getAgentDir：PI_CODING_AGENT_DIR 优先（不展开 ~；fork 会展开，
 *  但 app 传给子进程的始终是绝对路径，这里保持等价行为），缺省 ~/.pi/agent。 */
export function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) {
    return expandTildePath(envDir);
  }
  return join(homedir(), ".pi", "agent");
}

function expandTildePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** fork config.ts 的 findCanonicalGitRoot：worktree 感知的 canonical git root。 */
export function findCanonicalGitRoot(cwd: string): string | null {
  let dir = realpathSync(cwd);
  for (;;) {
    const gitPath = join(dir, ".git");
    if (!existsSync(gitPath)) {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }

    const stat = lstatSync(gitPath);
    if (stat.isDirectory()) {
      return dir;
    }

    if (stat.isFile()) {
      const content = readFileSync(gitPath, "utf-8").trim();
      const match = content.match(/^gitdir:\s*(.+)/);
      if (!match?.[1]) return null;
      const gitdir = match[1].trim();

      if (gitdir.includes("/worktrees/")) {
        const commonPrefix = gitdir.replace(/\/worktrees\/[^/]+\/?$/, "");
        let rootDir = commonPrefix;
        if (rootDir.endsWith("/.git")) {
          rootDir = rootDir.slice(0, -4);
        }
        if (!existsSync(join(rootDir, ".git"))) return null;
        return realpathSync(rootDir);
      }

      const parent = dirname(gitdir);
      if (!existsSync(parent)) return null;
      return parent;
    }

    return null;
  }
}

export function resolveProjectIdentity(cwd: string): string {
  return findCanonicalGitRoot(cwd) ?? realpathSync(cwd);
}

function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function sanitizeBasename(path: string): string {
  return basename(path)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 48);
}

export function encodeProjectPath(projectPath: string): string {
  const hash = fnv1aHash(projectPath);
  const name = sanitizeBasename(projectPath);
  return `${hash}--${name}`;
}

export function resolveProjectRoot(cwd: string): string {
  return findCanonicalGitRoot(cwd) ?? cwd;
}

export function getSessionDataDir(sessionDir: string, sessionId: string, extName: string): string {
  const dir = join(sessionDir, "data", sessionId, extName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getProjectDataDir(projectRoot: string, extName: string): string {
  const encoded = encodeProjectPath(projectRoot);
  const dir = join(getAgentDir(), "project-data", encoded, extName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getCwdDataDir(cwd: string, extName: string): string {
  const encoded = encodeProjectPath(cwd);
  const dir = join(getAgentDir(), "cwd-data", encoded, extName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getGlobalDataDir(extName: string): string {
  const dir = join(getAgentDir(), "extensions-data", extName);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}
