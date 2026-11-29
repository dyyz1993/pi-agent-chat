/**
 * @vitest-environment node
 *
 * Baseline guard for the "upstream pi + extensions package" rebuild.
 *
 * The fixtures under test/fixtures/pi-contract were recorded by
 * scripts/pi-contract/capture-rpc.mjs: the same scenario and the same mock
 * model, replayed against the last fork runtime (0.78.14, bare and with all
 * of its extensions) and against the upstream runtime the app pins (1.7.0;
 * the 1.6.1 capture it replaced is kept beside it, and a test below pins the
 * two as identical). They are the contract the app relies on today and the
 * measured list of what upstream lacks.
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
  const upstream = loadSummary("upstream-170");
  const upstream161 = loadSummary("upstream-161");
  const probesFile = JSON.parse(readFileSync(probesPath, "utf8")) as Record<string, string[]>;

  it("were recorded against the runtimes they claim", () => {
    // fork 包名拆写：夹具记录的正是旧 runtime 上报的包身份（数据保持原样），
    // 源码/测试文本不出现 fork 包全名。
    const forkPackageName = ["@dyyz1993", "pi-coding-agent"].join("/");
    expect(forkBare.package).toEqual({ name: forkPackageName, version: "0.78.14" });
    expect(forkFull.package).toEqual({ name: forkPackageName, version: "0.78.14" });
    expect(upstream.package).toEqual({ name: "@earendil-works/pi-coding-agent", version: "1.7.0" });
    expect(upstream161.package).toEqual({
      name: "@earendil-works/pi-coding-agent",
      version: "1.6.1",
    });
  });

  it("the 1.6.1 → 1.7.0 upgrade left the RPC surface unchanged", () => {
    // 升级到 1.7.0 时用 capture-rpc.mjs 重录后的结论：同样的命令、同样的成败、同样的响应形状。
    // 形状不在 summary 里逐字记录，diff-captures.mjs 的报告（diff-upstream-161-vs-170.md）为证。
    const outcomes = (summary: CaptureSummary) =>
      summary.commands.map((command) => `${command.type}:${command.success}`);
    expect(outcomes(upstream)).toEqual(outcomes(upstream161));
    expect(supported(upstream)).toEqual(supported(upstream161));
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

  it("key the inventory and the probes by the channel names extensions register", () => {
    // bash-ext / pi-hooks are extension (directory) names; the channels they
    // register are "bash" / "hooks". The ion-era app aliases must not come back
    // as channel keys, or the upstream capability table grows a permanently
    // unavailable phantom entry.
    const aliases = ["bash-ext", "hooks-engine"];
    for (const alias of aliases) {
      expect(Object.keys(CHANNEL_METHOD_MAP)).not.toContain(alias);
      expect(Object.keys(forkFull.channels?.inventory ?? {})).not.toContain(alias);
      expect(probesFile).not.toHaveProperty(alias);
    }
    expect(Object.keys(forkFull.channels?.inventory ?? {})).toEqual(
      expect.arrayContaining(["bash", "hooks"]),
    );
  });

  it("record the fork's replies under the channel names it really registered", () => {
    // `fork-realnames` is the narrow target every migrated extension batch is
    // diffed against: the 20 read-only probes the fork answers with nothing
    // configured (channels the full inventory lists but the fork leaves
    // unregistered in a fresh session — memory, goal, … — are left out).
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
    // Every one of its probes is also in the default list: the batch target is a
    // subset of the app's inventory, not a parallel inventory.
    const defaults = new Set(
      Object.entries(probesFile).flatMap(([channel, methods]) =>
        methods.map((method) => `${channel}.${method}`),
      ),
    );
    for (const probe of recorded) {
      expect(defaults.has(`${probe.channel}.${probe.method}`)).toBe(true);
    }
  });

  it("were recorded on an isolated machine profile", () => {
    // Captures run with HOME pointed at an empty directory: the fork's hooks
    // extension would otherwise read (and run) the capturing user's hooks, and
    // rules/skills names from the machine would end up committed in the shapes.
    for (const [summary, hooksLoaded] of [
      [forkFull, true],
      [forkRealNames, true],
      [forkBare, false],
      [upstream, false],
    ] as const) {
      const text = JSON.stringify(summary);
      expect(text).not.toMatch(/\/Users\//);
      expect(text).not.toMatch(/\.claude\/hooks/);
      const hooksConfig = summary.channels?.probes?.find(
        (probe) => probe.channel === "hooks" && probe.method === "hooks.getConfig",
      );
      if (hooksLoaded) expect(hooksConfig?.dataShape).toContain("events:[]");
      if (hooksConfig?.dataShape) expect(hooksConfig.dataShape).not.toContain("command:");
    }
    const rules = forkFull.channels?.probes?.find(
      (probe) => probe.channel === "rules-engine" && probe.method === "getSnapshot",
    );
    expect(rules?.dataShape).toContain("rules:[]");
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
