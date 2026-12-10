/**
 * 需求文档的存储：一个项目一个目录，一条需求一个 `REQ-<n>.md`，外加一份 `inbox.jsonl`
 * （三个入口进来的原始反馈，等需求录入机器人处理）。
 *
 * 目录在 `<agentDir>/projects/<项目标识>/requirements/`，按 git 根目录识别项目，
 * 所以同一仓库的各个隔离空间（worktree）看到的是同一份。
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { encodeProjectPath, getAgentDir, resolveProjectIdentity } from "../_compat/storage.ts";
import {
  DEFAULT_CONFIG,
  LANES,
  PHASE_LABEL,
  STATUS_LABEL,
  inWindow,
  normalizeReqId,
  type PipelineConfig,
  type RawFeedback,
  type Requirement,
} from "./contract.ts";
import { parseDoc, serializeDoc } from "./doc.ts";
import { currentBranch } from "./git.ts";

export const CONFIG_FILE = ".pi/requirements.json";

type PartialDeep<T> = { [K in keyof T]?: T[K] extends object ? PartialDeep<T[K]> : T[K] };

function overlay<T extends object>(base: T, patch: PartialDeep<T> | undefined): T {
  if (!patch) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch) as [string, unknown][]) {
    const current = (base as Record<string, unknown>)[key];
    if (value === undefined) continue;
    out[key] =
      current &&
      typeof current === "object" &&
      !Array.isArray(current) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
        ? overlay(current, value as PartialDeep<object>)
        : value;
  }
  return out as T;
}

/** 项目里的 `.pi/requirements.json` 覆盖默认值；主分支没配就取当前检出的分支。 */
export function loadConfig(projectRoot: string): PipelineConfig {
  let file: PartialDeep<PipelineConfig> = {};
  const path = join(projectRoot, CONFIG_FILE);
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf-8")) as PartialDeep<PipelineConfig>;
    } catch (err) {
      throw new Error(
        `${CONFIG_FILE} 不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const config = overlay(DEFAULT_CONFIG, file);
  if (!file.mainBranch) config.mainBranch = currentBranch(projectRoot) || DEFAULT_CONFIG.mainBranch;
  return config;
}

export function storeDirFor(cwd: string): string {
  return join(
    getAgentDir(),
    "projects",
    encodeProjectPath(resolveProjectIdentity(cwd)),
    "requirements",
  );
}

export interface InboxEntry {
  id: string;
  source: string;
  who?: string;
  at?: string;
  text: string;
  trace?: string;
  state: "new" | "done" | "dropped";
  req?: string;
  note?: string;
  collectedAt: string;
}

const number = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
const byNumber = (a: { id: string }, b: { id: string }) => number(a.id) - number(b.id);

export interface CreateInput {
  title: string;
  source: string;
  trace?: string;
  repo?: string;
  points: string[];
  raw: RawFeedback[];
  who?: string;
  note?: string;
}

export class RequirementStore {
  private readonly inboxPath: string;

  constructor(
    readonly dir: string,
    readonly projectRoot: string,
    readonly config: PipelineConfig,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.inboxPath = join(dir, "inbox.jsonl");
  }

  pathOf(id: string): string {
    return join(this.dir, `${normalizeReqId(id)}.md`);
  }

  /** 现在的时间（ISO），记历史用。 */
  at(): string {
    return this.now().toISOString();
  }

  /** 所有需求（含已丢弃 / 已并入），按编号排。 */
  list(): Requirement[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => /^REQ-\d+\.md$/.test(name))
      .sort((a, b) => number(a) - number(b))
      .map((name) => parseDoc(readFileSync(join(this.dir, name), "utf-8")));
  }

  /** 看板上的需求：去掉已丢弃和已并入别的需求的。 */
  active(): Requirement[] {
    return this.list().filter((r) => r.status !== "dropped" && r.status !== "merged");
  }

  get(id: string): Requirement {
    const path = this.pathOf(id);
    if (!existsSync(path)) throw new Error(`找不到需求 ${normalizeReqId(id)}`);
    return parseDoc(readFileSync(path, "utf-8"));
  }

  create(input: CreateInput): Requirement {
    mkdirSync(this.dir, { recursive: true });
    for (let attempt = 0; attempt < 100; attempt++) {
      const at = this.now().toISOString();
      const r: Requirement = {
        id: `REQ-${this.nextNumber()}`,
        title: input.title,
        status: "queued",
        source: input.source,
        trace: input.trace,
        repo: input.repo,
        points: input.points,
        raw: input.raw,
        created: at,
        updated: at,
        history: [
          {
            at,
            who: input.who ?? this.config.agents.intake,
            by: "bot",
            what: "录入需求，放进「待计划」",
            note: input.note,
          },
        ],
      };
      try {
        // 独占创建：两个录入会话同时拿到同一个编号时，后写的重试下一个
        writeFileSync(this.pathOf(r.id), serializeDoc(r), { flag: "wx" });
        return r;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    throw new Error("需求编号分不出来了");
  }

  private nextNumber(): number {
    return this.list().reduce((max, r) => Math.max(max, number(r.id)), 0) + 1;
  }

  /**
   * 读—改—写；有实际变化才记一条历史。mutate 可以返回一段说明，接在这一条历史的备注后面
   * （比如「合并到主分支（abc）」）。
   */
  update(
    id: string,
    line: { who: string; by: "user" | "bot"; what: string; note?: string },
    mutate: (r: Requirement) => void | string,
  ): Requirement {
    const r = this.get(id);
    const before = JSON.stringify(r);
    const detail = mutate(r);
    if (JSON.stringify(r) !== before) {
      r.updated = this.now().toISOString();
      r.history.push({
        ...line,
        note: [line.note, detail].filter(Boolean).join("；") || undefined,
        at: r.updated,
      });
    }
    this.write(r);
    return r;
  }

  write(r: Requirement): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.pathOf(r.id)}.${process.pid}.tmp`;
    writeFileSync(tmp, serializeDoc(r));
    renameSync(tmp, this.pathOf(r.id));
  }

  // ---------- 收件箱：三个入口进来的原始反馈 ----------

  listInbox(state: InboxEntry["state"] = "new"): InboxEntry[] {
    if (!existsSync(this.inboxPath)) return [];
    return readFileSync(this.inboxPath, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as InboxEntry)
      .filter((entry) => entry.state === state)
      .sort(byNumber);
  }

  collect(entries: Omit<InboxEntry, "id" | "state" | "collectedAt">[]): InboxEntry[] {
    mkdirSync(this.dir, { recursive: true });
    const existing = this.listInboxAll();
    let n = existing.reduce((max, e) => Math.max(max, number(e.id)), 0);
    const added = entries.map((entry) => {
      n += 1;
      return {
        ...entry,
        id: `IN-${n}`,
        state: "new" as const,
        collectedAt: this.now().toISOString(),
      };
    });
    if (added.length)
      appendFileSync(this.inboxPath, added.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return added;
  }

  private listInboxAll(): InboxEntry[] {
    if (!existsSync(this.inboxPath)) return [];
    return readFileSync(this.inboxPath, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as InboxEntry);
  }

  patchInbox(id: string, patch: Partial<InboxEntry>): void {
    const all = this.listInboxAll();
    const next = all.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
    const tmp = `${this.inboxPath}.${process.pid}.tmp`;
    writeFileSync(tmp, next.map((e) => JSON.stringify(e)).join("\n") + (next.length ? "\n" : ""));
    renameSync(tmp, this.inboxPath);
  }

  // ---------- 看板 ----------

  capacity(now = this.now()) {
    const running = this.active().filter((r) => r.status === "running").length;
    return {
      running,
      limit: Math.min(this.config.limits.jobs, this.config.limits.sessions),
      spaces: running,
      spaceLimit: this.config.limits.workspaces,
      open: inWindow(now, this.config.limits),
      now,
    };
  }

  kanbanText(): string {
    const all = this.active();
    const cap = this.capacity();
    const out: string[] = [];
    for (const lane of LANES) {
      const items = all.filter((r) => lane.statuses.includes(r.status));
      const pendingRelease = items.filter((r) => r.status === "done").length;
      const suffix = [
        lane.key === "running" ? `额度 ${cap.running}/${cap.limit}` : "",
        lane.key === "done" && pendingRelease ? `其中 ${pendingRelease} 条待发版` : "",
      ].filter(Boolean);
      out.push(`${lane.label} ${items.length}${suffix.length ? ` · ${suffix.join(" · ")}` : ""}`);
      for (const r of items) {
        const bits = [
          r.status === "queued" ? "" : STATUS_LABEL[r.status],
          r.phase ? PHASE_LABEL[r.phase] : "",
          r.exec?.branch ? r.exec.branch : "",
          r.blocked_reason ? `卡在：${r.blocked_reason}` : "",
          r.release ?? "",
        ].filter(Boolean);
        out.push(
          `- ${r.id} ${r.title}（${r.source}）${bits.length ? ` · ${bits.join(" · ")}` : ""}`,
        );
      }
    }
    out.push(
      `拉取时段 ${this.config.limits.from}–${this.config.limits.to}${cap.open ? "" : "（现在不在时段内）"} · 隔离空间 ${cap.spaces}/${cap.spaceLimit} · 主分支 ${this.config.mainBranch}`,
    );
    return out.join("\n");
  }
}
