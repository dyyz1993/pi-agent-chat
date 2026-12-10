/**
 * 需求流水线（requirements）——契约：需求文档的类型、状态机、标签和几个纯函数。
 *
 * 一条需求 = 一份 Markdown 文档（事实源）：原始反馈一字不改、你的每个决定和机器人的每步
 * 操作都记在里面。看板、机器人的工具、以后的界面都只读写这份文档，不另存状态。
 *
 * 这个文件不 import 上游包和 app 源码，测试、脚本和扩展本体共用。
 */

export type ReqStatus =
  | "queued"
  | "running"
  | "verify"
  | "blocked"
  | "done"
  | "released"
  | "dropped"
  | "merged";

/** running 之内的子阶段；其它状态没有 phase。 */
export type ReqPhase = "sorting" | "dispatch" | "dev" | "checking" | "rework";

export interface RawFeedback {
  source: string;
  who?: string;
  at?: string;
  text: string;
  trace?: string;
  inboxId?: string;
}

export interface HistoryLine {
  at: string;
  who: string;
  /** 谁做的决定：用户还是机器人。 */
  by: "user" | "bot";
  what: string;
  note?: string;
}

/** 总控写的移交文档：执行 Agent 照着它从头跟到结束。 */
export interface Handover {
  summary: string;
  changes: string[];
  tests: string[];
  criteria: string[];
  notes?: string;
  at: string;
  by: string;
}

export interface Execution {
  sessionId?: string;
  branch: string;
  worktree?: string;
  /** 派过几次执行 Agent。 */
  attempts: number;
  startedAt?: string;
  reportedAt?: string;
  report?: string;
  mergeConflict?: boolean;
  /** 为合并冲突返工过几次。 */
  mergeRetries?: number;
  /** 验收没过后返工过几次（上限 maxRework）。 */
  reworks?: number;
  /** 上一次把返工要求发回给执行 Agent 的时间。 */
  reworkSentAt?: string;
  /** 执行 Agent 结束了却没回报，正在等它补回报。 */
  silentEnd?: boolean;
  /** 上一次调用派活的时间：派出去到总控认领上这个会话之间有个空档，这期间不能重复派。 */
  dispatchedAt?: string;
  /** 为「没回报」催过几次。 */
  nudges?: number;
  /** 最近一次读到「没回报」回执的时间，免得同一条回执被重复处理。 */
  silentSeenAt?: string;
}

/** 一次验收检查的请求（派给验收机器人）；结论在 acceptance。 */
export interface CheckRequest {
  sessionId?: string;
  /** 上一次调用派验收的时间（同 Execution.dispatchedAt）。 */
  dispatchedAt?: string;
  at: string;
  attempts: number;
  error?: string;
}

export interface CriterionResult {
  text: string;
  pass: boolean;
  evidence?: string;
}

export interface AcceptanceVerdict {
  req?: string;
  pass: boolean;
  needs_user?: boolean;
  summary: string;
  criteria?: CriterionResult[];
  problems?: string[];
}

export interface Acceptance extends AcceptanceVerdict {
  at: string;
}

export interface UserDecision {
  what: "accept" | "reject" | "cancel";
  note?: string;
  at: string;
  by: "user";
  /** 流水线按这个决定动作的时间；有了就不再重复应用。 */
  appliedAt?: string;
}

export const DECISION_LABEL: Record<UserDecision["what"], string> = {
  accept: "验收通过，同意合并",
  reject: "打回重做",
  cancel: "取消这条需求",
};

export interface Requirement {
  id: string;
  title: string;
  status: ReqStatus;
  phase?: ReqPhase;
  source: string;
  trace?: string;
  repo?: string;
  points: string[];
  raw: RawFeedback[];
  created: string;
  updated: string;
  history: HistoryLine[];
  /** 这条需求用过的全部子会话（执行 / 验收），只增不减：同一个会话不会被认领两次。 */
  sessions?: string[];
  handover?: Handover;
  exec?: Execution;
  check?: CheckRequest;
  acceptance?: Acceptance;
  decision?: UserDecision;
  needs_user?: boolean;
  asked_at?: string;
  blocked_reason?: string;
  /** 合并被挡住（主检出不干净等）：每次 due 自动重试，不用人再推。 */
  retry_merge?: boolean;
  merge?: { commit: string; at: string };
  release?: string;
  merged_into?: string;
}

export const STATUS_LABEL: Record<ReqStatus, string> = {
  queued: "待计划",
  running: "进行中",
  verify: "待定 · 等你验收",
  blocked: "卡住 · 等你处理",
  done: "已完成 · 待发版",
  released: "已发版",
  dropped: "已丢弃",
  merged: "已并入别的需求",
};

export const PHASE_LABEL: Record<ReqPhase, string> = {
  sorting: "梳理",
  dispatch: "待移交",
  dev: "执行中",
  checking: "验收中",
  rework: "返工",
};

export interface Lane {
  key: string;
  label: string;
  statuses: ReqStatus[];
}

export const LANES: Lane[] = [
  { key: "queued", label: "待计划", statuses: ["queued"] },
  { key: "running", label: "进行中", statuses: ["running"] },
  { key: "verify", label: "待定 · 等你验收", statuses: ["verify", "blocked"] },
  { key: "done", label: "已完成", statuses: ["done", "released"] },
];

/** "3" / "req-3" / "REQ-3" 都认。 */
export function normalizeReqId(input: string): string {
  const match = /(?:req[-_\s]?)?(\d+)/i.exec(String(input).trim());
  if (!match) throw new Error(`需求编号看不懂：${input}（应该是 REQ-3 这样的）`);
  return `REQ-${Number(match[1])}`;
}

export function reqIdOf(text: string): string | null {
  const match = /\breq[-_\s]?(\d+)\b/i.exec(text);
  return match ? `REQ-${Number(match[1])}` : null;
}

export interface Limits {
  jobs: number;
  sessions: number;
  workspaces: number;
  from: string;
  to: string;
}

export interface PipelineConfig {
  mainBranch: string;
  limits: Limits;
  /** 验收没过时最多返工几次（不含第一次执行）。 */
  maxRework: number;
  agents: {
    intake: string;
    coordinator: string;
    executor: string;
    acceptance: string;
    release: string;
  };
  /** "provider/modelId"；不填用会话默认模型。 */
  models: { bot?: string; executor?: string };
  timeouts: { executorMs: number; acceptanceMs: number };
  /** 验收通过且不需要用户时，自动合并到主分支。 */
  autoMerge: boolean;
}

export const DEFAULT_CONFIG: PipelineConfig = {
  mainBranch: "main",
  limits: { jobs: 2, sessions: 2, workspaces: 3, from: "00:00", to: "23:59" },
  maxRework: 1,
  agents: {
    intake: "需求录入机器人",
    coordinator: "总控",
    executor: "执行者",
    acceptance: "验收机器人",
    release: "发版机器人",
  },
  models: {},
  timeouts: { executorMs: 45 * 60_000, acceptanceMs: 20 * 60_000 },
  autoMerge: true,
};

/** 现在在不在拉取时段内（本机时间，两端都含）。 */
export function inWindow(now: Date, limits: Limits): boolean {
  const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return hm >= limits.from && hm <= limits.to;
}

function parseVersion(tag: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

/** 下一版的 tag：多项一起发 = 小版本号 +1，单项 = 修订号 +1。 */
export function nextVersion(existing: string[], count: number): string {
  const versions = existing.map(parseVersion).filter((v): v is number[] => v !== null);
  if (!versions.length) return count > 1 ? "v1.0.0" : "v0.1.0";
  const top = versions.reduce((best, v) => {
    for (let i = 0; i < 3; i++) {
      if (v[i] !== best[i]) return v[i] > best[i] ? v : best;
    }
    return best;
  });
  return count > 1 ? `v${top[0]}.${top[1] + 1}.0` : `v${top[0]}.${top[1]}.${top[2] + 1}`;
}

/** 执行 Agent 的回报只有带上【状态】才算做完（中途的进度消息不算）。 */
export function isFinalReport(text: string): boolean {
  return /【状态】/.test(text);
}

/** 从验收机器人的回报里取出结论：先找 ```json 代码块，再找第一个配平的 JSON 对象。 */
export function parseVerdict(text: string): AcceptanceVerdict | null {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) candidates.push(fenced[1]);
  const start = text.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      if (
        value &&
        typeof value === "object" &&
        typeof (value as { pass?: unknown }).pass === "boolean"
      ) {
        const v = value as Partial<AcceptanceVerdict> & { pass: boolean };
        return {
          pass: v.pass,
          needs_user: typeof v.needs_user === "boolean" ? v.needs_user : undefined,
          summary: typeof v.summary === "string" ? v.summary : "",
          criteria: Array.isArray(v.criteria)
            ? v.criteria.filter((c) => c && typeof c === "object" && typeof c.text === "string")
            : [],
          problems: Array.isArray(v.problems)
            ? v.problems.filter((p): p is string => typeof p === "string")
            : [],
        };
      }
    } catch {
      // 不是 JSON，试下一个
    }
  }
  return null;
}
