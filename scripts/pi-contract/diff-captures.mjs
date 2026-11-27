#!/usr/bin/env node
// Compare two capture-rpc.mjs summaries (same scenario, two runtimes) and
// print what differs: which commands exist on each side, where response or
// event shapes diverge, and how the event stream differs step by step.
//
//   node scripts/pi-contract/diff-captures.mjs \
//     --a logs/pi-contract/fork-bare.summary.json \
//     --b logs/pi-contract/upstream-161.summary.json \
//     --labels fork,upstream [--out logs/pi-contract/diff.md]

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

function statusOf(command) {
  if (command.success === true) return "ok";
  if (command.success === false) return `rejected: ${command.error}`;
  return `unanswered: ${command.error}`;
}

function indexCommands(summary) {
  const byType = new Map();
  for (const command of summary.commands) {
    const existing = byType.get(command.type);
    // A type sent several times counts as supported when any attempt worked.
    if (!existing || (command.success === true && existing.success !== true))
      byType.set(command.type, command);
  }
  return byType;
}

function compareCommands(a, b) {
  const types = [...new Set([...a.keys(), ...b.keys()])].sort();
  return types.map((type) => {
    const left = a.get(type);
    const right = b.get(type);
    let shape = "-";
    if (left?.success === true && right?.success === true) {
      shape = left.dataShape === right.dataShape ? "same" : "DIFFERENT";
    }
    return {
      type,
      a: left ? statusOf(left) : "not sent",
      b: right ? statusOf(right) : "not sent",
      shape,
      left,
      right,
    };
  });
}

function compareEvents(a, b) {
  const types = [
    ...new Set([...Object.keys(a.events.counts), ...Object.keys(b.events.counts)]),
  ].sort();
  return types.map((type) => {
    const left = a.events.shapes[type] ?? [];
    const right = b.events.shapes[type] ?? [];
    const shared = left.filter((signature) => right.includes(signature));
    return {
      type,
      a: a.events.counts[type] ?? 0,
      b: b.events.counts[type] ?? 0,
      aOnly: left.filter((signature) => !right.includes(signature)),
      bOnly: right.filter((signature) => !left.includes(signature)),
      shared: shared.length,
    };
  });
}

function truncate(text, max = 160) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function render({ labels, a, b, commands, events }) {
  const [labelA, labelB] = labels;
  const lines = [];
  lines.push(`# pi RPC contract diff: ${labelA} vs ${labelB}`);
  lines.push("");
  lines.push(
    `- ${labelA}: ${a.package?.name}@${a.package?.version} (${a.commands.length} commands, ${a.events.total} events)`,
  );
  lines.push(
    `- ${labelB}: ${b.package?.name}@${b.package?.version} (${b.commands.length} commands, ${b.events.total} events)`,
  );
  if (a.fatal || b.fatal) lines.push(`- FATAL: ${a.fatal ?? "-"} / ${b.fatal ?? "-"}`);
  lines.push("");

  const onlyA = commands.filter((row) => row.a.startsWith("ok") && !row.b.startsWith("ok"));
  const onlyB = commands.filter((row) => row.b.startsWith("ok") && !row.a.startsWith("ok"));
  const both = commands.filter((row) => row.a.startsWith("ok") && row.b.startsWith("ok"));
  const changed = both.filter((row) => row.shape === "DIFFERENT");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Supported on both: ${both.length} (shape changed: ${changed.length})`);
  lines.push(`- Only on ${labelA}: ${onlyA.length} (${onlyA.map((row) => row.type).join(", ")})`);
  lines.push(`- Only on ${labelB}: ${onlyB.length} (${onlyB.map((row) => row.type).join(", ")})`);
  lines.push(
    `- Event types: ${Object.keys(a.events.counts).length} on ${labelA}, ${Object.keys(b.events.counts).length} on ${labelB}; only ${labelA}: ${
      events
        .filter((row) => row.a > 0 && row.b === 0)
        .map((row) => row.type)
        .join(", ") || "-"
    }; only ${labelB}: ${
      events
        .filter((row) => row.b > 0 && row.a === 0)
        .map((row) => row.type)
        .join(", ") || "-"
    }`,
  );
  lines.push("");

  lines.push("## Commands");
  lines.push("");
  lines.push(`| command | ${labelA} | ${labelB} | response shape |`);
  lines.push("|---|---|---|---|");
  for (const row of commands) {
    lines.push(
      `| \`${row.type}\` | ${truncate(row.a, 70)} | ${truncate(row.b, 70)} | ${row.shape} |`,
    );
  }
  lines.push("");

  if (changed.length) {
    lines.push("### Shape differences on shared commands");
    lines.push("");
    for (const row of changed) {
      lines.push(`**\`${row.type}\`**`);
      lines.push("");
      lines.push(`- ${labelA}: \`${truncate(row.left.dataShape, 900)}\``);
      lines.push(`- ${labelB}: \`${truncate(row.right.dataShape, 900)}\``);
      lines.push("");
    }
  }

  lines.push("## Events");
  lines.push("");
  lines.push(
    `| event | ${labelA} count | ${labelB} count | shared shapes | shapes only on ${labelA} | shapes only on ${labelB} |`,
  );
  lines.push("|---|---|---|---|---|---|");
  for (const row of events) {
    lines.push(
      `| \`${row.type}\` | ${row.a} | ${row.b} | ${row.shared} | ${row.aOnly.length} | ${row.bOnly.length} |`,
    );
  }
  lines.push("");
  const divergent = events.filter(
    (row) => row.a > 0 && row.b > 0 && (row.aOnly.length > 0 || row.bOnly.length > 0),
  );
  if (divergent.length) {
    lines.push("### Event shape differences");
    lines.push("");
    for (const row of divergent) {
      lines.push(`**\`${row.type}\`**`);
      lines.push("");
      for (const signature of row.aOnly) lines.push(`- ${labelA}: \`${truncate(signature, 700)}\``);
      for (const signature of row.bOnly) lines.push(`- ${labelB}: \`${truncate(signature, 700)}\``);
      lines.push("");
    }
  }

  const probesA = new Map(
    (a.channels?.probes ?? []).map((probe) => [`${probe.channel}.${probe.method}`, probe]),
  );
  const probesB = new Map(
    (b.channels?.probes ?? []).map((probe) => [`${probe.channel}.${probe.method}`, probe]),
  );
  if (probesA.size || probesB.size) {
    const probeStatus = (probe) =>
      !probe
        ? "not probed"
        : probe.outcome !== "replied"
          ? `no reply (${probe.error})`
          : probe.error
            ? `error: ${probe.error}`
            : "replied";
    lines.push("## Channel probes (read-only methods)");
    lines.push("");
    lines.push(`| channel.method | ${labelA} | ${labelB} | reply shape |`);
    lines.push("|---|---|---|---|");
    for (const key of [...new Set([...probesA.keys(), ...probesB.keys()])]) {
      const left = probesA.get(key);
      const right = probesB.get(key);
      const shape =
        left?.outcome === "replied" && right?.outcome === "replied"
          ? left.dataShape === right.dataShape
            ? "same"
            : "DIFFERENT"
          : "-";
      lines.push(
        `| \`${key}\` | ${truncate(probeStatus(left), 80)} | ${truncate(probeStatus(right), 80)} | ${shape} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Event sequence by step");
  lines.push("");
  const steps = [
    ...new Set([...Object.keys(a.events.sequenceByStep), ...Object.keys(b.events.sequenceByStep)]),
  ];
  lines.push(`| step | ${labelA} | ${labelB} |`);
  lines.push("|---|---|---|");
  for (const step of steps) {
    const left = (a.events.sequenceByStep[step] ?? []).join(" ");
    const right = (b.events.sequenceByStep[step] ?? []).join(" ");
    lines.push(`| ${step} | ${left || "-"} | ${right || "-"} |`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function main() {
  const { values } = parseArgs({
    options: {
      a: { type: "string" },
      b: { type: "string" },
      labels: { type: "string", default: "a,b" },
      out: { type: "string" },
    },
  });
  if (!values.a || !values.b) {
    console.error(
      "usage: diff-captures.mjs --a <a.summary.json> --b <b.summary.json> [--labels a,b] [--out report.md]",
    );
    process.exit(2);
  }
  const a = JSON.parse(readFileSync(values.a, "utf8"));
  const b = JSON.parse(readFileSync(values.b, "utf8"));
  const commands = compareCommands(indexCommands(a), indexCommands(b));
  const events = compareEvents(a, b);
  const report = render({ labels: values.labels.split(","), a, b, commands, events });
  if (values.out) writeFileSync(values.out, report);
  process.stdout.write(report);
}

main();
