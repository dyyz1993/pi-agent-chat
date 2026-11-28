/**
 * @vitest-environment node
 *
 * remote-agent-child 模拟链路集成测试：fake `ssh` 启动器（test/integration/
 * remote/fixtures/fake-ssh.cjs，经 PATH 注入）把"远程命令"在本机以隔离远端环境
 * （独立 HOME + 临时远端根目录）执行，`-R` 转发用本机 TCP 回连模拟。
 *
 * 真实验证：
 *  - ssh 启动命令模板拼装（远端 CLI 在"远端 HOME"下启动，RPC 帧经 ssh stdio 往返）；
 *  - 桥 TCP 传输：远端扩展（remote-ssh 等全量扩展包）按 PI_AGENT_CHAT_BRIDGE 经
 *    fake ssh 的 -R 转发连回 app，hello / channel call（getStatus）全链路；
 *  - 真实 turn（本地假模型，远端 CLI 经 127.0.0.1 访问）：会话文件落在"远端根目录"，
 *    本地只留 remote-session-mirror 的镜像；
 *  - ssh-command 工具覆盖探针：remote-ssh 扩展 configure 后，上游内置 read 工具被
 *    同名覆盖（真实 CLI 的 registry 优先级），工具执行经 fake ssh 的第二种形态
 *    （`ssh host -- <command>`）路由到远端文件；bash 经 compat provider 槽路由。
 *
 * 不验证（如实）：真实网络 SSH、认证、远端 node/OS 差异、bootstrap 上传（scp/tar
 * 分支）——见汇报里的用户验收步骤。
 *
 * 隔离：HOME/PI_CODING_AGENT_DIR 全部指向临时目录（isolatedCliEnv + fake remote
 * HOME）；进程清理只按本测试 spawn 记下的 PID（shim PID + 远端 CLI PID 经 shim
 * SIGKILL 兜底）；轮询用 waitForCondition（上限写死）。
 */
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer, type Server as NetServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { attachRemoteSessionMirror, getRemoteChildSessionDir } from "../../../src/shared/agent/remote-session-mirror";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";
import { waitForCondition } from "../../helpers/extensions/wait-for-condition";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const EXTENSION_DIR = path.join(repoRoot, "extensions");
const FAKE_SSH_SHIM = path.join(repoRoot, "test/integration/remote/fixtures/fake-ssh.cjs");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(path.join(EXTENSION_DIR, "remote-ssh/index.ts"));

// ── 本地假模型（OpenAI 兼容 SSE；标记路由到工具调用）──────────────────────

interface ModelServer {
  baseUrl: string;
  calls: Array<{ index: number; userTexts: string[]; toolTexts: string[] }>;
  close: () => Promise<void>;
}

function lastUserText(messages: Array<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") continue;
    const content = messages[i].content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((block) =>
          block && typeof block === "object" && (block as { type?: string }).type === "text"
            ? ((block as { text?: string }).text ?? "")
            : "",
        )
        .join("");
    }
  }
  return "";
}

function textChunk(id: string, model: string, delta: Record<string, unknown>, finish: string | null) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

async function startMockModelServer(): Promise<ModelServer> {
  const calls: ModelServer["calls"] = [];
  const server: Server = createHttpServer((req, res) => {
    void (async () => {
      try {
        if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
          return;
        }
        if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${req.url}` } }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const last = messages.at(-1);
        const userText = lastUserText(messages);
        calls.push({
          index: calls.length,
          userTexts: messages.filter((m) => m.role === "user").slice(-16).map((m) => lastUserText([m]).slice(0, 4000)),
          // 工具结果（role:"tool"）原文（read/bash 探针断言用）
          toolTexts: messages
            .filter((m) => m.role === "tool")
            .map((m) =>
              typeof m.content === "string"
                ? m.content.slice(0, 4000)
                : Array.isArray(m.content)
                  ? m.content
                      .map((block) =>
                        block && typeof block === "object" && (block as { text?: string }).type === "text"
                          ? ((block as { text?: string }).text ?? "")
                          : "",
                      )
                      .join("")
                  : "",
            ),
        });
        const model = typeof body.model === "string" ? body.model : "mock-1";
        const id = `chatcmpl-remote-${Math.random().toString(36).slice(2, 8)}`;
        let toolCall: { name: string; arguments: Record<string, unknown> } | null = null;
        if (last?.role !== "tool") {
          if (userText.includes("READPROBE")) {
            toolCall = { name: "read", arguments: { path: path.join(remoteProject, "note.txt") } };
          } else if (userText.includes("RSHBASH")) {
            toolCall = { name: "bash", arguments: { command: "printf 'remote-bash-%s' \"$PI_TEST_FAKE_REMOTE\"", description: "remote bash probe" } };
          }
        }
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const write = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        write(textChunk(id, model, { role: "assistant", content: "" }, null));
        if (toolCall) {
          write(
            textChunk(
              id,
              model,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${Math.random().toString(36).slice(2, 8)}`,
                    type: "function",
                    function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
                  },
                ],
              },
              null,
            ),
          );
          write(textChunk(id, model, {}, "tool_calls"));
        } else {
          const text = last?.role === "tool" ? "The tool ran. Final answer." : "Hello from mock model.";
          write(textChunk(id, model, { content: text }, null));
          write(textChunk(id, model, {}, "stop"));
        }
        write({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [] });
        res.end();
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ── 远端环境与假 ssh ─────────────────────────────────────────────────────

const workDirs: string[] = [];
const spawnedShimPids: number[] = [];

function makeDir(root: string): string {
  mkdirSync(root, { recursive: true });
  workDirs.push(root);
  return root;
}

async function reserveFreePort(): Promise<number> {
  // bind(0) 拿一个空闲端口后立刻释放：给 fake-ssh 的 -R 绑定用（有竞态，概率极低）
  const server: NetServer = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (err: Error) => reject(err));
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface FakeRemoteEnv {
  fakeSshBinDir: string;
  remoteHome: string;
  remoteAgentDir: string;
  remoteProject: string;
  remoteCwd: string;
}

let remoteProject = "";

function setupFakeRemote(root: string, mockBaseUrl: string): FakeRemoteEnv {
  const fakeSshBinDir = makeDir(path.join(root, "bin"));
  const shimTarget = path.join(fakeSshBinDir, "ssh");
  // 启动器壳：node <shim.cjs> "$@"（PATH 上第一个 ssh）
  writeFileSync(shimTarget, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SSH_SHIM}" "$@"\n`);
  chmodSync(shimTarget, 0o755);

  const remoteHome = makeDir(path.join(root, "remote-home"));
  const remoteAgentDir = makeDir(path.join(remoteHome, "agent-resources"));
  writeFileSync(path.join(remoteAgentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(remoteAgentDir, "models.json"),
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
  const remoteProjectDir = makeDir(path.join(root, "remote-project"));
  remoteProject = remoteProjectDir;
  execFileSync("git", ["init", "-q"], { cwd: remoteProjectDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: remoteProjectDir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: remoteProjectDir });
  writeFileSync(path.join(remoteProjectDir, "note.txt"), "remote-marker-from-fake-host\n");
  return {
    fakeSshBinDir,
    remoteHome,
    remoteAgentDir,
    remoteProject: remoteProjectDir,
    remoteCwd: remoteProjectDir,
  };
}

function makeLocalSide(root: string): { localHome: string; localAgentDir: string; localProject: string; localSessionPath: string; sessionId: string } {
  const localHome = makeDir(path.join(root, "local-home"));
  const localAgentDir = makeDir(path.join(root, "local-agent"));
  const localProject = makeDir(path.join(root, "local-project"));
  const sessionsDir = makeDir(path.join(localAgentDir, "sessions", "--bucket--"));
  const sessionId = `remote-it-${Date.now()}`;
  const localSessionPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  writeFileSync(
    localSessionPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: localProject,
    })}\n`,
  );
  return { localHome, localAgentDir, localProject, localSessionPath, sessionId };
}


describe.skipIf(!UPSTREAM_AVAILABLE)("remote-agent-child 模拟链路（fake ssh + TCP 桥 + 假模型）", () => {
  let mock: ModelServer;
  let root: string;
  let fake: FakeRemoteEnv;
  let local: ReturnType<typeof makeLocalSide>;
  let client: UpstreamRpcClient;

  let savedPath: string | undefined;
  const savedFakeEnv: Array<[string, string | undefined]> = [];

  beforeAll(async () => {
    // remote-session-mirror / 工具操作都通过 PATH 解析 `ssh`：本套件全部走 fake ssh。
    // mirror 的 execFile 继承测试进程 env，所以 fake-ssh 的远端环境也要对测试进程生效。
    savedPath = process.env.PATH;
    mock = await startMockModelServer();
    root = makeDir(mkdtempSync(path.join(tmpdir(), "pi-remote-child-live-")));
    fake = setupFakeRemote(root, mock.baseUrl);
    local = makeLocalSide(root);

    process.env.PATH = `${fake.fakeSshBinDir}:${savedPath ?? ""}`;
    for (const [key, value] of [
      ["FAKE_SSH_REMOTE_HOME", fake.remoteHome],
      ["FAKE_SSH_BIN_DIR", fake.fakeSshBinDir],
      ["FAKE_SSH_BRIDGE_TARGET", ""],
    ] as const) {
      savedFakeEnv.push([key, process.env[key]]);
      process.env[key] = value || undefined;
    }
    const bridgeRemotePort = await reserveFreePort();
    const bridgeLocalPort = await reserveFreePort();
    const cliEnv = isolatedCliEnv(root, local.localAgentDir, {
      PATH: `${fake.fakeSshBinDir}:${process.env.PATH ?? ""}`,
      // fake-ssh 的 -R 转发目标（app 侧桥监听端口；见 fixtures/fake-ssh.cjs）
      FAKE_SSH_BRIDGE_TARGET: `127.0.0.1:${bridgeLocalPort}`,
      FAKE_SSH_REMOTE_HOME: fake.remoteHome,
      FAKE_SSH_BIN_DIR: fake.fakeSshBinDir,
    });
    client = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: local.localProject,
      sessionId: local.sessionId,
      sessionDir: getRemoteChildSessionDir({ remotePiAgentDir: fake.remoteAgentDir }),
      extraArgs: [
        "-ne",
        // RSHBASH 探针需要 bash-ext（provider.bash 路由）与 remote-ssh 同进程共存
        "-e", path.join(EXTENSION_DIR, "bash-ext", "index.ts"),
        "-e", path.join(EXTENSION_DIR, "remote-ssh", "index.ts"),
      ],
      env: cliEnv,
      remoteSsh: {
        target: "tester@fake-host",
        remoteShell: "sh -lc",
        remoteNodePath: process.execPath,
        remoteCliPath: UPSTREAM_CLI,
        remoteCwd: fake.remoteCwd,
        env: {
          PI_CODING_AGENT_DIR: fake.remoteAgentDir,
          PI_RUNTIME_KIND: "remote-agent-child",
        },
        bridgePort: bridgeRemotePort,
        bridgeLocalPort,
      },
      readyTimeoutMs: 180_000,
    });
    await client.start();
    const pid = client.getProcessSnapshot().pid;
    if (pid) spawnedShimPids.push(pid);

    // 远端会话镜像（真实 app 由 process-manager 接线；这里手动挂同一实现）
    attachRemoteSessionMirror({
      client,
      runtime: {
        kind: "remote-agent-child",
        source: "env",
        remoteProject: null,
        target: "tester@fake-host",
        remoteCwd: fake.remoteCwd,
        shell: "sh -lc",
      },
      sessionId: local.sessionId,
      localProjectPath: local.localProject,
      localSessionPath: local.localSessionPath,
    });
  }, 240_000);

  afterAll(async () => {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    for (const [key, value] of savedFakeEnv.splice(0)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await client?.stop().catch(() => {});
    for (const pid of spawnedShimPids.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
    await mock?.close();
    // 收尾按 PID 兜底后清理临时目录
    for (const dir of workDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("starts over the fake ssh transport and registers channels over the TCP bridge", async () => {
    // hello 经 fake ssh 的 -R 转发到达：remote-ssh channel 可调用（TCP 桥全链路）
    const status = await waitForCondition(async () => {
      try {
        return (await client.channel("remote-ssh").call("getStatus", {}, 5_000)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }, 120_000, "remote-ssh channel over TCP bridge");
    expect(status).toMatchObject({ enabled: false, configured: false });

    // RPC 就绪 + 会话归属远端
    const state = (await client.rawSend({ type: "get_state" })) as {
      success: boolean;
      data?: { sessionFile?: string; sessionId?: string };
    };
    expect(state.success).toBe(true);
    expect(state.data?.sessionId).toBe(local.sessionId);
    expect(state.data?.sessionFile ?? "").toContain(fake.remoteAgentDir);
  }, 180_000);

  it("runs a real turn with the fake model and mirrors the session to the local side", async () => {
    const events = await client.promptAndWait("hello from the local app", undefined, 180_000);
    const assistantTexts = events
      .filter((event) => event.type === "message_end" && (event.message as { role?: string })?.role === "assistant")
      .map((event) => {
        const message = event.message as { content?: Array<{ type: string; text?: string }> };
        return (message.content ?? [])
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("");
      });
    expect(assistantTexts.join("\n")).toContain("Hello from mock model.");

    // 会话文件落在远端扁平 sessions 目录（上游文件名带时间戳前缀，按 id 匹配）
    const remoteSessionsDir = getRemoteChildSessionDir({ remotePiAgentDir: fake.remoteAgentDir }) ?? "";
    const findRemoteSessionFile = (): string | null => {
      try {
        const names = readdirSync(remoteSessionsDir).filter(
          (name) => name.endsWith(".jsonl") && name.includes(local.sessionId),
        );
        return names.length > 0 ? path.join(remoteSessionsDir, names[0]) : null;
      } catch {
        return null;
      }
    };
    await waitForCondition(
      () => {
        const file = findRemoteSessionFile();
        if (!file) return false;
        try {
          const content = readFileSync(file, "utf-8");
          return content.includes("hello from the local app") && content.includes("Hello from mock model.");
        } catch {
          return false;
        }
      },
      60_000,
      "remote session file written",
    );
    await waitForCondition(
      () => {
        try {
          const content = readFileSync(local.localSessionPath, "utf-8");
          return content.includes("Hello from mock model.") && content.includes(local.localProject);
        } catch {
          return false;
        }
      },
      60_000,
      "local mirror updated (cwd normalized to local project)",
    );
    // 镜像里的 header cwd 已归一化成本地项目路径（remote-session-mirror 语义）
    // 镜像里的 header cwd 已归一化成本地项目路径（remote-session-mirror 语义）
    const header = readFileSync(local.localSessionPath, "utf-8").split("\n")[0];
    expect(JSON.parse(header)).toMatchObject({ id: local.sessionId, cwd: local.localProject });
  }, 240_000);

  it("overrides the read tool via remote-ssh and executes it over the fake ssh (ssh-command probe)", async () => {
    // hello 注册完成（远端扩展经 TCP 桥通告）后才调 configure
    await waitForCondition(async () => {
      try {
        const caps = (await client.getChannelCapabilities()) as { channels?: Record<string, { available?: boolean }> };
        return caps.channels?.["remote-ssh"]?.available === true;
      } catch {
        return false;
      }
    }, 60_000, "remote-ssh channel available (bridge hello)");

    // configure（persist:false，不写远端项目 .pi/）
    const configured = (await client
      .channel("remote-ssh")
      .call(
        "configure",
        {
          persist: false,
          host: "fake-host",
          remoteCwd: fake.remoteCwd,
          localCwd: local.localProject,
        },
        30_000,
      )) as { ok: boolean };
    expect(configured.ok).toBe(true);

    // 真实 turn：假模型发起 read 工具调用 → 同名覆盖生效（真实 CLI registry）→
    // 远端 cat 经 fake ssh 第二形态执行 → 工具结果（远端 marker）到达模型。
    await client.promptAndWait("READPROBE", undefined, 180_000);
    await waitForCondition(
      () =>
        mock.calls.some((call) => call.toolTexts.some((text) => text.includes("remote-marker-from-fake-host"))),
      30_000,
      "remote marker reached the model via the overridden read tool",
    );
  }, 240_000);

  it("routes bash through the compat provider slot to the remote host", async () => {
    await client.promptAndWait("RSHBASH", undefined, 180_000);
    // bash-ext provider 分支 → remote-ssh operations.bash → fake ssh 执行 →
    // 远端环境变量 PI_TEST_FAKE_REMOTE=1（shim 注入）出现在工具结果里。
    await waitForCondition(
      () =>
        mock.calls.some((call) => call.toolTexts.some((text) => text.includes("remote-bash-1"))),
      30_000,
      "remote bash output reached the model",
    );
  }, 240_000);

  it("stops cleanly: shim and remote CLI exit by tracked pid", async () => {
    const pid = client.getProcessSnapshot().pid;
    expect(pid).toBeTruthy();
    await client.stop();
    await waitForCondition(
      () => {
        try {
          process.kill(pid!, 0);
          return false;
        } catch {
          return true;
        }
      },
      30_000,
      "fake ssh shim exited after stop()",
    );
  }, 60_000);
});
