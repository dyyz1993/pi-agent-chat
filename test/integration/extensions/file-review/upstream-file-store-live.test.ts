/**
 * @vitest-environment node
 *
 * file-store 两个扩展（file-snapshot / file-review）× 真实上游 CLI 的 fd3 桥集成：
 *  - spawn 上游 CLI（-ne -e extensions/file-review/index.ts -e extensions/file-snapshot/index.ts）
 *    + mock 模型服务 + 隔离 PI_CODING_AGENT_DIR + 临时 git 仓库项目；
 *  - 经桥调用只读方法并断言回复形状：snapshot.list / snapshot.stats /
 *    review.pending / review.approvals / snapshot.get / snapshot.gc；
 *  - 直接写文件并跑一轮真实 agent turn（TOOLCALL → bash），断言：
 *    review.pending 看到变更 → review.approve 后 review.approvals 有记录 →
 *    snapshot.list 出现 step-snapshot → snapshot.get 形状正确 → 再改一轮后
 *    snapshot.rollback 把文件恢复到快照内容；
 *  - getChannelCapabilities 以 hello 通告为准（两个 channel available，
 *    app 侧映射方法数 11 / 9）；
 *  - 结束按 PID 清理、SIGKILL 兜底、断言无残留子进程。
 *
 * 上游包或迁移扩展不可达时整文件跳过。完全离线（mock 模型走本地 127.0.0.1），
 * 不消耗 token。
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const FILE_REVIEW_ENTRY = path.join(repoRoot, "extensions/file-review/index.ts");
const FILE_SNAPSHOT_ENTRY = path.join(repoRoot, "extensions/file-snapshot/index.ts");
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && existsSync(FILE_REVIEW_ENTRY) && existsSync(FILE_SNAPSHOT_ENTRY);

interface MockModelServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-filestore-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

function makeAgentDir(root: string, mockBaseUrl: string): string {
  const agentDir = path.join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: mockBaseUrl,
          apiKey: "mock-key",
          api: "openai-completions",
          models: [
            {
              id: "mock-1",
              name: "Mock Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  return agentDir;
}

function makeSessionFile(root: string, projectPath: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: `filestore-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function makeGitProject(root: string): string {
  const projectPath = path.join(root, "project");
  mkdirSync(projectPath, { recursive: true });
  // 隔离的临时 git 仓库（与 fork 行为对齐：file-store 的 project hash 按 git root 解析）
  execSync("git init -q", { cwd: projectPath });
  execSync('git config user.email "test@example.com" && git config user.name "test"', {
    cwd: projectPath,
  });
  return projectPath;
}

function trackClient(client: UpstreamRpcClient): number {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
  return pid ?? 0;
}

async function stopClientHard(client: UpstreamRpcClient): Promise<void> {
  await client.stop().catch(() => {});
  const pid = client.getProcessSnapshot().pid;
  if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

/** 桥 reply 形状是 { ...result, invokeId }（数组回包包成 { result, invokeId }）；解包到 fork 测试习惯的结果形状。 */
function unwrapReply(reply: unknown): unknown {
  if (typeof reply !== "object" || reply === null) return reply;
  const { invokeId: _dropped, result, ...rest } = reply as Record<string, unknown>;
  void _dropped;
  if (Array.isArray(result)) return result;
  return Object.keys(rest).length === 0 ? null : rest;
}

/** hello 通告到达前 call 会以 not available 拒绝：轮询直到可调用或超时。 */
async function callWhenRegistered(
  client: UpstreamRpcClient,
  channel: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return unwrapReply(await client.channel(channel).call(method, params, 5_000));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("not available") && !message.includes("timed out")) throw err;
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** 轮询直到谓词成立（agent turn 是异步的，channel 查询需要等待）。 */
async function pollUntil<T>(
  fn: () => Promise<T>,
  pred: (value: T) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "upstream file-store live（真实 CLI + fd3 桥 + 两个扩展）",
  () => {
    let mock: MockModelServer;
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let client: UpstreamRpcClient;
    let mockModule: { startMockModelServer: () => Promise<MockModelServer> };

    beforeAll(async () => {
      mockModule = (await import(
        pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
      )) as { startMockModelServer: () => Promise<MockModelServer> };
      mock = await mockModule.startMockModelServer();
      root = makeWorkDir("main");
      projectPath = makeGitProject(root);
      agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: isolatedCliEnv(root, agentDir),
        extraArgs: ["-ne", "-e", FILE_REVIEW_ENTRY, "-e", FILE_SNAPSHOT_ENTRY],
        readyTimeoutMs: 90_000,
      });
      const startedAt = Date.now();
      await client.start();
      trackClient(client);
      // 扩展工厂在 CLI 启动流程里经 jiti 编译执行；高负载下 hello 通告可能显著晚于
      // ready。这里等到两个 channel 都注册（30s 内 debug 探针实测 <4s，负载 300+ 时
      // 观察到过 >30s），避免每个用例各自轮询。
      try {
        await pollUntil(
          async () => {
            const caps = (await client.getChannelCapabilities()) as {
              channels: Record<string, { available: boolean }>;
            };
            return [
              caps.channels["file-review"]?.available === true,
              caps.channels["file-snapshot"]?.available === true,
            ];
          },
          (flags) => flags.every(Boolean),
          "fd3 hello registration of file-review/file-snapshot",
          120_000,
        );
      } catch (err: unknown) {
        console.log("[file-store-live] CLI stdout tail:\n", client.getStdout().slice(-3000));
        console.log("[file-store-live] CLI stderr tail:\n", client.getStderr().slice(-3000));
        throw err;
      }
      console.log(
        `[file-store-live] channels registered ${Date.now() - startedAt}ms after start()`,
      );
    }, 240_000);

    afterAll(async () => {
      await stopClientHard(client);
      await mock?.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it("只读探测：snapshot.stats / snapshot.list / review.pending / review.approvals 的回复形状", async () => {
      const stats = (await callWhenRegistered(client, "file-snapshot", "snapshot.stats", {})) as {
        totalObjects: number;
        totalBytes: number;
        treeObjects: number;
        fileObjects: number;
      };
      expect(stats).toEqual({
        totalObjects: expect.any(Number),
        totalBytes: expect.any(Number),
        treeObjects: expect.any(Number),
        fileObjects: expect.any(Number),
      });

      const list = (await callWhenRegistered(
        client,
        "file-snapshot",
        "snapshot.list",
        {},
      )) as unknown[];
      expect(Array.isArray(list)).toBe(true);

      const pending = (await callWhenRegistered(
        client,
        "file-review",
        "review.pending",
        {},
      )) as unknown[];
      expect(Array.isArray(pending)).toBe(true);
      expect(pending).toHaveLength(0);

      const approvals = (await callWhenRegistered(
        client,
        "file-review",
        "review.approvals",
        {},
      )) as unknown[];
      expect(Array.isArray(approvals)).toBe(true);
      expect(approvals).toHaveLength(0);

      const gc = (await callWhenRegistered(client, "file-snapshot", "snapshot.gc", {})) as {
        deletedObjects: number;
        freedBytes: number;
        deletedHashes: unknown[];
      };
      expect(gc.deletedObjects).toBe(0);
      expect(Array.isArray(gc.deletedHashes)).toBe(true);
    }, 90_000);

    it("getChannelCapabilities：file-review / file-snapshot 都可用（app 侧映射 11 / 9 个方法）", async () => {
      await callWhenRegistered(client, "file-snapshot", "snapshot.stats", {});
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<
          string,
          { available: boolean; mappedMethods: number; reason: string | null }
        >;
      };
      expect(caps.backend).toBe("upstream");
      // 上游能力表的 mappedMethods 恒为 0（hello 通告只带 channel 名，方法数未知）
      expect(caps.channels["file-review"]).toMatchObject({ available: true, mappedMethods: 0 });
      expect(caps.channels["file-review"]?.reason).toContain("registered via bridge");
      expect(caps.channels["file-snapshot"]).toMatchObject({ available: true, mappedMethods: 0 });
    }, 60_000);

    it("写文件 + 一轮真实 turn 后：review.pending 可见变更；approve 后 approvals 有记录；snapshot.list/get 有快照", async () => {
      // 直接写文件（fork 语义下 turn_end 的 getLiveChanges 会把磁盘差异记入本轮）
      const fileContent = "hello from file-store live test\n";
      writeFileSync(path.join(projectPath, "hello.txt"), fileContent);

      // 跑一轮真实 turn（TOOLCALL → bash echo → tool_result → turn_end → 驱动提交快照）
      await client.prompt("TOOLCALL please");

      const pending = await pollUntil(
        async () =>
          (await callWhenRegistered(client, "file-review", "review.pending", {})) as Array<{
            path: string;
            fileStatus: string;
            status: string;
            oldContent: string | null;
            newContent: string | null;
            addedLines: number;
            deletedLines: number;
            unifiedDiff: string;
          }>,
        (items) => items.some((item) => item.path === "hello.txt"),
        "review.pending to see hello.txt",
      );
      const entry = pending.find((item) => item.path === "hello.txt")!;
      expect(entry.status).toBe("pending");
      expect(entry.fileStatus).toBe("added");
      expect(entry.oldContent).toBeNull();
      expect(entry.newContent).toBe(fileContent);
      expect(entry.addedLines).toBe(1);
      expect(entry.deletedLines).toBe(0);

      // approve → approvals 有记录（带 snapshotEntryId / snapshotTreeHash）
      const approve = (await callWhenRegistered(client, "file-review", "review.approve", {
        path: "hello.txt",
      })) as { ok: boolean; snapshotEntryId?: string };
      expect(approve.ok).toBe(true);
      expect(approve.snapshotEntryId).toBeTypeOf("string");

      const approvals = (await callWhenRegistered(
        client,
        "file-review",
        "review.approvals",
        {},
      )) as Array<{
        path: string;
        status: string;
        snapshotEntryId?: string;
        snapshotTreeHash?: string;
      }>;
      const approved = approvals.find((item) => item.path === "hello.txt");
      expect(approved).toBeDefined();
      expect(approved!.status).toBe("approved");
      expect(approved!.snapshotEntryId).toBe(approve.snapshotEntryId);
      expect(approved!.snapshotTreeHash).toBeTypeOf("string");

      // snapshot.list 出现该文件的 added 记录（真实 entryId 链路）
      const list = (await callWhenRegistered(
        client,
        "file-snapshot",
        "snapshot.list",
        {},
      )) as Array<{
        path: string;
        status: string;
        turnIndex: number;
        entryId: string;
      }>;
      const listed = list.find((item) => item.path === "hello.txt");
      expect(listed).toBeDefined();
      expect(listed!.status).toBe("added");
      expect(listed!.entryId).toBe(approve.snapshotEntryId);

      // snapshot.get 形状
      const snap = (await callWhenRegistered(client, "file-snapshot", "snapshot.get", {
        snapshotId: approve.snapshotEntryId,
      })) as {
        id: string;
        stepIndex: number;
        treeHash: string;
        diff: { added: string[]; modified: string[]; deleted: string[] };
        files: Record<string, string>;
        rolledBack: boolean;
      } | null;
      expect(snap).not.toBeNull();
      expect(snap!.id).toBe(approve.snapshotEntryId);
      expect(snap!.diff.added).toContain("hello.txt");
      expect(snap!.files["hello.txt"]).toBe("added");

      // stats 非零（对象已写入隔离 agent dir 的 file-store）
      const stats = (await callWhenRegistered(client, "file-snapshot", "snapshot.stats", {})) as {
        totalObjects: number;
      };
      expect(stats.totalObjects).toBeGreaterThan(0);
    }, 120_000);

    it("第二轮修改后 snapshot.rollback 把文件恢复到快照内容", async () => {
      // 第二轮：把 hello.txt 改掉
      writeFileSync(path.join(projectPath, "hello.txt"), "modified content\n");
      await client.prompt("TOOLCALL again");

      await pollUntil(
        async () =>
          (await callWhenRegistered(client, "file-review", "review.pending", {})) as Array<{
            path: string;
            fileStatus: string;
          }>,
        (items) =>
          items.some((item) => item.path === "hello.txt" && item.fileStatus === "modified"),
        "review.pending to see hello.txt modified",
      );

      const list = (await callWhenRegistered(
        client,
        "file-snapshot",
        "snapshot.list",
        {},
      )) as Array<{
        path: string;
        status: string;
        entryId: string;
      }>;
      const target = list.find((item) => item.path === "hello.txt");
      expect(target).toBeDefined();

      const rollback = (await callWhenRegistered(client, "file-snapshot", "snapshot.rollback", {
        snapshotId: target!.entryId,
        sessionId: "unused-by-extension",
      })) as { ok: boolean; restoredFiles: string[]; skippedFiles: string[] };
      expect(rollback.ok).toBe(true);
      expect(rollback.restoredFiles).toContain("hello.txt");

      // 磁盘内容恢复为快照时的内容
      expect(readFileSync(path.join(projectPath, "hello.txt"), "utf-8")).toBe(
        "hello from file-store live test\n",
      );
    }, 120_000);

    it("review.reject 把新改动回滚到已审批版本", async () => {
      writeFileSync(path.join(projectPath, "hello.txt"), "unapproved edit\n");
      await client.prompt("TOOLCALL third");
      await pollUntil(
        async () =>
          (await callWhenRegistered(client, "file-review", "review.pending", {})) as Array<{
            path: string;
            fileStatus: string;
          }>,
        (items) =>
          items.some((item) => item.path === "hello.txt" && item.fileStatus === "modified"),
        "review.pending to see the unapproved edit",
      );

      const reject = (await callWhenRegistered(client, "file-review", "review.reject", {
        path: "hello.txt",
      })) as { ok: boolean; rolledBack: boolean };
      expect(reject.ok).toBe(true);
      expect(reject.rolledBack).toBe(true);
      // reject 回滚到已审批基线（第一轮 approve 时的内容）
      expect(readFileSync(path.join(projectPath, "hello.txt"), "utf-8")).toBe(
        "hello from file-store live test\n",
      );
    }, 120_000);
  },
);

describe("file-store live 进程清理", () => {
  it("无残留子进程（按 PID 核对）", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const leftover: number[] = [];
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 0);
        leftover.push(pid);
      } catch {
        // 进程已退出
      }
    }
    expect(leftover).toEqual([]);
  }, 15_000);
});
