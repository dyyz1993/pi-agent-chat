/**
 * @vitest-environment node
 *
 * learning 扩展磁盘路径向量测试：钉住与 fork 逐字节兼容的存储布局。
 *
 * fork 用 `encodeProjectPath` / `getAgentDir` / `resolveProjectIdentity`
 * （上游没有），迁移后走 `extensions/_compat/storage`。基准向量：
 *  - extensions/_compat/README.md 的 encodeProjectPath 基准值；
 *  - learning 的目录布局：`<agentDir>/projects/<encoded>/{learning,memory,skills}`
 *    + 全局 `<agentDir>/learning/{memory,.archive}` + candidates/runs/snapshots；
 *  - resolveProjectIdentity 的 worktree 感知（.git 文件 → 主仓库 root）。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  encodeProjectPath,
  getAgentDir,
  resolveProjectIdentity,
} from "../../../../extensions/_compat/storage.ts";
import { getLearningPaths } from "../../../../extensions/learning/store.ts";
import { getGlobalLearningDir } from "../../../../extensions/learning/skip-rules.ts";
import { installIsolation, type IsolationHandle } from "./helpers.ts";

let isolation: IsolationHandle;

beforeEach(() => {
  isolation = installIsolation("paths");
});

afterEach(() => {
  isolation.restore();
});

describe("encodeProjectPath 基准向量（与 _compat README / fork 逐字节一致）", () => {
  it("pi-agent-chat → 2a2dde5a--pi-agent-chat", () => {
    expect(encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-agent-chat")).toBe(
      "2a2dde5a--pi-agent-chat",
    );
  });

  it("中文 basename → e8ee7279--__", () => {
    expect(encodeProjectPath("/Users/xuyingzhou/Project/study-web/猴子")).toBe("e8ee7279--__");
  });

  it("/tmp/x → ff28930c--x", () => {
    expect(encodeProjectPath("/tmp/x")).toBe("ff28930c--x");
  });

  it("/a/b/c → 1c76b10e--c", () => {
    expect(encodeProjectPath("/a/b/c")).toBe("1c76b10e--c");
  });

  it("pi-mono-fork → cedd5402--pi-mono-fork", () => {
    expect(encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-mono-fork")).toBe(
      "cedd5402--pi-mono-fork",
    );
  });

  it("同名不同目录 → 不同 hash（hash 是主身份）", () => {
    expect(encodeProjectPath("/w/a/project").slice(0, 8)).not.toBe(
      encodeProjectPath("/w/b/project").slice(0, 8),
    );
    expect(encodeProjectPath("/w/a/project").endsWith("--project")).toBe(true);
  });
});

describe("learning 存储布局（<PROJECT_USER_STATE_DIR> 下的 learning/memory/skills）", () => {
  it("getLearningPaths 布局与 fork 一致", () => {
    const agentDir = getAgentDir(); // installIsolation 已指向临时目录
    const rawProjectRoot = mkdtempSync(join(tmpdir(), "learning-paths-proj-"));
    try {
      // getLearningPaths 内部做 resolveProjectIdentity（realpath /var → /private/var），
      // 期望值按 canonical 路径计算（布局是本测试钉住的对象）。
      const canonical = resolveProjectIdentity(rawProjectRoot);
      const paths = getLearningPaths(rawProjectRoot);
      const encoded = encodeProjectPath(canonical);

      expect(paths.projectRoot).toBe(canonical);
      expect(paths.projectUserStateDir).toBe(join(agentDir, "projects", encoded));
      expect(paths.learningDir).toBe(join(agentDir, "projects", encoded, "learning"));
      expect(paths.memoryDir).toBe(join(agentDir, "projects", encoded, "memory"));
      expect(paths.skillsDir).toBe(join(agentDir, "projects", encoded, "skills"));
      expect(paths.candidatesDir).toBe(join(paths.learningDir, "candidates"));
      expect(paths.runsDir).toBe(join(paths.learningDir, "runs"));
      expect(paths.snapshotsDir).toBe(join(paths.learningDir, "snapshots"));
      expect(paths.archiveMemoryDir).toBe(join(paths.memoryDir, ".archive"));
      expect(paths.archiveSkillsDir).toBe(join(paths.skillsDir, ".archive"));
      // 全局目录：<agentDir>/learning（跨项目共享），对照 AGENTS.md
      // "持久化路径变量"：这是 fork 的历史路径（不在 <USER_MEMORY_DIR> 下），保持不变。
      expect(paths.globalLearningDir).toBe(join(agentDir, "learning"));
      expect(paths.globalMemoryDir).toBe(join(agentDir, "learning", "memory"));
      expect(paths.archiveGlobalMemoryDir).toBe(join(agentDir, "learning", "memory", ".archive"));
    } finally {
      rmSync(rawProjectRoot, { recursive: true, force: true });
    }
  });

  it("getGlobalLearningDir 用 homedir 拼路径（fork 原样行为：不认 PI_CODING_AGENT_DIR）", () => {
    // fork 的 skip-rules.getGlobalLearningDir 是 join(homedir(), ".pi", "agent", "learning")；
    // 兼容要求逐字节一致，所以它跟随 HOME 隔离而不是 PI_CODING_AGENT_DIR。
    expect(getGlobalLearningDir()).toBe(join(homedir(), ".pi", "agent", "learning"));
    expect(getGlobalLearningDir()).toContain(isolation.homeDir);
  });

  it("getAgentDir 跟随 PI_CODING_AGENT_DIR 隔离", () => {
    expect(getAgentDir()).toBe(isolation.agentDir);
  });
});

describe("resolveProjectIdentity（fork ctx.projectRoot 的来源）", () => {
  it("非 git 目录 → realpath（macOS /var → /private/var 归一）", () => {
    const dir = mkdtempSync(join(tmpdir(), "learning-identity-plain-"));
    try {
      expect(resolveProjectIdentity(dir)).toBe(realpathSync(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("git worktree（.git 文件）→ 主仓库 root（fork 的 worktree 感知）", () => {
    const root = mkdtempSync(join(tmpdir(), "learning-identity-root-"));
    const wt = join(root, "wt");
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, ".git"), `gitdir: ${join(realpathSync(root), ".git", "worktrees", "wt")}\n`);
      expect(resolveProjectIdentity(wt)).toBe(realpathSync(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
