#!/usr/bin/env node
// probe-host-rpc.mjs — fork-only RPC 命令的形状对账脚本（`__host` 上游化的验收工具）。
//
// 对给定 CLI（fork 或上游工作树 + extensions/）在隔离环境（临时 HOME +
// PI_CODING_AGENT_DIR + 本地假模型，不碰真实 ~/.pi / ~/.claude）里逐个发送
// fork-only 命令，输出每个命令的形状摘要（capture-rpc.mjs 的 shapeOf：
// 只保留结构，不含本机路径与配置内容）。两个运行时各跑一次后用 --compare
// 逐命令对比形状。
//
//   node scripts/pi-contract/probe-host-rpc.mjs \
//     --cli /path/to/fork/dist/cli.js --label fork --out logs/pi-contract
//   node scripts/pi-contract/probe-host-rpc.mjs \
//     --cli node_modules/@earendil-works/pi-coding-agent/dist/cli.js \
//     --extension extensions/_host/index.ts --label upstream-host --out logs/pi-contract
//   node scripts/pi-contract/probe-host-rpc.mjs \
//     --compare logs/pi-contract/probe-host-fork.json logs/pi-contract/probe-host-upstream-host.json
//
// 上游包名以 @earendil-works/ 开头时走 fd3 桥协议（`__host` 保留通道），否则按
// fork RPC stdin 协议发。只读命令直接发；有副作用的命令在临时会话上做最小操作
// （导航后导航回来、copy_fork/delete 后删除产物），目录整体用完即删。

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";

import { shapeOf } from "./capture-rpc.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const READY_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 20_000;
const PROMPT_TIMEOUT_MS = 120_000;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

// ── 探测清单（fork 命令名 / `__host` 方法名一致，除注明 upstream RPC 的）──

// 只读（随时可发）
const READ_ONLY_PROBES = [
  { method: "get_settings", params: {} },
  { method: "get_settings", params: { scope: "project" }, id: "get_settings:project" },
  { method: "get_skills", params: {} },
  { method: "get_extensions", params: {} },
  { method: "get_flags", params: {} },
  { method: "get_flag_values", params: {} },
  { method: "get_tools", params: {} },
  { method: "get_all_tools", params: {} },
  { method: "get_active_tools", params: {} },
  { method: "get_mcp_servers", params: {} },
  { method: "get_queue", params: {} },
  { method: "get_system_prompt", params: {} },
  { method: "get_agents", params: {} },
  { method: "get_agent_detail", params: { agentName: "build" } },
  { method: "get_current_agent", params: {} },
  { method: "get_latest_agent_change", params: {} },
  { method: "get_agents_files", params: {} },
  { method: "get_modified_files", params: {} },
  { method: "get_batch_diffs", params: {} },
  { method: "get_file_diff", params: { filePath: "note.txt" } },
  { method: "get_file_history", params: { filePath: "note.txt" } },
  { method: "get_tier_models", params: {} },
];

// 有副作用（在临时会话 / 临时目录上做最小操作）
const SIDE_EFFECT_PROBES = [
  // 设置写入：写入探针键（独立命名空间），fork 语义是深合并，不破坏其它键
  {
    method: "set_settings",
    params: { settings: { probeHostKey: "probe" }, scope: "global" },
    id: "set_settings:global",
  },
  { method: "set_flag", params: { name: "probe-host-flag", value: true } },
  { method: "set_active_tools", params: { toolNames: [] }, id: "set_active_tools" },
  {
    method: "append_system_event",
    params: { eventType: "extension_toggled", eventLabel: "probe host", data: { probe: true } },
  },
  // fork: promote_follow_up / clear_queue / abort_retry（upstream: clear_queue /
  // abort_retry 是上游 RPC 原生命令，见 sendMode 标记）
  { method: "promote_follow_up", params: { item: { type: "followUp", index: 0, text: "probe" } } },
  { method: "clear_queue", params: {}, rpc: true },
  { method: "abort_retry", params: {}, rpc: true },
  // 回滚预览（只读语义：preview:true 不落盘）
  { method: "rollback_preview", params: { targetId: "<firstUserEntry>" }, afterPrompt: true },
  // 导航（到第一条 user 消息，再导航回叶子）；upstream 需要先引导命令上下文
  { method: "navigate_tree", params: { targetId: "<firstUserEntry>" }, afterPrompt: true },
  {
    method: "navigate_tree",
    params: { targetId: "<leafEntry>" },
    afterPrompt: true,
    id: "navigate_tree:back",
  },
  // 会话操作
  {
    method: "copy_fork",
    params: { entryId: "<firstUserEntry>" },
    afterPrompt: true,
    cleanup: "copy_fork",
  },
  {
    method: "delete_entries",
    params: { targetIds: ["<lastCustomEntry>"] },
    afterPrompt: true,
    optional: true,
  },
  {
    method: "summarize_entries",
    params: { targetIds: ["<firstUserEntry>"], summary: "probe summary" },
    afterPrompt: true,
    optional: true,
  },
  { method: "switch_agent", params: { agentName: "explore" } },
  { method: "set_cwd", params: { cwd: "<projectDir>" } },
  { method: "reload", params: {}, late: true },
];

// ── 进程内 RPC / 桥客户端 ────────────────────────────────────────────

class ProbeClient {
  constructor(child, { bridge = false } = {}) {
    this.child = child;
    this.bridge = bridge;
    this.pending = new Map();
    this.bridgePending = new Map();
    this.events = [];
    this.buffer = "";
    this.bridgeBuffer = "";
    this.stderrTail = "";
    this.exited = false;
    this.exitError = null;
    this.seq = 0;
  }

  start() {
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-6000);
    });
    this.child.stdin.on("error", () => {});
    if (this.bridge && this.child.stdio[3]) {
      this.child.stdio[3].on("data", (chunk) => this.onBridgeData(chunk));
      this.child.stdio[3].on("error", () => {});
    }
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitError = `CLI exited (code=${code} signal=${signal})`;
      for (const [, entry] of this.pending) entry.reject(new Error(this.exitError));
      this.pending.clear();
      for (const [, entry] of this.bridgePending) entry.reject(new Error(this.exitError));
      this.bridgePending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk.toString("utf8");
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim().length > 0) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  onLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame.type === "response" && frame.id !== undefined) {
      const entry = this.pending.get(String(frame.id));
      if (entry) {
        this.pending.delete(String(frame.id));
        entry(frame);
      }
      return;
    }
    if (typeof frame.type === "string") this.events.push(frame);
  }

  onBridgeData(chunk) {
    this.bridgeBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = this.bridgeBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.bridgeBuffer.slice(0, newline);
      this.bridgeBuffer = this.bridgeBuffer.slice(newline + 1);
      if (line.trim().length > 0) this.onBridgeLine(line);
      newline = this.bridgeBuffer.indexOf("\n");
    }
  }

  onBridgeLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (
      (frame.t === "reply" || frame.t === "push") &&
      frame.data &&
      typeof frame.data.invokeId === "string"
    ) {
      const entry = this.bridgePending.get(frame.data.invokeId);
      if (entry) {
        this.bridgePending.delete(frame.data.invokeId);
        entry(frame.data);
      }
    }
  }

  rpc(type, params = {}, timeoutMs = COMMAND_TIMEOUT_MS) {
    const id = `probe-${++this.seq}:${type}`;
    const payload = JSON.stringify({ id, type, ...params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      this.child.stdin.write(`${payload}\n`);
    });
  }

  /** fd3 桥调用（fork 形状载荷 + invokeId 关联）。 */
  bridgeCall(channel, method, params = {}, timeoutMs = COMMAND_TIMEOUT_MS) {
    const invokeId = `inv_${randomUUID().slice(0, 8)}`;
    const frame = {
      t: "call",
      id: `probe-bridge-${++this.seq}`,
      channel,
      data: { ...params, __call: method, invokeId },
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.bridgePending.delete(invokeId);
        reject(new Error(`bridge ${channel}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.bridgePending.set(invokeId, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      this.child.stdio[3].write(`${JSON.stringify(frame)}\n`);
    });
  }

  async waitForEvent(type, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find((event) => event.type === type);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`event ${type} not seen within ${timeoutMs}ms`);
      if (this.exited) throw new Error(this.exitError);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  kill() {
    const pid = this.child.pid;
    try {
      this.child.kill("SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        if (pid) process.kill(pid, "SIGKILL");
      } catch {}
    }, 2000).unref?.();
  }
}

// ── 隔离环境 ─────────────────────────────────────────────────────────

function makeIsolatedEnv() {
  const root = path.join(tmpdir(), `pi-host-probe-${Date.now()}-${randomUUID().slice(0, 8)}`);
  const home = path.join(root, "home");
  const agentDir = path.join(root, "agent");
  const projectDir = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  return { root, home, agentDir, projectDir };
}

function writeModelsConfig(agentDir, mockBaseUrl) {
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
}

function readPackageInfo(cliPath) {
  let dir = path.dirname(path.resolve(cliPath));
  for (let level = 0; level < 4; level++) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8"));
        return { name: parsed.name, version: parsed.version };
      } catch {
        // keep walking up
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { name: undefined, version: undefined };
}

function sanitizeText(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\/(?:Users|var|private|tmp)\/[^\s"'`,)]+/g, "<path>");
}

function sanitizeEntry(entry) {
  const out = { ...entry };
  if (typeof out.error === "string") out.error = sanitizeText(out.error);
  return out;
}

// ── 探测执行 ─────────────────────────────────────────────────────────

function resolveTargets(probe, targets) {
  const params = { ...probe.params };
  if (params.targetId === "<firstUserEntry>")
    params.targetId = targets.firstUserEntryId ?? "missing-target";
  if (params.targetId === "<leafEntry>") params.targetId = targets.leafId ?? "missing-target";
  if (Array.isArray(params.targetIds)) {
    if (params.targetIds[0] === "<firstUserEntry>") {
      params.targetIds = [targets.firstUserEntryId ?? "missing-target"];
    }
    if (params.targetIds[0] === "<lastCustomEntry>") {
      params.targetIds = [targets.lastCustomEntryId ?? "missing-target"];
    }
  }
  if (params.entryId === "<firstUserEntry>")
    params.entryId = targets.firstUserEntryId ?? "missing-target";
  if (params.cwd === "<projectDir>") params.cwd = targets.projectDir ?? "/nonexistent-probe-cwd";
  return params;
}

/** 收集导航/复制探测要用的目标 entry id（按运行时各自的读法）。 */
async function collectTargets(client, isFork, projectDir) {
  const targets = { projectDir, firstUserEntryId: null, lastCustomEntryId: null, leafId: null };
  if (isFork) {
    const treeFrame = await client.rpc("get_tree_with_leaf", {});
    targets.leafId = treeFrame.data?.leafId ?? null;
    // fork 的 get_tree 条目只有 id/parentId/type/label；第一条 user 消息与最后
    // 一个 custom 条目从 get_full_messages 拿（带 entryId/role）
    const fullFrame = await client.rpc("get_full_messages", {});
    const messages = Array.isArray(fullFrame.data?.messages) ? fullFrame.data.messages : [];
    targets.firstUserEntryId = messages.find((message) => message.role === "user")?.entryId ?? null;
    const customEntries = Array.isArray(fullFrame.data?.customEntries)
      ? fullFrame.data.customEntries
      : [];
    targets.lastCustomEntryId = customEntries.at(-1)?.id ?? null;
    return targets;
  }
  // 上游：get_entries 返回完整条目（entry.message.role）
  const entriesFrame = await client.rpc("get_entries", {});
  const rows = Array.isArray(entriesFrame.data?.entries)
    ? entriesFrame.data.entries.map((entry) => entry.entry ?? entry)
    : [];
  targets.firstUserEntryId =
    rows.find((entry) => entry.type === "message" && entry.message?.role === "user")?.id ?? null;
  targets.lastCustomEntryId =
    [...rows].reverse().find((entry) => entry.type === "custom")?.id ?? null;
  targets.leafId = rows.at(-1)?.id ?? null;
  return targets;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      cli: { type: "string" },
      label: { type: "string" },
      out: { type: "string", default: path.join(REPO_ROOT, "logs", "pi-contract") },
      extension: { type: "string", multiple: true },
      "skip-side-effects": { type: "boolean", default: false },
      compare: { type: "string", multiple: true },
    },
  });

  if (!values.cli && positionals.length >= 2) {
    // 对账模式：probe-host-rpc.mjs <fork.json> <upstream.json>
    return compareRuns(positionals[0], positionals[1]);
  }
  if (!values.cli || !values.label) {
    console.error(
      "usage: probe-host-rpc.mjs --cli <cli.js> --label <label> [--extension <entry.ts>...] [--out <dir>]\n" +
        "       probe-host-rpc.mjs <fork-summary.json> <upstream-summary.json>   # shape compare",
    );
    process.exit(2);
  }

  const cliPath = path.resolve(values.cli);
  const { name: pkgName } = readPackageInfo(cliPath);
  const isFork = !String(pkgName ?? "").startsWith("@earendil-works/");
  const extensionEntries = (values.extension ?? []).map((entry) => path.resolve(entry));
  const bridgeMode = !isFork;

  const env = makeIsolatedEnv();
  const mock = await startMockModelServer();
  writeModelsConfig(env.agentDir, mock.baseUrl);

  const args = [cliPath, "--mode", "rpc"];
  for (const entry of extensionEntries) args.push("-e", entry);
  const child = spawn(process.execPath, args, {
    cwd: env.projectDir,
    env: { ...process.env, HOME: env.home, PI_CODING_AGENT_DIR: env.agentDir },
    stdio: bridgeMode ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
  });
  const client = new ProbeClient(child, { bridge: bridgeMode });
  client.start();
  const startedAt = Date.now();

  const probes = [];
  const record = (probe, frame, extra = {}) => {
    const ok = frame.success === true;
    probes.push(
      sanitizeEntry({
        method: probe.id ?? probe.method,
        ok,
        error: ok ? undefined : String(frame.error ?? "no error field"),
        shape: ok ? shapeOf(frame.data) : undefined,
        dataNote: ok ? topLevelKeys(frame.data) : undefined,
        ...extra,
      }),
    );
  };
  const recordBridge = (probe, reply, extra = {}) => {
    const ok = reply.ok === true;
    probes.push(
      sanitizeEntry({
        method: probe.id ?? probe.method,
        ok,
        error: ok ? undefined : String(reply.error ?? "no error field"),
        shape: ok ? shapeOf(reply.data) : undefined,
        dataNote: ok ? topLevelKeys(reply.data) : undefined,
        ...extra,
      }),
    );
  };

  let fatal;
  try {
    // 就绪探测
    if (isFork) {
      await client.rpc("get_state", {}, READY_TIMEOUT_MS);
    } else {
      await client.rpc("get_state", {}, READY_TIMEOUT_MS);
    }
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error);
  }

  const sendProbe = async (probe) => {
    const params = probe.resolvedParams ?? probe.params;
    if (isFork) {
      const frame = await client.rpc(probe.method, params);
      record(probe, frame);
      return frame;
    }
    if (probe.rpc) {
      const frame = await client.rpc(probe.method, params);
      record(probe, frame);
      return frame;
    }
    const reply = await client.bridgeCall("__host", probe.method, params);
    recordBridge(probe, reply);
    return reply;
  };

  if (!fatal) {
    // ── 只读组 ──
    for (const probe of READ_ONLY_PROBES) {
      try {
        await sendProbe(probe);
      } catch (error) {
        probes.push(
          sanitizeEntry({
            method: probe.id ?? probe.method,
            ok: null,
            error: String(error.message ?? error),
          }),
        );
      }
    }

    // ── 一轮最小对话（导航 / diff / copy 探测需要真实条目）──
    let promptDone = false;
    if (!values["skip-side-effects"]) {
      try {
        await client.rpc("prompt", { message: "probe hello" }, PROMPT_TIMEOUT_MS);
        await client.waitForEvent("agent_end", PROMPT_TIMEOUT_MS);
        promptDone = true;
      } catch (error) {
        probes.push(
          sanitizeEntry({ method: "<prompt>", ok: null, error: String(error.message ?? error) }),
        );
      }
    }

    let targets = {
      projectDir: env.projectDir,
      firstUserEntryId: null,
      lastCustomEntryId: null,
      leafId: null,
    };
    if (promptDone) {
      try {
        targets = await collectTargets(client, isFork, env.projectDir);
      } catch (error) {
        probes.push(
          sanitizeEntry({ method: "<tree>", ok: null, error: String(error.message ?? error) }),
        );
      }
    }

    if (!values["skip-side-effects"]) {
      // 命令上下文引导（upstream 的 navigate_tree / reload 需要）
      if (bridgeMode && promptDone) {
        try {
          // 命中扩展命令的 "/" prompt 立即落定 disposition "handled"
          await client.rpc("prompt", { message: "/__host_bootstrap" }, COMMAND_TIMEOUT_MS);
        } catch (error) {
          probes.push(
            sanitizeEntry({
              method: "<bootstrap>",
              ok: null,
              error: String(error.message ?? error),
            }),
          );
        }
      }

      for (const probe of SIDE_EFFECT_PROBES) {
        if (probe.afterPrompt && !promptDone) continue;
        const resolved = { ...probe, params: resolveTargets(probe, targets) };
        try {
          const reply = await sendProbe(resolved);
          if (probe.cleanup === "copy_fork" && reply?.data?.newSessionFile) {
            try {
              rmSync(String(reply.data.newSessionFile), { force: true });
            } catch {}
          }
        } catch (error) {
          probes.push(
            sanitizeEntry({
              method: probe.id ?? probe.method,
              ok: null,
              error: String(error.message ?? error),
            }),
          );
        }
      }
    }
  }

  client.kill();
  mock.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    rmSync(env.root, { recursive: true, force: true });
  } catch {}

  mkdirSync(values.out, { recursive: true });
  const outFile = path.join(values.out, `probe-host-${values.label}.json`);
  const okCount = probes.filter((probe) => probe.ok === true).length;
  const summary = {
    label: values.label,
    cli: sanitizeText(String(cliPath)),
    cliPackage: `${pkgName ?? "unknown"}`,
    mode: isFork ? "fork-rpc" : "upstream-bridge",
    extensions: extensionEntries.map((entry) => path.basename(path.dirname(entry))),
    loadavg1: (await import("node:os")).loadavg()[0].toFixed(2),
    durationMs: Date.now() - startedAt,
    probesTotal: probes.length,
    probesOk: okCount,
    fatal,
  };
  writeFileSync(outFile, `${JSON.stringify({ summary, probes }, null, 2)}\n`);
  console.log(
    `probe-host-rpc: ${summary.mode} ok=${okCount}/${probes.length} (${summary.durationMs}ms, load ${summary.loadavg1})`,
  );
  console.log(`  ${outFile}`);
  for (const probe of probes) {
    const mark = probe.ok === true ? "ok  " : probe.ok === false ? "REJ " : "ERR ";
    console.log(
      `  ${mark} ${String(probe.method).padEnd(26)} ${probe.error ? sanitizeText(probe.error).slice(0, 90) : ""}`,
    );
  }
  process.exit(0);
}

function topLevelKeys(data) {
  if (data === null || typeof data !== "object") return typeof data;
  return Object.keys(data).sort().join(",");
}

/** --compare <fork.json> <upstream.json>：逐方法对比形状摘要。 */
function compareRuns(forkFile, upstreamFile) {
  const forkRun = JSON.parse(readFileSync(forkFile, "utf8"));
  const upstreamRun = JSON.parse(readFileSync(upstreamFile, "utf8"));
  const forkByMethod = new Map(forkRun.probes.map((probe) => [probe.method, probe]));
  const upstreamByMethod = new Map(upstreamRun.probes.map((probe) => [probe.method, probe]));
  const methods = [...new Set([...forkByMethod.keys(), ...upstreamByMethod.keys()])].sort();

  let same = 0;
  let different = 0;
  const rows = [];
  for (const method of methods) {
    const fork = forkByMethod.get(method);
    const upstream = upstreamByMethod.get(method);
    const shapeEqual =
      fork?.ok === true &&
      upstream?.ok === true &&
      JSON.stringify(fork.shape) === JSON.stringify(upstream.shape);
    if (shapeEqual) same += 1;
    else different += 1;
    rows.push({
      method,
      forkOk: fork?.ok ?? "missing",
      upstreamOk: upstream?.ok ?? "missing",
      shapeEqual,
      forkShape: fork?.shape,
      upstreamShape: upstream?.shape,
      forkError: fork?.error,
      upstreamError: upstream?.error,
    });
  }
  console.log(`compare: ${same} shape-equal, ${different} different/missing of ${methods.length}`);
  for (const row of rows) {
    const mark = row.shapeEqual ? "SAME" : "DIFF";
    console.log(
      `  ${mark} ${String(row.method).padEnd(26)} fork=${row.forkOk} upstream=${row.upstreamOk}`,
    );
    if (!row.shapeEqual) {
      if (row.forkShape !== undefined)
        console.log(`        fork:     ${JSON.stringify(row.forkShape)}`);
      if (row.upstreamShape !== undefined)
        console.log(`        upstream: ${JSON.stringify(row.upstreamShape)}`);
      if (row.forkError) console.log(`        forkErr:  ${sanitizeText(row.forkError)}`);
      if (row.upstreamError) console.log(`        upErr:    ${sanitizeText(row.upstreamError)}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}
