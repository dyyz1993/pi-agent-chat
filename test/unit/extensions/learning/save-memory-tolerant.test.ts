/**
 * @vitest-environment node
 *
 * save_memory 工具宽容参数迁移测试（fork
 * `extensions/learning/__tests__/save-memory-tolerant.test.ts` 的等价迁移）：
 * 弱模型经常漏 `name` / `type`；工具应自愈（从 description/content 派生 name、
 * type 缺省 project），而不是让严格校验把整次调用打失败。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import learningExtension from "../../../../extensions/learning/index.ts";
import { LearningStore } from "../../../../extensions/learning/store.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import { installIsolation, type IsolationHandle } from "./helpers.ts";

let tempDir: string;
let projectDir: string;
let isolation: IsolationHandle;
let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  isolation = installIsolation("save-memory");
  tempDir = mkdtempSync(join(tmpdir(), "learning-save-memory-"));
  projectDir = join(tempDir, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  isolation.restore();
});

function createRuntime(): ExtensionTestRuntime {
  const instance = createExtensionTestRuntime({ cwd: projectDir });
  learningExtension(instance.pi);
  runtime = instance;
  return instance;
}

function readMemoryFile(filename: string): string {
  const memoryDir = new LearningStore(projectDir).paths.memoryDir;
  return readFileSync(join(memoryDir, filename), "utf-8");
}

describe("save_memory tolerant arguments", () => {
  it("derives name from description and defaults type when both are omitted", async () => {
    const instance = createRuntime();
    await instance.emit("session_start", {}, instance.createContext({ cwd: projectDir }));

    const result = (await instance.callTool("save_memory", {
      description: "bird-atlas 50 只 SVG 的质量分级现状与验证的深修工作流",
      content: "质量分级：S 级 6 只，A 级精修 15 只，B 级待推 29 只。",
    })) as { details: { filename: string } };

    expect(result.details.filename).toBeTruthy();
    const raw = readMemoryFile(result.details.filename);
    expect(raw).toContain("type: project");
    expect(raw).not.toContain("name: undefined");
    expect(raw).toMatch(/^name: \S+/m);
  });

  it("falls back to the first content line when description is also missing", async () => {
    const instance = createRuntime();
    await instance.emit("session_start", {}, instance.createContext({ cwd: projectDir }));

    const result = (await instance.callTool("save_memory", {
      content: "Deploy checklist\nstep two",
    })) as { details: { filename: string } };

    expect(result.details.filename).toBeTruthy();
    const raw = readMemoryFile(result.details.filename);
    expect(raw).toContain("type: project");
    expect(raw.toLowerCase()).toContain("deploy");
  });

  it("keeps explicit name and type when provided (no behavior change)", async () => {
    const instance = createRuntime();
    await instance.emit("session_start", {}, instance.createContext({ cwd: projectDir }));

    const result = (await instance.callTool("save_memory", {
      name: "Testing Policy",
      description: "How tests gate merges",
      type: "feedback",
      content: "Run full suites before merge.",
    })) as { details: { filename: string } };

    expect(result.details.filename).toBeTruthy();
    const raw = readMemoryFile(result.details.filename);
    expect(raw).toContain("name: Testing Policy");
    expect(raw).toContain("type: feedback");
  });
});
