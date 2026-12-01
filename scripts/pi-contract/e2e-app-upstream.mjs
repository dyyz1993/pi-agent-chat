#!/usr/bin/env node
/**
 * upstream 后端 app 级 E2E —— 零 token 全链路验证（缺省后端，不设 PI_BACKEND）。
 *
 * 自带编排：隔离端口 + 假模型服务 + 隔离 PI_APP_CONFIG_DIR / PI_CODING_AGENT_DIR /
 * LOG_DIR，拉起 `bun src/server.ts`，按 AGENTS.md "WebSocket RPC 端到端测试方法"
 * 走 session.create → agent.start（订阅 agent.event）→ agent.send →
 * 轮询 agent.getFullMessages → agent.stop，并断言流式事件到达与
 * upstream 能力表（壳模式）生效。
 *
 * 用法：node scripts/pi-contract/e2e-app-upstream.mjs [--keep]
 * 环境变量：E2E_DEBUG=1 打印原始帧；KEEP=1 保留现场目录。
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import WebSocket from "ws";

import { startMockModelServer } from "./mock-model-server.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const UPSTREAM_CLI = path.join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);

const READY_TIMEOUT_MS = 60_000;
const PROMPT_TIMEOUT_MS = 120_000;

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

async function findFreePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function waitTcpReady(url, timeoutMs, label) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const response = await fetch(url);
        if (response) {
          resolve();
          return;
        }
      } catch {
        // 未就绪，继续轮询
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`${label} not ready within ${timeoutMs}ms`));
        return;
      }
      setTimeout(attempt, 500);
    };
    attempt();
  });
}

let msgId = 0;
const pending = new Map();
const eventFrames = [];

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (process.env.E2E_DEBUG === "1") {
        console.log("RAW<<", data.toString().slice(0, 200));
      }
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else if (msg.type === "event") {
        eventFrames.push(msg);
      }
    });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    setTimeout(() => reject(new Error("ws connect timeout")), 10_000);
  });
}

function rpc(ws, method, params, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    const id = `e2e-${++msgId}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timeout`));
    }, timeout);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    ws.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

const agentEventOfType = (type) =>
  eventFrames
    .filter((f) => f.eventType === "agent.event")
    .map((f) => f.payload?.event)
    .find((event) => event?.type === type);

async function waitForAgentEvent(type, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const found = agentEventOfType(type);
    if (found) return found;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `agent.event ${label || type} not seen within ${timeoutMs}ms; got: ${[
          ...new Set(
            eventFrames
              .filter((f) => f.eventType === "agent.event")
              .map((f) => f.payload?.event?.type),
          ),
        ].join(",")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 只看 cursor 之后、属于某个会话的 agent.event（回滚 / 多会话场景用）。 */
async function waitForSessionEventAfter(cursor, sessionId, type, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const found = eventFrames
      .slice(cursor)
      .find(
        (f) =>
          f.eventType === "agent.event" &&
          (f.payload?.sessionId === sessionId || f.metadata?.sessionId === sessionId) &&
          f.payload?.event?.type === type,
      );
    if (found) return found;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for ${label} (${type}) after event #${cursor}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      keep: { type: "boolean", default: false },
      // --warm-pool：不关预热进程池，追加一段"预热进程被收养"的验证（见文件末尾）
      "warm-pool": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log("usage: node scripts/pi-contract/e2e-app-upstream.mjs [--keep] [--warm-pool]");
    process.exit(0);
  }
  if (!existsSync(UPSTREAM_CLI)) {
    console.error(`upstream CLI not found: ${UPSTREAM_CLI} (bun install first)`);
    process.exit(2);
  }

  const port = await findFreePort();
  const token = `upstream-e2e-${Date.now()}`;
  const testDir = path.join(tmpdir(), `pi-upstream-app-e2e-${Date.now()}`);
  const agentDir = path.join(testDir, "agentdir");
  const appConfigDir = path.join(testDir, "appconfig");
  const projectPath = path.join(testDir, "project");
  const logDir = path.join(testDir, "logs");
  // 隔离 HOME：pi-hooks（ext-b4）读 ~/.claude、~/.pi/agent 下的 hooks 配置并在
  // 事件触发时执行命令；lsp 读 ~/.pi/lsp.json。空 HOME 保证两者都不可达。
  const isolatedHome = path.join(testDir, "home");
  for (const dir of [agentDir, appConfigDir, projectPath, logDir, isolatedHome]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(path.join(projectPath, "README.md"), "# upstream e2e\n");
  // --warm-pool：预先写好"上次打开的标签页"，server 启动时的预热才有对象可预热
  if (values["warm-pool"]) {
    writeFileSync(
      path.join(appConfigDir, "config.json"),
      JSON.stringify({
        openTabs: [{ id: "tab-boot", name: "project", path: projectPath }],
        activeTabId: "tab-boot",
      }),
    );
  }

  // 用户态资源：两个技能 + 一个用户扩展。技能各自注册一条斜杠命令（source
  // "skill"，sourceInfo.path 指向自己的 SKILL.md）；用户扩展带一个工具和一条命令。
  // 真实环境里 get_extensions 出过两个问题——每个技能被列成一条"扩展"、自带扩展的
  // 工具被滤空——空 HOME 复现不了前一个，所以这里照样种上。
  const plantedSkills = ["pdf-tools", "release-notes"];
  for (const name of plantedSkills) {
    const skillDir = path.join(agentDir, "skills", name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${name}\ndescription: planted by the app e2e (${name})\n---\n\n# ${name}\n\nDoes nothing; only here to be discovered.\n`,
    );
  }
  // 用户扩展目录 = <PI_CODING_AGENT_DIR>/extensions（上游 CLI 自己发现；app 不再显式扫）
  const userExtDir = path.join(agentDir, "extensions", "user-ext");
  mkdirSync(userExtDir, { recursive: true });
  writeFileSync(
    path.join(userExtDir, "index.ts"),
    [
      "export default function userExt(pi) {",
      '  pi.registerTool({',
      '    name: "user_ext_tool",',
      '    label: "User ext tool",',
      '    description: "planted by the app e2e",',
      '    parameters: { type: "object", properties: {} },',
      "    async execute() {",
      '      return { content: [{ type: "text", text: "user-ext" }], details: {} };',
      "    },",
      "  });",
      '  pi.registerCommand("user-ext-hello", {',
      '    description: "planted by the app e2e",',
      "    async handler() {},",
      "  });",
      "}",
      "",
    ].join("\n"),
  );

  const mock = await startMockModelServer();
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          mock: {
            baseUrl: mock.baseUrl,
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
      },
      null,
      2,
    ),
  );

  const serverLog = path.join(testDir, "server.log");
  const server = spawn("bun", [path.join(REPO_ROOT, "src/server.ts")], {
    cwd: REPO_ROOT,
    env: {
      // 缺省后端路径验证：显式剥掉继承的 PI_BACKEND，证明不设它也能走 upstream
      ...(() => {
        const { PI_BACKEND: _stripped, ...rest } = process.env;
        return rest;
      })(),
      // ext-b4 起 pi-hooks 会读 ~/.claude/settings.json 等 hooks 配置来源并在
      // 对应事件时执行 hook 命令：e2e 必须把 HOME 指到空临时目录，
      // 绝不读取/执行用户真实的 hooks / Claude / LSP 配置。
      HOME: isolatedHome,
      PORT: String(port),
      AUTH_TOKEN: token,
      PI_WARM_POOL: values["warm-pool"] ? "on" : "off",
      PI_APP_CONFIG_DIR: appConfigDir,
      PI_CODING_AGENT_DIR: agentDir,
      LOG_DIR: logDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logStream = [];
  server.stdout.on("data", (chunk) => logStream.push(chunk.toString()));
  server.stderr.on("data", (chunk) => logStream.push(chunk.toString()));

  let ws = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  /** server 日志里每个起来的 CLI 进程的 pid（会话进程 + 预热池待命进程） */
  const cliPids = () =>
    [
      ...new Set(
        [...logStream.join("").matchAll(/CLI ready \{[^\n]*?"pid":(\d+)/g)].map((match) =>
          Number(match[1]),
        ),
      ),
    ];
  const cleanup = async () => {
    if (ws) ws.close();
    // 先等 app server 真的退出（它会顺手停掉会话进程），再删现场目录。以前发完 SIGTERM
    // 就直接 rmSync：CLI 子进程还在往 agentdir 里落最后几行，CI 上撞出过
    // ENOTEMPTY（递归删除边遍历边删，中间冒出新文件）。
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await Promise.race([exited, sleep(3000)]);
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGKILL");
        await Promise.race([exited, sleep(3000)]);
      }
      const how =
        server.exitCode !== null
          ? `exit ${server.exitCode}`
          : server.signalCode !== null
            ? server.signalCode
            : "still running";
      console.log(`cleanup: stopped app server pid=${server.pid} (${how})`);
    }
    // CLI 子进程的 stdin 随 server 一起关了，正常会自己退；还活着的按 pid 收掉。
    // SIGTERM 之后等 2 秒，还不退的补 SIGKILL 并算一条失败的检查：2026-11-28 有两个
    // CLI 子进程没理会 SIGTERM，各自满核空转了 13 个小时（cwd 还在早已删掉的 e2e
    // 临时目录里），而当时的清理只发了一次 SIGTERM 就走了。
    const isAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    };
    for (const pid of cliPids()) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // 已经退出
      }
    }
    let stubborn = cliPids().filter(isAlive);
    for (let waited = 0; stubborn.length > 0 && waited < 2000; waited += 100) {
      await sleep(100);
      stubborn = cliPids().filter(isAlive);
    }
    for (const pid of stubborn) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 刚退出
      }
    }
    ok("CLI children exit on SIGTERM", stubborn.length === 0, stubborn.join(", "));
    await sleep(200);
    mock.close().catch(() => {});
    if (values.keep || process.env.KEEP === "1") {
      console.log(`KEEP=1 → 现场保留: ${testDir}`);
    } else {
      // 带退避重试：子进程的收尾写入可能还在进行
      rmSync(testDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  };

  try {
    await waitTcpReady(`http://127.0.0.1:${port}/`, READY_TIMEOUT_MS, "app server");
    console.log(
      `=== app server ready (port ${port}, backend=default(upstream), pid ${server.pid}) ===`,
    );

    ws = await wsConnect(`ws://127.0.0.1:${port}/ws?token=${token}`);
    ok("ws connect", true);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        id: "sub-agent-event",
        eventType: "agent.event",
        filter: {},
      }),
    );

    // session.create：app 侧先写 v3 会话头
    const created = await rpc(ws, "session.create", { projectPath });
    const sessionId = created.result?.sessionId;
    const sessionPath = created.result?.sessionPath;
    ok("session.create returns id+path", Boolean(sessionId && sessionPath));
    ok(
      "session file with v3 header",
      existsSync(sessionPath) && readFileSync(sessionPath, "utf8").includes('"type":"session"'),
    );

    const serverText = () => logStream.join("");
    /** 启动流程里的收养记录；冷启动不会落这条（进程 pid 以外的唯一证据） */
    const adoptedBy = (sid) =>
      new RegExp(`Warm process adopted for session \\{[^\\n]*"sessionId":"${sid}"`).test(
        serverText(),
      );
    const warmReadyCount = () => (serverText().match(/Warm process ready/g) ?? []).length;
    /** 启动预热就绪时的待命进程数（--warm-pool 下为 1）；后面判断"补位"以它为基线 */
    let bootStandbysReady = 0;
    if (values["warm-pool"]) {
      // 启动预热：server 一起来就给上次活跃的项目预起一个待命进程，第一次 agent.start
      // 之前它应当已经就绪（当天第一次打开会话也走热路径，靠的就是这个）
      const bootDeadline = Date.now() + READY_TIMEOUT_MS;
      while (!serverText().includes("Warm process ready") && Date.now() < bootDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      bootStandbysReady = warmReadyCount();
      ok(
        "warm pool: the standby preforked at server boot is ready before the first agent.start",
        bootStandbysReady >= 1,
      );
    }

    const coldStartMs = Date.now();
    const started = await rpc(ws, "agent.start", { sessionId, projectPath, sessionPath });
    const coldStartDurationMs = Date.now() - coldStartMs;
    ok(
      "agent.start",
      started.result?.status === "started" || started.result?.agentId === sessionId,
      JSON.stringify(started.error ?? started.result),
    );
    if (values["warm-pool"]) {
      // 第一次启动必须收养启动预热的待命进程，而不是冷启动新进程
      const adoptDeadline = Date.now() + READY_TIMEOUT_MS;
      while (!adoptedBy(sessionId) && Date.now() < adoptDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      ok("warm pool: the first session adopts the standby preforked at boot", adoptedBy(sessionId));
      console.log(`timing: first agent.start (boot-preforked standby) = ${coldStartDurationMs} ms`);
    } else {
      console.log(`timing: cold agent.start (new CLI process) = ${coldStartDurationMs} ms`);
    }

    // 上游 CLI spawn + get_state 就绪探测由 createRpcClient 完成；
    // 能力表应立即返回 upstream 全关（壳模式）
    const capabilities = await rpc(ws, "agent.getChannelCapabilities", { sessionId });
    const caps = capabilities.result;
    ok(
      "getChannelCapabilities backend=upstream",
      caps?.backend === "upstream",
      JSON.stringify(caps?.backend),
    );
    // app 自带、经 fd3 桥注册的 channel（按 hello 通告的注册集合给 available）：
    // ext-b2 file-review / file-snapshot，ext-b3 bash（bash-ext 注册的真实名）/
    // loop-scheduler / todo，ext-b4 rules-engine / hooks（pi-hooks 注册的真实名）/
    // lsp，ext-b5a coordinator / subagent（subagent-v2 注册的真实名），ext-b5b
    // learning（无条件注册；app 的 memory.* 方法也走 learning channel，fork 里
    // 不存在名为 memory 的 channel），ext-b5b goal（goal-vendor，空会话也注册），
    // remote-ssh（ssh-command 运行时的工具路由扩展，空会话也注册），resume
    //（run-resume，2026-11-30 新增：中断后续跑，空会话也注册）。
    // 其余 channel 仍应不可用（面板按能力显隐）。todo 不在 ion 时代的静态清单里，
    // 由 upstreamBridgeCapabilities 作为清单外 channel 追加。
    const expectedChannels = [
      "bash",
      "coordinator",
      "file-review",
      "file-snapshot",
      "goal",
      "hooks",
      "learning",
      "loop-scheduler",
      "lsp",
      "remote-ssh",
      "resume",
      "rules-engine",
      "subagent",
      "todo",
    ];
    // hello 帧在 CLI ready 之后由各扩展陆续发来：能力表是异步"长出来"的（真实 app 的
    // 面板按"有则显示"随之出现）。这里等到全部内置扩展注册完再断言（有上限），
    // 避免 agent.start 之后立刻读能力表的竞态造成假失败。
    const availableOf = (result) =>
      Object.entries(result?.channels ?? {})
        .filter(([, c]) => c.available === true)
        .map(([name]) => name)
        .sort();
    const channelDeadline = Date.now() + 30_000;
    let capsResult = caps;
    let capabilityPolls = 1;
    while (
      !expectedChannels.every((name) => availableOf(capsResult).includes(name)) &&
      Date.now() < channelDeadline
    ) {
      await new Promise((r) => setTimeout(r, 200));
      capsResult = (await rpc(ws, "agent.getChannelCapabilities", { sessionId })).result;
      capabilityPolls += 1;
    }
    if (capabilityPolls > 1) {
      console.log(`  ...capability table needed ${capabilityPolls} reads to fill in`);
    }
    const capsValues = Object.values(capsResult?.channels ?? {});
    const availableChannels = availableOf(capsResult);
    ok(
      "channels: the 14 bundled bridge extensions available，其余不可用",
      capsValues.length > 0 &&
        JSON.stringify(availableChannels) === JSON.stringify(expectedChannels) &&
        capsValues.every((c) => typeof c.available === "boolean"),
    );

    const sent = await rpc(ws, "agent.send", { sessionId, content: "hello" });
    ok("agent.send accepted", sent.result?.ok === true, JSON.stringify(sent.error ?? sent.result));

    // 流式事件：agent_start → message_update（fork 形状 cumulative message）→ agent_end → agent_settled
    await waitForAgentEvent("agent_start", PROMPT_TIMEOUT_MS, "agent_start");
    ok("agent.event agent_start", true);
    const update = await waitForAgentEvent("message_update", PROMPT_TIMEOUT_MS, "message_update");
    const updateOk = typeof update?.message === "object" && Array.isArray(update.message?.content);
    ok(
      "message_update carries fork cumulative message",
      updateOk,
      JSON.stringify({
        type: update?.type,
        messageKeys: Object.keys(update?.message ?? {}),
        contentType: Array.isArray(update?.message?.content)
          ? "array"
          : typeof update?.message?.content,
        assistantEvent: update?.assistantMessageEvent?.type,
      }),
    );
    await waitForAgentEvent("message_end", PROMPT_TIMEOUT_MS, "message_end");
    await waitForAgentEvent("agent_end", PROMPT_TIMEOUT_MS, "agent_end");
    await waitForAgentEvent("agent_settled", 30_000, "agent_settled");
    ok("stream reached agent_end + agent_settled", true);

    // 轮询历史（app 直读 JSONL 路径）
    const deadline = Date.now() + PROMPT_TIMEOUT_MS;
    let full = null;
    while (Date.now() < deadline) {
      const response = await rpc(ws, "agent.getFullMessages", { sessionId, sessionPath });
      full = response.result;
      if ((full?.messages?.length ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const messages = full?.messages ?? [];
    ok("getFullMessages >= 2 messages", messages.length >= 2, `got ${messages.length}`);
    const roles = messages.map((m) => m.role);
    ok(
      "history has user+assistant",
      roles.includes("user") && roles.includes("assistant"),
      roles.join(","),
    );
    const assistant = messages.find((m) => m.role === "assistant");
    const assistantText = (assistant?.content ?? [])
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    ok(
      "assistant reply text from mock model",
      assistantText.includes("Hello from mock model"),
      assistantText.slice(0, 80),
    );

    // 插件通知：file-time-guard 的 /file-time-status 命令经 ctx.ui.notify 发
    // fire-and-forget 通知。上游 RPC 以 extension_ui_request{method:"notify"} 上行，
    // 服务端转 agent.notify 广播（filter 为空 = 不按会话过滤），订阅方必须收到。
    ws.send(
      JSON.stringify({
        type: "subscribe",
        id: "sub-agent-notify",
        eventType: "agent.notify",
        filter: {},
      }),
    );
    await new Promise((r) => setTimeout(r, 200));
    const notifyDeadline = Date.now() + PROMPT_TIMEOUT_MS;
    const agentNotify = () =>
      eventFrames
        .filter((f) => f.eventType === "agent.notify")
        .map((f) => f.payload)
        .find((p) => p?.sessionId === sessionId && String(p?.message).includes("文件时间戳检查"));
    await rpc(ws, "agent.send", { sessionId, content: "/file-time-status" });
    while (!agentNotify() && Date.now() < notifyDeadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const notifyPayload = agentNotify();
    ok(
      "extension ctx.ui.notify reaches clients as agent.notify",
      Boolean(notifyPayload) && notifyPayload.notifyType === "info",
      JSON.stringify(notifyPayload ?? [...new Set(eventFrames.map((f) => f.eventType))]),
    );
    // 命令只发通知，不应触发模型调用，也不应把 /file-time-status 当聊天消息
    const afterCommand = await rpc(ws, "agent.getFullMessages", { sessionId, sessionPath });
    ok(
      "slash command did not add chat messages",
      (afterCommand.result?.messages?.length ?? -1) === messages.length,
      `${messages.length} -> ${afterCommand.result?.messages?.length}`,
    );
    await new Promise((r) => setTimeout(r, 500));

    // ── fork 独有 RPC 经 __host 通道的 app 层全链路（handler → 适配器 → fd3 桥 →
    //    extensions/_host）：这些是状态面板 / 设置面板 / 工具栏依赖的只读查询。──
    const panelRpc = async (method, params = {}, check, detailOf) => {
      const response = await rpc(ws, method, { sessionId, ...params });
      const passed = !response.error && check(response.result);
      ok(
        `${method}${passed ? "" : " FAILED"}`,
        passed,
        response.error ? JSON.stringify(response.error).slice(0, 300) : detailOf(response.result),
      );
    };
    // 插件列表 = 实际加载的扩展入口（fork 的 get_extensions 语义）：每个内置扩展目录
    // 一条、路径都在仓库 extensions/ 下；上游内置扩展的实现文件不算插件
    // （真实环境里曾把 25 个扩展列成 145 条）。再加种下去的用户扩展一条；技能不是
    // 扩展，一条都不能出现。下划线开头的目录里只有 _host / _multi-compaction 会被加载
    // （agent-runtime-config 的 BUILTIN_INTERNAL_EXTENSION_NAMES），_compat 是模块、
    // _template 是模板，都不算。
    const LOADED_INTERNAL_DIRS = new Set(["_host", "_multi-compaction"]);
    const bundledExtensionDirs = readdirSync(path.join(REPO_ROOT, "extensions"), {
      withFileTypes: true,
    })
      .filter(
        (entry) => entry.isDirectory() && (!entry.name.startsWith("_") || LOADED_INTERNAL_DIRS.has(entry.name)),
      )
      .map((entry) => entry.name);
    const userExtEntry = (extensions) =>
      extensions.find((extension) => extension.path.includes(`${path.sep}user-ext${path.sep}`));
    await panelRpc(
      "agent.getExtensions",
      {},
      (result) => {
        if (!Array.isArray(result?.extensions)) return false;
        const extensions = result.extensions;
        const user = userExtEntry(extensions);
        return (
          extensions.length === bundledExtensionDirs.length + 1 &&
          extensions.every(
            (extension) =>
              (extension.path.startsWith(path.join(REPO_ROOT, "extensions") + path.sep) &&
                !extension.path.includes("node_modules")) ||
              extension === user,
          ) &&
          !extensions.some((extension) => extension.path.includes(`${path.sep}skills${path.sep}`)) &&
          user !== undefined &&
          user.toolNames.includes("user_ext_tool") &&
          user.commandNames.includes("user-ext-hello") &&
          extensions.some(
            (extension) =>
              extension.path.includes(`${path.sep}bash-ext${path.sep}`) &&
              extension.toolNames.includes("bash"),
          )
        );
      },
      (result) =>
        `${result.extensions?.length} extensions; with tools: ${(result.extensions ?? [])
          .filter((extension) => extension.toolNames.length > 0)
          .map((extension) => path.basename(path.dirname(extension.path)))
          .join(",")}`,
    );
    await panelRpc(
      "agent.getTools",
      {},
      (result) =>
        Array.isArray(result?.tools) && result.tools.every((tool) => typeof tool.name === "string"),
      (result) => `${result.tools.length} extension tools`,
    );
    await panelRpc(
      "agent.getAllTools",
      {},
      (result) =>
        Array.isArray(result?.tools) &&
        ["read", "write", "bash"].every((name) => result.tools.some((tool) => tool.name === name)),
      (result) => `${result.tools.length} tools`,
    );
    await panelRpc(
      "agent.getActiveTools",
      {},
      (result) => Array.isArray(result?.toolNames) && result.toolNames.includes("bash"),
      (result) => `${result.toolNames.length} active`,
    );
    await panelRpc(
      "agent.getSkills",
      {},
      (result) =>
        Array.isArray(result?.skills) &&
        plantedSkills.every((name) => result.skills.some((skill) => skill.name === name)),
      (result) => `${result.skills.length} skills: ${result.skills.map((skill) => skill.name).join(",")}`,
    );
    await panelRpc(
      "agent.getAgents",
      {},
      (result) =>
        Array.isArray(result?.agents) && result.agents.some((agent) => agent.name === "build"),
      (result) => result.agents.map((agent) => agent.name).join(","),
    );
    await panelRpc(
      "agent.getSettings",
      { scope: "global" },
      (result) => result !== null && typeof result === "object" && !Array.isArray(result),
      (result) => `${Object.keys(result).length} keys`,
    );
    await panelRpc(
      "agent.getMcpServers",
      {},
      (result) => Array.isArray(result?.servers),
      (result) => `${result.servers.length} servers`,
    );
    await panelRpc(
      "agent.getModifiedFiles",
      {},
      (result) => Array.isArray(result?.files),
      (result) => `${result.files.length} modified files`,
    );
    await panelRpc(
      "agent.getCommands",
      {},
      (result) =>
        Array.isArray(result) &&
        result.length > 0 &&
        !result.some((command) => command.name === "__host_bootstrap") &&
        // 种下的技能各有斜杠命令、用户扩展的命令也在——它们都真实存在，只是不算扩展
        result.some((command) => command.name === "user-ext-hello") &&
        plantedSkills.every((name) =>
          result.some((command) => command.name === `skill:${name}`),
        ),
      (result) => result.map((command) => command.name).join(","),
    );

    // ── 分支导航 + 回滚预览 + 工具启停（app 层：handler → 适配器 → __host）──
    // 目标条目从会话 JSONL 里取（和 WebSocket RPC 端到端测试方法里的做法一致）
    const readJsonlEntries = () =>
      readFileSync(sessionPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    const firstUserEntry = readJsonlEntries().find(
      (entry) => entry.type === "message" && entry.message?.role === "user",
    );
    const firstAssistantEntry = readJsonlEntries().find(
      (entry) => entry.type === "message" && entry.message?.role === "assistant",
    );
    ok(
      "session entries expose ids for navigation",
      typeof firstUserEntry?.id === "string" && typeof firstAssistantEntry?.id === "string",
    );
    const preview = await rpc(ws, "agent.previewRollback", {
      sessionId,
      targetId: firstAssistantEntry?.id,
    });
    ok(
      "agent.previewRollback returns restored/deleted lists",
      !preview.error &&
        Array.isArray(preview.result?.restored) &&
        Array.isArray(preview.result?.deleted),
      JSON.stringify(preview.error ?? preview.result).slice(0, 240),
    );
    const activeBefore = await rpc(ws, "agent.getActiveTools", { sessionId });
    const withoutBash = (activeBefore.result?.toolNames ?? []).filter((name) => name !== "bash");
    const setActive = await rpc(ws, "agent.setActiveTools", { sessionId, toolNames: withoutBash });
    const activeAfter = await rpc(ws, "agent.getActiveTools", { sessionId });
    ok(
      "agent.setActiveTools round trip",
      !setActive.error &&
        JSON.stringify(activeAfter.result?.toolNames) === JSON.stringify(withoutBash),
      JSON.stringify(setActive.error ?? activeAfter.result).slice(0, 200),
    );
    await rpc(ws, "agent.setActiveTools", { sessionId, toolNames: activeBefore.result.toolNames });

    // 回滚到第一条用户消息（只回滚对话，不回滚文件），然后在这条分支上继续聊
    const rollbackCursor = eventFrames.length;
    const navigated = await rpc(ws, "agent.navigateTree", {
      sessionId,
      targetId: firstUserEntry?.id,
      skipFiles: true,
    });
    ok(
      "agent.navigateTree to the first user message",
      !navigated.error && navigated.result?.cancelled === false,
      JSON.stringify(navigated.error ?? navigated.result).slice(0, 240),
    );
    // fork 语义（extensions/_host 原样照搬）：导航到一条用户消息 = 回到它之前——运行时
    // 的叶子落在它上面的分支点，editorText 把这条消息还回输入框；app 的历史读到目标
    // 为止：助手回复消失，最后一条是那条用户消息。上游会话里的 system 条目不计。
    const nonSystemMessages = (list) => list.filter((m) => m.role !== "system");
    const rolesOf = (list) => list.map((m) => m.role).join(",");
    const textOf = (message) =>
      (Array.isArray(message?.content) ? message.content : [])
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
    const rollbackDeadline = Date.now() + 30_000;
    let rolledBack = null;
    while (Date.now() < rollbackDeadline) {
      const history = await rpc(ws, "agent.getFullMessages", { sessionId, sessionPath });
      rolledBack = history.result?.messages ?? [];
      if (rolesOf(nonSystemMessages(rolledBack)) === "user") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    ok(
      "history is rolled back to the target entry",
      rolesOf(nonSystemMessages(rolledBack)) === "user",
      rolesOf(rolledBack),
    );
    await rpc(ws, "agent.send", { sessionId, content: "hello again after the rollback" });
    await waitForSessionEventAfter(
      rollbackCursor,
      sessionId,
      "agent_end",
      PROMPT_TIMEOUT_MS,
      "turn after rollback",
    );
    await waitForSessionEventAfter(
      rollbackCursor,
      sessionId,
      "agent_settled",
      30_000,
      "settle after rollback",
    );
    const afterRollback = await rpc(ws, "agent.getFullMessages", { sessionId, sessionPath });
    const afterMessages = afterRollback.result?.messages ?? [];
    const afterTurn = nonSystemMessages(afterMessages);
    ok(
      "a new turn on the rolled-back branch works",
      rolesOf(afterTurn) === "user,assistant" &&
        textOf(afterTurn[0]).includes("hello again after the rollback") &&
        textOf(afterTurn[1]).includes("Hello from mock model"),
      `${rolesOf(afterMessages)} | ${textOf(afterTurn[0]).slice(0, 40)}`,
    );

    const state = await rpc(ws, "agent.getState", { sessionId });
    ok(
      "agent.getState idle + permissionMode normal（来自权限扩展的 __app 通道）",
      state.result?.isStreaming === false && state.result?.permissionMode === "normal",
      JSON.stringify(state.result),
    );

    const stopped = await rpc(ws, "agent.stop", { sessionId });
    ok("agent.stop", stopped.result?.ok === true, JSON.stringify(stopped.error));

    // JSONL 落盘（裸聊天的历史真相在 app 会话文件里）
    const jsonl = readFileSync(sessionPath, "utf8").trim().split("\n");
    const entryTypes = jsonl
      .map((line) => {
        try {
          return JSON.parse(line)?.type ?? "";
        } catch {
          return "<malformed>";
        }
      })
      .filter(Boolean);
    ok(
      "session JSONL has message entries",
      entryTypes.filter((t) => t === "message").length >= 3,
      entryTypes.join(","),
    );

    const seenTypes = [
      ...new Set(
        eventFrames.filter((f) => f.eventType === "agent.event").map((f) => f.payload?.event?.type),
      ),
    ];
    console.log(
      `event summary: ${eventFrames.filter((f) => f.eventType === "agent.event").length} agent.event frames (${seenTypes.join(",")})`,
    );

    if (values["warm-pool"]) {
      // ── 预热进程池：server 启动时给上次活跃的项目预起一个待命进程（第一次 agent.start
      //    已经收养了它，见上）；收养之后池子在后台再补一个，下一次启动直接收养
      //    （只做 switchSession，不再 spawn）。这一段验证收养后的进程在上游后端 +
      //    fd3 桥上是完整可用的：事件能到、channel 还在、能聊。──
      /** 日志里每条 "CLI ready" 对应一个真正起来的 CLI 进程 */
      const cliReadyPids = () =>
        [...serverText().matchAll(/CLI ready \{[^\n]*?"pid":(\d+)/g)].map((match) => Number(match[1]));
      // 第一次会话收养了启动预热的待命进程之后，池子会在后台再补一个——以启动时的数量为
      // 基线等它（这段流程走到这里往往已经补完，所以基线不能用"此刻的数量"）
      const warmDeadline = Date.now() + PROMPT_TIMEOUT_MS;
      while (warmReadyCount() <= bootStandbysReady && Date.now() < warmDeadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      ok(
        "warm pool: the pool refilled a standby after the first adoption",
        warmReadyCount() > bootStandbysReady,
        `standbys ready: ${bootStandbysReady} (at boot) -> ${warmReadyCount()}`,
      );

      const readyBefore = cliReadyPids();
      const warmReadyBefore = warmReadyCount();
      const created2 = await rpc(ws, "session.create", { projectPath });
      const sessionId2 = created2.result?.sessionId;
      const sessionPath2 = created2.result?.sessionPath;
      ok("warm pool: second session created", Boolean(sessionId2 && sessionPath2));

      const warmT0 = Date.now();
      const started2 = await rpc(ws, "agent.start", {
        sessionId: sessionId2,
        projectPath,
        sessionPath: sessionPath2,
      });
      const warmStartDurationMs = Date.now() - warmT0;
      ok(
        "warm pool: second session starts on the standby process",
        started2.result?.status === "started" || started2.result?.agentId === sessionId2,
        JSON.stringify(started2.error ?? started2.result),
      );
      // 第二个会话必须是收养了待命进程，而不是冷启动新进程：启动流程里会落下
      // "Warm process adopted for session"（冷启动不会）。不能用"日志里没有新的
      // CLI ready"来判——收养之后池子会按设计立刻在后台补一个待命进程，那条记录
      // 早晚会出现，只差一个等待窗口。
      const adoptDeadline = Date.now() + READY_TIMEOUT_MS;
      while (!adoptedBy(sessionId2) && Date.now() < adoptDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      ok(
        "warm pool: second session adopted the standby instead of spawning a CLI",
        adoptedBy(sessionId2),
        `CLI pids ready before the start: [${readyBefore.join(", ")}]`,
      );
      // 反向对照：一个从未启动过的会话 id 不该匹配——证明上面那条正则不是什么都匹配
      ok(
        "warm pool: negative control — an id that never started has no adoption record",
        !adoptedBy("00000000-0000-0000-0000-000000000000"),
      );
      // 耗时只打印不断言：这台机器同时是 CI 机，负载高时数字没有可比性
      console.log(
        `timing: second agent.start (adopted the refilled standby) = ${warmStartDurationMs} ms`,
      );
      // 待命进程被收养后，池子会在后台再补一个，留给下一次启动
      const refillDeadline = Date.now() + READY_TIMEOUT_MS;
      while (warmReadyCount() === warmReadyBefore && Date.now() < refillDeadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      ok(
        "warm pool: the pool refills a standby after the adoption",
        warmReadyCount() > warmReadyBefore,
        `standbys ready: ${warmReadyBefore} -> ${warmReadyCount()}`,
      );

      // 收养后的进程：channel 仍在（桥在 switchSession 之后照样可用）
      const caps2 = await rpc(ws, "agent.getChannelCapabilities", { sessionId: sessionId2 });
      const available2 = Object.entries(caps2.result?.channels ?? {})
        .filter(([, c]) => c.available === true)
        .map(([name]) => name)
        .sort();
      ok(
        "warm pool: bridge channels survive adoption",
        JSON.stringify(available2) === JSON.stringify(availableChannels),
        JSON.stringify(available2),
      );

      // 收养后的进程：事件能到前端、能聊
      const cursor = eventFrames.length;
      const sessionEvent = (sid, type) =>
        eventFrames
          .slice(cursor)
          .filter((f) => f.eventType === "agent.event")
          .filter(
            (f) =>
              (f.payload?.sessionId === sid || f.metadata?.sessionId === sid) &&
              f.payload?.event?.type === type,
          )
          .find(Boolean);
      await rpc(ws, "agent.send", {
        sessionId: sessionId2,
        content: "hello from the adopted standby",
      });
      const warmEventDeadline = Date.now() + PROMPT_TIMEOUT_MS;
      while (!sessionEvent(sessionId2, "agent_end") && Date.now() < warmEventDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      ok(
        "warm pool: adopted standby streams events for the new session",
        Boolean(sessionEvent(sessionId2, "agent_end")),
        [
          ...new Set(
            eventFrames
              .slice(cursor)
              .filter((f) => f.eventType === "agent.event")
              .map((f) => f.payload?.event?.type),
          ),
        ].join(","),
      );
      const full2 = await rpc(ws, "agent.getFullMessages", {
        sessionId: sessionId2,
        sessionPath: sessionPath2,
      });
      const warmText = (full2.result?.messages ?? [])
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.content ?? [])
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
      ok(
        "warm pool: history of the adopted session is readable",
        (full2.result?.messages ?? []).length >= 2 && warmText.includes("Hello from mock model"),
        `${full2.result?.messages?.length} messages`,
      );
      const stopped2 = await rpc(ws, "agent.stop", { sessionId: sessionId2 });
      ok(
        "warm pool: second session stops",
        stopped2.result?.ok === true,
        JSON.stringify(stopped2.error),
      );
    }
    console.log(`=== server.log tail ===`);
    console.log(
      logStream
        .join("")
        .split("\n")
        .filter(
          (line) =>
            line.includes("upstream") ||
            line.includes("createRpcClient") ||
            line.includes("error") ||
            line.includes("Error"),
        )
        .slice(-8)
        .join("\n") || "(no matching lines)",
    );
  } catch (error) {
    fail += 1;
    console.error(`  FAIL ${error instanceof Error ? error.message : String(error)}`);
    console.error("=== server.log tail ===");
    console.error(logStream.join("").split("\n").slice(-25).join("\n"));
  } finally {
    try {
      await cleanup();
    } catch (error) {
      fail += 1;
      console.error(`  FAIL cleanup — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`\ne2e-app-upstream: ${pass} ok, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
