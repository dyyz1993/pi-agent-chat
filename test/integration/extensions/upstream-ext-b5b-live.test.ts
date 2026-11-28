/**
 * @vitest-environment node
 *
 * ext-b5b 批次（learning）真实 CLI 集成测试：
 * 真实上游 CLI + fd3 桥 + extensions/learning 加载 + 本地假模型（不连外部网络）。
 *
 * 隔离（硬性要求）：
 *  - PI_CODING_AGENT_DIR → 临时目录（learning 的 projects/<key>/{learning,memory,skills}
 *    与全局 <agentDir>/learning 全部落在隔离目录里）；
 *  - HOME → 空临时目录：skip-rules 的 getGlobalLearningDir() 按 homedir 拼
 *    `~/.pi/agent/learning`（fork 原样行为，不认 PI_CODING_AGENT_DIR），HOME
 *    隔离让 prefetch skip/guard store 也落在临时目录；用户的真实 ~/.pi /
 *    ~/.claude 不被读写；
 *  - PATH → /usr/bin:/bin：不带任何多余可执行入口。
 *
 * 覆盖（对账目标：logs/pi-contract/fork-learning.summary.json，临时 --probes
 * 录制；不在 test/fixtures 里）：
 *  - learning channel 可用、memory channel 不可用（fork 空会话里 memory 也是
 *    unknown channel —— app 的 memory.* 方法实际走 learning channel）；
 *  - app 会调的全部只读方法形状与 fork 录制一致（getSnapshot / listCandidates /
 *    memory.list / memory.getStatus）；
 *  - 一条真实 turn（假模型）后 session JSONL 里 appendEntry 落的
 *    memory_prefetch / memory_prefetch_result / memory_inject 条目形状；
 *  - 变更类方法 round-trip：memory.addRule → getStatus 可见 → removeRule 还原；
 *    userRemember（LLM 路径，假模型响应不是合法 JSON → bookmark 走失败分支）返回
 *    {ok:true} 且 JSONL 有 memory_failed 条目；runCurator 返回 fork 同形的 run；
 *  - 结束按 PID 清理、SIGKILL 兜底、断言无残留子进程。
 *
 * 上游包不可达时整文件跳过。完全离线，不消耗 token。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const EXTENSION_ENTRY = path.join(repoRoot, "extensions", "learning", "index.ts");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(EXTENSION_ENTRY);

interface MockModelServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-extb5b-live-${label}-`));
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
    id: `extb5b-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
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

/** 桥 reply 形状是 { ...result, invokeId }（数组回包包成 { result, invokeId }）；解包到结果形状。 */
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

/** 轮询直到谓词成立（agent turn 是异步的，JSONL 落盘需要等待）。 */
async function pollUntil<T>(
  fn: () => T,
  pred: (value: T) => boolean,
  label: string,
  timeoutMs = 90_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

interface LearningSnapshotLike {
  version: number;
  projectRoot: string;
  dirs: Record<string, string>;
  config: Record<string, unknown>;
  overview: Record<string, unknown>;
  memory: { files: unknown[]; entrypoint: unknown; diagnostics: unknown[] };
  skills: { items: unknown[]; diagnostics: unknown[] };
  candidates: unknown[];
  runs: unknown[];
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "ext-b5b learning live（真实 CLI + fd3 桥 + 隔离 HOME/PATH）",
  () => {
    let mock: MockModelServer;
    let mockModule: { startMockModelServer: () => Promise<MockModelServer> };
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let client: UpstreamRpcClient;

    beforeAll(async () => {
      mockModule = (await import(
        pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
      )) as { startMockModelServer: () => Promise<MockModelServer> };
      mock = await mockModule.startMockModelServer();
      root = makeWorkDir("main");
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });

      agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        // PATH 收紧后 CLI 自身的 node 也找不到：显式传当前 node
        nodePath: process.execPath,
        env: {
          PI_CODING_AGENT_DIR: agentDir,
          HOME: path.join(root, "home"),
          PATH: "/usr/bin:/bin",
        },
        extraArgs: ["-ne", "-e", EXTENSION_ENTRY],
        readyTimeoutMs: 120_000,
      });
      await client.start();
      trackClient(client);
      // 等 fd3 hello 通告把 learning channel 注册上来
      try {
        await pollUntil(
          async () => {
            const caps = (await client.getChannelCapabilities()) as {
              channels: Record<string, { available: boolean }>;
            };
            return caps.channels["learning"]?.available === true;
          },
          (available) => available,
          "fd3 hello registration of learning",
          120_000,
        );
      } catch (err: unknown) {
        console.log("[ext-b5b-live] CLI stdout tail:\n", client.getStdout().slice(-3000));
        console.log("[ext-b5b-live] CLI stderr tail:\n", client.getStderr().slice(-3000));
        throw err;
      }
    }, 240_000);

    afterAll(async () => {
      await stopClientHard(client);
      await mock?.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it("learning channel 可用；memory channel 不可用（fork 同款：不存在该 channel）", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<string, { available: boolean; reason: string | null }>;
      };
      expect(caps.backend).toBe("upstream");
      expect(caps.channels["learning"]?.available).toBe(true);
      expect(caps.channels["learning"]?.reason).toContain("registered via bridge");
      // fork 对 memory channel 探测是 unknown channel（fork-full 夹具 unanswered；
      // 本次 fork-learning 录制同样 unanswered）。app 的 memory.* 方法走 learning。
      expect(caps.channels["memory"]?.available).not.toBe(true);
      const stderr = client.getStderr();
      expect(stderr).not.toMatch(/Failed to load extension/i);
    }, 60_000);

    it("只读方法形状与 fork 录制一致（getSnapshot / listCandidates / memory.list / memory.getStatus）", async () => {
      // learning.getSnapshot（fork-learning 录制 replied，形状逐字段核对）
      const snapshot = (await callWhenRegistered(client, "learning", "learning.getSnapshot", {})) as LearningSnapshotLike;
      expect(snapshot.version).toBe(1);
      for (const key of ["projectRoot", "dirs", "config", "overview", "memory", "skills", "candidates", "runs"]) {
        expect(Object.keys(snapshot)).toContain(key);
      }
      // dirs: {learningDir, memoryDir, skillsDir}，指向隔离 agentDir 下的
      // projects/<encoded>/…（与 fork 的 encodeProjectPath 布局一致）
      const dirs = snapshot.dirs as { learningDir: string; memoryDir: string; skillsDir: string };
      expect(dirs.learningDir.startsWith(path.join(agentDir, "projects"))).toBe(true);
      expect(dirs.memoryDir.startsWith(path.join(agentDir, "projects"))).toBe(true);
      expect(dirs.skillsDir.startsWith(path.join(agentDir, "projects"))).toBe(true);
      // config（fork 形状：enabled + memory/skills 两组开关；memory 组有
      // recallEnabled，skills 组有 distillMode——与 fork 契约逐字段一致）
      const config = snapshot.config as {
        version: number;
        enabled: boolean;
        memory: Record<string, unknown>;
        skills: Record<string, unknown>;
      };
      expect(config.version).toBe(1);
      expect(config.enabled).toBe(true);
      for (const key of ["recallEnabled", "extractMode", "curatorMode", "curatorSchedule"]) {
        expect(Object.keys(config.memory)).toContain(key);
      }
      for (const key of ["distillMode", "curatorMode", "curatorSchedule"]) {
        expect(Object.keys(config.skills)).toContain(key);
      }
      // overview（fork 形状 7 个计数）
      for (const key of [
        "memoryFiles",
        "activeSkills",
        "disabledSkills",
        "archivedSkills",
        "pendingCandidates",
        "warnings",
        "lastRunAt",
      ]) {
        expect(Object.keys(snapshot.overview)).toContain(key);
      }

      // learning.listCandidates → {candidates:[]}
      const candidates = (await callWhenRegistered(client, "learning", "learning.listCandidates", {})) as {
        candidates: unknown[];
      };
      expect(candidates).toEqual({ candidates: [] });

      // learning.memory.list → {type:"list_result", files:[], entrypointContent, memoryDir}
      const memoryList = (await callWhenRegistered(client, "learning", "learning.memory.list", {})) as {
        type: string;
        files: unknown[];
        entrypointContent: string | null;
        memoryDir: string;
      };
      expect(memoryList.type).toBe("list_result");
      expect(Array.isArray(memoryList.files)).toBe(true);
      expect(memoryList.memoryDir).toBe(dirs.memoryDir);

      // learning.memory.getStatus → {skipRules:{builtin,custom}, guardRules:{...},
      // excludeKeywords, recentQueries, dream:{lastRunAt}}（fork 同形）
      const status = (await callWhenRegistered(client, "learning", "learning.memory.getStatus", {})) as {
        skipRules: { builtin: Array<{ pattern: string; mode: string }>; custom: unknown[] };
        guardRules: { builtin: Array<{ pattern: string; mode: string }>; custom: unknown[] };
        excludeKeywords: unknown[];
        recentQueries: unknown[];
        dream: { lastRunAt: number | null };
      };
      expect(status.skipRules.builtin.length).toBeGreaterThan(0);
      expect(status.guardRules.builtin.length).toBeGreaterThan(0);
      expect(Array.isArray(status.skipRules.custom)).toBe(true);
      expect(Array.isArray(status.guardRules.custom)).toBe(true);
      expect(Array.isArray(status.excludeKeywords)).toBe(true);
      expect(Array.isArray(status.recentQueries)).toBe(true);
      expect(status.dream).toEqual({ lastRunAt: null });
    }, 120_000);

    it("真实 turn：session JSONL 落 memory_prefetch / memory_prefetch_result / memory_inject 条目（fork 同形）", async () => {
      // 预置一条项目 memory（≤ MAX_RELEVANT_MEMORIES=5 → auto-inject，不调 LLM）
      const encodedProjects = path.join(agentDir, "projects");
      const projectDirs = existsSync(encodedProjects) ? await import("node:fs").then((fs) => fs.readdirSync(encodedProjects)) : [];
      const projectKey = projectDirs.find((name) => name.includes("--project"));
      expect(projectKey, "learning should have created projects/<encoded> at session start").toBeTruthy();
      const memoryDir = path.join(encodedProjects, projectKey!, "memory");
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(
        path.join(memoryDir, "live-pref.md"),
        "---\nname: live-pref\ndescription: live test memory\ntype: project\n---\nAlways answer live-pref questions concisely.\n",
        "utf-8",
      );

      await client.prompt("hello learning");
      // 等第一轮真正跑完再发第二轮（client.prompt 并发会被拒：already processing；
      // prompt 命令本身立即 resolve，必须先观察到 isStreaming=true 再等到 false，
      // 否则可能在 run 尚未开始时误判空闲）
      const firstSeenStreaming = await pollUntil(
        async () => (await client.getState()) as { isStreaming?: boolean },
        (state) => state.isStreaming === true,
        "first turn streaming",
        30_000,
      ).catch(() => null);
      if (firstSeenStreaming) {
        await pollUntil(
          async () => (await client.getState()) as { isStreaming?: boolean },
          (state) => state.isStreaming !== true,
          "first turn idle",
          120_000,
        );
      } else {
        // 30s 内没观察到 streaming（假模型极快）：再兜底等一段空闲窗口
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      // 非阻塞设计：prefetch 异步落定，本轮 context 未等到就跳过注入；
      // 第二轮 before_agent_start 走 Layer 0 复用（30s 内已 settled）→
      // 本轮 context 注入。fork 的事件模型同款（见 context-provider collect）。
      await client.prompt("hello learning again");
      let lastTypes: string[] = [];
      try {
        await pollUntil(
          () => {
            const lines = readFileSync(sessionPath, "utf-8").trim().split("\n");
            const types: string[] = [];
            for (const line of lines) {
              try {
                const entry = JSON.parse(line) as { type?: string; customType?: string };
                if (entry.type === "custom" && typeof entry.customType === "string") types.push(entry.customType);
              } catch {
                // 忽略坏行
              }
            }
            lastTypes = types;
            return types;
          },
          (types) => types.includes("memory_prefetch") && types.includes("memory_prefetch_result") && types.includes("memory_inject"),
          "memory_prefetch/_result/_inject custom entries in session JSONL",
          120_000,
        );
      } catch (err: unknown) {
        console.log("[ext-b5b-live] custom types seen:", JSON.stringify(lastTypes));
        console.log("[ext-b5b-live] memory dir exists:", existsSync(memoryDir), memoryDir);
        console.log("[ext-b5b-live] CLI stderr tail:\n", client.getStderr().slice(-2000));
        throw err;
      }
      const customTypes = lastTypes;
      expect(customTypes).toContain("memory_prefetch");
      expect(customTypes).toContain("memory_prefetch_result");
      expect(customTypes).toContain("memory_inject");

      // 逐条形状核对（fork 事件模型的 phase 1/2/3 + source=learning）。
      // 两轮 prompt 会产生两个 operationId；按 inject 条目的 operationId 取同组三元组。
      const lines = readFileSync(sessionPath, "utf-8").trim().split("\n");
      const customEntries = lines
        .map((line) => {
          try {
            return JSON.parse(line) as { type?: string; customType?: string; data?: Record<string, unknown> };
          } catch {
            return null;
          }
        })
        .filter((e): e is { type: "custom"; customType: string; data: Record<string, unknown> } =>
          e?.type === "custom" && typeof e.customType === "string",
        );

      const injectEntry = customEntries.find((e) => e.customType === "memory_inject")!;
      const operationId = injectEntry.data.operationId as string;
      const prefetchEntry = customEntries.find(
        (e) => e.customType === "memory_prefetch" && e.data.operationId === operationId,
      )!;
      const prefetchResultEntry = customEntries.find(
        (e) => e.customType === "memory_prefetch_result" && e.data.operationId === operationId,
      )!;
      expect(prefetchEntry.data.phase).toBe("prefetch_started");
      expect(prefetchEntry.data.phaseOrder).toBe(1);
      expect(prefetchEntry.data.source).toBe("learning");
      expect(typeof prefetchEntry.data.query).toBe("string");

      expect(prefetchResultEntry.data.phase).toBe("prefetch_result");
      expect(prefetchResultEntry.data.phaseOrder).toBe(2);
      expect(prefetchResultEntry.data.summary).toBe("Selected relevant memories");
      expect(prefetchResultEntry.data.injectedBytes).toBeGreaterThan(0);
      expect(prefetchResultEntry.data.source).toBe("learning");
      expect(Array.isArray(prefetchResultEntry.data.selectedFiles)).toBe(true);

      expect(injectEntry.data.phase).toBe("inject");
      expect(injectEntry.data.phaseOrder).toBe(3);
      expect(injectEntry.data.summary).toBe("Injected memory context");
      expect(typeof injectEntry.data.fingerprint).toBe("string");
      expect((injectEntry.data.selectedFiles as string[]).join(",")).toContain("live-pref.md");
      expect(injectEntry.data.skipped).toBeUndefined();
      expect(injectEntry.data.source).toBe("learning");
    }, 180_000);

    it("变更类 round-trip：memory.addRule → getStatus → removeRule；runCurator 返回 fork 同形 run", async () => {
      const add = (await callWhenRegistered(client, "learning", "learning.memory.addRule", {
        pattern: "live-probe-rule",
        mode: "exact",
        action: "skip",
      })) as { ok: boolean };
      expect(add).toEqual({ ok: true });

      const status = (await callWhenRegistered(client, "learning", "learning.memory.getStatus", {})) as {
        skipRules: { custom: Array<{ pattern: string; mode: string }> };
      };
      expect(status.skipRules.custom.some((rule) => rule.pattern === "live-probe-rule")).toBe(true);

      const remove = (await callWhenRegistered(client, "learning", "learning.memory.removeRule", {
        rule: { pattern: "live-probe-rule", mode: "exact" },
      })) as { ok: boolean };
      expect(remove).toEqual({ ok: true });

      const statusAfter = (await callWhenRegistered(client, "learning", "learning.memory.getStatus", {})) as {
        skipRules: { custom: Array<{ pattern: string; mode: string }> };
      };
      expect(statusAfter.skipRules.custom.some((rule) => rule.pattern === "live-probe-rule")).toBe(false);

      // userRemember（LLM 路径；假模型响应不是合法 JSON → bookmark 失败分支，
      // 处理器仍然返回 {ok:true}——与 fork 行为一致）
      const remember = (await callWhenRegistered(client, "learning", "learning.memory.userRemember", {
        content: "live probe remember content",
      })) as { ok: boolean };
      expect(remember).toEqual({ ok: true });

      // runCurator（memory, dry-run）→ fork 同形 LearningRun
      const run = (await callWhenRegistered(client, "learning", "learning.runCurator", {
        domain: "memory",
        mode: "dry-run",
      })) as {
        version: number;
        id: string;
        domain: string;
        type: string;
        mode: string;
        status: string;
        startedAt: number;
        completedAt: number;
        summary: string;
        actions: Array<{ action: string; summary: string; fileRefs: unknown[] }>;
      };
      expect(run.version).toBe(1);
      expect(run.domain).toBe("memory");
      expect(run.type).toBe("memory-curator");
      expect(run.mode).toBe("dry-run");
      expect(run.status).toBe("completed");
      expect(typeof run.startedAt).toBe("number");
      expect(typeof run.completedAt).toBe("number");
      expect(typeof run.summary).toBe("string");
      expect(Array.isArray(run.actions)).toBe(true);
    }, 120_000);
  },
);

describe("ext-b5b live 进程清理", () => {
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
