/**
 * 流水线要用的 git 操作：合并回主分支、回收隔离空间、打 tag。
 *
 * 合并只在主检出干净、而且就停在主分支上时做；有冲突就立刻撤回（`merge --abort`），
 * 主分支上不留半截合并。冲突交给执行 Agent 在它自己的隔离空间里解决（见 pipeline.ts）。
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** 这台机器没配 git 身份时，流水线自己的提交 / tag 用它（不动用户的 git 配置）。 */
const FALLBACK_IDENTITY = ["-c", "user.name=pi 流水线", "-c", "user.email=pi-pipeline@local"];

function hasIdentity(cwd: string): boolean {
  const name = spawnSync("git", ["config", "user.name"], { cwd, encoding: "utf-8" });
  const email = spawnSync("git", ["config", "user.email"], { cwd, encoding: "utf-8" });
  return Boolean(name.stdout?.trim()) && Boolean(email.stdout?.trim());
}

export function git(cwd: string, args: string[]): GitResult {
  const proc = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
  });
  if (proc.error) return { ok: false, stdout: "", stderr: proc.error.message };
  return { ok: proc.status === 0, stdout: proc.stdout ?? "", stderr: (proc.stderr ?? "").trim() };
}

/** 会产生提交或 tag 的命令：用户没配身份时补一个，免得在陌生的检出里直接失败。 */
function gitAsAuthor(cwd: string, args: string[]): GitResult {
  return git(cwd, hasIdentity(cwd) ? args : [...FALLBACK_IDENTITY, ...args]);
}

export function currentBranch(cwd: string): string {
  const result = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return result.ok ? result.stdout.trim() : "";
}

/** 有没有没提交的改动（不算没跟踪的新文件）。 */
export function isClean(cwd: string): boolean {
  return git(cwd, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim() === "";
}

/** 和 coordinator 的 createIsolatedWorktree 同一个规则：`<root>/<仓库名>-<分支名>`。 */
export function worktreePathFor(projectPath: string, branch: string): string {
  const root = process.env.PI_WORKTREE_ROOT ?? join(homedir(), ".pi", "worktrees");
  const repoName = basename(projectPath);
  const safeBranch = branch.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(root, `${repoName}-${safeBranch}`);
}

export type MergeOutcome =
  | { ok: true; commit: string }
  | {
      ok: false;
      reason: "not-on-main" | "dirty" | "no-branch" | "conflict" | "error";
      detail: string;
    };

export function mergeBranch(cwd: string, branch: string, mainBranch: string): MergeOutcome {
  if (!branch)
    return { ok: false, reason: "no-branch", detail: "还没有可合并的分支（执行 Agent 没做完）" };
  if (!git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok) {
    return { ok: false, reason: "no-branch", detail: `分支 ${branch} 不存在` };
  }
  const on = currentBranch(cwd);
  if (on !== mainBranch) {
    return {
      ok: false,
      reason: "not-on-main",
      detail: `主检出现在停在「${on || "游离的提交"}」，不是「${mainBranch}」`,
    };
  }
  if (!isClean(cwd)) {
    return { ok: false, reason: "dirty", detail: "主检出里有没提交的改动" };
  }
  const result = gitAsAuthor(cwd, ["merge", "--no-ff", "--no-edit", branch]);
  if (result.ok) {
    const commit = git(cwd, ["rev-parse", "--short", "HEAD"]).stdout.trim();
    return { ok: true, commit };
  }
  // 没合上去：把主检出恢复成合并前的样子
  git(cwd, ["merge", "--abort"]);
  const conflict = /CONFLICT|Automatic merge failed/i.test(`${result.stdout}\n${result.stderr}`);
  return {
    ok: false,
    reason: conflict ? "conflict" : "error",
    detail: conflict ? "和主分支有冲突" : result.stderr || result.stdout.slice(0, 300),
  };
}

/** 隔离空间回收：分支留着（发版前还要看），只删 worktree。 */
export function removeWorktree(cwd: string, path: string): void {
  if (path && existsSync(path)) git(cwd, ["worktree", "remove", "--force", path]);
}

export function listTags(cwd: string): string[] {
  const result = git(cwd, ["tag", "--list", "v*"]);
  return result.ok
    ? result.stdout
        .split("\n")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
}

export function createTag(cwd: string, tag: string, message: string): GitResult {
  return gitAsAuthor(cwd, ["tag", "-a", tag, "-m", message]);
}
