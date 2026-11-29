/**
 * @vitest-environment node
 *
 * _compat/file-store 注册表单测 —— fork 核心驱动点的兼容替身行为钉死：
 *  - getSessionFileSnapshotManager：按（session id + cwd）惰性创建并缓存；
 *    创建语义 = fork agent-session.ts:1009 _initFileSnapshotManager()（store 目录
 *    前缀 = PI_CODING_AGENT_DIR/file-store/<projectHash>；从 entries 重建索引）；
 *  - compat api.fileSnapshotManager / api.fs getter（fork runner.ts:1107/1110 的
 *    ctx 暴露面等价物，对应 fork extension-api-contract.test.ts 的相关用例）；
 *  - installFileSnapshotDrivers：turn_end 分发提交 step-snapshot，entryId 从
 *    pi.appendEntry + ctx.sessionManager 恢复为真实 id（fork agent-session.ts:1232）。
 *
 * 全程注入内存桥 + 隔离 PI_CODING_AGENT_DIR，不碰真实 fd 3 与 ~/.pi。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCompatApi } from "../../../../extensions/_compat/compat";
import {
  getSessionFileSnapshotManager,
  installFileSnapshotDrivers,
  appendEntryReturningId,
} from "../../../../extensions/_compat/file-store/registry";
import { computeProjectHash } from "../../../../extensions/_compat/file-store/index";
import {
  createHostBridge,
  createMockCtx,
  createMockPi,
  teardownForkExtMocks,
} from "../../../helpers/extensions/fork-ext-mocks";

const tempDirs: string[] = [];
let agentDir = "";

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "pi-file-store-registry-"));
  tempDirs.push(root);
  agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  teardownForkExtMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 上游 SessionEntry 形状的 custom 条目（测试用最小构造）。 */
function customEntry(id: string, customType: string, data: unknown) {
  return {
    type: "custom" as const,
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    customType,
    data,
  };
}

describe("getSessionFileSnapshotManager", () => {
  it("按 (sessionId, cwd) 惰性创建，store 目录 = agentDir/file-store/<projectHash>，并从 entries 重建索引", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd-"));
    tempDirs.push(cwd);
    writeFileSync(join(cwd, "seeded.txt"), "seed\n");

    const entries = [
      customEntry("snap-1", "step-snapshot", {
        baselineTreeHash: null,
        snapshotTreeHash: "deadbeef",
        diff: { added: ["seeded.txt"], modified: [], deleted: [] },
        turnIndex: 0,
      }),
    ];
    const ctx = createMockCtx(cwd, entries);

    const mgr = getSessionFileSnapshotManager(ctx);
    expect(mgr.getSnapshotAtEntry("snap-1")?.snapshotTreeHash).toBe("deadbeef");

    const storeDir = join(agentDir, "file-store", computeProjectHash(cwd));
    expect(existsSync(join(storeDir, "objects"))).toBe(true);

    // 同 key 缓存命中（第二次返回同一实例）
    expect(getSessionFileSnapshotManager(ctx)).toBe(mgr);
  });

  it("不同 session id 各自创建（switch_session 语义）", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd2-"));
    tempDirs.push(cwd);
    const ctxA = createMockCtx(cwd, [], { sessionId: "a" });
    const ctxB = createMockCtx(cwd, [], { sessionId: "b" });
    const mgrA = getSessionFileSnapshotManager(ctxA);
    const mgrB = getSessionFileSnapshotManager(ctxB);
    expect(mgrA).not.toBe(mgrB);
  });
});

describe("compat api getters（fork ctx.fileSnapshotManager / ctx.fs 的等价暴露面）", () => {
  it("api.fileSnapshotManager 返回注册表实例；api.fs 是本地文件能力", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd3-"));
    tempDirs.push(cwd);
    createHostBridge();

    const ctx = createMockCtx(cwd, []);
    const registered = getSessionFileSnapshotManager(ctx);

    // 经 api.on 包装器分发事件刷新 currentCtx 后，getter 解析到同一实例
    const mock = createMockPi();
    const api = createCompatApi(mock.pi, undefined, "getter-probe");
    let captured: unknown;
    api.on("session_start", () => {
      captured = api.fileSnapshotManager;
    });
    mock.dispatch("session_start", {}, ctx);

    expect(captured).toBe(registered);
    expect(api.fs.exists).toBeTypeOf("function");
  });
});

describe("installFileSnapshotDrivers（fork agent-session.ts:1232 turn_end 提交的等价物）", () => {
  it("turn_end 分发后提交 step-snapshot，entryId 为 mock appendEntry 恢复出的真实 id", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd4-"));
    tempDirs.push(cwd);
    createHostBridge();
    const mock = createMockPi();
    const api = createCompatApi(mock.pi, undefined, "driver-probe");
    const ctx = createMockCtx(cwd, mock.entries);
    installFileSnapshotDrivers(mock.pi, api.on.bind(api));

    await mock.dispatch("session_start", {}, ctx);
    // 基线在后台拍摄（不阻塞 session_start / switch_session 的应答）；真实运行时由
    // file-snapshot 扩展的 tool_call 钩子在首个工具调用前等它，这里手动等一下
    await getSessionFileSnapshotManager(ctx).whenReady();
    writeFileSync(join(cwd, "changed.txt"), "content\n");
    await mock.dispatch("turn_end", { turnIndex: 0 }, ctx);

    const snapEntries = mock.entries.filter((e) => e.type === "step-snapshot");
    expect(snapEntries).toHaveLength(1);
    expect(snapEntries[0]!.id).toBe("step-snapshot-0");

    // 真实写入了 store（隔离 agent dir 下）
    const storeDir = join(agentDir, "file-store", computeProjectHash(cwd));
    expect(existsSync(storeDir)).toBe(true);
    // 索引可按该 entryId 查询
    const mgr = getSessionFileSnapshotManager(ctx);
    expect(mgr.getSnapshotAtEntry("step-snapshot-0")?.snapshotTreeHash).toBeTruthy();
    // JSONL 无关：entries 里能看到 diff
    const data = snapEntries[0]!.data as { diff: { added: string[] } };
    expect(data.diff.added).toContain("changed.txt");
  });

  it("无变更的 turn 不产生 step-snapshot 条目", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd5-"));
    tempDirs.push(cwd);
    createHostBridge();
    const mock = createMockPi();
    const api = createCompatApi(mock.pi, undefined, "driver-probe-2");
    const ctx = createMockCtx(cwd, mock.entries);
    installFileSnapshotDrivers(mock.pi, api.on.bind(api));
    await mock.dispatch("session_start", {}, ctx);
    await getSessionFileSnapshotManager(ctx).whenReady();
    writeFileSync(join(cwd, "base.txt"), "base\n");
    await mock.dispatch("turn_end", { turnIndex: 0 }, ctx);
    await mock.dispatch("turn_end", { turnIndex: 1 }, ctx);
    expect(mock.entries.filter((e) => e.type === "step-snapshot")).toHaveLength(1);
  });
});

describe("appendEntryReturningId", () => {
  it("从 ctx.sessionManager 尾部恢复新条目 id（fork appendEntry 返回值语义）", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-file-store-cwd6-"));
    tempDirs.push(cwd);
    const mock = createMockPi();
    mock.entries.push(customEntry("e1", "step-snapshot", {}));
    const ctx = createMockCtx(cwd, mock.entries);
    const id = appendEntryReturningId(mock.pi, ctx, "file-approval", { path: "x" });
    expect(id).toBe("file-approval-2");
    // 条目已被 mock pi 记录
    expect(mock.entries).toHaveLength(2);
    expect(mock.entries[1]!.id).toBe("file-approval-2");
  });
});
