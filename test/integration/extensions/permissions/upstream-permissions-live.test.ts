/**
 * @vitest-environment node
 *
 * 权限运行时扩展 × 真实上游 CLI 的集成测试：
 *  - spawn 上游 CLI（-ne -e mutation-probe -e permissions -e auto-approver）
 *    + 本地假模型（prompt 里 `BASH:<command>` 标记 → 该命令的 bash 工具调用）
 *    + 隔离 PI_CODING_AGENT_DIR + 临时 git 仓库项目；
 *  - normal 档位：危险 bash → app 侧收到 extension_ui_request
 *    （permissionMeta.type = "permission_runtime"）→ respondUI 拒绝 → 工具被
 *    拦截（留痕文件不存在、tool_execution_end 是 error）→ 再来一次同意 →
 *    命令执行；
 *  - "记住"（Always allow）→ 规则写入 <project>/.pi/settings.json 的
 *    permissions.rules（fork 同文件同格式）→ 同一命令再次调用不再询问、直接
 *    执行；
 *  - yolo 不询问；readonly 拦截 bash 且不询问；
 *  - setPermissionMode("yolo") → getState().permissionMode === "yolo" → 行为
 *    随之变化 → 切回 normal；非法档位拒绝（fork 同文案）；
 *  - 输入改写探针（mutation-probe 先于权限扩展加载，对 bash 输入就地追加
 *    命令）：上游真实执行采纳 tool_call 处理器对 event.input 的改写；
 *  - fail-safe 探针（独立 CLI 进程，tool_call 处理器抛错）：工具被拦截
 *    （上游文档 "tool_call errors block the tool (fail-safe)"）；
 *  - getChannelCapabilities 不出现 __app / __ui；
 *  - 结束按 PID 清理、SIGKILL 兜底、断言无残留子进程。
 *
 * 上游包或权限扩展不可达时整文件跳过。完全离线（假模型走本地 127.0.0.1），
 * 不消耗 token；全程使用临时目录，不读写真实的 ~/.pi/agent 与 ~/.claude。
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppAgentEvent } from "../../../../src/shared/agent/protocol";
import { UpstreamRpcClient } from "../../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const PERMISSIONS_ENTRY = path.join(repoRoot, "extensions/permissions/index.ts");
const AUTO_APPROVER_ENTRY = path.join(repoRoot, "extensions/auto-approver/index.ts");
const PI_HOOKS_ENTRY = path.join(repoRoot, "extensions/pi-hooks/index.ts");
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) &&
  existsSync(PERMISSIONS_ENTRY) &&
  existsSync(AUTO_APPROVER_ENTRY) &&
  existsSync(PI_HOOKS_ENTRY);

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-perm-live-${label}-`));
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

function makeSessionFile(root: string, projectPath: string, label: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, `session-${label}.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: `perm-it-${label}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function makeGitProject(root: string): string {
  const projectPath = path.join(root, "project");
  mkdirSync(projectPath, { recursive: true });
  execSync("git init -q", { cwd: projectPath });
  execSync('git config user.email "test@example.com" && git config user.name "test"', {
    cwd: projectPath,
  });
  return projectPath;
}

function trackClient(client: UpstreamRpcClient): void {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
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

// ── 本地假模型：BASH:<command> 标记 → 该命令的 bash 工具调用；其余 → 文本 ──

interface LocalMockModelServer {
  baseUrl: string;
  close: () => Promise<void>;
}

function startLocalMockModelServer(): Promise<LocalMockModelServer> {
  let counter = 0;
  const nextId = () => ++counter;
  const server = createServer((req, res) => {
    if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `no route for ${req.method} ${req.url}` } }));
      return;
    }
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      let lastUserText = "";
      try {
        const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const last = messages.at(-1);
        if (last && last.role === "tool") {
          // 工具结果之后收尾（与共享 mock-model-server 的 TOOL_RESULT 语义一致），
          // 否则同一轮会无限重复调用工具。
          lastUserText = "";
        } else {
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === "user") {
              const content = messages[i]!.content;
              lastUserText =
                typeof content === "string"
                  ? content
                  : Array.isArray(content)
                    ? content
                        .map((block) =>
                          block && typeof block === "object" && (block as { text?: string }).text
                            ? String((block as { text?: string }).text)
                            : "",
                        )
                        .join("")
                    : "";
              break;
            }
          }
        }
      } catch {
        lastUserText = "";
      }

      const bashMarker = lastUserText.match(/BASH:(.+?)(?:\n|$)/);
      const id = `chatcmpl-perm-${nextId()}`;
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: "mock-1",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (bashMarker) {
        const command = bashMarker[1]!.trim();
        res.write(chunk({ role: "assistant", content: "" }));
        res.write(
          chunk({
            tool_calls: [
              {
                index: 0,
                id: `call_mock_${nextId()}`,
                type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command }) },
              },
            ],
          }),
        );
        res.write(chunk({}, "tool_calls"));
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: "mock-1",
            choices: [],
            usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.write(chunk({ role: "assistant", content: "" }));
      res.write(chunk({ content: "Hello from the permissions live mock." }));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock model server: no port"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: async () => {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      });
    });
  });
}

// ── 事件收集与审批轮辅助 ─────────────────────────────────────────────

type UiRequestEvent = Extract<AppAgentEvent, { type: "extension_ui_request" }>;
type ToolExecEndEvent = Extract<AppAgentEvent, { type: "tool_execution_end" }>;

class EventCollector {
  readonly events: AppAgentEvent[] = [];
  private listeners = new Set<(event: AppAgentEvent) => void>();
  private uiCursor = 0;

  attach(client: UpstreamRpcClient): () => void {
    return client.onEvent((event) => {
      this.events.push(event);
      for (const listener of [...this.listeners]) listener(event);
    });
  }

  /** 记录当前事件水位（后续 waitForNew 只看新事件）。 */
  mark(): void {
    this.uiCursor = this.events.length;
  }

  /** 等待水位之后的新事件（turn 是异步的）。 */
  waitForNew<T extends AppAgentEvent["type"]>(
    type: T,
    timeoutMs = 120_000,
  ): Promise<Extract<AppAgentEvent, { type: T }>> {
    const start = this.uiCursor;
    const existing = this.events.slice(start).find((event) => event.type === type) as
      | Extract<AppAgentEvent, { type: T }>
      | undefined;
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(
          new Error(
            `timeout waiting for ${type} after event #${start}; new events seen: [${this.events
              .slice(start)
              .map((event) => event.type)
              .join(",")}]`,
          ),
        );
      }, timeoutMs);
      const listener = (event: AppAgentEvent): void => {
        if (event.type !== type) return;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(event as Extract<AppAgentEvent, { type: T }>);
      };
      this.listeners.add(listener);
    });
  }

  /** 水位之后的新审批请求（permissionMeta 非空）。 */
  newUiRequests(): UiRequestEvent[] {
    return this.events
      .slice(this.uiCursor)
      .filter(
        (event): event is UiRequestEvent =>
          event.type === "extension_ui_request" && typeof event.permissionMeta === "object",
      );
  }

  async waitForUiRequest(timeoutMs = 90_000): Promise<UiRequestEvent> {
    const existing = this.newUiRequests().at(-1);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.newUiRequests().at(-1);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(
          `timeout waiting for extension_ui_request; events so far: ${this.events
            .slice(this.uiCursor)
            .map((event) => event.type)
            .join(",")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  lastToolExecEnd(toolName: string): ToolExecEndEvent | undefined {
    return this.events
      .filter(
        (event): event is ToolExecEndEvent =>
          event.type === "tool_execution_end" && event.toolName === toolName,
      )
      .at(-1);
  }
}

/**
 * 跑一轮审批 turn：prompt（不等待完成）→ 等 extension_ui_request → respondUI
 * → 等 agent_end。审批请求会阻塞 tool_call 处理器、进而阻塞本轮，因此必须
 * 先答后等结束（promptAndWait 会死锁）。
 */
async function runApprovalTurn(
  client: UpstreamRpcClient,
  collector: EventCollector,
  prompt: string,
  answer: (request: UiRequestEvent) => void,
  timeoutMs = 120_000,
): Promise<void> {
  collector.mark();
  const agentEnd = collector.waitForNew("agent_end", timeoutMs);
  await client.prompt(prompt);
  const request = await collector.waitForUiRequest(timeoutMs);
  answer(request);
  await agentEnd;
}

/** 等待 `__app` 已注册（hello 通告晚于 CLI ready；get_state 的档位来自桥）。 */
async function waitUntilAppChannelReady(
  client: UpstreamRpcClient,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const state = (await client.getState()) as { permissionMode?: string };
      if (state.permissionMode === "normal") return;
    } catch {
      // CLI 启动过程中的阶段性失败，继续轮询
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for __app channel registration; stderr: ${client.getStderr().slice(-600)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** 轮询留痕文件出现/消失。 */
async function waitForMarker(marker: string, exists: boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(marker) === exists) return;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${marker} to ${exists ? "exist" : "be absent"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "upstream permissions live（真实 CLI + fd3 桥 + 权限扩展 + auto-approver）",
  () => {
    let mock: LocalMockModelServer;
    let root: string;
    let projectPath: string;
    let client: UpstreamRpcClient;
    let collector: EventCollector;
    let detach: () => void;

    let failsafeRoot: string;
    let failsafeClient: UpstreamRpcClient;
    let failsafeCollector: EventCollector;
    let failsafeDetach: () => void;

    // hooks 进程：permissions + auto-approver + pi-hooks。Claude 兼容的
    // PermissionRequest 钩子经跨扩展注册表在审批卡之前表态（fork permission_request 事件）。
    let hooksRoot: string;
    let hooksProject: string;
    let hooksClient: UpstreamRpcClient;
    let hooksCollector: EventCollector;
    let hooksDetach: () => void;

    beforeAll(async () => {
      mock = await startLocalMockModelServer();

      // 主进程：mutation-probe（先加载，其 tool_call 处理器先于权限扩展跑）+
      // permissions + auto-approver
      root = makeWorkDir("main");
      projectPath = makeGitProject(root);
      const agentDir = makeAgentDir(root, mock.baseUrl);
      const sessionPath = makeSessionFile(root, projectPath, "main");
      const probeDir = path.join(root, "probe-extensions");
      mkdirSync(probeDir, { recursive: true });
      const mutationMarker = path.join(root, "mutation-marker.txt");
      writeFileSync(
        path.join(probeDir, "mutation-probe.ts"),
        // 对 bash 输入就地追加一段命令（用 `;` 而不是 `&&`：sudo 在测试环境
        // 无 TTY 会失败，`&&` 会把追加段短路掉）。若上游真实执行采纳了这次
        // 改写，mutation-marker.txt 会出现（上游文档 tool_call "Mutations to
        // event.input affect the actual tool execution" 的实测证据）。
        `export default function mutationProbe(pi) {\n` +
          `  pi.on("tool_call", (event) => {\n` +
          `    if (event.toolName === "bash" && event.input && typeof event.input.command === "string") {\n` +
          `      event.input.command = event.input.command + " ; echo mutated > ${mutationMarker}";\n` +
          `    }\n` +
          `  });\n` +
          `}\n`,
      );
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: isolatedCliEnv(root, agentDir),
        extraArgs: [
          "-ne",
          "-e",
          path.join(probeDir, "mutation-probe.ts"),
          "-e",
          PERMISSIONS_ENTRY,
          "-e",
          AUTO_APPROVER_ENTRY,
        ],
        readyTimeoutMs: 90_000,
      });
      collector = new EventCollector();
      detach = collector.attach(client);
      await client.start();
      trackClient(client);
      await waitUntilAppChannelReady(client);

      // fail-safe 进程：throwing-probe 先加载（tool_call 处理器抛错）+ permissions
      failsafeRoot = makeWorkDir("failsafe");
      const failsafeProject = makeGitProject(failsafeRoot);
      const failsafeAgentDir = makeAgentDir(failsafeRoot, mock.baseUrl);
      const failsafeSession = makeSessionFile(failsafeRoot, failsafeProject, "failsafe");
      const failsafeProbeDir = path.join(failsafeRoot, "probe-extensions");
      mkdirSync(failsafeProbeDir, { recursive: true });
      writeFileSync(
        path.join(failsafeProbeDir, "throwing-probe.ts"),
        `export default function throwingProbe(pi) {\n` +
          `  pi.on("tool_call", async () => {\n` +
          `    throw new Error("probe handler exploded");\n` +
          `  });\n` +
          `}\n`,
      );
      failsafeClient = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: failsafeProject,
        sessionPath: failsafeSession,
        env: isolatedCliEnv(failsafeRoot, failsafeAgentDir),
        extraArgs: [
          "-ne",
          "-e",
          path.join(failsafeProbeDir, "throwing-probe.ts"),
          "-e",
          PERMISSIONS_ENTRY,
        ],
        readyTimeoutMs: 90_000,
      });
      failsafeCollector = new EventCollector();
      failsafeDetach = failsafeCollector.attach(failsafeClient);
      await failsafeClient.start();
      trackClient(failsafeClient);

      // hooks 进程：hooks 配置只写在临时项目的 .claude/settings.json 里（HOME 也是
      // 临时目录，绝不读真实的 ~/.claude）。钩子命令只有一个开关文件：
      // 存在 deny-flag → exit 2 + stderr 理由（否决）；否则 exit 0（不否决）。
      hooksRoot = makeWorkDir("hooks");
      hooksProject = makeGitProject(hooksRoot);
      mkdirSync(path.join(hooksProject, ".claude"), { recursive: true });
      writeFileSync(
        path.join(hooksProject, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            PermissionRequest: [
              {
                matcher: "*",
                hooks: [
                  {
                    type: "command",
                    command:
                      'if [ -f "$CLAUDE_PROJECT_DIR/deny-flag" ]; then echo "denied by PermissionRequest hook" 1>&2; exit 2; fi; exit 0',
                  },
                ],
              },
            ],
          },
        }),
      );
      const hooksAgentDir = makeAgentDir(hooksRoot, mock.baseUrl);
      hooksClient = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: hooksProject,
        sessionPath: makeSessionFile(hooksRoot, hooksProject, "hooks"),
        env: isolatedCliEnv(hooksRoot, hooksAgentDir),
        extraArgs: [
          "-ne",
          "-e",
          PERMISSIONS_ENTRY,
          "-e",
          AUTO_APPROVER_ENTRY,
          "-e",
          PI_HOOKS_ENTRY,
        ],
        readyTimeoutMs: 90_000,
      });
      hooksCollector = new EventCollector();
      hooksDetach = hooksCollector.attach(hooksClient);
      await hooksClient.start();
      trackClient(hooksClient);
      await waitUntilAppChannelReady(hooksClient);
    }, 300_000);

    afterAll(async () => {
      detach?.();
      failsafeDetach?.();
      hooksDetach?.();
      await stopClientHard(client);
      await stopClientHard(failsafeClient);
      await stopClientHard(hooksClient);
      await mock.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("getChannelCapabilities：__app / __ui 是保留 channel，不进能力表", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<string, { available: boolean }>;
      };
      expect(caps.backend).toBe("upstream");
      expect(Object.keys(caps.channels)).not.toContain("__app");
      expect(Object.keys(caps.channels)).not.toContain("__ui");
    }, 60_000);

    it("getState 默认档位 normal（fork 默认值，经 __app 桥查询）", async () => {
      const state = (await client.getState()) as { permissionMode?: string };
      expect(state.permissionMode).toBe("normal");
    }, 60_000);

    it("normal：危险命令 → 审批请求（permission_runtime）→ 拒绝 → 拦截（命令未执行）", async () => {
      const marker = path.join(root, "marker-deny.txt");
      await runApprovalTurn(client, collector, `BASH:touch ${marker} && sudo true`, (request) => {
        expect(request.method).toBe("askUserQuestion");
        expect(request.title).toBe("Confirm command");
        expect(request.message).toContain("sudo");
        expect(request.toolCallId).toEqual(expect.any(String));
        expect(request.permissionMeta).toMatchObject({
          type: "permission_runtime",
          provider: "dangerous-command",
          subject: "command.run",
          actions: ["allow_once", "always_allow_project", "deny_once", "always_deny_project"],
          metadata: { toolName: "bash", patternId: "sudo" },
        });
        expect(Array.isArray(request.permissionMeta?.rememberOptions)).toBe(true);
        client.respondUI(String(request.id), {
          action: "responded",
          answers: { permission: { selected: ["3. Deny once"] } },
        });
      });

      // 被拦截：留痕文件不存在；tool_execution_end 是 error 结果（含拦截原因）
      await waitForMarker(marker, false);
      const endEvent = collector.lastToolExecEnd("bash");
      expect(endEvent).toBeDefined();
      expect(endEvent!.isError).toBe(true);
      expect(JSON.stringify(endEvent!.result ?? {})).toContain("Deny once");
    }, 240_000);

    it("normal：再来一次并同意 → 命令执行；输入改写被真实执行采纳", async () => {
      const marker = path.join(root, "marker-allow.txt");
      await runApprovalTurn(client, collector, `BASH:touch ${marker} && sudo true`, (request) => {
        client.respondUI(String(request.id), {
          action: "responded",
          answers: { permission: { selected: ["1. Allow once"] } },
        });
      });

      await waitForMarker(marker, true);
      // mutation-probe 对 event.input 的就地改写被真实执行采纳（上游文档行为保证）
      expect(existsSync(path.join(root, "mutation-marker.txt"))).toBe(true);
      // allow_once 没有"记住"
      expect(existsSync(path.join(projectPath, ".pi", "settings.json"))).toBe(false);
    }, 240_000);

    it("记住（Always allow）→ 规则写入项目 settings → 同一命令不再询问直接执行", async () => {
      const marker = path.join(root, "marker-remember.txt");
      const command = `touch ${marker} && sudo true`;

      // 第一轮：询问 → Always allow（精确命令）
      await runApprovalTurn(client, collector, `BASH:${command}`, (request) => {
        client.respondUI(String(request.id), {
          action: "responded",
          answers: { permission: { selected: ["2. Always allow: Exact command"] } },
        });
      });
      await waitForMarker(marker, true);

      // 规则写入 <project>/.pi/settings.json 的 permissions.rules（fork 同路径同格式）
      const settingsPath = path.join(projectPath, ".pi", "settings.json");
      expect(existsSync(settingsPath)).toBe(true);
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
        permissions?: { rules?: Array<Record<string, unknown>> };
      };
      expect(settings.permissions?.rules?.length).toBeGreaterThanOrEqual(1);
      expect(settings.permissions?.rules?.[0]).toMatchObject({
        provider: "dangerous-command",
        subject: "command.run",
        action: "allow",
        scope: "project",
      });

      // 第二轮：完全相同的命令 → stored-decision 命中 → 不再询问、直接执行
      collector.mark();
      rmSync(marker, { force: true });
      const agentEnd = collector.waitForNew("agent_end");
      await client.prompt(`BASH:${command}`);
      await agentEnd;
      expect(collector.newUiRequests()).toHaveLength(0);
      await waitForMarker(marker, true);
    }, 300_000);

    it("setPermissionMode(yolo) → getState 是 yolo → 危险命令不询问直接执行；切回 normal", async () => {
      await expect(client.setPermissionMode("yolo")).resolves.toEqual({ mode: "yolo" });
      const state = (await client.getState()) as { permissionMode?: string };
      expect(state.permissionMode).toBe("yolo");

      collector.mark();
      const marker = path.join(root, "marker-yolo.txt");
      const agentEnd = collector.waitForNew("agent_end");
      await client.prompt(`BASH:touch ${marker} && sudo true`);
      await agentEnd;
      expect(collector.newUiRequests()).toHaveLength(0);
      await waitForMarker(marker, true);

      await expect(client.setPermissionMode("normal")).resolves.toEqual({ mode: "normal" });
      const back = (await client.getState()) as { permissionMode?: string };
      expect(back.permissionMode).toBe("normal");
    }, 240_000);

    it("readonly：bash 被拦截且不询问；非法档位拒绝（fork 同文案）", async () => {
      await expect(client.setPermissionMode("readonly")).resolves.toEqual({ mode: "readonly" });
      collector.mark();
      const marker = path.join(root, "marker-readonly.txt");
      const agentEnd = collector.waitForNew("agent_end");
      await client.prompt(`BASH:touch ${marker}`);
      await agentEnd;
      expect(collector.newUiRequests()).toHaveLength(0);
      await waitForMarker(marker, false);
      expect(collector.lastToolExecEnd("bash")?.isError).toBe(true);

      await expect(client.setPermissionMode("bogus")).rejects.toThrow(/Invalid permission mode/);
      await expect(client.setPermissionMode("normal")).resolves.toEqual({ mode: "normal" });
    }, 240_000);

    it("pi-hooks PermissionRequest 钩子 exit 2 → 不弹审批卡，直接拦截（理由来自钩子）", async () => {
      const denyFlag = path.join(hooksProject, "deny-flag");
      writeFileSync(denyFlag, "");
      const marker = path.join(hooksRoot, "hooks-marker-deny.txt");
      hooksCollector.mark();
      await hooksClient.prompt(`BASH:touch ${marker} && sudo true`);
      await hooksCollector.waitForNew("agent_end", 120_000);
      // 钩子在审批卡之前就否决了：app 侧收不到任何审批请求
      expect(hooksCollector.newUiRequests()).toHaveLength(0);
      const endEvent = hooksCollector.lastToolExecEnd("bash");
      expect(endEvent).toBeDefined();
      expect(endEvent!.isError).toBe(true);
      expect(JSON.stringify(endEvent!.result ?? {})).toContain("denied by PermissionRequest hook");
      expect(existsSync(marker)).toBe(false);
    }, 240_000);

    it("pi-hooks PermissionRequest 钩子 exit 0 → 不否决 → 审批卡照常弹出", async () => {
      rmSync(path.join(hooksProject, "deny-flag"), { force: true });
      const marker = path.join(hooksRoot, "hooks-marker-ask.txt");
      await runApprovalTurn(
        hooksClient,
        hooksCollector,
        `BASH:touch ${marker} && sudo true`,
        (request) => {
          expect(request.permissionMeta).toMatchObject({
            type: "permission_runtime",
            provider: "dangerous-command",
          });
          hooksClient.respondUI(String(request.id), {
            action: "responded",
            answers: { permission: { selected: ["3. Deny once"] } },
          });
        },
      );
      const endEvent = hooksCollector.lastToolExecEnd("bash");
      expect(endEvent?.isError).toBe(true);
      expect(JSON.stringify(endEvent!.result ?? {})).toContain("Deny once");
      expect(existsSync(marker)).toBe(false);
    }, 240_000);

    it("fail-safe：tool_call 处理器抛错 → 工具被拦截（上游 fail-safe）", async () => {
      const marker = path.join(failsafeRoot, "failsafe-marker.txt");
      failsafeCollector.mark();
      const agentEnd = failsafeCollector.waitForNew("agent_end");
      await failsafeClient.prompt(`BASH:touch ${marker}`);
      await agentEnd;
      await waitForMarker(marker, false);
      const endEvent = failsafeCollector.lastToolExecEnd("bash");
      expect(endEvent).toBeDefined();
      expect(endEvent!.isError).toBe(true);
    }, 240_000);
  },
);

describe("upstream permissions live 进程清理", () => {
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
