/**
 * goal-vendor 单测共用 harness。
 *
 * fork 的 ExtensionRunner + ChannelManager harness 在上游化的继任者：
 * `_compat/testing` 工具包（内存桥替代 ChannelManager，fake ExtensionAPI
 * 替代 runner.bindCore）。goal-vendor 特有的两点：
 *  - 工厂在读 `PI_CODING_AGENT_DIR`（GoalStore / setup lock / IsolatedModelRunner
 *    的落盘根），必须在工厂调用**之前**指到临时目录，绝不写用户真实的 ~/.pi；
 *  - fake pi 没有 `events`（上游 EventBus），goal-vendor 工厂无条件订阅
 *    background-start/end，注入一个可断言的假 bus。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";

import goalVendorExtension from "../../../../extensions/goal-vendor/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import type { EventBus, ToolInfo } from "@earendil-works/pi-coding-agent";

export interface GoalHarness {
  runtime: ExtensionTestRuntime;
  events: EventBus & { handlers: Map<string, Array<(data: unknown) => void>> };
  agentDir: string;
  projectDir: string;
  /** 恢复 PI_CODING_AGENT_DIR、清理临时目录与单例（幂等，afterEach 调用）。 */
  cleanup(): void;
}

/** 上游 ToolInfo 夹具（exposure/sourceInfo 为上游必填字段）。 */
export function makeToolInfo(name: string, description: string): ToolInfo {
  return {
    name,
    description,
    exposure: "direct",
    sourceInfo: { path: "builtin:test", source: "builtin", scope: "temporary", origin: "top-level" },
  };
}

/**
 * 建一个隔离的 goal-vendor 测试运行时：PI_CODING_AGENT_DIR → 临时目录
 * （cleanup 恢复旧值）；events 假 bus 注入 fake pi；内存桥默认开启
 * （runtime.host 可 call goal channel 方法）。
 *
 * `projectDir` 可传入已存在的目录（跨"进程重启"用例让两个 harness 共享同一
 * 份磁盘 state）；此时 cleanupProjectDir=false 的调用方负责清理磁盘。
 */
export function createGoalHarness(
  options: { cwd?: string; projectDir?: string; cleanupProjectDir?: boolean } = {},
): GoalHarness {
  const ownsProjectDir = !options.projectDir;
  const projectDir = options.projectDir ?? mkdtempSync(path.join(tmpdir(), "pi-goal-vendor-"));
  const agentDir = path.join(projectDir, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const runtime = createExtensionTestRuntime({ cwd: options.cwd ?? projectDir });
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const events = {
    handlers,
    emit: vi.fn((channel: string, data: unknown) => {
      for (const handler of handlers.get(channel) ?? []) handler(data);
    }),
    on: vi.fn((channel: string, handler: (data: unknown) => void) => {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => {
        const current = handlers.get(channel) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    }),
  };
  Object.assign(runtime.pi, { events });

  goalVendorExtension(runtime.pi);

  let cleaned = false;
  return {
    runtime,
    events,
    agentDir,
    projectDir,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      runtime.cleanup();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (ownsProjectDir) rmSync(projectDir, { recursive: true, force: true });
    },
  };
}
