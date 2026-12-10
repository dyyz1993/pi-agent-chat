/**
 * 把实验留下的证据（result.json / timeline.jsonl / 看板快照 / 需求文档）拼成一页自包含的 HTML 报告。
 * 用法：bun scripts/requirements/report.ts --out <文件.html> [--lead "一句话说明"] <场景名>=<证据目录> [<场景名>=<证据目录> …]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Facts {
  scenario: string;
  seconds: number;
  usage: {
    sessions: number;
    requests: number;
    input: number;
    output: number;
    cacheRead: number;
    tools: number;
    toolErrors: number;
    userAsks: number;
  };
  requirements: {
    id: string;
    title: string;
    status: string;
    source: string;
    needsUser: boolean | null;
    verdict: string | null;
    reworks: number;
    mergeConflict: boolean;
    blocked: string | null;
    merge: string | null;
    release: string | null;
    history: string[];
  }[];
  sessions: { label: string; turns: number; tools: number; requests: number; ui: number }[];
}

interface Lane {
  label: string;
  count: number;
  items: { id: string; title: string; tail: string }[];
}

interface Board {
  step: string;
  lanes: Lane[];
}

const esc = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
if (outIndex < 0 || !args[outIndex + 1]) {
  console.error("用法: bun scripts/requirements/report.ts --out <文件.html> <场景名>=<证据目录> …");
  process.exit(2);
}
const out = args[outIndex + 1];
const leadIndex = args.indexOf("--lead");
const lead = leadIndex >= 0 ? args[leadIndex + 1] : "实验环境里跑出来的，不是演示数据。";
// --note "<场景名>:<一句话结论>"（可重复）：写在该场景标题下面
const notes = new Map<string, string>();
args.forEach((arg, index) => {
  if (arg !== "--note") return;
  const split = args[index + 1].indexOf(":");
  notes.set(args[index + 1].slice(0, split), args[index + 1].slice(split + 1));
});
const skip = new Set(
  [outIndex, outIndex + 1, leadIndex, leadIndex + 1].filter((index) => index >= 0),
);
args.forEach((arg, index) => {
  if (arg === "--note") {
    skip.add(index);
    skip.add(index + 1);
  }
});
const inputs = args.filter((arg, index) => !skip.has(index) && arg.includes("="));
if (!inputs.length) {
  console.error("至少给一个 <场景名>=<证据目录>");
  process.exit(2);
}

const LANES = ["待计划", "进行中", "待定 · 等你验收", "已完成"];

function parseBoard(text: string, step: string): Board {
  const lanes: Lane[] = [];
  for (const line of text.split("\n")) {
    const head = LANES.find((lane) => line.startsWith(lane));
    if (head) {
      lanes.push({
        label: head,
        count: Number(/^\s*(\d+)/.exec(line.slice(head.length))?.[1] ?? 0),
        items: [],
      });
      continue;
    }
    const item = /^- (REQ-\d+) (.+?)（([^）]*)）(?: · (.+))?$/.exec(line);
    if (item) lanes.at(-1)?.items.push({ id: item[1], title: item[2], tail: item[4] ?? "" });
  }
  return { step, lanes };
}

function load(
  name: string,
  dir: string,
): { facts: Facts; boards: Board[]; timeline: { t: string; kind: string; text: string }[] } {
  const facts = JSON.parse(readFileSync(join(dir, "result.json"), "utf-8")) as Facts;
  const boards = readdirSync(dir)
    .filter((file) => /^看板-\d+-.+\.txt$/.test(file))
    .sort()
    .map((file) =>
      parseBoard(
        readFileSync(join(dir, file), "utf-8"),
        file.replace(/^看板-\d+-/, "").replace(/\.txt$/, ""),
      ),
    );
  const timeline = existsSync(join(dir, "timeline.jsonl"))
    ? readFileSync(join(dir, "timeline.jsonl"), "utf-8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { t: string; kind: string; text: string })
    : [];
  return { facts: { ...facts, scenario: name }, boards, timeline };
}

const runs = inputs.map((input) => {
  const [name, dir] = input.split("=");
  return load(name, dir);
});

const STATUS: Record<string, string> = {
  queued: "待计划",
  running: "进行中",
  verify: "待定 · 等你验收",
  blocked: "卡住",
  done: "已完成 · 待发版",
  released: "已发版",
  dropped: "已丢弃",
  merged: "已并入",
};
const mmss = (seconds: number) => `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
const n = (value: number) => value.toLocaleString("zh-CN");

function section(run: (typeof runs)[number]): string {
  const { facts, boards, timeline } = run;
  const released = facts.requirements.filter((r) => r.status === "released").length;
  const waiting = facts.requirements.filter(
    (r) => r.status === "verify" || r.status === "blocked",
  ).length;
  const asked = facts.requirements.filter((r) => r.needsUser === true).length;
  const spared = facts.requirements.filter((r) => r.needsUser === false).length;
  const chips: [string, string][] = [
    ["用时", mmss(facts.seconds)],
    ["会话", `${facts.usage.sessions} 个`],
    ["模型请求", `${n(facts.usage.requests)} 次`],
    ["token", `输入 ${n(facts.usage.input)} · 输出 ${n(facts.usage.output)}`],
    [
      "工具调用",
      `${facts.usage.tools} 次${facts.usage.toolErrors ? ` · 失败 ${facts.usage.toolErrors}` : ""}`,
    ],
    ["中途要你批准", `${facts.usage.userAsks} 次`],
    ["需求", `${facts.requirements.length} 条 · 发版 ${released}`],
    [
      "要不要你验收",
      `${asked} 条要你 · ${spared} 条没打扰你${waiting ? ` · ${waiting} 条没走完` : ""}`,
    ],
  ];
  // 看板演变只留有变化的几帧
  const frames = boards.filter(
    (board, index) =>
      index === 0 || JSON.stringify(boards[index - 1].lanes) !== JSON.stringify(board.lanes),
  );
  const roles = facts.sessions
    .filter((session) => session.requests > 0)
    .map(
      (session) =>
        `<tr><td>${esc(session.label)}</td><td>${session.turns}</td><td>${session.tools}</td><td>${session.requests}</td><td>${session.ui}</td></tr>`,
    )
    .join("");
  return `
<section>
  <h2>${esc(facts.scenario)}</h2>
  ${notes.has(facts.scenario) ? `<p class="note">${esc(notes.get(facts.scenario))}</p>` : ""}
  <div class="chips">${chips.map(([label, value]) => `<div class="chip"><small>${esc(label)}</small><b>${esc(value)}</b></div>`).join("")}</div>
  <h3>看板是怎么走的</h3>
  <div class="strip">${frames
    .map(
      (board) => `
    <div class="frame">
      <div class="frame-head">${esc(board.step)}</div>
      ${board.lanes
        .map(
          (lane) => `
      <div class="lane ${lane.items.length ? "" : "empty"}">
        <div class="lane-head"><span>${esc(lane.label)}</span><i>${lane.count}</i></div>
        ${lane.items.map((item) => `<div class="req ${/卡住/.test(item.tail) ? "stuck" : /已发版/.test(item.tail) ? "out" : /等你验收/.test(item.tail) ? "wait" : ""}"><b>${esc(item.id)}</b> ${esc(item.title.slice(0, 16))}${item.title.length > 16 ? "…" : ""}<small>${esc(item.tail.replace(/ · req\/[\d-]+/, "").slice(0, 26))}</small></div>`).join("")}
      </div>`,
        )
        .join("")}
    </div>`,
    )
    .join("")}</div>
  <h3>每条需求</h3>
  <table>
    <thead><tr><th>需求</th><th>来源</th><th>小模型验收</th><th>要不要你</th><th>返工</th><th>合并</th><th>发版</th></tr></thead>
    <tbody>${facts.requirements
      .map(
        (r) => `
    <tr>
      <td><b>${esc(r.id)}</b> ${esc(r.title)}${r.blocked ? `<small class="stuck-text">卡住：${esc(r.blocked)}</small>` : ""}<details><summary>过程记录</summary><ol>${r.history.map((h) => `<li>${esc(h)}</li>`).join("")}</ol></details></td>
      <td>${esc(r.source)}</td>
      <td>${esc(r.verdict ?? "—")}</td>
      <td>${r.needsUser === null ? "—" : r.needsUser ? "要你验收" : "没打扰你"}</td>
      <td>${r.reworks}${r.mergeConflict ? "（含合并冲突）" : ""}</td>
      <td>${esc(r.merge ?? "—")}</td>
      <td>${esc(r.release ?? STATUS[r.status] ?? r.status)}</td>
    </tr>`,
      )
      .join("")}</tbody>
  </table>
  <details><summary>每个会话做了多少事</summary><table><thead><tr><th>会话</th><th>轮数</th><th>工具调用</th><th>模型请求</th><th>被要批准</th></tr></thead><tbody>${roles}</tbody></table></details>
  <details><summary>完整时间线（${timeline.length} 条）</summary><ol class="timeline">${timeline
    .filter((row) => !/^(会话|工具)$/.test(row.kind))
    .map((row) => `<li><span>${esc(row.t)}</span><em>${esc(row.kind)}</em> ${esc(row.text)}</li>`)
    .join("")}</ol></details>
</section>`;
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需求流水线实跑</title>
<style>
  :root{--paper:#fbfaf7;--ink:#1c2733;--muted:#5d6b78;--line:#e6e1d7;--navy:#1f3a5f;--warm:#f6ead2;--ok:#2f7d5a;--bad:#b4433a}
  *{box-sizing:border-box}
  body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
  main{max-width:1320px;margin:0 auto;padding:32px 22px 70px}
  h1{font-size:25px;margin:0 0 6px}
  .lead{color:var(--muted);margin:0 0 28px}
  section{border-top:1px solid var(--line);padding:26px 0 6px}
  h2{font-size:19px;margin:0 0 14px}
  h3{font-size:15px;margin:22px 0 10px;color:var(--muted);font-weight:600}
  .note{margin:0 0 16px;padding:10px 14px;border-left:3px solid var(--navy);background:#fff;font-size:14.5px}
  .chips{display:flex;flex-wrap:wrap;gap:10px}
  .chip{background:#fff;border:1px solid var(--line);border-radius:12px;padding:9px 14px;min-width:132px}
  .chip small{display:block;color:var(--muted);font-size:12px}
  .chip b{font-size:15px;font-weight:600}
  .strip{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px}
  .frame{flex:none;width:236px;border:1px solid var(--line);border-radius:12px;background:#fff;overflow:hidden}
  .frame-head{padding:8px 12px;font-size:12px;color:var(--muted);background:var(--rail,#f3efe7);border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .lane{padding:8px 10px;border-bottom:1px solid var(--line)}
  .lane.empty{opacity:.5}
  .lane:last-child{border-bottom:0}
  .lane-head{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:4px}
  .lane-head i{font-style:normal}
  .req{font-size:12.5px;line-height:1.4;padding:4px 0}
  .req small{display:block;color:var(--muted);font-size:11.5px}
  .req.wait{color:var(--navy)}
  .req.out{color:var(--ok)}
  .req.stuck{color:var(--bad)}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th,td{text-align:left;vertical-align:top;padding:9px 10px;border-bottom:1px solid var(--line)}
  th{color:var(--muted);font-weight:500;font-size:13px}
  td small{display:block;color:var(--bad);font-size:12px}
  details{margin:10px 0}
  summary{cursor:pointer;color:var(--navy)}
  ol.timeline{font-size:13px;color:var(--muted);max-height:420px;overflow:auto;padding-left:20px}
  ol.timeline li{margin:2px 0}
  ol.timeline span{display:inline-block;min-width:74px;color:#9aa4ad}
  ol.timeline em{font-style:normal;color:var(--navy);margin-right:6px}
  ol{padding-left:20px}
  li{margin:3px 0}
</style>
</head>
<body>
<main>
  <h1>需求流水线 · 实际运行结果</h1>
  <p class="lead">${esc(lead)}</p>
  ${runs.map(section).join("")}
</main>
</body>
</html>
`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(
  `${out} ${(html.length / 1024).toFixed(0)} KB · ${runs.map((run) => `${run.facts.scenario}: ${run.boards.length} 帧`).join(" · ")}`,
);
