/**
 * 流水线的推进逻辑：每次「到点」（定时任务或被回报叫醒）先把能自动做的做完，再把要动脑的
 * 列成待办交给总控。
 *
 * 代码做的（确定性）：拉取（按时段和额度）、认领执行 / 验收会话、读取回报、套用验收结论、
 * 合并回主分支、回收隔离空间、套用用户的决定、超时兜底。
 * 模型做的（待办）：梳理与转化、写移交文档、把任务原样派出去、验收判断、把返工原因发回去。
 */

import {
  DECISION_LABEL,
  isFinalReport,
  parseVerdict,
  reqIdOf,
  type Requirement,
} from "./contract.ts";
import { mergeBranch, removeWorktree, worktreePathFor } from "./git.ts";
import type { RequirementStore } from "./store.ts";

/** 上游会话条目里这里用得到的那几个字段。 */
export interface SessionEntryLike {
  type: string;
  timestamp?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; content?: unknown };
}

export interface Reply {
  text: string;
  at: string;
}

export interface Delegation {
  sessionId: string;
  task: string;
  agent?: string;
  at: string;
  req: string | null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .join("\n");
  }
  return "";
}

/** 总控派出去的会话：coordinator 扩展记在总控会话里的 `coordinator_delegate` 条目。 */
export function collectDelegations(entries: SessionEntryLike[]): Delegation[] {
  const out: Delegation[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "coordinator_delegate") continue;
    const data = (entry.data ?? {}) as { sessionId?: string; task?: string; agent?: string };
    if (!data.sessionId) continue;
    out.push({
      sessionId: data.sessionId,
      task: data.task ?? "",
      agent: data.agent,
      at: entry.timestamp ?? "",
      req: reqIdOf(data.task ?? ""),
    });
  }
  return out;
}

const REPLY_BLOCK = /<delegate-reply\s+([^>]*)>([\s\S]*?)<\/delegate-reply>/g;

/** 子会话回给总控的话：会话里 `<delegate-reply from="…">…</delegate-reply>` 包着的用户消息。 */
export function collectReplies(entries: SessionEntryLike[]): Map<string, Reply[]> {
  const out = new Map<string, Reply[]>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const text = textOf(entry.message.content);
    if (!text.includes("<delegate-reply")) continue;
    for (const match of text.matchAll(REPLY_BLOCK)) {
      const from = /(?:from|sessionId)="([^"]+)"/.exec(match[1])?.[1];
      if (!from) continue;
      const list = out.get(from) ?? [];
      list.push({ text: match[2].trim(), at: entry.timestamp ?? "" });
      out.set(from, list);
    }
  }
  return out;
}

/** `since` 之后（不含）的最后一次回报。 */
export function latestReply(
  list: Reply[] | undefined,
  since?: string,
  finalOnly = false,
): Reply | undefined {
  let found: Reply | undefined;
  for (const reply of list ?? []) {
    if (since && reply.at && reply.at <= since) continue;
    if (finalOnly && !isFinalReport(reply.text)) continue;
    found = reply;
  }
  return found;
}

export type Action =
  | { kind: "sort"; id: string; doc: string; stage: "sort" | "handover" }
  | {
      kind: "delegate_executor";
      id: string;
      task: string;
      agent: string;
      model?: string;
      branch: string;
      sourceBranch: string;
      timeoutMs: number;
    }
  | {
      kind: "delegate_acceptance";
      id: string;
      task: string;
      agent: string;
      model?: string;
      timeoutMs: number;
    }
  | { kind: "rework"; id: string; sessionId: string; message: string };

export interface AdvanceResult {
  /** 这次自动做了什么。 */
  notes: string[];
  /** 要总控动脑的待办。 */
  actions: Action[];
  /** 等用户处理的（待定 / 卡住），只在汇报里提一句。 */
  waiting: Requirement[];
}

const stale = (at: string | undefined, ms: number, now: Date) =>
  Boolean(at) && now.getTime() - new Date(at as string).getTime() > ms;

export function executorTask(store: RequirementStore, r: Requirement): string {
  const h = r.handover;
  if (!h) throw new Error(`${r.id} 还没有移交文档`);
  return [
    `${r.id} 执行任务（执行 Agent 从头跟到结束，全部做完后用 session_delegate_send 回报一次）`,
    ``,
    `- 需求文档：${store.pathOf(r.id)}（原始反馈、要点、移交文档都在里面）`,
    `- 分支：${r.exec?.branch ?? ""}（从 ${store.config.mainBranch} 拉出来的隔离空间，只在这里改）`,
    ``,
    `## 移交文档`,
    ``,
    h.summary,
    ``,
    `怎么改：`,
    ...h.changes.map((c) => `- ${c}`),
    ``,
    `测试：`,
    ...h.tests.map((t) => `- ${t}`),
    ``,
    `验收标准（逐条都要满足）：`,
    ...h.criteria.map((c, i) => `${i + 1}. ${c}`),
    h.notes ? `\n注意：${h.notes}` : ``,
  ]
    .filter((line, index, all) => line !== "" || index === 0 || all[index - 1] !== "")
    .join("\n");
}

export function acceptanceTask(store: RequirementStore, r: Requirement): string {
  return [
    `${r.id} 验收检查（快速小模型，做完用 session_delegate_send 回报一次 JSON）`,
    ``,
    `- 需求文档：${store.pathOf(r.id)}（原始反馈、要点、验收标准都在里面）`,
    `- 隔离空间：${r.exec?.worktree ?? "（见执行回报）"}`,
    `- 分支：${r.exec?.branch ?? ""} · 主分支：${store.config.mainBranch}`,
    ``,
    `执行 Agent 的回报：`,
    ``,
    "```text",
    (r.exec?.report ?? "").trim(),
    "```",
  ].join("\n");
}

/** app 在子会话结束却没回报时发给总控的兜底回执里的话。 */
const SILENT_END = /没有主动回传最终结果/;

export function reworkMessage(store: RequirementStore, r: Requirement): string {
  const a = r.acceptance;
  if (r.exec?.silentEnd) {
    return [
      `${r.id}：你上一轮结束了，但没有按要求回报。现在二选一，做完后用 session_delegate_send 回报一次：`,
      `- 已经做完了：按格式回报（做了什么、提交、测试命令和结果、没做 / 没把握）。`,
      `- 还没做完：接着做完（实现 → 测试 → 在当前分支提交），再回报。`,
    ].join("\n");
  }
  const lines = [
    `${r.id} 需要返工（改完、测试过了、提交后，用 session_delegate_send 再回报一次）`,
    ``,
  ];
  if (r.exec?.mergeConflict) {
    lines.push(
      `合并到主分支有冲突：把主分支 ${store.config.mainBranch} 合并进你的分支 ${r.exec.branch}，解决冲突（两边的改动都要保住），跑一遍测试，提交。`,
      ``,
    );
  }
  for (const problem of a?.problems ?? []) lines.push(`- ${problem}`);
  for (const c of a?.criteria ?? []) {
    if (!c.pass)
      lines.push(`- 验收标准没过：${c.text}${c.evidence ? `（验收看到的：${c.evidence}）` : ""}`);
  }
  if (r.decision?.what === "reject" && r.decision.note)
    lines.push(``, `用户的原话：「${r.decision.note}」`);
  return lines.join("\n");
}

export interface DecisionInput {
  what: "accept" | "reject" | "cancel";
  note?: string;
}

/** 用户的决定原样记进需求文档；之后由 advance 套用（合并 / 返工 / 丢弃）。 */
export function decide(
  store: RequirementStore,
  id: string,
  input: DecisionInput,
  by = "用户",
): Requirement {
  return store.update(
    id,
    { who: by, by: "user", what: DECISION_LABEL[input.what], note: input.note },
    (r) => {
      r.decision = { what: input.what, note: input.note, at: store.at(), by: "user" };
      if (input.what === "cancel" && r.status === "queued") {
        r.status = "dropped";
        r.phase = undefined;
      }
    },
  );
}

/** 合并回主分支并回收隔离空间；合不上就进入返工或卡住。返回写进历史的说明。 */
function mergeNow(store: RequirementStore, r: Requirement, iso: string): string {
  const outcome = mergeBranch(store.projectRoot, r.exec?.branch ?? "", store.config.mainBranch);
  if (outcome.ok) {
    r.merge = { commit: outcome.commit, at: iso };
    r.status = "done";
    r.phase = undefined;
    r.blocked_reason = undefined;
    r.retry_merge = undefined;
    if (r.exec) {
      removeWorktree(store.projectRoot, r.exec.worktree ?? "");
      r.exec.mergeConflict = false;
    }
    return `合并到主分支（${outcome.commit}），隔离空间已回收`;
  }
  if (outcome.reason === "conflict" && (r.exec?.mergeRetries ?? 0) < 1) {
    if (r.exec) {
      r.exec.mergeConflict = true;
      r.exec.mergeRetries = (r.exec.mergeRetries ?? 0) + 1;
    }
    r.status = "running";
    r.phase = "rework";
    if (r.exec) r.exec.reworkSentAt = undefined;
    r.check = undefined;
    return "和主分支有冲突，交给执行 Agent 在它的隔离空间里解决后再合";
  }
  r.status = "blocked";
  r.phase = undefined;
  r.blocked_reason =
    outcome.reason === "conflict"
      ? "和主分支有冲突，让执行 Agent 并了一次还是冲突"
      : `没法自动合并：${outcome.detail}`;
  // 主检出不干净 / 没停在主分支：处理好之后下一次到点自动重试，不用人再推
  r.retry_merge = outcome.reason === "dirty" || outcome.reason === "not-on-main";
  return `没合上：${r.blocked_reason}`;
}

export function advance(
  store: RequirementStore,
  entries: SessionEntryLike[],
  opts: { now?: Date; cwd?: string } = {},
): AdvanceResult {
  const now = opts.now ?? new Date();
  const iso = now.toISOString();
  const who = store.config.agents.coordinator;
  const config = store.config;
  const delegations = collectDelegations(entries);
  const replies = collectReplies(entries);
  const notes: string[] = [];
  const minutes = (ms: number) => Math.round(ms / 60_000);
  const worktreeOf = (branch: string) => worktreePathFor(opts.cwd ?? store.projectRoot, branch);

  // 1 + 2. 认领会话、读回报。一步常带出下一步（收到执行回报 → 该派验收，而验收会话可能早就派出去了），
  // 所以连着做到不再变化为止。
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;

    // 认领会话：总控派出去的执行 / 验收会话，按任务里的需求编号对上号。
    // 用过的会话记在需求的 sessions 里——返工后，旧的验收会话不能被再认领一次。
    const used = new Set<string>();
    for (const r of store.list()) {
      for (const sessionId of r.sessions ?? []) used.add(sessionId);
      if (r.exec?.sessionId) used.add(r.exec.sessionId);
      if (r.check?.sessionId) used.add(r.check.sessionId);
    }
    for (const r of store.active()) {
      if (r.status !== "running") continue;
      const d = delegations.find((x) => x.req === r.id && !used.has(x.sessionId));
      if (!d) continue;
      if (r.phase === "dispatch" && r.exec && !r.exec.sessionId) {
        used.add(d.sessionId);
        changed = true;
        store.update(r.id, { who, by: "bot", what: "创建了执行 Agent", note: d.agent }, (x) => {
          x.sessions = [...(x.sessions ?? []), d.sessionId];
          x.exec = {
            ...x.exec!,
            sessionId: d.sessionId,
            attempts: (x.exec?.attempts ?? 0) + 1,
            // 开工时间 = 派发那一刻，不是认领这一刻：总控常常是收到回报才被叫醒来认领的，
            // 记成"现在"的话，这份回报就成了"开工之前的旧消息"被漏掉
            startedAt: d.at || iso,
            reportedAt: undefined,
            report: undefined,
            worktree: worktreeOf(x.exec!.branch),
          };
          x.phase = "dev";
        });
        notes.push(`${r.id}：执行 Agent 已开工`);
      } else if (r.phase === "checking" && !r.check?.sessionId) {
        used.add(d.sessionId);
        changed = true;
        store.update(r.id, { who, by: "bot", what: "验收机器人开始检查", note: d.agent }, (x) => {
          x.sessions = [...(x.sessions ?? []), d.sessionId];
          // 同上：以派发那一刻为准，回报可能已经到了
          x.check = {
            sessionId: d.sessionId,
            at: d.at || iso,
            attempts: (x.check?.attempts ?? 0) + 1,
          };
        });
        notes.push(`${r.id}：验收机器人开始检查`);
      }
    }

    // 读回报：执行 Agent 做完 → 验收；验收机器人给结论 → 待定 / 合并 / 返工
    for (const r of store.active()) {
      if (r.status !== "running") continue;
      const cur = store.get(r.id);
      const execSession = cur.exec?.sessionId;
      if (!execSession) continue;
      if (cur.phase === "dev" || cur.phase === "rework") {
        const exec = cur.exec!;
        // 只看上一次动作之后的回报：派活之后 / 返工要求发出之后 / 上一条「没回报」回执之后
        const since =
          cur.phase === "rework"
            ? ([exec.reworkSentAt, exec.reportedAt, exec.silentSeenAt, exec.startedAt]
                .filter(Boolean)
                .sort()
                .at(-1) ?? "")
            : (exec.startedAt ?? "");
        const anyReply = latestReply(replies.get(execSession), since);
        const reply = anyReply && isFinalReport(anyReply.text) ? anyReply : undefined;
        // 执行 Agent 结束了却没按格式回报：app 会给总控一条兜底回执（同一条 delegate-reply 通道）
        const silent = !reply && anyReply && SILENT_END.test(anyReply.text) ? anyReply : undefined;
        if (reply) {
          changed = true;
          store.update(r.id, { who, by: "bot", what: "收到执行回报，进入验收" }, (x) => {
            x.exec!.report = reply.text;
            x.exec!.reportedAt = reply.at;
            x.exec!.mergeConflict = false;
            x.exec!.silentEnd = false;
            x.check = undefined;
            x.acceptance = undefined;
            x.phase = "checking";
          });
          notes.push(`${r.id}：执行 Agent 做完了，进入验收`);
        } else if (silent) {
          changed = true;
          store.update(
            r.id,
            { who, by: "bot", what: "执行 Agent 结束了，但没有按要求回报" },
            (x) => {
              const nudges = (x.exec?.nudges ?? 0) + 1;
              if (x.exec) {
                x.exec.nudges = nudges;
                x.exec.silentSeenAt = silent.at;
              }
              if (!x.exec || nudges > 2) {
                x.status = "blocked";
                x.phase = undefined;
                x.blocked_reason = "执行 Agent 结束了也没有按要求回报";
              } else {
                // 催它补回报：走返工那条路（总控发消息，等它新的回报）
                x.exec.silentEnd = true;
                x.exec.reworkSentAt = undefined;
                x.phase = "rework";
              }
            },
          );
          notes.push(`${r.id}：执行 Agent 结束了但没有回报，让它补上`);
        } else if (stale(exec.startedAt, config.timeouts.executorMs, now)) {
          changed = true;
          store.update(r.id, { who, by: "bot", what: "执行超时，卡住" }, (x) => {
            x.status = "blocked";
            x.phase = undefined;
            x.blocked_reason = `执行 Agent 超过 ${minutes(config.timeouts.executorMs)} 分钟没有回报`;
          });
          notes.push(`${r.id}：执行超时`);
        }
      } else if (cur.phase === "checking" && cur.check?.sessionId) {
        const check = cur.check;
        const reply = latestReply(replies.get(check.sessionId ?? ""), check.at);
        const verdict = reply ? parseVerdict(reply.text) : null;
        const failCheck = (reason: string) => {
          changed = true;
          store.update(r.id, { who, by: "bot", what: reason }, (x) => {
            if ((x.check?.attempts ?? 0) >= 3) {
              x.status = "blocked";
              x.phase = undefined;
              x.blocked_reason = `${reason}（${x.check?.attempts} 次）`;
            } else if (x.check) {
              // 再派一次验收
              x.check.sessionId = undefined;
              x.check.error = reason;
            }
          });
          notes.push(`${r.id}：${reason}`);
        };
        if (verdict) {
          changed = true;
          store.update(
            r.id,
            {
              who,
              by: "bot",
              // 没通过就只说没通过：「不通过，需要你验收」读起来像是在等你点头
              what: `小模型验收：${verdict.pass ? "通过" : "不通过"}${verdict.pass ? (verdict.needs_user ? "，需要你验收" : "，不需要你验收") : ""}`,
              note: verdict.summary,
            },
            (x) => {
              x.acceptance = { ...verdict, at: iso };
              if (!verdict.pass) {
                if (x.exec && (x.exec.reworks ?? 0) < config.maxRework) {
                  x.exec.reworks = (x.exec.reworks ?? 0) + 1;
                  x.exec.reworkSentAt = undefined;
                  x.phase = "rework";
                } else {
                  x.status = "blocked";
                  x.phase = undefined;
                  x.blocked_reason = `验收没过，已经返工 ${x.exec?.reworks ?? 0} 次`;
                }
              } else if (verdict.needs_user || !config.autoMerge) {
                x.status = "verify";
                x.phase = undefined;
                x.needs_user = verdict.needs_user ?? true;
              } else {
                return mergeNow(store, x, iso);
              }
              return undefined;
            },
          );
          const after = store.get(r.id);
          let outcome: string;
          if (!verdict.pass)
            outcome =
              after.status === "blocked" ? `返工次数用完，卡住：${after.blocked_reason}` : "返工";
          else if (after.status === "verify") outcome = "等你验收";
          else if (after.status === "done") outcome = "不需要你验收，已合并";
          else outcome = "不需要你验收，但和主分支有冲突，交给执行 Agent 解决后再合";
          notes.push(`${r.id}：验收${verdict.pass ? "通过" : "不通过"}，${outcome}`);
        } else if (reply) {
          failCheck("验收机器人的回报读不懂");
        } else if (stale(check.at, config.timeouts.acceptanceMs, now)) {
          failCheck("验收机器人超时没回报");
        }
      }
    }
    if (!changed) break;
  }

  // 3. 套用用户的决定；被挡住的合并自动重试
  for (const r of store.active()) {
    const d = r.decision;
    if (
      d &&
      !d.appliedAt &&
      (d.what === "cancel" || r.status === "verify" || r.status === "blocked")
    ) {
      store.update(
        r.id,
        { who: "用户", by: "user", what: DECISION_LABEL[d.what], note: d.note },
        (x) => {
          x.decision!.appliedAt = iso;
          if (d.what === "cancel") {
            x.status = "dropped";
            x.phase = undefined;
            return undefined;
          }
          if (d.what === "accept") return mergeNow(store, x, iso);
          if (x.exec?.sessionId) {
            x.status = "running";
            x.phase = "rework";
            x.exec.reworks = 0;
            x.exec.reworkSentAt = undefined;
          } else {
            x.status = "queued";
            x.phase = undefined;
          }
          x.check = undefined;
          x.blocked_reason = undefined;
          return undefined;
        },
      );
      notes.push(`${r.id}：按你的决定「${DECISION_LABEL[d.what]}」处理`);
    } else if (r.status === "blocked" && r.retry_merge && r.exec?.branch) {
      store.update(r.id, { who, by: "bot", what: "重试合并" }, (x) => mergeNow(store, x, iso));
      notes.push(`${r.id}：重试合并`);
    }
  }

  // 4. 拉取与规划：时段内、额度内，按先来后到把待计划的拉进来
  if (store.capacity(now).open) {
    const queued = store
      .active()
      .filter((x) => x.status === "queued")
      .sort((a, b) => a.created.localeCompare(b.created));
    for (const r of queued) {
      const cap = store.capacity(now);
      if (cap.running >= cap.limit || cap.spaces >= cap.spaceLimit) break;
      store.update(r.id, { who, by: "bot", what: "拉取（定时任务），进入梳理" }, (x) => {
        x.status = "running";
        x.phase = "sorting";
      });
      notes.push(`${r.id}：已拉取`);
    }
  }

  // 5. 剩下的就是要总控动脑的
  const actions: Action[] = [];
  for (const r of store.active()) {
    if (r.status === "running" && r.phase === "sorting") {
      actions.push({ kind: "sort", id: r.id, doc: store.pathOf(r.id), stage: "sort" });
    } else if (r.status === "running" && r.phase === "dispatch" && !r.handover) {
      // 梳理结论记了、移交文档还没写：继续留在待办里，直到移交文档写好
      actions.push({ kind: "sort", id: r.id, doc: store.pathOf(r.id), stage: "handover" });
    } else if (r.status === "running" && r.phase === "dispatch" && r.exec && !r.exec.sessionId) {
      actions.push({
        kind: "delegate_executor",
        id: r.id,
        task: executorTask(store, r),
        agent: config.agents.executor,
        model: config.models.executor,
        branch: r.exec.branch,
        sourceBranch: config.mainBranch,
        timeoutMs: config.timeouts.executorMs,
      });
    } else if (
      r.status === "running" &&
      r.phase === "rework" &&
      r.exec?.sessionId &&
      !r.exec.reworkSentAt
    ) {
      actions.push({
        kind: "rework",
        id: r.id,
        sessionId: r.exec.sessionId,
        message: reworkMessage(store, r),
      });
    } else if (r.status === "running" && r.phase === "checking" && !r.check?.sessionId) {
      actions.push({
        kind: "delegate_acceptance",
        id: r.id,
        task: acceptanceTask(store, r),
        agent: config.agents.acceptance,
        model: config.models.bot,
        timeoutMs: config.timeouts.acceptanceMs,
      });
    }
  }
  const waiting = store.active().filter((r) => r.status === "verify" || r.status === "blocked");
  return { notes, actions, waiting };
}

/** 给总控看的文本：先说自动做了什么，再列待办，最后提一句等用户的。 */
/** 给总控看的文本：先说自动做了什么，再列待办，最后提一句等用户的。 */
export function renderDue(result: AdvanceResult, options: { inProcess?: boolean } = {}): string {
  const inProcess = options.inProcess ?? false;
  const out: string[] = [];
  out.push(
    result.notes.length
      ? `【已自动处理】\n${result.notes.map((n) => `- ${n}`).join("\n")}`
      : "【已自动处理】没有新的变化。",
  );
  if (result.actions.length) {
    out.push("", `【待办】${result.actions.length} 项`);
    result.actions.forEach((action, index) => {
      // 派活在代码里做（inProcess）时，总控只需要报需求编号
      const label = inProcess && action.kind !== "sort" ? "派活" : action.kind;
      const head = `${index + 1}. [${label}] ${action.id}`;
      if (action.kind === "sort") {
        out.push(
          head,
          action.stage === "handover"
            ? `   ${action.id} 的梳理结论已经记了，还差移交文档：读需求文档 ${action.doc}，用 requirement_handover 写好（改动描述、怎么改、测试、验收标准）。`
            : `   读需求文档 ${action.doc} 和里面的原始反馈，判断后用 requirement_sort 记录；要开发的接着用 requirement_handover 写移交文档。`,
        );
      } else if (action.kind === "delegate_executor") {
        if (inProcess) {
          out.push(
            head,
            `   调用 requirement_dispatch，参数 {"id":"${action.id}"}（执行 Agent、模型、隔离空间、任务原文都由它按项目配置填好，不要自己写任务）。派出后就结束这一轮，等回报。`,
          );
          return;
        }
        out.push(
          head,
          "   用 session_delegate 派给执行 Agent，参数照抄（task 原样使用，不要改写、不要缩减）：",
          `   agent: ${action.agent}`,
          `   model: ${action.model ?? "（会话默认）"}`,
          `   worktree: {"branch":"${action.branch}","sourceBranch":"${action.sourceBranch}"}`,
          "   replyMode: auto",
          `   timeoutMs: ${action.timeoutMs}`,
          "   task: |",
          ...action.task.split("\n").map((line) => `     ${line}`),
        );
      } else if (action.kind === "delegate_acceptance") {
        if (inProcess) {
          out.push(
            head,
            `   调用 requirement_dispatch，参数 {"id":"${action.id}","kind":"acceptance"}（验收机器人、模型、任务原文都由它填好）。派出后就结束这一轮，等回报。`,
          );
          return;
        }
        out.push(
          head,
          "   用 session_delegate 派给验收机器人，参数照抄（task 原样使用，不要加 worktree）：",
          `   agent: ${action.agent}`,
          `   model: ${action.model ?? "（会话默认）"}`,
          "   replyMode: auto",
          `   timeoutMs: ${action.timeoutMs}`,
          "   task: |",
          ...action.task.split("\n").map((line) => `     ${line}`),
        );
      } else {
        if (inProcess) {
          out.push(
            head,
            `   调用 requirement_rework，参数 {"id":"${action.id}"}（返工要求由它写好并发给执行 Agent）。发完就结束这一轮，等回报。`,
          );
          return;
        }
        out.push(
          head,
          "   先调用 requirement_rework 记一笔，再用 session_delegate_send 把下面这段话发给那个执行 Agent 的会话：",
          `   targetSessionId: ${action.sessionId}`,
          "   message: |",
          ...action.message.split("\n").map((line) => `     ${line}`),
        );
      }
    });
  } else {
    out.push("", "【待办】没有要你动脑的。");
  }
  if (result.waiting.length) {
    out.push("", "【等你处理】（只在汇报里提一句，不要反复问）");
    for (const r of result.waiting) {
      out.push(
        `- ${r.id} ${r.title}：${r.blocked_reason ?? (r.acceptance?.pass ? "小模型验收通过，等你确认后合并" : "等你处理")}`,
      );
    }
  }
  out.push(
    "",
    "都处理完后用三句话汇报：拉了几条、派了几个、几件在等你。然后结束，等下一次被叫醒。",
  );
  return out.join("\n");
}
