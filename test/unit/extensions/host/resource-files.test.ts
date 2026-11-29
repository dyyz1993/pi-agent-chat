/**
 * `_host read_resource_file` 的放行范围（纯函数部分）：只有"运行时当作资源加载过"的文件能读。
 * 真实 CLI 的端到端在 test/integration/extensions/host/upstream-host-live.test.ts。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  readResourceFile,
  resolveReadableResourcePath,
  ResourceFileNotAllowedError,
  RESOURCE_FILE_MAX_BYTES,
} from "../../../../extensions/_host/resource-files";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function makeRoot(): string {
  // tmpdir 先 realpath：断言里比较的是 realpath 后的路径（macOS 的 /var → /private/var）
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-resource-files-")));
  dirs.push(dir);
  return dir;
}

function scopeFor(root: string, extra: Partial<Parameters<typeof resolveReadableResourcePath>[1]> = {}) {
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(join(agentDir, "skills", "demo"), { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, "AGENTS.md"), "# global context\n");
  writeFileSync(join(agentDir, "settings.json"), "{}\n");
  writeFileSync(join(agentDir, "auth.json"), '{"secret":1}\n');
  writeFileSync(join(agentDir, "skills", "demo", "SKILL.md"), "# demo skill\n");
  writeFileSync(join(cwd, "AGENTS.md"), "# project context\n");
  writeFileSync(join(cwd, ".pi", "settings.json"), '{"project":true}\n');
  writeFileSync(join(cwd, "README.md"), "not a resource\n");
  return {
    cwd,
    agentDir,
    contextFilePaths: [join(agentDir, "AGENTS.md"), join(cwd, "AGENTS.md")],
    agentFilePaths: [join(agentDir, "agents", "probe.md")],
    skillBaseDirs: [join(agentDir, "skills", "demo")],
    ...extra,
  };
}

describe("read_resource_file 放行范围", () => {
  it("上下文文件、设置文件、Agent 定义、技能目录下的文件都能读", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    mkdirSync(join(scope.agentDir, "agents"), { recursive: true });
    writeFileSync(join(scope.agentDir, "agents", "probe.md"), "---\nname: probe\n---\n");

    expect(readResourceFile(join(scope.agentDir, "AGENTS.md"), scope).content).toBe("# global context\n");
    expect(readResourceFile(join(scope.cwd, "AGENTS.md"), scope).content).toBe("# project context\n");
    expect(readResourceFile(join(scope.agentDir, "settings.json"), scope).content).toBe("{}\n");
    expect(readResourceFile(join(scope.cwd, ".pi", "settings.json"), scope).content).toBe(
      '{"project":true}\n',
    );
    expect(readResourceFile(join(scope.agentDir, "agents", "probe.md"), scope).size).toBeGreaterThan(0);
    expect(readResourceFile(join(scope.agentDir, "skills", "demo", "SKILL.md"), scope).content).toBe(
      "# demo skill\n",
    );
  });

  it("不在资源范围内的文件一律拒绝", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    expect(resolveReadableResourcePath(join(scope.cwd, "README.md"), scope)).toBeNull();
    // 同一个目录下、但不是上下文文件的 markdown
    writeFileSync(join(scope.cwd, "NOTES.md"), "notes\n");
    expect(resolveReadableResourcePath(join(scope.cwd, "NOTES.md"), scope)).toBeNull();
    // Agent 目录下没被登记为 Agent 的文件
    mkdirSync(join(scope.agentDir, "agents"), { recursive: true });
    writeFileSync(join(scope.agentDir, "agents", "other.md"), "other\n");
    expect(resolveReadableResourcePath(join(scope.agentDir, "agents", "other.md"), scope)).toBeNull();
    expect(() => readResourceFile(join(scope.cwd, "README.md"), scope)).toThrow(ResourceFileNotAllowedError);
  });

  it("机密文件名在任何目录下都拒绝，哪怕它落在技能目录里", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    expect(resolveReadableResourcePath(join(scope.agentDir, "auth.json"), scope)).toBeNull();
    writeFileSync(join(scope.agentDir, "skills", "demo", ".env"), "TOKEN=1\n");
    expect(resolveReadableResourcePath(join(scope.agentDir, "skills", "demo", ".env"), scope)).toBeNull();
    // 大小写不敏感
    writeFileSync(join(scope.agentDir, "skills", "demo", "Models.json"), "{}\n");
    expect(resolveReadableResourcePath(join(scope.agentDir, "skills", "demo", "Models.json"), scope)).toBeNull();
  });

  it("目录、不存在的路径、空路径都拒绝", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    expect(resolveReadableResourcePath(join(scope.agentDir, "skills"), scope)).toBeNull();
    expect(resolveReadableResourcePath(join(scope.agentDir, "missing.md"), scope)).toBeNull();
    expect(resolveReadableResourcePath("", scope)).toBeNull();
  });

  it("按 realpath 比较：经软链进来的技能目录和 /var → /private/var 这类别名都能读", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    const linked = join(root, "linked-skills");
    symlinkSync(join(scope.agentDir, "skills", "demo"), linked);
    expect(readResourceFile(join(linked, "SKILL.md"), scope).path).toBe(
      join(scope.agentDir, "skills", "demo", "SKILL.md"),
    );
  });

  it("软链逃逸：技能目录里的软链指向范围外的机密文件，按真实路径拒绝", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    symlinkSync(join(scope.agentDir, "auth.json"), join(scope.agentDir, "skills", "demo", "leak.md"));
    expect(resolveReadableResourcePath(join(scope.agentDir, "skills", "demo", "leak.md"), scope)).toBeNull();
  });

  it("超过上限的文件拒绝，错误里带上限", () => {
    const root = makeRoot();
    const scope = scopeFor(root);
    writeFileSync(join(scope.agentDir, "AGENTS.md"), "x".repeat(RESOURCE_FILE_MAX_BYTES + 1));
    expect(() => readResourceFile(join(scope.agentDir, "AGENTS.md"), scope)).toThrow(
      /over \d+ bytes/,
    );
  });
});
