#!/usr/bin/env node
/**
 * Probe: can upstream pi (dist-based SessionManager + real CLI RPC mode) read
 * session files written by the old pi fork, and does it rewrite them?
 *
 * Read-only with respect to the sample copies except when the library or CLI
 * itself rewrites a file (that is the behaviour under test; hashes before/after
 * are reported). Never prints message bodies: only counts, types and errors.
 *
 * Usage (run from the app worktree, not from the upstream package dir):
 *   node scripts/pi-contract/probe-session-compat.mjs \
 *     --upstream /tmp/zc-pi-upstream-1.6.1/node_modules/@earendil-works/pi-coding-agent \
 *     --samples /tmp/zc-pi-session-sample \
 *     --out /tmp/zc-pi-probe-out \
 *     --agent-dir /tmp/zc-pi-upstream-agentdir
 *
 * Options:
 *   --session-dir <dir>  CLI --session-dir (default <out>/cli-sessions)
 *   --skip-lib           skip method A (library)
 *   --skip-cli           skip method B (real CLI)
 *   --ensure-tmp-cwd     create a missing stored cwd only when it is under /tmp or /var/folders
 *   --only <substr>      only run files whose relative path contains <substr>
 *   --timeout <ms>       per RPC command timeout (default 180000)
 */

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const KNOWN_UPSTREAM_TYPES = new Set([
  "session",
  "message",
  "model_change",
  "thinking_level_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
  "context_edit",
]);

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    upstream: "/tmp/zc-pi-upstream-1.6.1/node_modules/@earendil-works/pi-coding-agent",
    samples: "/tmp/zc-pi-session-sample",
    out: "/tmp/zc-pi-probe-out",
    agentDir: "/tmp/zc-pi-upstream-agentdir",
    sessionDir: null,
    skipLib: false,
    skipCli: false,
    ensureTmpCwd: false,
    only: null,
    timeout: 180000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === "--upstream") out.upstream = path.resolve(next());
    else if (a === "--samples") out.samples = path.resolve(next());
    else if (a === "--out") out.out = path.resolve(next());
    else if (a === "--agent-dir") out.agentDir = path.resolve(next());
    else if (a === "--session-dir") out.sessionDir = path.resolve(next());
    else if (a === "--skip-lib") out.skipLib = true;
    else if (a === "--skip-cli") out.skipCli = true;
    else if (a === "--ensure-tmp-cwd") out.ensureTmpCwd = true;
    else if (a === "--only") out.only = next();
    else if (a === "--timeout") out.timeout = Number(next());
    else if (a === "--help" || a === "-h") {
      console.log("See header comment in probe-session-compat.mjs for usage.");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  out.sessionDir ??= path.join(out.out, "cli-sessions");
  return out;
}

// ---------------------------------------------------------------------------
// file walking + metadata snapshot (no content retained)
// ---------------------------------------------------------------------------
function walkJsonl(root) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile() && name.endsWith(".jsonl")) files.push(p);
    }
  }
  return files.sort();
}

function bump(obj, key) {
  obj[key] = (obj[key] ?? 0) + 1;
}

/** One streaming pass: sha256 + line/entry metadata. Never keeps content. */
async function snapshot(file) {
  const hash = createHash("sha256");
  const typeCounts = {};
  const customTypeCounts = {};
  const roleCounts = {};
  const unknownTypes = {};
  let bytes = 0;
  let newlineCount = 0;
  let entryCount = 0;
  let unparsable = 0;
  let headerIndex = -1;
  let headerVersion = null;
  let headerCwd = null;
  let sessionHeaderCount = 0;
  const headerVersions = [];
  let firstType = null;
  let lastType = null;
  let leafPointerCount = 0;
  let foldCount = 0;
  let lastEntryLeafPointer = false;
  let entriesWithoutId = 0;
  let entriesWithoutParentKey = 0;
  let duplicateIds = 0;
  let lastEntryHasId = null;
  const seenIds = new Set();

  let chunks = [];
  let pending = 0;
  let started = false;
  let lastByteWasNewline = false;

  const handleLine = (line) => {
    if (!line.trim()) return false;
    entryCount++;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      unparsable++;
      return false;
    }
    const t = typeof entry?.type === "string" ? entry.type : "(missing)";
    bump(typeCounts, t);
    if (typeof entry?.customType === "string") bump(customTypeCounts, entry.customType);
    if (typeof entry?.message?.role === "string") bump(roleCounts, entry.message.role);
    if (!KNOWN_UPSTREAM_TYPES.has(t)) bump(unknownTypes, t);
    if (t === "leaf_pointer") leafPointerCount++;
    if (t === "fold") foldCount++;
    if (!started) {
      started = true;
      firstType = t;
    }
    if (t === "session" && headerIndex < 0) {
      headerIndex = entryCount - 1;
      headerVersion = entry.version ?? 1;
      headerCwd = typeof entry.cwd === "string" ? entry.cwd : null;
    }
    if (t === "session") {
      sessionHeaderCount++;
      headerVersions.push(entry.version ?? 1);
    }
    lastType = t;
    lastEntryLeafPointer = t === "leaf_pointer";
    lastEntryHasId = typeof entry?.id === "string";
    if (t !== "session") {
      if (typeof entry?.id !== "string") entriesWithoutId++;
      else if (seenIds.has(entry.id)) duplicateIds++;
      else seenIds.add(entry.id);
      if (!("parentId" in (entry ?? {}))) entriesWithoutParentKey++;
    }
    return true;
  };

  const feed = (chunk) => {
    bytes += chunk.length;
    if (chunk.length > 0) lastByteWasNewline = chunk[chunk.length - 1] === 0x0a;
    hash.update(chunk);
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) {
        newlineCount++;
        chunks.push(chunk.subarray(start, i));
        pending += i - start;
        const line = Buffer.concat(chunks, pending).toString("utf8").replace(/\r$/, "");
        chunks = [];
        pending = 0;
        handleLine(line);
        start = i + 1;
      }
    }
    if (start < chunk.length) {
      chunks.push(chunk.subarray(start));
      pending += chunk.length - start;
    }
  };

  await new Promise((resolve, reject) => {
    const rs = createReadStream(file, { highWaterMark: 1 << 20 });
    rs.on("data", feed);
    rs.on("error", reject);
    rs.on("end", () => {
      if (pending > 0 || chunks.length) {
        const line = Buffer.concat(chunks, pending).toString("utf8").replace(/\r$/, "");
        handleLine(line);
      }
      resolve();
    });
  });

  return {
    bytes,
    sha256: hash.digest("hex"),
    newlineCount,
    entryCount,
    unparsable,
    headerIndex,
    headerVersion,
    headerCwd,
    cwdKind: !headerCwd
      ? "no-cwd"
      : existsSync(headerCwd)
        ? "exists"
        : headerCwd.startsWith("/tmp/") || headerCwd.startsWith("/var/folders/")
          ? "missing-tmp"
          : "missing-other",
    endsWithNewline: bytes > 0 && lastByteWasNewline,
    sessionHeaderCount,
    headerVersions,
    firstType,
    lastType,
    lastEntryLeafPointer,
    leafPointerCount,
    foldCount,
    entriesWithoutId,
    entriesWithoutParentKey,
    duplicateIds,
    lastEntryHasId,
    typeCounts,
    customTypeCounts,
    roleCounts,
    unknownTypes,
  };
}

const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    const rs = createReadStream(file);
    rs.on("data", (c) => h.update(c));
    rs.on("error", reject);
    rs.on("end", () => resolve(h.digest("hex")));
  });

// ---------------------------------------------------------------------------
// method A: library (SessionManager.open)
// ---------------------------------------------------------------------------
async function loadUpstream(upstreamDir) {
  const indexUrl = pathToFileURL(path.join(upstreamDir, "dist", "index.js")).href;
  const coreUrl = pathToFileURL(path.join(upstreamDir, "dist", "core", "session-manager.js")).href;
  const mod = await import(indexUrl);
  const core = await import(coreUrl);
  if (typeof mod.SessionManager !== "function") {
    throw new Error("upstream dist/index.js does not export SessionManager");
  }
  const { readFileSync } = await import("node:fs");
  return {
    SessionManager: mod.SessionManager,
    buildSessionContext: mod.buildSessionContext,
    parseSessionEntries: mod.parseSessionEntries,
    CURRENT_SESSION_VERSION: mod.CURRENT_SESSION_VERSION,
    loadEntriesFromFile: core.loadEntriesFromFile,
    version: JSON.parse(readFileSync(path.join(upstreamDir, "package.json"), "utf8")).version,
  };
}

function countTreeNodes(tree) {
  let nodes = 0;
  let nodesWithoutId = 0;
  const seenIds = new Set();
  const stack = [...tree];
  while (stack.length) {
    const node = stack.pop();
    const id = node?.entry?.id;
    if (typeof id === "string") {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    } else {
      nodesWithoutId++;
    }
    nodes++;
    for (const child of node.children ?? []) stack.push(child);
  }
  return { nodes, distinctIds: seenIds.size, nodesWithoutId };
}

function histogramOfEntries(entries) {
  const typeCounts = {};
  const customTypeCounts = {};
  const unknownTypes = {};
  for (const e of entries) {
    const t = typeof e?.type === "string" ? e.type : "(missing)";
    bump(typeCounts, t);
    if (typeof e?.customType === "string") bump(customTypeCounts, e.customType);
    if (!KNOWN_UPSTREAM_TYPES.has(t)) bump(unknownTypes, t);
  }
  return { typeCounts, customTypeCounts, unknownTypes };
}

async function methodA(up, file, sessionDir) {
  const result = { ok: false, ms: null, error: null };
  let parseSessionEntriesCount = null;
  let parseSessionEntriesError = null;
  try {
    const { readFileSync } = await import("node:fs");
    parseSessionEntriesCount = up.parseSessionEntries(readFileSync(file, "utf8")).length;
  } catch (error) {
    parseSessionEntriesError = `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
  }
  result.parseSessionEntriesCount = parseSessionEntriesCount;
  result.parseSessionEntriesError = parseSessionEntriesError;
  const t0 = performance.now();
  try {
    const mgr = up.SessionManager.open(file, sessionDir, undefined);
    const entries = mgr.getEntries();
    const tree = mgr.getTree();
    const ctx = mgr.buildSessionContext();
    const branch = mgr.getBranch();
    const hist = histogramOfEntries(entries);
    const contextRoles = {};
    for (const m of ctx.messages ?? []) bump(contextRoles, m.role ?? "(missing)");
    result.ok = true;
    result.ms = Math.round(performance.now() - t0);
    result.sessionId = mgr.getSessionId();
    result.sessionFile = mgr.getSessionFile();
    result.header = mgr.getHeader() ?? null;
    result.entryCount = entries.length;
    result.leafId = mgr.getLeafId();
    result.treeRoots = tree.length;
    const treeStats = countTreeNodes(tree);
    result.treeNodes = treeStats.nodes;
    result.treeNodesWithoutId = treeStats.nodesWithoutId;
    result.branchLength = branch.length;
    result.contextMessages = (ctx.messages ?? []).length;
    result.contextRoles = contextRoles;
    result.unknownTypes = hist.unknownTypes;
    result.typeCounts = hist.typeCounts;
    result.customTypeCounts = hist.customTypeCounts;
    result.lastEntryType = entries.at(-1)?.type ?? null;
  } catch (error) {
    result.ms = Math.round(performance.now() - t0);
    result.error = `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
  }
  return result;
}

// ---------------------------------------------------------------------------
// method B: real CLI in RPC mode
// ---------------------------------------------------------------------------
function makeLineReader(onLine) {
  let chunks = [];
  let pending = 0;
  return (chunk) => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) {
        chunks.push(chunk.subarray(start, i));
        pending += i - start;
        const line = Buffer.concat(chunks, pending).toString("utf8").replace(/\r$/, "");
        chunks = [];
        pending = 0;
        start = i + 1;
        if (line.trim()) onLine(line);
      }
    }
    if (start < chunk.length) {
      chunks.push(chunk.subarray(start));
      pending += chunk.length - start;
    }
  };
}

class RpcClient {
  constructor({ cliPath, cwd, env, sessionDir, stderrPath }) {
    this.child = spawn(process.execPath, [cliPath, "--mode", "rpc", "--session-dir", sessionDir], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pending = new Map();
    this.seq = 0;
    this.unparsableLines = 0;
    this.eventCounts = {};
    this.extensionUiRequests = 0;
    this.exit = null;
    this.stderrChunks = [];
    this.stderrPath = stderrPath;

    const feed = makeLineReader((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.unparsableLines++;
        return;
      }
      if (msg?.type === "response") {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          waiter.resolve(msg);
        }
        return;
      }
      if (msg?.type === "extension_ui_request") {
        this.extensionUiRequests++;
        // Never grant anything automatically: cancel every dialog.
        const pre = { type: "extension_ui_response", id: msg.id };
        const response =
          msg.method === "confirm" ? { ...pre, confirmed: false } : { ...pre, cancelled: true };
        this.write(response);
        return;
      }
      bump(this.eventCounts, typeof msg?.type === "string" ? msg.type : "(missing)");
    });
    this.child.stdout.on("data", feed);
    this.child.stderr.on("data", (c) => {
      if (this.stderrChunks.length < 2000) this.stderrChunks.push(c.toString("utf8"));
    });
    this.child.on("exit", (code, signal) => {
      this.exit = { code, signal };
      for (const [, p] of this.pending)
        p.resolve({ type: "response", success: false, error: "process exited" });
      this.pending.clear();
    });
  }

  write(obj) {
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  send(command, timeoutMs) {
    const id = `zc-${++this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ type: "response", success: false, error: `timeout after ${timeoutMs}ms` });
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.write({ id, ...command });
    });
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {}
    const deadline = Date.now() + 20000;
    while (!this.exit && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!this.exit) {
      this.child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 3000));
      if (!this.exit) this.child.kill("SIGKILL");
    }
    try {
      writeFileSync(this.stderrPath, this.stderrChunks.join(""));
    } catch {}
    return this.exit;
  }
}

function entryHistogramFromResponse(entries) {
  const hist = histogramOfEntries(entries ?? []);
  return hist;
}

async function methodB(client, file, timeoutMs) {
  const r = { steps: {}, errors: [] };
  const record = (name, response, extra) => {
    const step = {
      ok: response?.success === true,
      error: response?.success === true ? null : (response?.error ?? "unknown"),
      ms: extra?.ms ?? null,
    };
    if (extra?.data) Object.assign(step, extra.data);
    r.steps[name] = step;
    if (!step.ok) r.errors.push(`${name}: ${step.error}`);
    return step;
  };
  const timed = async (name, command, extract) => {
    const t0 = performance.now();
    const response = await client.send(command, timeoutMs);
    const ms = Math.round(performance.now() - t0);
    return record(name, response, {
      ms,
      data: response?.success === true && extract ? extract(response.data) : null,
    });
  };

  const sw = await timed("switch_session", { type: "switch_session", sessionPath: file }, (d) => ({
    cancelled: d?.cancelled ?? null,
  }));
  if (!sw.ok) return { ...r, skippedAfterSwitch: true };
  r.skippedAfterSwitch = false;

  await timed("get_state", { type: "get_state" }, (d) => ({
    sessionFile: d?.sessionFile ?? null,
    sessionId: d?.sessionId ?? null,
    messageCount: d?.messageCount ?? null,
  }));

  await timed("get_entries", { type: "get_entries" }, (d) => {
    const hist = entryHistogramFromResponse(d?.entries);
    return {
      entryCount: (d?.entries ?? []).length,
      leafId: d?.leafId ?? null,
      typeCounts: hist.typeCounts,
      customTypeCounts: hist.customTypeCounts,
      unknownTypes: hist.unknownTypes,
    };
  });

  await timed("get_tree", { type: "get_tree" }, (d) => {
    const treeStats = countTreeNodes(d?.tree ?? []);
    return {
      roots: (d?.tree ?? []).length,
      nodes: treeStats.nodes,
      nodesWithoutId: treeStats.nodesWithoutId,
      leafId: d?.leafId ?? null,
    };
  });

  await timed("get_messages", { type: "get_messages" }, (d) => {
    const roles = {};
    for (const m of d?.messages ?? []) bump(roles, m?.role ?? "(missing)");
    return { messageCount: (d?.messages ?? []).length, roles };
  });

  await timed("get_session_stats", { type: "get_session_stats" }, (d) => ({
    totalMessages: d?.totalMessages ?? null,
    userMessages: d?.userMessages ?? null,
    assistantMessages: d?.assistantMessages ?? null,
    toolCalls: d?.toolCalls ?? null,
    toolResults: d?.toolResults ?? null,
  }));

  return r;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const worktree = process.cwd();
  if (worktree.startsWith(args.upstream)) {
    throw new Error("run this script from the app worktree, not from the upstream package dir");
  }
  mkdirSync(args.out, { recursive: true, mode: 0o700 });
  mkdirSync(args.agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(args.sessionDir, { recursive: true, mode: 0o700 });
  // The CLI never sees the real HOME (user hooks/rules/skills stay out of the probe).
  const isolatedHome = path.join(args.out, "home");
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(args.agentDir, "settings.json");
  if (!existsSync(settingsPath)) writeFileSync(settingsPath, "{}\n");
  const libSessionDir = path.join(args.out, "lib-sessions");
  mkdirSync(libSessionDir, { recursive: true, mode: 0o700 });

  let files = walkJsonl(args.samples);
  if (!files.length) throw new Error(`no .jsonl files under ${args.samples}`);
  if (args.only) files = files.filter((f) => path.relative(args.samples, f).includes(args.only));
  if (!files.length) throw new Error(`--only matched nothing under ${args.samples}`);

  const samples = files.map((abs, i) => ({
    id: `S${i + 1}`,
    abs,
    rel: path.relative(args.samples, abs),
  }));

  const report = {
    generatedAt: new Date().toISOString(),
    cwd: worktree,
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    loadavg: os.loadavg(),
    args,
    upstream: null,
    samples: [],
  };

  // ---- baseline snapshots -------------------------------------------------
  for (const s of samples) {
    s.before = await snapshot(s.abs);
    console.log(
      `[snapshot] ${s.id} ${(s.before.bytes / 1024).toFixed(1)}KB lines=${s.before.entryCount} v${s.before.headerVersion} first=${s.before.firstType} last=${s.before.lastType}`,
    );
  }

  // ---- method A -----------------------------------------------------------
  let up = null;
  if (!args.skipLib) {
    up = await loadUpstream(args.upstream);
    report.upstream = {
      version: up.version,
      dir: args.upstream,
      currentSessionVersion: up.CURRENT_SESSION_VERSION,
    };
    for (const s of samples) {
      const lib = await methodA(up, s.abs, libSessionDir);
      let loadEntriesCount = null;
      let loadEntriesError = null;
      try {
        loadEntriesCount = up.loadEntriesFromFile(s.abs).length;
      } catch (error) {
        loadEntriesError = `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
      }
      const after = await snapshot(s.abs);
      const expectedEntries =
        s.before.entryCount - s.before.sessionHeaderCount - s.before.unparsable;
      s.lib = {
        ...lib,
        loadEntriesFromFileCount: loadEntriesCount,
        loadEntriesFromFileError: loadEntriesError,
        expectedEntryCount: expectedEntries,
        matchesRawEntries: lib.ok ? lib.entryCount === expectedEntries : null,
      };
      s.afterLib = {
        changed: after.sha256 !== s.before.sha256,
        bytesDelta: after.bytes - s.before.bytes,
        entryDelta: after.entryCount - s.before.entryCount,
        newlineDelta: after.newlineCount - s.before.newlineCount,
        typeDelta: stableDiff(s.before.typeCounts, after.typeCounts),
        sha256: after.sha256,
      };
      console.log(
        `[lib] ${s.id} ok=${lib.ok} ms=${lib.ms} entries=${lib.entryCount ?? "-"} ctxMsgs=${lib.contextMessages ?? "-"} leaf=${lib.leafId ?? "-"} changed=${s.afterLib.changed}`,
      );
    }
  }

  // ---- method B -----------------------------------------------------------
  if (!args.skipCli) {
    if (args.ensureTmpCwd) {
      for (const s of samples) {
        if (s.before.cwdKind !== "missing-tmp") continue;
        try {
          mkdirSync(s.before.headerCwd, { recursive: true, mode: 0o700 });
          s.cwdCreated = true;
        } catch (error) {
          s.cwdCreated = false;
          s.cwdCreateError = `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
        }
        console.log(`[cwd] ${s.id} created=${s.cwdCreated}`);
      }
    }
    const cliPath = path.join(args.upstream, "dist", "cli.js");
    if (!existsSync(cliPath)) throw new Error(`CLI not found: ${cliPath}`);
    const client = new RpcClient({
      cliPath,
      cwd: worktree,
      env: {
        ...process.env,
        HOME: isolatedHome,
        PI_CODING_AGENT_DIR: args.agentDir,
      },
      sessionDir: args.sessionDir,
      stderrPath: path.join(args.out, "cli-stderr.log"),
    });

    const boot = await client.send({ type: "get_state" }, Math.max(args.timeout, 240000));
    report.cliBoot = {
      ok: boot?.success === true,
      error: boot?.success === true ? null : (boot?.error ?? "unknown"),
      sessionFile: boot?.data?.sessionFile ?? null,
      unparsableLines: client.unparsableLines,
      extensionUiRequests: client.extensionUiRequests,
    };
    console.log(`[cli] boot ok=${report.cliBoot.ok} err=${report.cliBoot.error ?? "-"}`);

    for (const s of samples) {
      const cli = await methodB(client, s.abs, args.timeout);
      const after = await snapshot(s.abs);
      s.cli = cli;
      s.afterCli = {
        changed: after.sha256 !== s.before.sha256,
        changedVsAfterLib: up ? after.sha256 !== (s.afterLib?.sha256 ?? s.before.sha256) : null,
        bytesDelta: after.bytes - s.before.bytes,
        entryDelta: after.entryCount - s.before.entryCount,
        newlineDelta: after.newlineCount - s.before.newlineCount,
        typeDelta: stableDiff(s.before.typeCounts, after.typeCounts),
        sha256: after.sha256,
      };
      console.log(
        `[cli] ${s.id} switch=${cli.steps.switch_session?.ok} msgs=${cli.steps.get_messages?.messageCount ?? "-"} entries=${cli.steps.get_entries?.entryCount ?? "-"} tree=${cli.steps.get_tree?.nodes ?? "-"} changed=${s.afterCli.changed} errors=${cli.errors.join("; ") || "-"}`,
      );
    }

    const exit = await client.close();
    report.cliExit = {
      ...exit,
      unparsableLines: client.unparsableLines,
      eventCounts: client.eventCounts,
    };
  }

  // ---- write report -------------------------------------------------------
  for (const s of samples) {
    const { headerCwd, ...beforePublic } = s.before;
    report.samples.push({
      id: s.id,
      rel: s.rel,
      cwdKind: s.before.cwdKind,
      cwdCreated: s.cwdCreated ?? null,
      before: beforePublic,
      lib: s.lib ?? null,
      afterLib: s.afterLib ?? null,
      cli: s.cli ?? null,
      afterCli: s.afterCli ?? null,
    });
  }
  const reportPath = path.join(args.out, "probe-report.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nreport: ${reportPath}`);
}

function stableDiff(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const diff = {};
  for (const k of keys) {
    const b = before?.[k] ?? 0;
    const a = after?.[k] ?? 0;
    if (a !== b) diff[k] = { before: b, after: a };
  }
  return diff;
}

main().catch((error) => {
  console.error(`probe failed: ${error?.stack ?? error}`);
  process.exit(1);
});
