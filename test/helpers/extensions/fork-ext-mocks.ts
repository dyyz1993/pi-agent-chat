/**
 * fork 扩展测试的 mock 基建（仅测试用）—— 对齐 fork 测试里的
 * createMockExtensionAPI / createMockChannel / createMockContext 三件套，适配迁移后的结构：
 *  - channel 经 fd3 桥（test/helpers/extensions/host-bridge）而非 pi.registerChannel；
 *  - ctx 是上游 ExtensionContext 形状（无 fs / fileSnapshotManager 字段；
 *    manager 经 _compat/file-store 注册表按 (sessionId, cwd) 播种）；
 *  - pi.on 支持"同一事件多个处理器"（迁移扩展自身 + turn_end 快照提交驱动都会订阅）；
 *  - pi.appendEntry 记录条目并返回 id（fork 语义；上游 appendEntry 返回 void，
 *    迁移代码经 appendEntryReturningId 恢复 id，本 mock 的返回值正是它读到的 id）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { FileSnapshotManager } from "../../../extensions/_compat/file-store/file-snapshot-manager";
import {
  resetFileSnapshotRegistryForTests,
  setSessionFileSnapshotManagerForTests,
} from "../../../extensions/_compat/file-store/registry";
import { createHostBridge, teardownHostBridge } from "./host-bridge";

export { createHostBridge };

export interface RecordedEntry {
  type: string;
  data: unknown;
  customType?: string;
  id?: string;
}

type MockHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;

export interface MockPiHandle {
  pi: ExtensionAPI;
  entries: RecordedEntry[];
  /** 事件名 → 注册的处理器（按注册顺序；fork 测试是单处理器，迁移后含驱动）。 */
  handlers: Map<string, MockHandler[]>;
  /** 按注册顺序依次分发一个事件（await 全部处理器，含驱动的提交 promise）。 */
  dispatch(event: string, eventArg: unknown, ctx: ExtensionContext): Promise<void>;
}

export function createMockPi(): MockPiHandle {
  const entries: RecordedEntry[] = [];
  const handlers = new Map<string, MockHandler[]>();
  const pi: ExtensionAPI = Object.assign(Object.create(null), {
    on: (event: string, handler: MockHandler) => {
      const list = handlers.get(event);
      if (list) list.push(handler);
      else handlers.set(event, [handler]);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    appendEntry: (type: string, data: unknown) => {
      // step-snapshot 用确定性 id（fork 测试 runTurn 手动提交时的
      // `${type}-${turnIndex}` 语义；依赖该 id 的用例如 rpc suite 的 L/M）。
      const turnIndex =
        type === "step-snapshot" &&
        data &&
        typeof (data as { turnIndex?: unknown }).turnIndex === "number"
          ? (data as { turnIndex: number }).turnIndex
          : null;
      const id =
        turnIndex !== null ? `step-snapshot-${turnIndex}` : `${type}-${entries.length + 1}`;
      entries.push({ type, data, id });
      return id;
    },
  });
  return {
    pi,
    entries,
    handlers,
    dispatch: async (event: string, eventArg: unknown, ctx: ExtensionContext) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler(eventArg, ctx);
      }
    },
  };
}

/**
 * 上游形状的最小 ExtensionContext：迁移扩展只用 cwd / sessionManager(getEntries,
 * getSessionId, getSessionDir, getLeafId) / signal。
 */
export function createMockCtx(
  cwd: string,
  entries: RecordedEntry[],
  options?: { sessionId?: string },
): ExtensionContext {
  const sessionId = options?.sessionId ?? "mock-session";
  const ctx: ExtensionContext = Object.assign(Object.create(null), {
    cwd,
    signal: undefined,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => cwd,
      getLeafId: () => null,
      getEntries: () =>
        entries.map((e, i) => ({
          type: "custom" as const,
          customType: e.customType ?? e.type,
          data: e.data,
          id: e.id ?? `${e.type}-${i + 1}`,
          timestamp: new Date().toISOString(),
        })),
    },
  });
  return ctx;
}

/** 把预构建的 FileSnapshotManager 播种进兼容层注册表（fork 测试经 ctx 注入的等价物）。 */
export function seedSnapshotManager(
  cwd: string,
  manager: FileSnapshotManager,
  sessionId = "mock-session",
): void {
  setSessionFileSnapshotManagerForTests(sessionId, cwd, manager);
}

/** afterEach 调用：清注册表（含驱动 once 标记）+ 断开共享桥。 */
export function teardownForkExtMocks(): void {
  resetFileSnapshotRegistryForTests();
  teardownHostBridge();
}
