/**
 * @vitest-environment node
 *
 * storage.ts 基准值：与 fork（pi-momo-fork packages/coding-agent）实现逐字节
 * 兼容的钉子。这些值从 fork 实现生成，改坏任何一个都会丢历史扩展数据目录。
 *
 * 坏样本验证记录（2026-11-28）：把 fnv1aHash 初值 0x811c9dc5 改成 0x811c9dc6
 * 后运行本文件，encodeProjectPath 的 5 条基准断言全部变红（FNV-1a offset
 * basis 校验有效），随后改回。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  encodeProjectPath,
  findCanonicalGitRoot,
  getAgentDir,
  getCwdDataDir,
  getGlobalDataDir,
  getProjectDataDir,
  getSessionDataDir,
  resolveProjectIdentity,
  resolveProjectRoot,
} from "../../../extensions/_compat/storage";

describe("compat storage：fork 逐字节兼容基准", () => {
  let agentDirRoot: string;
  const originalEnv = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    agentDirRoot = mkdtempSync(path.join(tmpdir(), "pi-compat-storage-"));
    process.env.PI_CODING_AGENT_DIR = agentDirRoot;
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalEnv;
    rmSync(agentDirRoot, { recursive: true, force: true });
  });

  it("encodeProjectPath：fork 生成的 5 条基准值", () => {
    expect(encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-agent-chat")).toBe(
      "2a2dde5a--pi-agent-chat",
    );
    expect(encodeProjectPath("/Users/xuyingzhou/Project/study-web/猴子")).toBe("e8ee7279--__");
    expect(encodeProjectPath("/tmp/x")).toBe("ff28930c--x");
    expect(encodeProjectPath("/a/b/c")).toBe("1c76b10e--c");
    expect(encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-mono-fork")).toBe(
      "cedd5402--pi-mono-fork",
    );
  });

  it("getAgentDir：PI_CODING_AGENT_DIR 优先；缺省 ~/.pi/agent", () => {
    expect(getAgentDir()).toBe(agentDirRoot);
    delete process.env.PI_CODING_AGENT_DIR;
    expect(getAgentDir()).toBe(path.join(homedir(), ".pi", "agent"));
    process.env.PI_CODING_AGENT_DIR = agentDirRoot;
  });

  it("数据目录：路径形状与 fork 一致，且首次访问创建目录", () => {
    const projectData = getProjectDataDir(
      "/Users/xuyingzhou/Project/temporary/pi-agent-chat",
      "demo-ext",
    );
    expect(projectData).toBe(
      path.join(agentDirRoot, "project-data", "2a2dde5a--pi-agent-chat", "demo-ext"),
    );
    expect(existsSync(projectData)).toBe(true);

    const cwdData = getCwdDataDir("/tmp/x", "demo-ext");
    expect(cwdData).toBe(path.join(agentDirRoot, "cwd-data", "ff28930c--x", "demo-ext"));
    expect(existsSync(cwdData)).toBe(true);

    const globalData = getGlobalDataDir("demo-ext");
    expect(globalData).toBe(path.join(agentDirRoot, "extensions-data", "demo-ext"));
    expect(existsSync(globalData)).toBe(true);

    const sessionData = getSessionDataDir(
      path.join(agentDirRoot, "sessions", "--bucket--"),
      "sess-1",
      "demo-ext",
    );
    expect(sessionData).toBe(
      path.join(agentDirRoot, "sessions", "--bucket--", "data", "sess-1", "demo-ext"),
    );
    expect(existsSync(sessionData)).toBe(true);
  });

  describe("findCanonicalGitRoot / resolveProjectIdentity", () => {
    let gitRoot: string;

    beforeEach(() => {
      gitRoot = mkdtempSync(path.join(tmpdir(), "pi-compat-git-"));
      const git = (args: string[], cwd: string) =>
        execFileSync("git", args, { cwd, stdio: "ignore" });
      git(["init", "-b", "main"], gitRoot);
      git(["config", "user.email", "test@example.com"], gitRoot);
      git(["config", "user.name", "test"], gitRoot);
      writeFileSync(path.join(gitRoot, "README.md"), "# repo\n");
      git(["add", "."], gitRoot);
      git(["commit", "-m", "init"], gitRoot);
    });

    afterAll(() => {
      rmSync(gitRoot, { recursive: true, force: true });
    });

    it("普通仓库：返回仓库根（realpath；macOS /var 会被解析到 /private/var）", () => {
      const real = realpathSync(gitRoot);
      expect(findCanonicalGitRoot(gitRoot)).toBe(real);
      expect(resolveProjectRoot(gitRoot)).toBe(real);
      expect(resolveProjectIdentity(gitRoot)).toBe(real);
    });

    it("非 git 目录向上找：子目录返回仓库根；孤目录返回 null", () => {
      const real = realpathSync(gitRoot);
      const sub = path.join(gitRoot, "packages", "app");
      mkdirSync(sub, { recursive: true });
      expect(findCanonicalGitRoot(sub)).toBe(real);
      const orphan = mkdtempSync(path.join(tmpdir(), "pi-compat-orphan-"));
      try {
        expect(findCanonicalGitRoot(orphan)).toBeNull();
        expect(resolveProjectIdentity(orphan)).toBe(realpathSync(orphan));
        expect(resolveProjectRoot(orphan)).toBe(orphan);
      } finally {
        rmSync(orphan, { recursive: true, force: true });
      }
    });

    it("git worktree：.git 文件指向 /worktrees/，canonical root 归到主仓库", () => {
      const real = realpathSync(gitRoot);
      const branch = "compat-probe";
      execFileSync("git", ["branch", branch], { cwd: gitRoot, stdio: "ignore" });
      const worktreePath = `${gitRoot}-wt`;
      try {
        execFileSync("git", ["worktree", "add", worktreePath, branch], {
          cwd: gitRoot,
          stdio: "ignore",
        });
        expect(existsSync(path.join(worktreePath, ".git"))).toBe(true);
        expect(findCanonicalGitRoot(worktreePath)).toBe(real);
        expect(resolveProjectIdentity(worktreePath)).toBe(real);
        // 目录名不同但编码归一到主仓库 root —— projectDataDir 因此跨 worktree 共享
        expect(encodeProjectPath(findCanonicalGitRoot(worktreePath) ?? "")).toBe(
          encodeProjectPath(real),
        );
      } finally {
        try {
          execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
            cwd: gitRoot,
            stdio: "ignore",
          });
        } catch {
          // 清理失败不影响断言
        }
      }
    });
  });
});
