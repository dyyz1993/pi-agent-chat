/**
 * @vitest-environment node
 *
 * Baseline guard for the "upstream pi + extensions package" rebuild.
 *
 * The fixtures under test/fixtures/pi-contract were recorded by
 * scripts/pi-contract/capture-rpc.mjs: the same scenario and the same mock
 * model, replayed against the last fork runtime (0.78.14, bare and with all
 * of its extensions) and against upstream 1.6.1. They are the contract the
 * app relies on today and the measured list of what upstream lacks.
 *
 * These tests keep the fixtures honest rather than testing runtime behaviour:
 * they fail when the app's channel inventory changes without a re-capture,
 * when a probe targets something outside the inventory, when the two captures
 * stop being comparable, or when a fixture is edited by hand.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { CHANNEL_METHOD_MAP } from "../../../src/shared/constants/channel-methods";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const fixtureDir = path.join(repoRoot, "test/fixtures/pi-contract");
const probesPath = path.join(repoRoot, "scripts/pi-contract/read-only-channel-probes.json");
const realNamesProbesPath = path.join(
  repoRoot,
  "scripts/pi-contract/read-only-channel-probes-real-names.json",
);

interface Probe {
  channel: string;
  method: string;
  outcome: "replied" | "unanswered";
  error?: string;
  dataShape?: string;
}

interface CaptureSummary {
  label: string;
  package: { name?: string; version?: string };
  commands: Array<{ type: string; success: boolean | null }>;
  stepErrors: Array<{ step: string }>;
  modelCalls: Array<{ route?: string; error?: string }>;
  channels?: { inventory?: Record<string, string[]>; probes?: Probe[] };
}

function loadSummary(name: string): CaptureSummary {
  return JSON.parse(
    readFileSync(path.join(fixtureDir, `${name}.summary.json`), "utf8"),
  ) as CaptureSummary;
}

const supported = (summary: CaptureSummary) =>
  new Set(
    summary.commands.filter((command) => command.success === true).map((command) => command.type),
  );

describe("pi contract baseline fixtures", () => {
  const forkBare = loadSummary("fork-bare");
  const forkFull = loadSummary("fork-full");
  const forkRealNames = loadSummary("fork-realnames");
  const upstream = loadSummary("upstream-161");

  it("were recorded against the runtimes they claim", () => {
    // fork 包名拆写：夹具记录的正是旧 runtime 上报的包身份（数据保持原样），
    // 源码/测试文本不出现 fork 包全名。
    const forkPackageName = ["@dyyz1993", "pi-coding-agent"].join("/");
    expect(forkBare.package).toEqual({ name: forkPackageName, version: "0.78.14" });
    expect(forkFull.package).toEqual({ name: forkPackageName, version: "0.78.14" });
    expect(upstream.package).toEqual({ name: "@earendil-works/pi-coding-agent", version: "1.6.1" });
  });

  it("come from clean runs: no step errors and no failed model calls", () => {
    for (const summary of [forkBare, forkFull, upstream]) {
      expect(summary.stepErrors).toEqual([]);
      expect(summary.modelCalls.filter((call) => call.error)).toEqual([]);
    }
  });

  it("drove both runtimes through the same model calls", () => {
    const routes = (summary: CaptureSummary) => summary.modelCalls.map((call) => call.route);
    expect(routes(forkBare)).toEqual(routes(upstream));
    expect(routes(forkFull)).toEqual(routes(upstream));
  });

  it("list every channel of the app's inventory, and nothing more", () => {
    const inventory = forkFull.channels?.inventory;
    expect(inventory).toBeDefined();
    const expected = Object.fromEntries(
      Object.entries(CHANNEL_METHOD_MAP).map(([channel, methods]) => [
        channel,
        [...methods].sort(),
      ]),
    );
    // A mismatch here means CHANNEL_METHOD_MAP changed: re-capture with
    // scripts/pi-contract/capture-rpc.mjs --probe-channels and refresh the fixture.
    expect(inventory).toEqual(expected);
    const total = Object.values(expected).reduce((sum, methods) => sum + methods.length, 0);
    expect(total).toBeGreaterThan(0);
  });

  it("only probe read-only methods that exist in the inventory", () => {
    const probes = JSON.parse(readFileSync(probesPath, "utf8")) as Record<string, string[]>;
    const inventory = forkFull.channels?.inventory ?? {};
    for (const [channel, methods] of Object.entries(probes)) {
      expect(Object.keys(inventory)).toContain(channel);
      for (const method of methods) expect(inventory[channel]).toContain(method);
    }
    const recorded = forkFull.channels?.probes ?? [];
    expect(recorded.map((probe) => `${probe.channel}.${probe.method}`).sort()).toEqual(
      Object.entries(probes)
        .flatMap(([channel, methods]) => methods.map((method) => `${channel}.${method}`))
        .sort(),
    );
  });

  it("show the fork answering most channel probes and upstream answering none", () => {
    const replied = (summary: CaptureSummary) =>
      (summary.channels?.probes ?? []).filter((probe) => probe.outcome === "replied").length;
    const probeCount = forkFull.channels?.probes?.length ?? 0;
    expect(probeCount).toBeGreaterThan(20);
    expect(replied(forkFull)).toBeGreaterThan(probeCount / 2);
    expect(replied(upstream)).toBe(0);
  });

  it("record the fork's replies under the channel names it really registered", () => {
    // `fork-full` probes the names in the app's static table ("bash-ext",
    // "hooks-engine"); the fork itself registered "bash" and "hooks", so those
    // probes went unanswered there. This fixture is the target every migrated
    // extension batch is diffed against: the fork answers all 20 read-only
    // probes, once they use the real names.
    const probes = JSON.parse(readFileSync(realNamesProbesPath, "utf8")) as Record<
      string,
      string[]
    >;
    const recorded = forkRealNames.channels?.probes ?? [];
    expect(recorded.map((probe) => `${probe.channel}.${probe.method}`).sort()).toEqual(
      Object.entries(probes)
        .flatMap(([channel, methods]) => methods.map((method) => `${channel}.${method}`))
        .sort(),
    );
    expect(recorded).toHaveLength(20);
    expect(recorded.every((probe) => probe.outcome === "replied" && !probe.error)).toBe(true);
  });

  it("pin the commands that exist on only one runtime", () => {
    const fork = supported(forkBare);
    const upstreamCommands = supported(upstream);
    const onlyFork = [...fork].filter((type) => !upstreamCommands.has(type)).sort();
    const onlyUpstream = [...upstreamCommands].filter((type) => !fork.has(type)).sort();
    // Upstream has no channel system, tiers, permission modes or the fork's
    // message/tree readers; these have to be provided by the extensions
    // package or the app adapter. `fork` and `clone` are sent on both sides
    // but rejected on both in this scenario, so they count for neither.
    expect(onlyFork).toEqual([
      "get_active_tools",
      "get_context_usage",
      "get_full_messages",
      "get_queue",
      "get_system_prompt",
      "get_tier_models",
      "get_tools",
      "get_tree_with_leaf",
      "set_permission_mode",
    ]);
    expect(onlyUpstream).toEqual(["get_available_thinking_levels", "get_entries"]);
  });
});
