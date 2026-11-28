/**
 * @vitest-environment node
 *
 * ext-b4 批次（rules-engine / pi-hooks / lsp）真实 CLI 集成测试：
 * 真实上游 CLI + fd3 桥 + 三个扩展一起加载 + 本地假模型（不连外部网络）。
 *
 * 隔离（硬性要求）：
 *  - PI_CODING_AGENT_DIR → 临时目录（agent settings/models/sessions 全隔离）；
 *  - HOME → 空临时目录：pi-hooks 的配置来源（~/.claude/settings.json、
 *    ~/.pi/agent/settings.json）与 lsp 的用户配置（~/.pi/lsp.json）全部不可达，
 *    本机真实的 hooks / Claude / LSP 配置既不会被读取，更不会被执行；
 *  - PATH → /usr/bin:/bin：lsp 的默认候选（typescript-language-server 等）不可
 *    解析 → 不启动任何真实语言服务器；hook 命令所需的 bash/cat 仍可用；
 *  - 测试里的 hook 配置写在临时项目 .claude/settings.json，命令只做无害操作
 *    （cat 重定向到临时文件）。
 *
 * 覆盖：
 *  - 3 个扩展一起加载时 CLI 正常启动，getChannelCapabilities 里
 *    rules-engine / hooks / lsp 可用；
 *  - rules-engine.getSnapshot、lsp.getStatus、lsp.getActiveLanguages、
 *    hooks.hooks.getStatus / getSkippedRules / getConfig 的回复形状与
 *    fork-realnames 夹具一致（getConfig 在隔离环境下为空快照）；
 *  - hooks.hooks.setEnabled → getStatus.enabled 跟着变 → 还原；
 *  - 配置一条无害 UserPromptSubmit hook（cat 落盘 stdin），跑一轮真实 turn
 *    （不需要工具调用），断言 stdin 文件被写、getLog 能看到执行记录；
 *  - rules-engine：隔离规则目录放一条规则 → getSnapshot 的 injectedRuleNames /
 *    计数能看到它；
 *  - lsp.setMode → getStatus.mode 跟着变 → 还原；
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
const EXTENSION_DIR = path.join(repoRoot, "extensions");
const EXTENSION_ENTRIES = ["rules-engine", "pi-hooks", "lsp"].map((name) =>
  path.join(EXTENSION_DIR, name, "index.ts"),
);
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && EXTENSION_ENTRIES.every((entry) => existsSync(entry));

interface MockModelServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-extb4-live-${label}-`));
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
    id: `extb4-it-${Date.now()}`,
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

/** 轮询直到谓词成立（agent turn 是异步的，channel 查询需要等待）。 */
async function pollUntil<T>(
  fn: () => Promise<T>,
  pred: (value: T) => boolean,
  label: string,
  timeoutMs = 90_000,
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
  "ext-b4 三扩展 live（真实 CLI + fd3 桥 + 隔离 HOME/PATH）",
  () => {
    let mock: MockModelServer;
    let mockModule: { startMockModelServer: () => Promise<MockModelServer> };
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let client: UpstreamRpcClient;
    let hookStdinFile: string;

    beforeAll(async () => {
      mockModule = (await import(
        pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
      )) as { startMockModelServer: () => Promise<MockModelServer> };
      mock = await mockModule.startMockModelServer();
      root = makeWorkDir("main");
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });

      // rules-engine：隔离规则目录（.rules-config.json 显式指到临时目录，
      // 不读用户 ~/.claude/rules 等真实目录），放一条无条件规则
      const rulesDir = path.join(projectPath, "rules");
      mkdirSync(rulesDir, { recursive: true });
      writeFileSync(
        path.join(rulesDir, "live-always.md"),
        [
          "---",
          "description: Live isolation rule",
          "---",
          "# Live Always",
          "",
          "Always answer politely.",
        ].join("\n"),
      );
      writeFileSync(
        path.join(projectPath, ".rules-config.json"),
        JSON.stringify({ dirs: { project: [rulesDir] } }),
      );

      // pi-hooks：一条无害 UserPromptSubmit hook —— 把 stdin JSON 落盘到临时项目
      // 里（在 prompt 提交时触发，不依赖工具调用；PreToolUse 链路由单测覆盖）
      hookStdinFile = path.join(projectPath, "hook-stdin.json");
      mkdirSync(path.join(projectPath, ".claude"), { recursive: true });
      writeFileSync(
        path.join(projectPath, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: `cat > "${hookStdinFile}"` }],
              },
            ],
          },
        }),
      );

      // lsp：不写任何 lsp 配置；PATH 收紧后默认候选不可解析 → 不启动语言服务器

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
        extraArgs: ["-ne", ...EXTENSION_ENTRIES.flatMap((entry) => ["-e", entry])],
        readyTimeoutMs: 120_000,
      });
      await client.start();
      trackClient(client);
      // 等 fd3 hello 通告把三个 channel 都注册上来
      try {
        await pollUntil(
          async () => {
            const caps = (await client.getChannelCapabilities()) as {
              channels: Record<string, { available: boolean }>;
            };
            return [
              caps.channels["rules-engine"]?.available === true,
              caps.channels["hooks"]?.available === true,
              caps.channels["lsp"]?.available === true,
            ];
          },
          (flags) => flags.every(Boolean),
          "fd3 hello registration of rules-engine/hooks/lsp",
          120_000,
        );
      } catch (err: unknown) {
        console.log("[ext-b4-live] CLI stdout tail:\n", client.getStdout().slice(-3000));
        console.log("[ext-b4-live] CLI stderr tail:\n", client.getStderr().slice(-3000));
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

    it("3 个扩展一起加载：getChannelCapabilities 里 rules-engine / hooks / lsp 可用", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<string, { available: boolean; reason: string | null }>;
      };
      expect(caps.backend).toBe("upstream");
      for (const name of ["rules-engine", "hooks", "lsp"]) {
        expect(caps.channels[name]?.available).toBe(true);
        expect(caps.channels[name]?.reason).toContain("registered via bridge");
      }
      const stderr = client.getStderr();
      expect(stderr).not.toMatch(/Failed to load extension/i);
    }, 60_000);

    it("只读探测：回复形状与 fork-realnames 夹具一致", async () => {
      // rules-engine.getSnapshot → {cacheTTL, conditionalCount, injectedRuleNames:[...], lifecycleLog:[], loadedAt, matchHistory:[], rules:[...], totalRules, type:"snapshot", unconditionalCount}
      const snapshot = (await callWhenRegistered(client, "rules-engine", "getSnapshot", {})) as {
        cacheTTL: number;
        conditionalCount: number;
        injectedRuleNames: string[];
        lifecycleLog: unknown[];
        loadedAt: number;
        matchHistory: unknown[];
        rules: Array<{
          name: string;
          globs: string[];
          isUnconditional: boolean;
          severity: string;
          source: string;
          title: string;
          filePath: string;
          scope: string;
        }>;
        totalRules: number;
        type: string;
        unconditionalCount: number;
      };
      expect(snapshot.type).toBe("snapshot");
      expect(snapshot.cacheTTL).toBeTypeOf("number");
      expect(Array.isArray(snapshot.injectedRuleNames)).toBe(true);
      expect(Array.isArray(snapshot.lifecycleLog)).toBe(true);
      expect(Array.isArray(snapshot.matchHistory)).toBe(true);
      expect(Array.isArray(snapshot.rules)).toBe(true);
      expect(snapshot.totalRules).toBeTypeOf("number");
      expect(snapshot.unconditionalCount).toBeTypeOf("number");
      expect(snapshot.conditionalCount).toBeTypeOf("number");
      expect(snapshot.loadedAt).toBeTypeOf("number");

      // lsp.getStatus → {mode:"edit_write", servers:[], state:string}
      const lspStatus = (await callWhenRegistered(client, "lsp", "getStatus", {})) as {
        mode: string;
        servers: unknown[];
        state: string;
      };
      expect(lspStatus.mode).toBe("edit_write");
      expect(Array.isArray(lspStatus.servers)).toBe(true);
      expect(typeof lspStatus.state).toBe("string");

      // lsp.getActiveLanguages → {languages:[]}
      const languages = (await callWhenRegistered(client, "lsp", "getActiveLanguages", {})) as {
        languages: string[];
      };
      expect(languages).toEqual({ languages: [] });

      // hooks.hooks.getStatus → {enabled:boolean}
      const hooksStatus = (await callWhenRegistered(client, "hooks", "hooks.getStatus", {})) as {
        enabled: boolean;
      };
      expect(hooksStatus.enabled).toBe(true);

      // hooks.hooks.getSkippedRules → {skipped:[]}
      const skipped = (await callWhenRegistered(client, "hooks", "hooks.getSkippedRules", {})) as {
        skipped: unknown[];
      };
      expect(skipped).toEqual({ skipped: [] });

      // hooks.hooks.getConfig → 隔离环境（配置在 beforeAll 已写入，但 reload 是
      // 事件驱动的，首次探测仍是启动时加载的空快照）：对比形状不对比内容
      const config = (await callWhenRegistered(client, "hooks", "hooks.getConfig", {})) as {
        entries: unknown[];
        ruleStats: unknown[];
        totalExecutions: number;
        configSnapshot: {
          runtimeEnabled: boolean;
          skippedRules: unknown[];
          sources: Array<{ path: string; scope: string; exists: boolean; disabled: boolean }>;
          events: unknown[];
        };
      };
      expect(Array.isArray(config.entries)).toBe(true);
      expect(Array.isArray(config.ruleStats)).toBe(true);
      expect(config.totalExecutions).toBeTypeOf("number");
      expect(config.configSnapshot.runtimeEnabled).toBe(true);
      expect(Array.isArray(config.configSnapshot.skippedRules)).toBe(true);
      expect(Array.isArray(config.configSnapshot.events)).toBe(true);
      expect(Array.isArray(config.configSnapshot.sources)).toBe(true);
      for (const source of config.configSnapshot.sources) {
        expect(typeof source.path).toBe("string");
        expect(typeof source.scope).toBe("string");
        expect(typeof source.exists).toBe("boolean");
        expect(typeof source.disabled).toBe("boolean");
      }
    }, 120_000);

    it("hooks.setEnabled → getStatus.enabled 跟着变 → 还原", async () => {
      const off = (await callWhenRegistered(client, "hooks", "hooks.setEnabled", {
        enabled: false,
      })) as {
        enabled: boolean;
      };
      expect(off.enabled).toBe(false);
      await pollUntil(
        async () =>
          (await callWhenRegistered(client, "hooks", "hooks.getStatus", {})) as {
            enabled: boolean;
          },
        (status) => status.enabled === false,
        "hooks.getStatus.enabled=false",
      );
      const on = (await callWhenRegistered(client, "hooks", "hooks.setEnabled", {
        enabled: true,
      })) as {
        enabled: boolean;
      };
      expect(on.enabled).toBe(true);
      await pollUntil(
        async () =>
          (await callWhenRegistered(client, "hooks", "hooks.getStatus", {})) as {
            enabled: boolean;
          },
        (status) => status.enabled === true,
        "hooks.getStatus.enabled=true (restored)",
      );
    }, 60_000);

    it("lsp.setMode → getStatus.mode 跟着变 → 还原", async () => {
      const set = (await callWhenRegistered(client, "lsp", "lsp.setMode", {
        mode: "disabled",
      })) as {
        ok: boolean;
        mode?: string;
      };
      expect(set.ok).toBe(true);
      expect(set.mode).toBe("disabled");
      await pollUntil(
        async () => (await callWhenRegistered(client, "lsp", "getStatus", {})) as { mode: string },
        (status) => status.mode === "disabled",
        "lsp.getStatus.mode=disabled",
      );
      const restore = (await callWhenRegistered(client, "lsp", "lsp.setMode", {
        mode: "edit_write",
      })) as {
        ok: boolean;
        mode?: string;
      };
      expect(restore.ok).toBe(true);
      expect(restore.mode).toBe("edit_write");
      await pollUntil(
        async () => (await callWhenRegistered(client, "lsp", "getStatus", {})) as { mode: string },
        (status) => status.mode === "edit_write",
        "lsp.getStatus.mode=edit_write (restored)",
      );
    }, 60_000);

    it("rules-engine：隔离规则目录的规则出现在 getSnapshot（注入名单 + 计数）", async () => {
      const snapshot = (await callWhenRegistered(client, "rules-engine", "getSnapshot", {})) as {
        injectedRuleNames: string[];
        totalRules: number;
        unconditionalCount: number;
        conditionalCount: number;
        rules: Array<{ name: string; source: string }>;
      };
      expect(snapshot.injectedRuleNames).toContain("live-always");
      expect(snapshot.totalRules).toBe(1);
      expect(snapshot.unconditionalCount).toBe(1);
      expect(snapshot.conditionalCount).toBe(0);
      expect(snapshot.rules[0]?.source).toBe(path.join(projectPath, "rules"));
    }, 60_000);

    it("无害 UserPromptSubmit hook：真实 turn 提交后 stdin 文件被写、getLog 有执行记录", async () => {
      // 跑一轮真实 turn（hook 在 prompt 提交时触发，不依赖工具调用）
      await client.prompt("hello hooks");
      const deadline = Date.now() + 120_000;
      for (;;) {
        if (existsSync(hookStdinFile)) break;
        if (Date.now() > deadline) throw new Error("hook stdin file never written");
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      const stdin = JSON.parse(readFileSync(hookStdinFile, "utf-8")) as Record<string, unknown>;
      expect(stdin.hook_event_name).toBe("UserPromptSubmit");
      expect(stdin.cwd).toBe(projectPath);
      expect((stdin.tool_input as Record<string, unknown>)?.prompt).toBe("hello hooks");

      const log = (await pollUntil(
        async () =>
          (await callWhenRegistered(client, "hooks", "hooks.getLog", {})) as {
            entries: Array<{ event: string; decision: string; source: string; exitCode: number }>;
          },
        (data) => data.entries.some((entry) => entry.event === "UserPromptSubmit"),
        "hooks.getLog UserPromptSubmit entry",
      )) as {
        entries: Array<{ event: string; decision: string; source: string; exitCode: number }>;
      };
      const entry = log.entries.find((item) => item.event === "UserPromptSubmit");
      expect(entry?.decision).toBe("allow");
      expect(entry?.source).toBe("project");
      expect(entry?.exitCode).toBe(0);
    }, 180_000);
  },
);

describe("ext-b4 live 进程清理", () => {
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
