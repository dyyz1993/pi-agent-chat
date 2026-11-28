/**
 * @vitest-environment node
 *
 * 集成测试：真实上游 CLI（@earendil-works/pi-coding-agent dist/cli.js --mode rpc）
 * 在迁移前打不开 / 上下文为空，迁移后能打开且消息条数正确。
 *
 * 完全离线（不发 prompt、不需要模型/凭据）：只用 switch_session / get_messages /
 * get_entries 三条只读 RPC。隔离 PI_CODING_AGENT_DIR 与 --session-dir。
 * 上游包不可达时整文件跳过（AGENTS.md "CI vs 本地环境差异"规则）。
 *
 * 注意：上游 CLI switch 成功后可能向会话文件追加 thinking_level_change，
 * 所以"迁移前"探针跑在拷贝上，迁移跑在原始坏文件上，"迁移后"再探针原文件。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const REPO_ROOT = path.resolve(path.dirname(path.dirname(__dirname)), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-sessions.mjs");
const UPSTREAM_CLI = path.join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

// ---------------------------------------------------------------------------
// fixture（与单元测试同构的最小行构造）
// ---------------------------------------------------------------------------
const T0 = "2026-01-01T00:00:00.000Z";
const H = (id: string, cwd: string): string =>
  JSON.stringify({ type: "session", version: 3, id, timestamp: T0, cwd });
const M = (id: string, parentId: string | null, role: "user" | "assistant", text: string): string =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: T0,
    message: { role, content: [{ type: "text", text }] },
  });
const LP = (id: string, leafId: string): string =>
  JSON.stringify({ type: "leaf_pointer", id, parentId: null, timestamp: T0, leafId });
const DI = (): string =>
  JSON.stringify({
    type: "delegate_info",
    id: "delegate_info",
    parentId: null,
    timestamp: T0,
    delegateType: "coordinator",
    agent: "developer",
    createdAt: 1,
  });

const tmpRoots: string[] = [];
let rpcProc: ReturnType<typeof spawn> | null = null;

function mkDir(label: string): string {
  const dir = path.join(
    tmpdir(),
    `zc-migrate-itest-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tmpRoots.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 最小 stdio JSONL RPC 客户端（探针脚本同款）
// ---------------------------------------------------------------------------
interface Pending {
  resolve: (msg: Record<string, unknown>) => void;
  timer: NodeJS.Timeout;
}

class RpcClient {
  private proc: ReturnType<typeof spawn>;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private buf = "";

  constructor(cliPath: string, agentDir: string, sessionDir: string, cwd: string) {
    this.proc = spawn(process.execPath, [cliPath, "--mode", "rpc", "--session-dir", sessionDir], {
      cwd,
      // agentDir 在一次性根目录下：HOME 也指到同一个根目录里，绝不碰真实的家目录
      env: isolatedCliEnv(path.dirname(agentDir), agentDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    rpcProc = this.proc;
    this.proc.stdout!.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.type === "response" && typeof msg.id === "string") {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
    });
    this.proc.stderr!.on("data", () => {});
  }

  send(command: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    const id = `zc-it-${++this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ type: "response", success: false, error: `timeout after ${timeoutMs}ms` });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin!.write(`${JSON.stringify({ id, ...command })}\n`);
    });
  }

  /** 按 PID 清理：先 stdin.end() 优雅退出，再 SIGTERM，最后 SIGKILL 兜底 */
  async close(): Promise<void> {
    const proc = this.proc;
    try {
      proc.stdin!.end();
    } catch {
      /* ignore */
    }
    const deadline = Date.now() + 10000;
    while (proc.exitCode === null && !proc.signalCode && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (proc.exitCode === null && !proc.signalCode) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (proc.exitCode === null && !proc.signalCode) {
      proc.kill("SIGKILL");
    }
    rpcProc = null;
  }
}

interface ProbeResult {
  switchOk: boolean;
  switchError: unknown;
  messageCount: number;
  leafId: unknown;
  /** leaf 条目及其父 id（上游 switch 可能在叶子后追加 thinking_level_change） */
  leafParentId: unknown;
  leafType: unknown;
}

async function probe(client: RpcClient, sessionPath: string): Promise<ProbeResult> {
  const sw = (await client.send({ type: "switch_session", sessionPath })) as {
    success?: boolean;
    error?: unknown;
  };
  if (sw.success !== true) {
    return {
      switchOk: false,
      switchError: sw.error,
      messageCount: 0,
      leafId: undefined,
      leafParentId: undefined,
      leafType: undefined,
    };
  }
  const gm = (await client.send({ type: "get_messages" })) as {
    success?: boolean;
    data?: { messages?: unknown[] };
  };
  const ge = (await client.send({ type: "get_entries" })) as {
    success?: boolean;
    data?: { leafId?: unknown; entries?: Array<Record<string, unknown>> };
  };
  const leafId = ge.data?.leafId;
  const leaf = (ge.data?.entries ?? []).find((e) => e.id === leafId) as
    | { parentId?: unknown; type?: unknown }
    | undefined;
  return {
    switchOk: true,
    switchError: null,
    messageCount: gm.data?.messages?.length ?? -1,
    leafId,
    leafParentId: leaf?.parentId,
    leafType: leaf?.type,
  };
}

describe.skipIf(!UPSTREAM_AVAILABLE)("migrate-sessions + 真实上游 CLI", () => {
  let root: string;
  let agentDir: string;
  let cliSessionDir: string;
  let projectDir: string;
  let client: RpcClient;

  beforeAll(async () => {
    root = mkDir("root");
    projectDir = mkDir("project");
    agentDir = path.join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
    cliSessionDir = path.join(root, "cli-sessions");
    mkdirSync(cliSessionDir, { recursive: true });
    client = new RpcClient(UPSTREAM_CLI, agentDir, cliSessionDir, projectDir);
    // 等 CLI 就绪
    const boot = await client.send({ type: "get_state" }, 60000);
    expect(boot.success).toBe(true);
  }, 90000);

  afterAll(async () => {
    if (client) await client.close();
    // 兜底：按 PID SIGKILL，保证不留残留 CLI 进程
    if (rpcProc && rpcProc.exitCode === null && !rpcProc.signalCode) {
      rpcProc.kill("SIGKILL");
    }
    rpcProc = null;
    for (const dir of tmpRoots) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("首行不是会话头的文件：迁移前 switch_session 拒绝，迁移后能打开且消息正确", async () => {
    const sessions = path.join(root, "sessions-a");
    const bucket = path.join(sessions, "--proj--");
    mkdirSync(bucket, { recursive: true });
    const lines = [
      DI(),
      H("sess-a", projectDir),
      M("m1", null, "user", "hello"),
      M("m2", "m1", "assistant", "hi"),
    ];
    const original = path.join(bucket, "sess-a.jsonl");
    writeFileSync(original, `${lines.join("\n")}\n`);

    // 迁移前（在拷贝上探针，避免上游改写原文件）
    const beforeCopy = path.join(bucket, "before-copy.jsonl");
    writeFileSync(beforeCopy, `${lines.join("\n")}\n`);
    const before = await probe(client, beforeCopy);
    expect(before.switchOk).toBe(false); // not a valid pi session

    // 迁移
    const backupDir = path.join(root, "backup-a");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const res = await run(
      "node",
      [SCRIPT, "--sessions", sessions, "--write", "--backup-dir", backupDir],
      {
        timeout: 120000,
      },
    );
    expect(res.stderr).toBe("");

    // 迁移后（原文件）
    const after = await probe(client, original);
    expect(after.switchOk).toBe(true);
    expect(after.messageCount).toBe(2); // user + assistant
    // 最后一条真实条目成为叶子（或其直接子条目——上游 switch 可能追加 thinking_level_change）
    expect(after.leafId === "m2" || after.leafParentId === "m2").toBe(true);
  }, 120000);

  it("末尾是 leaf_pointer 的文件：迁移前能打开但上下文为空，迁移后消息条数正确", async () => {
    const sessions = path.join(root, "sessions-b");
    const bucket = path.join(sessions, "--proj--");
    mkdirSync(bucket, { recursive: true });
    const lines = [
      H("sess-b", projectDir),
      M("m1", null, "user", "question"),
      M("m2", "m1", "assistant", "answer"),
      LP("lp1", "m1"), // 用户当时停在 m1
    ];
    const original = path.join(bucket, "sess-b.jsonl");
    writeFileSync(original, `${lines.join("\n")}\n`);

    // 迁移前（拷贝）：能 switch，但上下文为空
    const beforeCopy = path.join(bucket, "before-copy.jsonl");
    writeFileSync(beforeCopy, `${lines.join("\n")}\n`);
    const before = await probe(client, beforeCopy);
    expect(before.switchOk).toBe(true);
    expect(before.messageCount).toBe(0); // leaf_pointer 成为叶子 → 上下文为空

    // 迁移
    const backupDir = path.join(root, "backup-b");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    await run("node", [SCRIPT, "--sessions", sessions, "--write", "--backup-dir", backupDir], {
      timeout: 120000,
    });

    // 迁移后（原文件）：消息齐全，叶子是最后一条真实条目（或其直接子条目）
    const after = await probe(client, original);
    expect(after.switchOk).toBe(true);
    expect(after.messageCount).toBe(2);
    expect(after.leafId === "m2" || after.leafParentId === "m2").toBe(true);

    // 侧车文件记录了原叶子位置，供"回到原位置/从这里 fork"
    const sidecar = JSON.parse(readFileSync(path.join(bucket, "sess-b.migration.json"), "utf8"));
    expect(sidecar.removedLeafPointers[0].leafId).toBe("m1");
    expect(sidecar.branchPositionChanged).toBe(true);
  }, 120000);
});
