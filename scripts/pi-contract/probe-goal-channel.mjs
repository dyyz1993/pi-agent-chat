#!/usr/bin/env node
// goal channel 形状探针：对给定 CLI（fork 或上游 pi + goal 扩展）各跑一遍
// 「setup → 探测 → 清理」，输出逐方法的形状摘要（logs/pi-contract/），供
// upstream 迁移的 live 测试与 MIGRATION.md 对账。
//
// 两个运行时用完全相同的输入：同一个 mock 模型（scripts/pi-contract/
// mock-model-server.mjs）、同一个 objective、同一组只读探测方法。
// HOME 与 PI_CODING_AGENT_DIR 都指到临时目录（fork 的 hooks 扩展会读并执行
// 用户真实的 ~/.claude hooks，绝不给它真 HOME）。
//
// 传输差异（与 capture-rpc.mjs 同判据）：
//   - CLI 包名 @earendil-works/*（上游）：channel 走 fd3 桥（spawn 第 4 根管道，
//     桥协议 JSONL）；checkToolStatus 的带外自调用由本脚本按 app 侧语义回灌
//     （push 帧 {__call:"<channel>.<method>"} → 以剥掉前缀的方法名回发 call 帧）。
//   - 其它（fork）：channel 走 stdout 的 channel_data 帧。
//
// 用法：
//   node scripts/pi-contract/probe-goal-channel.mjs \
//     --cli /path/to/coding-agent/dist/cli.js \
//     --extension /path/to/extensions/goal-vendor \
//     --label goal-fork --out logs/pi-contract
//
// fork：--extension 指 fork 仓的 extensions/goal-vendor 目录；
// 上游：--extension 指 worktree 的 extensions/goal-vendor/index.ts。

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { shapeOf } from "./capture-rpc.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const OBJECTIVE = "Create a single report.txt note in the workspace that says goal probe ok";
const READ_ONLY_PROBES = [
  ["getStatus", {}],
  ["getPendingContract", {}],
  ["getTaskReport", {}],
  ["getTriggerHistory", {}],
  ["checkToolStatus", { toolName: "goal", channelName: "goal", method: "getStatus" }],
  ["checkToolStatus", { toolName: "no-such-channel", method: "getStatus" }],
];
const RPC_TIMEOUT_MS = 30_000;
const CHANNEL_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 60_000;

function parseArgv(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      cli: { type: "string" },
      extension: { type: "string" },
      label: { type: "string" },
      out: { type: "string", default: "logs/pi-contract" },
      node: { type: "string" },
      keep: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.cli || !values.extension || !values.label) {
    console.error(
      "usage: probe-goal-channel.mjs --cli <cli.js> --extension <goal-vendor dir|index.ts> --label <name> [--out <dir>] [--node <bin>] [--keep] [--verbose]",
    );
    process.exit(2);
  }
  return values;
}

function isUpstreamCli(cliPath) {
  // capture-rpc.mjs 同判据：包名以 @earendil-works/ 开头走 fd3 桥。
  try {
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(cliPath), "..", "package.json"), "utf8"));
    return String(pkg.name ?? "").startsWith("@earendil-works/");
  } catch {
    return false;
  }
}

/** 简易 RPC 端：stdout JSONL 请求/响应 + 事件缓冲；上游加一根 fd3 桥。 */
class ProbeClient {
  constructor(child, bridgeFd) {
    this.child = child;
    this.bridge = bridgeFd;
    this.pending = new Map();
    this.bridgePending = new Map();
    this.events = [];
    this.stdoutBuffer = "";
    this.bridgeBuffer = "";
    this.requestSeq = 0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    if (this.bridge !== null) {
      this.bridge.setEncoding?.("utf8");
      this.bridge.on("data", (chunk) => this.onBridge(chunk));
    }
  }

  onStdout(chunk) {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleFrame(this.safeParse(line));
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  onBridge(chunk) {
    this.bridgeBuffer += chunk;
    let newline = this.bridgeBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.bridgeBuffer.slice(0, newline).trim();
      this.bridgeBuffer = this.bridgeBuffer.slice(newline + 1);
      if (line) this.handleBridgeFrame(this.safeParse(line));
      newline = this.bridgeBuffer.indexOf("\n");
    }
  }

  safeParse(line) {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }

  handleFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "channel_data" && frame.data && typeof frame.data === "object") {
      // fork：channel 回包是 stdout 上的 channel_data 帧，按 data.invokeId 关联。
      const invokeId = frame.data.invokeId;
      if (typeof invokeId === "string" && this.pending.has(invokeId)) {
        const pending = this.pending.get(invokeId);
        this.pending.delete(invokeId);
        clearTimeout(pending.timer);
        if (pending.allowError) pending.resolve(frame);
        else pending.reject(new Error(frame.data.error ?? `rpc ${pending.method} failed`));
        return;
      }
    }
    if (frame.id && this.pending.has(frame.id)) {
      const pending = this.pending.get(frame.id);
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.success === false && !pending.allowError) {
        pending.reject(new Error(frame.error ?? `rpc ${pending.method} failed`));
      } else {
        pending.resolve(frame);
      }
      return;
    }
    this.events.push(frame);
  }

  handleBridgeFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    if (frame.t === "hello") {
      this.helloChannels = Array.isArray(frame.channels) ? frame.channels : [];
      return;
    }
    const data = frame.data;
    const invokeId = data && typeof data === "object" ? data.invokeId : undefined;
    // 注意：checkToolStatus 的带外自调用（扩展发 push 帧
    // {__call:"<channel>.<method>", invokeId}）在这里**不回灌**——真实 app 桥
    // 没有给 channel 注册宿主侧方法处理器，fork 与上游都会超时
    // （reachable:false + error），本探针按 app 语义如实记录该形状。
    if (typeof invokeId === "string" && this.bridgePending.has(invokeId)) {
      const pending = this.bridgePending.get(invokeId);
      this.bridgePending.delete(invokeId);
      clearTimeout(pending.timer);
      pending.resolve(frame);
    }
  }

  writeBridge(frame) {
    this.bridge?.write(`${JSON.stringify(frame)}\n`);
  }

  request(method, params = {}, { timeoutMs = RPC_TIMEOUT_MS, allowError = false } = {}) {
    const id = `probe-${++this.requestSeq}-${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, allowError });
      // RPC 协议帧：命令即 type（capture-rpc.mjs 同款：{type:"get_state", id}）。
      this.child.stdin.write(`${JSON.stringify({ type: method, id, ...params })}\n`);
    });
  }

  bridgeCall(channel, method, params = {}, timeoutMs = CHANNEL_TIMEOUT_MS) {
    const invokeId = `probe-inv-${++this.requestSeq}-${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.bridgePending.delete(invokeId);
        reject(new Error(`bridge ${channel}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.bridgePending.set(invokeId, { resolve, reject, timer });
      this.writeBridge({
        t: "call",
        id: `probe-call-${invokeId}`,
        channel,
        data: { ...params, __call: method, invokeId },
      });
    });
  }

  /** fork：stdout 上的 channel_data 帧（{type:"channel_data", name, data:{...reply, invokeId}}）。 */
  forkChannelCall(channel, method, params = {}, timeoutMs = CHANNEL_TIMEOUT_MS) {
    const invokeId = `probe-inv-${++this.requestSeq}-${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(invokeId);
        reject(new Error(`channel ${channel}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(invokeId, {
        resolve: (frame) => resolve({ data: frame.data }),
        reject,
        timer,
        method: `${channel}.${method}`,
        allowError: true,
      });
      this.child.stdin.write(
        `${JSON.stringify({ type: "channel_data", name: channel, data: { ...params, __call: method, invokeId } })}\n`,
      );
    });
  }  async channelCall(channel, method, params = {}, timeoutMs = CHANNEL_TIMEOUT_MS) {
    if (this.bridge !== null) {
      const frame = await this.bridgeCall(channel, method, params, timeoutMs);
      return frame;
    }
    return this.forkChannelCall(channel, method, params, timeoutMs);
  }
}

async function waitUntilSettled(client, label) {
  // setup 续跑 turn 结束的确定性信号：事件日志出现 setup_agent_settled
  // （goal 的 agent_end 处理器在 setup 收尾时落盘；两个运行时同逻辑）。
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const entry = { channel: "goal", method: "getTriggerHistory", outcome: "error", dataShape: undefined };
    try {
      const frame = await client.channelCall("goal", "getTriggerHistory", {}, 10_000);
      const data = frame.data ?? {};
      const triggers = Array.isArray(data.triggers) ? data.triggers : [];
      if (triggers.some((trigger) => trigger.eventType === "setup_agent_settled")) return;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() > deadline) {
      throw new Error(`[${label}] timeout waiting for setup_agent_settled`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

async function main() {
  const values = parseArgv(process.argv.slice(2));
  const cliPath = path.resolve(values.cli);
  const extensionPath = path.resolve(values.extension);
  const outDir = path.resolve(values.out);
  const upstream = isUpstreamCli(cliPath);
  const workDir = mkdtempSync(path.join(tmpdir(), `pi-goal-probe-${values.label}-`));
  const agentDir = path.join(workDir, "agent");
  const projectDir = path.join(workDir, "project");
  const isolatedHome = path.join(workDir, "home");
  for (const dir of [agentDir, projectDir, isolatedHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const model = await startMockModelServer();
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: model.baseUrl,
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

  const nodeBin = values.node ?? process.execPath;
  const stdio = upstream ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"];
  const child = spawn(nodeBin, [cliPath, "--mode", "rpc", "-ne", "-e", extensionPath], {
    cwd: projectDir,
    env: { ...process.env, HOME: isolatedHome, PI_CODING_AGENT_DIR: agentDir },
    stdio,
  });
  const childPid = child.pid;
  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });

  const summary = {
    label: values.label,
    cli: cliPath,
    extension: extensionPath,
    transport: upstream ? "fd3-bridge" : "fork-channel-data",
    startedAt: new Date().toISOString(),
    steps: [],
    probes: [],
  };
  let client;
  try {
    client = new ProbeClient(child, upstream ? child.stdio[3] : null);
    // 就绪：get_state 成功（两个运行时都支持；capture-rpc.mjs 同款就绪探测，
    // 高负载下 CLI 启动可能超过 60s，给独立的长超时）。
    const readyStarted = Date.now();
    for (;;) {
      try {
        await client.request("get_state", {}, { timeoutMs: 60_000, allowError: false });
        break;
      } catch (error) {
        if (Date.now() - readyStarted > 120_000) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    summary.steps.push({ step: "ready", durationMs: Date.now() - readyStarted });

    // setup：channel goal.startSetup（两个运行时同 objective）。
    const setupStarted = Date.now();
    const setupFrame = await client.channelCall("goal", "startSetup", { objective: OBJECTIVE });
    const setupData = setupFrame.data ?? {};
    summary.steps.push({
      step: "startSetup",
      durationMs: Date.now() - setupStarted,
      shape: shapeOf({ ...setupData, invokeId: undefined }),
      goalId: typeof setupData.goalId === "string" ? setupData.goalId : undefined,
    });
    if (!setupData.started) {
      throw new Error(`[${values.label}] startSetup failed: ${setupData.error}`);
    }

    await waitUntilSettled(client, values.label);
    summary.steps.push({ step: "setup_settled" });

    // 只读探测：与 fork-full 契约夹具同一组方法 + 一个带目标的自调用。
    for (const [method, params] of READ_ONLY_PROBES) {
      const started = Date.now();
      const entry = { channel: "goal", method, params, outcome: "error", durationMs: undefined, dataShape: undefined, raw: undefined };
      try {
        const frame = await client.channelCall("goal", method, params);
        entry.durationMs = Date.now() - started;
        const data = { ...(frame.data ?? {}) };
        delete data.invokeId;
        entry.outcome = "replied";
        entry.dataShape = shapeOf(data);
        entry.raw = data;
      } catch (error) {
        entry.durationMs = Date.now() - started;
        entry.error = error instanceof Error ? error.message : String(error);
      }
      summary.probes.push(entry);
      if (values.verbose) console.log(`probe ${method}: ${entry.outcome}`);
    }

    const target = path.join(outDir, `${values.label}.goal-shapes.json`);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(target, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`written: ${target}`);
    console.log(
      summary.probes
        .map((probe) => `- ${probe.method}(${JSON.stringify(probe.params)}): ${probe.outcome} ${probe.dataShape ?? probe.error}`)
        .join("\n"),
    );
  } catch (error) {
    summary.error = error instanceof Error ? error.message : String(error);
    summary.stderrTail = stderrTail;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, `${values.label}.goal-shapes.json`), `${JSON.stringify(summary, null, 2)}\n`);
    throw error;
  } finally {
    // 按 spawn 返回的 PID 清理（SIGTERM → 2s → SIGKILL 兜底；上游 CLI 启动后
    // 进程名是 pi，绝不能按名字找进程）。
    try {
      child.kill("SIGTERM");
    } catch {}
    const forceKill = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 2_000);
    forceKill.unref?.();
    await model.close().catch(() => {});
    if (!values.keep) rmSync(workDir, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1]?.endsWith("probe-goal-channel.mjs");
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}
