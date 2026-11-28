#!/usr/bin/env node
// Export the raw stdout frames of one capture-rpc.mjs run as unit-test fixtures:
//
//   node scripts/pi-contract/export-raw-frames.mjs \
//     --frames logs/pi-contract/<label>.frames.jsonl --label <label> \
//     --out-dir test/fixtures/pi-contract/raw
//
// Writes <label>-commands.json (one response per command type) and
// <label>-events.json (up to 5 frames per event kind). Strings are scrubbed the
// same way the summary fixtures are (local paths, local mock addresses) and cut
// at 200 characters, so nothing from the capturing machine lands in the repo.
//
// Always capture under an isolated HOME first (the fork's hooks extension reads
// ~/.claude and ~/.pi and would otherwise record — and run — the user's hooks):
//
//   HOME=$(mktemp -d) node scripts/pi-contract/capture-rpc.mjs --cli <cli.js> \
//     --label <label> --out logs/pi-contract --probe-channels
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const MAX_STRING = 200;
const MAX_SAMPLES_PER_KIND = 5;

function scrubString(value) {
  const withoutPaths = value.replace(/\/(?:Users|var|private|tmp)\/[^\s"'`,)]+/g, "<path>");
  const withoutLocalAddresses = withoutPaths.replace(
    /http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/g,
    "<mock>",
  );
  if (withoutLocalAddresses.length <= MAX_STRING) return withoutLocalAddresses;
  return `${withoutLocalAddresses.slice(0, MAX_STRING)}…<truncated>`;
}

export function scrub(value) {
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrub(inner)]));
  }
  return value;
}

/** Event kind: the frame type, plus the variant the unit tests key on. */
export function eventKind(frame) {
  if (frame.type === "message_start" || frame.type === "message_end") {
    return `${frame.type}:${frame.message?.role ?? "unknown"}`;
  }
  if (frame.type === "message_update") {
    return `${frame.type}:${frame.assistantMessageEvent?.type ?? "unknown"}`;
  }
  return frame.type;
}

export function exportRawFrames(lines, label) {
  const responses = {};
  const samples = {};
  for (const { dir, frame } of lines) {
    if (dir !== "out") continue;
    if (frame.type === "response") {
      const type = frame.command;
      // Prefer a successful reply: the shape of a rejected command carries no data.
      if (responses[type]?.success) continue;
      const { command, success, data } = frame;
      responses[type] = data === undefined ? { command, success } : { command, success, data };
      continue;
    }
    const kind = eventKind(frame);
    (samples[kind] ??= []).push(frame);
  }
  const cappedSamples = Object.fromEntries(
    Object.entries(samples).map(([kind, frames]) => [kind, frames.slice(0, MAX_SAMPLES_PER_KIND)]),
  );
  return {
    commands: { source: label, responses: scrub(responses) },
    events: { source: label, samples: scrub(cappedSamples) },
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      frames: { type: "string" },
      label: { type: "string" },
      "out-dir": { type: "string" },
    },
  });
  if (!values.frames || !values.label || !values["out-dir"]) {
    console.error(
      "usage: export-raw-frames.mjs --frames <label>.frames.jsonl --label <label> --out-dir <dir>",
    );
    process.exit(2);
  }
  const lines = readFileSync(values.frames, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const { commands, events } = exportRawFrames(lines, values.label);
  const outDir = path.resolve(values["out-dir"]);
  writeFileSync(
    path.join(outDir, `${values.label}-commands.json`),
    `${JSON.stringify(commands, null, 2)}\n`,
  );
  writeFileSync(
    path.join(outDir, `${values.label}-events.json`),
    `${JSON.stringify(events, null, 2)}\n`,
  );
  console.log(
    `${values.label}: ${Object.keys(commands.responses).length} command responses, ` +
      `${Object.keys(events.samples).length} event kinds -> ${outDir}`,
  );
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main();
}
