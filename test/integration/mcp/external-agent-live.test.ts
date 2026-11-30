/**
 * @vitest-environment node
 *
 * 代验收 M1 / M2（施工图 §4.2）："外部 Agent"经 MCP 用本 app。
 *
 * 外部 Agent = **上游 pi 的 print 模式**（`--mode json --print`）——它自带的是真正的 MCP 客户端实现
 * （stdio 传输、工具命名 mcp__<server>__<tool>、按 inputSchema 调用），和本仓库的代码无关；
 * 模型 = 脚本化假模型（test/helpers/mock-model.ts 的 ACCEPT: 场景），按对话里已有的工具结果决定下一步：
 *   M1：sessions_list → session_create → send(TOOLCALL) → 回报 "ACCEPT-M1-DONE …"
 *   M2：session_create → send(DANGEROUS，不等待) → status 轮询到权限请求 → respond_ui 允许一次
 *       → status 轮询到收尾 → messages → 回报 "ACCEPT-M2-DONE …"（被审批放行的命令真的执行了）
 *
 * 隔离：外部 pi 用全新的 HOME / PI_CODING_AGENT_DIR（只有指向假模型的 models.json 和指向本 app
 * MCP server 的 mcp.json，不借用用户真实的 ~/.pi/agent）；app server 经 startTestServer 起。
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import {
  FINAL_TEXT,
  MOCK_MODEL,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../helpers/mock-model";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const MCP_ENTRY = path.join(repoRoot, "cli/mcp-server.mjs");
const ADMIN_TOKEN = "ext-agent-admin-token-8e51";
const MCP_SERVER_NAME = "pi-agent-chat";
// 上游 pi 给 MCP 工具起名：mcp__<server>__<tool>，server 名里的 "-" 换成 "_"（第一次跑就栽在这：写成带连字符的，一直 "not found"）
const MCP_TOOL = `mcp__${MCP_SERVER_NAME.replace(/[^a-zA-Z0-9_]/g, "_")}__`;

interface JsonEvent {
  type: string;
  toolName?: string;
  isError?: boolean;
  message?: { role?: string; content?: unknown; text?: string };
  [key: string]: unknown;
}

interface ExternalRun {
  code: number | null;
  events: JsonEvent[];
  stderr: string;
  stdout: string;
}

const tempDirs: string[] = [];
const spawned: ChildProcess[] = [];

/** 跑一次外部 pi（print 模式，JSON 事件流），收齐事件 */
function runExternalAgent(options: {
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<ExternalRun> {
  const proc = spawn(
    process.execPath,
    [
      UPSTREAM_CLI,
      "--mode",
      "json",
      "--print",
      "--no-session",
      "--model",
      MOCK_MODEL,
      options.prompt,
    ],
    { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  spawned.push(proc);
  let stdout = "";
  let stderr = "";
  proc.stdout!.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  proc.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(
        new Error(
          `external agent timed out after ${options.timeoutMs}ms\nstderr:\n${stderr.slice(-800)}`,
        ),
      );
    }, options.timeoutMs);
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      const events = stdout
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line) as JsonEvent);
      resolve({ code, events, stderr, stdout });
    });
  });
}

function toolCallsOf(run: ExternalRun): Array<{ name: string; isError: boolean }> {
  return run.events
    .filter((e) => e.type === "tool_execution_end")
    .map((e) => ({ name: String(e.toolName), isError: e.isError === true }));
}

/**
 * 代验收留证据：设了 PI_ACCEPTANCE_EVIDENCE_DIR 就把外部 Agent 的完整事件流和 stderr 落到那里
 * （CI 不设，不写任何东西）。
 */
function keepEvidence(label: string, run: ExternalRun): void {
  const dir = process.env.PI_ACCEPTANCE_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `external-agent-${label}.events.jsonl`), run.stdout);
  writeFileSync(path.join(dir, `external-agent-${label}.stderr.log`), run.stderr);
}

function finalTextOf(run: ExternalRun): string {
  const last = [...run.events]
    .reverse()
    .find((e) => e.type === "message_end" && e.message?.role === "assistant");
  const content = last?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : "",
      )
      .join("");
  }
  return "";
}

describe.skipIf(!existsSync(UPSTREAM_CLI))(
  "external agent (upstream pi print mode) drives the app over MCP",
  () => {
    let server: TestServerResult;
    let mock: MockModel;
    let projectDir: string;
    let extRoot: string;
    let extAgentDir: string;
    let env: Record<string, string>;
    /** 两个场景的完整输出，最后一个用例统一断言 token 没泄漏 */
    const runs: ExternalRun[] = [];

    beforeAll(async () => {
      server = await startTestServer({ authToken: ADMIN_TOKEN });
      projectDir = path.join(server.tmpDir, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(path.join(projectDir, "README.md"), "# external agent\n");
      mock = await startMockModel({ projectPath: projectDir });
      pointAgentDirAtMock(server.agentDir, mock.baseUrl);

      // 外部 pi 的隔离环境：全新 HOME + agent 目录，不借用任何真实配置
      extRoot = mkdtempSync(path.join(tmpdir(), "pi-ext-agent-"));
      tempDirs.push(extRoot);
      extAgentDir = path.join(extRoot, "agent");
      mkdirSync(extAgentDir, { recursive: true });
      pointAgentDirAtMock(extAgentDir, mock.baseUrl);
      writeFileSync(
        path.join(extAgentDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            [MCP_SERVER_NAME]: {
              command: process.execPath,
              args: [MCP_ENTRY],
              cwd: projectDir,
              env: {
                PI_CHAT_URL: `ws://127.0.0.1:${server.port}`,
                PI_CHAT_TOKEN: ADMIN_TOKEN,
                PI_CHAT_RUN_TIMEOUT: "60000",
              },
              exposure: "direct",
            },
          },
        }),
      );
      env = isolatedCliEnv(extRoot, extAgentDir, {
        PATH: process.env.PATH ?? "",
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        LANG: process.env.LANG ?? "en_US.UTF-8",
      });
    }, 60_000);

    afterAll(async () => {
      for (const proc of spawned) {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
      await stopTestServer(server);
      await mock.close();
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    it("M1: list sessions → create a session → send a task → report the answer", async () => {
      const run = await runExternalAgent({
        prompt:
          "ACCEPT:M1 list the pi-agent-chat sessions, create one, send the task and report back",
        cwd: projectDir,
        env,
        timeoutMs: 120_000,
      });
      runs.push(run);
      keepEvidence("m1", run);
      expect(
        run.code,
        `stderr:\n${run.stderr.slice(-800)}\nevents:\n${run.stdout.slice(-1200)}`,
      ).toBe(0);

      // 外部 Agent 经 MCP 依次调了三个工具，全部成功
      expect(
        toolCallsOf(run),
        `stderr:\n${run.stderr.slice(-800)}\nevents:\n${run.stdout.slice(-1500)}`,
      ).toEqual([
        { name: `${MCP_TOOL}sessions_list`, isError: false },
        { name: `${MCP_TOOL}session_create`, isError: false },
        { name: `${MCP_TOOL}send`, isError: false },
      ]);
      const report = finalTextOf(run);
      expect(report).toContain("ACCEPT-M1-DONE");
      expect(report).toContain("outcome=done");
      expect(report).toContain(`answer=${FINAL_TEXT}`);

      // app 侧：会话文件真的落了盘，里面是外部 Agent 发的任务和工具输出
      const sessionId = report.match(/session=([0-9a-f-]{36})/)?.[1];
      expect(sessionId).toBeTruthy();
      const sessionsRoot = path.join(server.agentDir, "sessions");
      const sessionFile = (
        readdirSync(sessionsRoot, { recursive: true, encoding: "utf-8" }) as string[]
      ).find((f) => f.endsWith(`${sessionId}.jsonl`));
      expect(sessionFile).toBeTruthy();
      const content = readFileSync(path.join(sessionsRoot, sessionFile!), "utf8");
      expect(content).toContain("TOOLCALL please run the echo");
      expect(content).toContain("mock-tool-ran");
    }, 150_000);

    it("M2: the permission request shows up via status, the agent answers with respond_ui, and the approved command runs", async () => {
      // 被审批放行的命令是 `rm -rf ./scratch-dir`：先放一个目录进去，放行后它应当消失
      const scratch = path.join(projectDir, "scratch-dir");
      mkdirSync(scratch, { recursive: true });
      writeFileSync(path.join(scratch, "keep.txt"), "to be removed if the permission is granted\n");

      const run = await runExternalAgent({
        prompt:
          "ACCEPT:M2 create a session, dispatch the cleanup task without waiting, handle whatever comes up and report",
        cwd: projectDir,
        env,
        timeoutMs: 120_000,
      });
      runs.push(run);
      keepEvidence("m2", run);
      expect(
        run.code,
        `stderr:\n${run.stderr.slice(-800)}\nevents:\n${run.stdout.slice(-1200)}`,
      ).toBe(0);

      const names = toolCallsOf(run).map((c) => c.name.replace(MCP_TOOL, ""));
      expect(names[0]).toBe("session_create");
      expect(names[1]).toBe("send");
      expect(names).toContain("status");
      expect(names).toContain("respond_ui");
      expect(names.at(-1)).toBe("messages");
      expect(toolCallsOf(run).every((c) => !c.isError)).toBe(true);
      // send 是排队模式（不等收尾），所以之后必须靠 status 才知道有权限请求
      expect(names.indexOf("respond_ui")).toBeGreaterThan(names.indexOf("status"));
      expect(names.indexOf("respond_ui")).toBeLessThan(names.lastIndexOf("status"));

      const report = finalTextOf(run);
      expect(report).toContain("ACCEPT-M2-DONE");
      expect(report).toContain("responded=true");
      expect(report).toContain("queued=queued");
      expect(report).toContain(`answer=${FINAL_TEXT}`);
      expect(existsSync(scratch), "approved command should have run").toBe(false);
    }, 150_000);

    it("the admin token never reaches the external agent's stderr or event stream", () => {
      expect(runs.length).toBe(2);
      for (const run of runs) {
        expect(run.stderr).not.toContain(ADMIN_TOKEN);
        expect(run.stdout).not.toContain(ADMIN_TOKEN);
      }
    });
  },
);
