/**
 * 需求文档的读写：一份 Markdown，头部是字段（事实源），正文是给人看的渲染。
 *
 * 头部每个字段一行，值的写法是 JSON（字符串带引号、数组 / 对象写成一行）——机器读它只需要
 * 按行切开再 JSON.parse，人用任何 YAML 工具打开也能读；手改成不带引号的裸字符串照样认。
 * 正文每次写入时由字段重新渲染，不要手工改正文。
 */

import { DECISION_LABEL, PHASE_LABEL, STATUS_LABEL, type Requirement } from "./contract.ts";

const FOOTER =
  "<!-- 这份文档是这条需求的事实源，由 requirements 扩展维护：要改标题或要点，改上面的字段；下面是给你看的渲染。 -->";

const FIELD_ORDER = [
  "id",
  "title",
  "status",
  "phase",
  "source",
  "trace",
  "repo",
  "created",
  "updated",
  "points",
  "raw",
  "history",
  "sessions",
  "handover",
  "exec",
  "check",
  "acceptance",
  "decision",
  "needs_user",
  "asked_at",
  "blocked_reason",
  "retry_merge",
  "merge",
  "merged_into",
  "release",
];

const record = (r: Requirement) => r as unknown as Record<string, unknown>;

export function serializeDoc(r: Requirement): string {
  const data = record(r);
  const keys = [
    ...FIELD_ORDER.filter((k) => data[k] !== undefined),
    ...Object.keys(data).filter((k) => !FIELD_ORDER.includes(k)),
  ];
  const head = [
    "---",
    ...keys.map((k) => `${k}: ${JSON.stringify(data[k]) ?? "null"}`),
    "---",
    "",
  ].join("\n");
  return `${head}${renderBody(r).trimEnd()}\n`;
}

export function parseDoc(text: string): Requirement {
  if (!text.startsWith("---\n")) throw new Error("需求文档缺少头部");
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) throw new Error("需求文档头部没有结束");
  const out: Record<string, unknown> = {};
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const i = line.indexOf(": ");
    if (i < 0) continue;
    let value: unknown = line.slice(i + 2);
    try {
      value = JSON.parse(String(value));
    } catch {
      // 手改的裸字符串，原样保留
    }
    out[line.slice(0, i)] = value;
  }
  return out as unknown as Requirement;
}

const list = (items: string[]) => items.map((item) => `- ${item}`).join("\n");

function time(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("zh-CN", { hour12: false });
}

export function renderBody(r: Requirement): string {
  const parts: string[] = [`# ${r.id} ${r.title}`, ""];
  const state = [
    STATUS_LABEL[r.status],
    r.phase ? PHASE_LABEL[r.phase] : "",
    `来源：${r.source}`,
  ].filter(Boolean);
  parts.push(
    `${state.join(" · ")}${r.repo ? ` · 仓库：${r.repo}` : ""}${r.release ? ` · ${r.release}` : ""}`,
    "",
  );

  parts.push("## 原始反馈", "");
  for (const item of r.raw) {
    const meta = [item.who, item.at, item.source].filter(Boolean).join(" · ");
    parts.push(...item.text.split("\n").map((line) => `> ${line}`));
    parts.push(
      `>
> —— ${meta}${item.trace ? ` · [溯源](${item.trace})` : ""}`,
      "",
    );
  }

  if (r.points.length) parts.push("## 需求要点", "", list(r.points), "");

  if (r.handover) {
    const h = r.handover;
    parts.push("## 移交文档", "", h.summary, "");
    if (h.changes.length) parts.push("怎么改：", "", list(h.changes), "");
    if (h.tests.length) parts.push("测试：", "", list(h.tests), "");
    if (h.criteria.length) parts.push("验收标准（逐条可验证）：", "", list(h.criteria), "");
    if (h.notes) parts.push("注意：", "", h.notes, "");
    parts.push(`—— ${h.by} · ${time(h.at)}`, "");
  }

  if (r.exec) {
    parts.push("## 执行", "");
    parts.push(
      `分支 \`${r.exec.branch}\`${r.exec.worktree ? ` · 隔离空间 \`${r.exec.worktree}\`` : ""} · 第 ${r.exec.attempts} 次执行`,
    );
    if (r.exec.sessionId) parts.push(`执行会话：\`${r.exec.sessionId}\``);
    if (r.exec.mergeConflict) parts.push("合并到主分支有冲突，等执行 Agent 把主分支并进来再合。");
    if (r.exec.report)
      parts.push("", "执行 Agent 的回报：", "", "```text", r.exec.report.trim(), "```");
    parts.push("");
  }

  if (r.check?.error)
    parts.push(
      "## 验收",
      "",
      `验收机器人的回报读不懂（第 ${r.check.attempts} 次）：${r.check.error}`,
      "",
    );
  if (r.acceptance) {
    const a = r.acceptance;
    parts.push(
      "## 验收",
      "",
      `小模型验收：${a.pass ? "通过" : "不通过"} · ${a.needs_user ? "需要你验收" : "不需要你验收"} · ${time(a.at)}`,
      "",
    );
    if (a.summary) parts.push(a.summary, "");
    for (const c of a.criteria ?? [])
      parts.push(`- ${c.pass ? "✓" : "✗"} ${c.text}${c.evidence ? ` —— ${c.evidence}` : ""}`);
    if (a.problems?.length) parts.push("", "问题：", "", list(a.problems));
    parts.push("");
  }

  if (r.blocked_reason) parts.push("## 卡在哪", "", r.blocked_reason, "");

  // 你的决定：当前这个决定 + 历史上你其它的决定
  const decision = r.decision;
  const mine = r.history.filter(
    (h) => h.by === "user" && !(decision && h.what === DECISION_LABEL[decision.what]),
  );
  if (decision || mine.length) {
    parts.push("## 你的决定", "");
    if (decision)
      parts.push(
        `- ${time(decision.at)} ${DECISION_LABEL[decision.what]}${decision.note ? `：「${decision.note}」` : ""}`,
      );
    parts.push(
      ...mine.map((h) => `- ${time(h.at)} ${h.what}${h.note ? `：「${h.note}」` : ""}`),
      "",
    );
  }

  parts.push("## 全部记录", "", "| 时间 | 谁 | 做了什么 | 备注 |", "| --- | --- | --- | --- |");
  for (const h of r.history) {
    parts.push(
      `| ${time(h.at)} | ${h.who} | ${h.what} | ${h.note ? h.note.replace(/\|/g, "\\|").replace(/\n/g, " ") : ""} |`,
    );
  }
  parts.push("", FOOTER, "");
  return parts.join("\n");
}
