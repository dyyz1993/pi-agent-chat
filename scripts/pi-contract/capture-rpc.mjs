#!/usr/bin/env node
// Replay a scripted scenario against a pi CLI in RPC mode and record its
// surface: which commands exist, what their responses look like, which events
// arrive and in what shape. Run it once per runtime (fork, upstream) and diff
// the summaries with diff-captures.mjs to see what an app built on the old
// runtime would lose or have to adapt.
//
//   node scripts/pi-contract/capture-rpc.mjs \
//     --cli <path/to/cli.js> --label fork --out logs/pi-contract
//
// Everything runs in a throwaway directory under the OS temp dir: an isolated
// PI_CODING_AGENT_DIR, an empty project outside any git repo, and a local mock
// model server. Nothing touches ~/.pi.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, release, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { startMockModelServer } from "./mock-model-server.mjs";

const RESPONSE_TIMEOUT_MS = 8_000;
const EVENT_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 60_000;
const CHANNEL_TIMEOUT_MS = 1_500;

// Channel methods that are safe to call with empty params on a fresh session,
// because they only read state. Everything else in the app's channel map
// mutates sessions, files, goals or delegates, so it is listed from the static
// map and never probed here. Shared with the fixture guard test, hence JSON.
const PROBES_PATH = fileURLToPath(new URL("./read-only-channel-probes.json", import.meta.url));

function loadReadOnlyChannelProbes() {
  return JSON.parse(readFileSync(PROBES_PATH, "utf8"));
}

/** The app's full channel inventory, imported from its single source of truth. */
async function loadChannelMethodMap() {
  const source = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../src/shared/constants/channel-methods.ts",
  );
  try {
    const module = await import(source);
    return module.CHANNEL_METHOD_MAP;
  } catch (error) {
    console.warn(
      `capture-rpc: could not import ${source} (${error instanceof Error ? error.message : String(error)}); using probes only`,
    );
    return undefined;
  }
}

/**
 * Strip what must not be committed: local paths, host details and stderr.
 * The fixtures (curated copies live under docs/fixtures/pi-contract) keep shapes and outcomes only.
 */
export function sanitizeForFixture(summary) {
  const { stderrTail, cli, args, frames, host, ...rest } = summary;
  return JSON.parse(
    JSON.stringify(rest, (_key, value) =>
      typeof value === "string"
        ? value.replace(/\/(?:Users|var|private|tmp)\/[^\s"'`,)]+/g, "<path>")
        : value,
    ),
  );
}

// Keys whose string values are part of the contract (enum-like), so they stay
// literal in the shape signature instead of collapsing to "string".
const LITERAL_KEYS = new Set([
  "type",
  "role",
  "stopReason",
  "reason",
  "command",
  "customType",
  "streamingBehavior",
  "source",
  "kind",
  "status",
  "level",
  "mode",
  "api",
  "provider",
  "name",
]);

export function shapeOf(value, depth = 0, key = undefined) {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const itemShapes = new Set(value.map((item) => shapeOf(item, depth + 1)));
    return `[${[...itemShapes].join("|")}]`;
  }
  const type = typeof value;
  if (type === "object") {
    if (depth > 7) return "{..}";
    const keys = Object.keys(value).sort();
    return `{${keys.map((name) => `${name}:${shapeOf(value[name], depth + 1, name)}`).join(",")}}`;
  }
  if (type === "string") return LITERAL_KEYS.has(key) ? JSON.stringify(value) : "string";
  if (type === "undefined") return "undefined";
  return type;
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

function listExtensionEntries(extensionDir) {
  const entries = [];
  for (const name of readdirSync(extensionDir).sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(extensionDir, name);
    if (/\.(ts|js)$/.test(name) && existsSync(full)) {
      entries.push(full);
      continue;
    }
    for (const candidate of ["index.ts", "index.js"]) {
      const entry = path.join(full, candidate);
      if (existsSync(entry)) {
        entries.push(entry);
        break;
      }
    }
  }
  return entries;
}

function collectMatching(value, visit, depth = 0) {
  // A session tree nests one level per entry, so the bound has to be deep.
  if (!value || typeof value !== "object" || depth > 64) return;
  visit(value);
  for (const child of Array.isArray(value) ? value : Object.values(value))
    collectMatching(child, visit, depth + 1);
}

class RpcRecorder {
  constructor(child, frameSink) {
    this.child = child;
    this.frameSink = frameSink;
    this.pending = new Map();
    this.channelPending = new Map();
    this.events = [];
    this.waiters = [];
    this.nonJson = [];
    this.frames = 0;
    this.buffer = "";
    this.exited = false;
    this.stderrTail = "";
    this.startedAt = Date.now();
    this.currentStep = "boot";
  }

  start() {
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-6000);
    });
    this.child.stdin.on("error", () => {
      // The CLI closed its stdin; later sends report through their promise.
    });
    this.child.on("exit", () => {
      this.exited = true;
      for (const [, entry] of this.pending) entry.reject(new Error("CLI exited before responding"));
      this.pending.clear();
      for (const [, entry] of this.channelPending)
        entry.reject(new Error("CLI exited before responding"));
      this.channelPending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk.toString("utf8");
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length > 0) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  onLine(line) {
    const at = Date.now() - this.startedAt;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this.nonJson.push(line.slice(0, 300));
      return;
    }
    this.frames += 1;
    this.frameSink({ dir: "out", at, frame });
    if (frame && frame.type === "response") {
      // The fork answers an unknown command without echoing the request id,
      // so fall back to matching the oldest pending request of that type.
      let entry = frame.id === undefined ? undefined : this.pending.get(String(frame.id));
      if (!entry && typeof frame.command === "string") {
        const match = [...this.pending].find(([, pending]) => pending.type === frame.command);
        if (match) {
          this.pending.delete(match[0]);
          entry = match[1];
        }
      }
      if (entry) {
        if (frame.id !== undefined) this.pending.delete(String(frame.id));
        entry.resolve({ frame, at });
      }
      return;
    }
    // Channel frames carry the reply to a channel call in data.invokeId.
    if (
      frame &&
      frame.type === "channel_data" &&
      frame.data &&
      typeof frame.data.invokeId === "string"
    ) {
      const entry = this.channelPending.get(frame.data.invokeId);
      if (entry) {
        this.channelPending.delete(frame.data.invokeId);
        entry.resolve({ frame, at });
      }
    }

    const event =
      frame && frame.type === "event" && frame.event && typeof frame.event === "object"
        ? frame.event
        : frame;
    if (!event || typeof event.type !== "string") {
      this.nonJson.push(`unclassified: ${line.slice(0, 200)}`);
      return;
    }
    const record = { index: this.events.length, at, step: this.currentStep, event };
    // A channel reply is already captured by the probe that asked for it.
    if (event.type === "channel_data" && frame.data && typeof frame.data.invokeId === "string")
      return;
    this.events.push(record);
    this.waiters = this.waiters.filter((waiter) => {
      if (!waiter.predicate(record)) return true;
      waiter.resolve(record);
      return false;
    });
  }

  send(command, timeoutMs = RESPONSE_TIMEOUT_MS) {
    if (this.exited) return Promise.reject(new Error("CLI already exited"));
    const id = command.id ?? `cap-${this.frames}-${Math.random().toString(36).slice(2, 8)}`;
    const payload = { id, ...command };
    const line = `${JSON.stringify(payload)}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no response within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        type: command.type,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.frameSink({ dir: "in", at: Date.now() - this.startedAt, frame: payload });
      this.child.stdin.write(line);
    });
  }

  /** Fork channel protocol: { type: "channel_data", name, data: { ...params, __call, invokeId } }. */
  callChannel(name, params, timeoutMs = CHANNEL_TIMEOUT_MS) {
    if (this.exited) return Promise.reject(new Error("CLI already exited"));
    const invokeId = `inv_${randomUUID().slice(0, 8)}`;
    const payload = { type: "channel_data", name, data: { ...params, invokeId } };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.channelPending.delete(invokeId);
        reject(new Error(`no channel reply within ${timeoutMs}ms`));
      }, timeoutMs);
      this.channelPending.set(invokeId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.frameSink({ dir: "in", at: Date.now() - this.startedAt, frame: payload });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  waitEvent(predicate, { since = 0, timeoutMs = EVENT_TIMEOUT_MS } = {}) {
    const test =
      typeof predicate === "string" ? (record) => record.event.type === predicate : predicate;
    const existing = this.events.find((record) => record.index >= since && test(record));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const entry = {
        predicate: (record) => {
          if (record.index < since || !test(record)) return false;
          clearTimeout(timer);
          return true;
        },
        resolve,
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== entry);
        reject(new Error(`event not seen within ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }

  async settle(quietMs = 400) {
    for (;;) {
      const before = this.frames;
      await new Promise((resolve) => setTimeout(resolve, quietMs));
      if (this.frames === before || this.exited) return;
    }
  }
}

async function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

// The scenario only uses commands and events both runtimes are expected to
// know, plus a few fork-only probes that are recorded as "unanswered" (the
// fork drops unknown command types silently) or "rejected" (upstream answers
// with an error).
function buildScenario(store) {
  // Steer and follow-up while streaming. Runtimes differ in whether the
  // queued message starts a new run (a second agent_end) or just another
  // turn of the same run, so "done" here means: at least one agent_end
  // since the prompt, then a quiet period.
  const whileStreaming = (command) => async (ctx) => {
    await ctx.ensureIdle();
    const since = ctx.eventIndex();
    await ctx.send({ type: "prompt", message: "SLOW:60" });
    await ctx.waitEvent("message_update", { since });
    await ctx.send(command);
    await ctx.waitEvent("agent_end", { since });
    await ctx.settle(1500);
  };
  return [
    { name: "state", run: async (ctx) => ctx.send({ type: "get_state" }) },
    { name: "models", run: async (ctx) => ctx.send({ type: "get_available_models" }) },
    {
      name: "set_model",
      run: async (ctx) => ctx.send({ type: "set_model", provider: "mock", modelId: "mock-1" }),
    },
    {
      name: "thinking_levels",
      run: async (ctx) => ctx.send({ type: "get_available_thinking_levels" }),
    },
    {
      name: "session_name",
      run: async (ctx) => ctx.send({ type: "set_session_name", name: "contract capture" }),
    },
    {
      name: "text_turn",
      run: async (ctx) => {
        const since = ctx.eventIndex();
        await ctx.send({ type: "prompt", message: "hello" });
        await ctx.waitEvent("agent_end", { since });
        await ctx.settle();
      },
    },
    { name: "get_messages", run: async (ctx) => ctx.send({ type: "get_messages" }) },
    { name: "get_full_messages", run: async (ctx) => ctx.send({ type: "get_full_messages" }) },
    { name: "get_entries", run: async (ctx) => ctx.send({ type: "get_entries" }) },
    {
      name: "get_tree",
      run: async (ctx) => {
        const tree = await ctx.send({ type: "get_tree" });
        // The fork lists entries flat; upstream nests them as { entry, children }.
        // Fork from the newest message: older nodes may not be forkable.
        const messageIds = [];
        collectMatching(tree?.data, (node) => {
          if (node?.type === "message" && typeof node.id === "string") messageIds.push(node.id);
          if (node?.entry?.type === "message" && typeof node.entry.id === "string")
            messageIds.push(node.entry.id);
        });
        if (messageIds.length > 0) store.entryId = messageIds.at(-1);
      },
    },
    { name: "get_tree_with_leaf", run: async (ctx) => ctx.send({ type: "get_tree_with_leaf" }) },
    {
      name: "get_last_assistant_text",
      run: async (ctx) => ctx.send({ type: "get_last_assistant_text" }),
    },
    { name: "session_stats", run: async (ctx) => ctx.send({ type: "get_session_stats" }) },
    { name: "context_usage", run: async (ctx) => ctx.send({ type: "get_context_usage" }) },
    { name: "system_prompt", run: async (ctx) => ctx.send({ type: "get_system_prompt" }) },
    { name: "tools", run: async (ctx) => ctx.send({ type: "get_tools" }) },
    { name: "active_tools", run: async (ctx) => ctx.send({ type: "get_active_tools" }) },
    { name: "commands", run: async (ctx) => ctx.send({ type: "get_commands" }) },
    {
      name: "tool_turn",
      run: async (ctx) => {
        await ctx.ensureIdle();
        const since = ctx.eventIndex();
        await ctx.send({ type: "prompt", message: "TOOLCALL run the echo tool" });
        await ctx.waitEvent("agent_end", { since });
        await ctx.settle();
      },
    },
    {
      name: "follow_up_while_streaming",
      run: whileStreaming({ type: "follow_up", message: "and then answer this follow-up" }),
    },
    {
      name: "steer_while_streaming",
      run: whileStreaming({ type: "steer", message: "STEER change of plan" }),
    },
    {
      name: "abort_while_streaming",
      run: async (ctx) => {
        await ctx.ensureIdle();
        const since = ctx.eventIndex();
        await ctx.send({ type: "prompt", message: "SLOW:400" });
        await ctx.waitEvent("message_update", { since });
        await ctx.send({ type: "abort" });
        await ctx.waitEvent("agent_end", { since });
        await ctx.settle();
      },
    },
    { name: "queue", run: async (ctx) => ctx.send({ type: "get_queue" }) },
    {
      name: "steering_mode",
      run: async (ctx) => ctx.send({ type: "set_steering_mode", mode: "one-at-a-time" }),
    },
    {
      name: "follow_up_mode",
      run: async (ctx) => ctx.send({ type: "set_follow_up_mode", mode: "one-at-a-time" }),
    },
    {
      name: "auto_compaction",
      run: async (ctx) => ctx.send({ type: "set_auto_compaction", enabled: false }),
    },
    {
      name: "auto_retry",
      run: async (ctx) => ctx.send({ type: "set_auto_retry", enabled: false }),
    },
    { name: "tier_models", run: async (ctx) => ctx.send({ type: "get_tier_models" }) },
    {
      name: "permission_mode",
      run: async (ctx) => ctx.send({ type: "set_permission_mode", mode: "normal" }),
    },
    {
      name: "direct_bash",
      run: async (ctx) => {
        await ctx.send({ type: "bash", command: "echo bash-ran", excludeFromContext: true });
        await ctx.settle(1500);
      },
    },
    {
      name: "session_switching",
      run: async (ctx) => {
        if (store.entryId) await ctx.send({ type: "fork", entryId: store.entryId });
        await ctx.send({ type: "get_fork_messages" });
        await ctx.send({ type: "clone" });
        await ctx.send({ type: "new_session" });
        if (store.sessionFile)
          await ctx.send({ type: "switch_session", sessionPath: store.sessionFile });
        await ctx.send({ type: "get_messages" });
      },
    },
    { name: "state_after", run: async (ctx) => ctx.send({ type: "get_state" }) },
  ];
}

function collapse(sequence) {
  const collapsed = [];
  for (const type of sequence) {
    const last = collapsed.at(-1);
    if (last && last.type === type) last.count += 1;
    else collapsed.push({ type, count: 1 });
  }
  return collapsed.map((item) => (item.count > 1 ? `${item.type}×${item.count}` : item.type));
}

function summarize(recorder, steps, modelCalls, meta) {
  const counts = {};
  const shapes = {};
  const firstSeenMs = {};
  const byStep = {};
  for (const record of recorder.events) {
    const { type } = record.event;
    counts[type] = (counts[type] ?? 0) + 1;
    const signature = shapeOf(record.event);
    const list = (shapes[type] ??= []);
    if (list.length < 4 && !list.includes(signature)) list.push(signature);
    if (firstSeenMs[type] === undefined) firstSeenMs[type] = record.at;
    (byStep[record.step] ??= []).push(type);
  }
  return {
    ...meta,
    commands: steps.flatMap((step) => step.commands ?? []),
    stepErrors: steps
      .filter((step) => step.error)
      .map((step) => ({ step: step.name, error: step.error })),
    events: {
      total: recorder.events.length,
      sequence: recorder.events.map((record) => record.event.type),
      sequenceByStep: Object.fromEntries(
        Object.entries(byStep).map(([step, sequence]) => [step, collapse(sequence)]),
      ),
      counts,
      shapes,
      firstSeenMs,
    },
    frames: { total: recorder.frames, nonJson: recorder.nonJson.slice(0, 10) },
    modelCalls,
    channels: { inventory: meta.channelInventory, probes: meta.channelProbes ?? [] },
    stderrTail: recorder.stderrTail,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      cli: { type: "string" },
      label: { type: "string" },
      out: { type: "string" },
      node: { type: "string" },
      "work-dir": { type: "string" },
      "extension-dir": { type: "string" },
      extension: { type: "string", multiple: true },
      "cli-arg": { type: "string", multiple: true },
      "probe-channels": { type: "boolean", default: false },
      "fixture-dir": { type: "string" },
      "export-fixture": { type: "string" },
      keep: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  // Turn an existing summary into a committable fixture without re-running:
  //   capture-rpc.mjs --export-fixture <run.summary.json> --label <name> --fixture-dir <dir>
  if (values["export-fixture"]) {
    if (!values.label || !values["fixture-dir"]) {
      console.error("--export-fixture needs --label and --fixture-dir");
      process.exit(2);
    }
    const fixture = sanitizeForFixture(JSON.parse(readFileSync(values["export-fixture"], "utf8")));
    mkdirSync(values["fixture-dir"], { recursive: true });
    const target = path.join(values["fixture-dir"], `${values.label}.summary.json`);
    writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`fixture: ${target}`);
    process.exit(0);
  }
  if (values.help || !values.cli || !values.label || !values.out) {
    console.error(
      "usage: capture-rpc.mjs --cli <cli.js> --label <name> --out <dir> [--node <bin>] [--work-dir <dir>] [--extension-dir <dir>] [--extension <path>]... [--cli-arg <arg>]... [--probe-channels] [--keep] [--verbose]",
    );
    process.exit(values.help ? 0 : 2);
  }

  const cliPath = path.resolve(values.cli);
  const outDir = path.resolve(values.out);
  const workDir = values["work-dir"]
    ? path.resolve(values["work-dir"])
    : path.join(tmpdir(), "pi-contract", values.label);
  const agentDir = path.join(workDir, "agent");
  const projectDir = path.join(workDir, "project");
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });

  const model = await startMockModelServer();
  writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({}, null, 2)}\n`);
  writeFileSync(
    path.join(agentDir, "models.json"),
    `${JSON.stringify(
      {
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
      },
      null,
      2,
    )}\n`,
  );

  const extensionArgs = ["-ne"];
  for (const entry of values.extension ?? []) extensionArgs.push("-e", entry);
  if (values["extension-dir"]) {
    for (const entry of listExtensionEntries(path.resolve(values["extension-dir"])))
      extensionArgs.push("-e", entry);
  }
  for (const arg of values["cli-arg"] ?? []) extensionArgs.push(arg);

  const nodeBin = values.node ?? process.execPath;
  const args = [cliPath, "--mode", "rpc", ...extensionArgs];
  const frames = [];
  const startedAt = new Date();
  const loadBefore = loadavg()
    .map((value) => value.toFixed(2))
    .join(" ");

  const child = spawn(nodeBin, args, {
    cwd: projectDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const recorder = new RpcRecorder(child, (entry) => frames.push(entry));
  recorder.start();

  const steps = [];
  const store = {};
  const channelProbes = [];
  let channelInventory;
  let fatal;
  // The CLI may need a while to boot under load, so the readiness probe gets
  // its own generous timeout instead of the per-command one.
  try {
    await recorder.send({ type: "get_state", id: "ready" }, READY_TIMEOUT_MS);
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error);
  }

  if (!fatal) {
    const ctx = {
      send: async (command) => {
        const started = Date.now();
        const current = steps.at(-1);
        const entry = {
          step: current?.name,
          type: command.type,
          success: null,
          error: undefined,
          durationMs: undefined,
          dataShape: undefined,
        };
        (current.commands ??= []).push(entry);
        try {
          const { frame } = await recorder.send(command);
          entry.durationMs = Date.now() - started;
          entry.success = frame.success === true;
          entry.error =
            frame.success === true
              ? undefined
              : String(frame.error ?? frame.message ?? "unsuccessful response");
          entry.dataShape = shapeOf(frame);
          return frame;
        } catch (error) {
          entry.durationMs = Date.now() - started;
          entry.error = error instanceof Error ? error.message : String(error);
          return undefined;
        }
      },
      waitEvent: (predicate, options) => recorder.waitEvent(predicate, options),
      settle: (quietMs) => recorder.settle(quietMs),
      eventIndex: () => recorder.events.length,
      // Streaming scenarios need a known starting point; an abort on an
      // idle agent is a harmless no-op.
      ensureIdle: async () => {
        await ctx.send({ type: "abort" });
        await recorder.settle(600);
      },
    };

    for (const step of buildScenario(store)) {
      const record = { name: step.name, commands: [], error: undefined };
      steps.push(record);
      recorder.currentStep = step.name;
      if (step.name === "state") {
        const state = await ctx.send({ type: "get_state" });
        store.sessionFile = state?.data?.sessionFile;
        continue;
      }
      try {
        await step.run(ctx);
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error);
      }
    }

    if (values["probe-channels"]) {
      // Read-only channel probes: which channels the loaded extensions
      // registered, and what their replies look like.
      recorder.currentStep = "channels";
      const channelMap = await loadChannelMethodMap();
      channelInventory = Object.fromEntries(
        Object.entries(channelMap ?? {}).map(([channel, methods]) => [
          channel,
          [...methods].sort(),
        ]),
      );
      for (const [channel, methods] of Object.entries(loadReadOnlyChannelProbes())) {
        for (const method of methods) {
          const started = Date.now();
          const entry = {
            channel,
            method,
            outcome: "unanswered",
            error: undefined,
            durationMs: undefined,
            dataShape: undefined,
          };
          try {
            const { frame } = await recorder.callChannel(channel, { __call: method });
            entry.durationMs = Date.now() - started;
            const { invokeId, ...rest } = frame.data ?? {};
            entry.outcome = "replied";
            entry.dataShape = shapeOf(rest);
            if (typeof rest.error === "string") entry.error = rest.error.slice(0, 160);
            else if (rest.success === false) entry.error = "success:false";
          } catch (error) {
            entry.durationMs = Date.now() - started;
            entry.error = error instanceof Error ? error.message : String(error);
          }
          channelProbes.push(entry);
        }
      }
    }
  }

  child.stdin.end();
  await withTimeout(new Promise((resolve) => child.once("exit", resolve)), 5000, "CLI exit").catch(
    () => {
      child.kill("SIGTERM");
    },
  );
  await model.close();

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    path.join(outDir, `${values.label}.frames.jsonl`),
    `${frames.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  const packageInfo = readPackageInfo(cliPath);
  const summary = summarize(recorder, steps, model.calls, {
    label: values.label,
    cli: cliPath,
    package: packageInfo,
    args,
    startedAt: startedAt.toISOString(),
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      kernel: release(),
      loadavgBefore: loadBefore,
    },
    channelInventory,
    channelProbes,
    fatal,
  });
  writeFileSync(
    path.join(outDir, `${values.label}.summary.json`),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  if (values["fixture-dir"]) {
    const fixtureDir = path.resolve(values["fixture-dir"]);
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(
      path.join(fixtureDir, `${values.label}.summary.json`),
      `${JSON.stringify(sanitizeForFixture(summary), null, 2)}\n`,
    );
  }
  if (!values.keep) rmSync(workDir, { recursive: true, force: true });

  const ok = summary.commands.filter((command) => command.success === true).length;
  const failed = summary.commands.filter((command) => command.success === false).length;
  const unanswered = summary.commands.filter((command) => command.success === null).length;
  console.log(`[${values.label}] ${packageInfo.name}@${packageInfo.version}`);
  console.log(
    `  commands: ${ok} ok, ${failed} rejected, ${unanswered} unanswered; steps with errors: ${summary.stepErrors.length}`,
  );
  console.log(
    `  events: ${recorder.events.length} frames, ${Object.keys(summary.events.counts).length} distinct types`,
  );
  console.log(
    `  model calls: ${model.calls.length} (${[...new Set(model.calls.map((call) => call.route))].join(", ")})`,
  );
  if (channelProbes.length) {
    const replied = channelProbes.filter((probe) => probe.outcome === "replied");
    const clean = replied.filter((probe) => !probe.error);
    console.log(
      `  channel probes: ${channelProbes.length} sent, ${replied.length} replied (${clean.length} without error)`,
    );
  }
  if (values.verbose) {
    for (const command of summary.commands) {
      const mark = command.success === true ? "ok  " : command.success === false ? "REJ " : "----";
      console.log(
        `  ${mark} ${String(command.step).padEnd(26)} ${command.type.padEnd(26)} ${String(command.durationMs).padStart(6)}ms${command.error ? `  ${command.error.slice(0, 110)}` : ""}`,
      );
    }
  }
  if (fatal) console.log(`  FATAL: ${fatal}`);
  if (recorder.stderrTail.trim()) {
    console.log(`  stderr tail:\n${recorder.stderrTail.trim().split("\n").slice(-6).join("\n")}`);
  }
  if (summary.stepErrors.length) {
    console.log(
      `  step errors: ${summary.stepErrors.map((item) => `${item.step}: ${item.error}`).join("; ")}`,
    );
  }
  console.log(
    `  summary: ${path.join(outDir, `${values.label}.summary.json`)} (load before run: ${loadBefore})`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}
