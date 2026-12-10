/**
 * @vitest-environment node
 *
 * 需求文档（事实源）的读写，和流水线用到的几个纯函数。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  inWindow,
  isFinalReport,
  nextVersion,
  normalizeReqId,
  parseVerdict,
  reqIdOf,
  type Requirement,
} from "../../../../extensions/requirements/contract.ts";
import { parseDoc, renderBody, serializeDoc } from "../../../../extensions/requirements/doc.ts";
import {
  DEFAULT_CONFIG,
  type PipelineConfig,
} from "../../../../extensions/requirements/contract.ts";
import {
  RequirementStore,
  loadConfig,
  storeDirFor,
} from "../../../../extensions/requirements/store.ts";

const dirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-requirements-doc-"));
  dirs.push(dir);
  return dir;
}

function sample(): Requirement {
  return {
    id: "REQ-3",
    title: '手机上打开很慢，要等"五六秒"',
    status: "running",
    phase: "dev",
    source: "反馈表单",
    trace: "https://example.com/forms/3",
    repo: "shop-web",
    points: ["首屏 2 秒内出来", "列表滚动不卡"],
    raw: [
      {
        source: "反馈表单",
        who: "Android 用户",
        at: "3 天前",
        text: "手机上打开很慢\n要等五六秒",
        trace: "https://example.com/forms/3",
      },
    ],
    created: "2026-12-10T01:00:00.000Z",
    updated: "2026-12-10T01:02:00.000Z",
    history: [
      { at: "2026-12-10T01:00:00.000Z", who: "需求录入机器人", by: "bot", what: "录入需求" },
    ],
    sessions: ["sess_coord_a", "sess_coord_b"],
    handover: {
      summary: "首屏慢",
      changes: ["app.js：延迟加载"],
      tests: ["npm test"],
      criteria: ["首屏 2 秒内出来"],
      notes: "不要动结算页",
      at: "2026-12-10T01:01:00.000Z",
      by: "总控",
    },
    exec: {
      sessionId: "sess_coord_a",
      branch: "req/3-1",
      attempts: 1,
      worktree: "/tmp/wt",
      report: "【状态】done\n改了",
    },
    acceptance: {
      pass: true,
      needs_user: true,
      summary: "做完了",
      criteria: [
        { text: "首屏 2 秒内出来", pass: true, evidence: "Lighthouse 1.8s" },
        { text: "列表滚动不卡", pass: false },
      ],
      problems: ["滚动还掉帧"],
      at: "2026-12-10T01:03:00.000Z",
    },
    decision: { what: "accept", note: "可以，合并吧", at: "2026-12-10T01:04:00.000Z", by: "user" },
  };
}

describe("requirement document", () => {
  it("round-trips through the Markdown header", () => {
    const text = serializeDoc(sample());
    expect(text.startsWith('---\nid: "REQ-3"\ntitle: ')).toBe(true);
    const back = parseDoc(text);
    expect(back).toEqual(sample());
    // 头部一行一个字段，正文是渲染
    const header = text.slice(4, text.indexOf("\n---\n", 4));
    expect(header.split("\n")).toHaveLength(Object.keys(sample()).length);
    expect(text).toContain("# REQ-3 手机上打开很慢");
  });

  it("accepts hand-edited bare strings and keeps every field on one line", () => {
    const raw =
      '---\nid: REQ-7\ntitle: 改大了的按钮\nstatus: "queued"\npoints: ["a", "b"]\nflag: true\nn: 3\n---\nbody\n';
    const doc = parseDoc(raw) as unknown as Record<string, unknown>;
    expect(doc).toMatchObject({
      id: "REQ-7",
      title: "改大了的按钮",
      status: "queued",
      points: ["a", "b"],
      flag: true,
      n: 3,
    });
    const serialized = serializeDoc(sample());
    const header = serialized.slice(4, serialized.indexOf("\n---\n", 4));
    const rawLine = header.split("\n").find((line) => line.startsWith("raw:")) ?? "";
    expect(rawLine).toContain("\\n");
    expect(header.split("\n").find((line) => line.startsWith("title:"))).toContain('\\"');
  });

  it("renders a readable body and never leaks placeholders", () => {
    const body = renderBody(sample());
    for (const part of [
      "## 原始反馈",
      "> 手机上打开很慢",
      "## 移交文档",
      "## 执行",
      "## 验收",
      "✓ 首屏 2 秒内出来 —— Lighthouse 1.8s",
      "✗ 列表滚动不卡",
      "## 你的决定",
      "验收通过，同意合并：「可以，合并吧」",
      "## 全部记录",
    ]) {
      expect(body).toContain(part);
    }
    expect(body).not.toMatch(/undefined|NaN|\[object/);
  });

  it("throws on a file without a header instead of returning garbage", () => {
    expect(() => parseDoc("# 没有头部\n")).toThrow("缺少头部");
    expect(() => parseDoc("---\nid: REQ-1\n")).toThrow("没有结束");
  });
});

describe("store", () => {
  function storeWith(config: Partial<PipelineConfig> = {}) {
    const dir = tempDir();
    return new RequirementStore(
      dir,
      dir,
      { ...DEFAULT_CONFIG, ...config },
      () => new Date("2026-12-10T01:00:00.000Z"),
    );
  }

  it("creates, updates and lists requirements; numbers are never reused", () => {
    const store = storeWith();
    const first = store.create({
      title: "甲",
      source: "手动输入",
      points: ["一"],
      raw: [{ source: "手动输入", text: "甲" }],
    });
    const second = store.create({
      title: "乙",
      source: "手动输入",
      points: [],
      raw: [{ source: "手动输入", text: "乙" }],
    });
    expect([first.id, second.id]).toEqual(["REQ-1", "REQ-2"]);
    expect(readdirSync(store.dir).sort()).toEqual(["REQ-1.md", "REQ-2.md"]);
    store.update("req-2", { who: "总控", by: "bot", what: "拉取" }, (r) => {
      r.status = "running";
      return "拉了 1 条";
    });
    const unchanged = store.get("REQ-2").history.length;
    store.update("REQ-2", { who: "总控", by: "bot", what: "什么都没改" }, () => undefined);
    expect(store.get("REQ-2").history).toHaveLength(unchanged);
    expect(store.get("REQ-2").history.at(-1)).toMatchObject({
      what: "拉取",
      note: "拉了 1 条",
      by: "bot",
    });
    expect(store.list().map((r) => r.id)).toEqual(["REQ-1", "REQ-2"]);
    expect(() => store.get("REQ-9")).toThrow("找不到需求 REQ-9");
  });

  it("keeps an inbox with stable ids and three states", () => {
    const store = storeWith();
    const added = store.collect([
      { source: "GitHub issue", who: "@a", text: "一" },
      { source: "反馈表单", who: "b", text: "二" },
    ]);
    expect(added.map((e) => [e.id, e.state, e.collectedAt])).toEqual([
      ["IN-1", "new", "2026-12-10T01:00:00.000Z"],
      ["IN-2", "new", "2026-12-10T01:00:00.000Z"],
    ]);
    store.patchInbox("IN-1", { state: "done", req: "REQ-1" });
    expect(store.listInbox("new").map((e) => e.id)).toEqual(["IN-2"]);
    expect(store.collect([{ source: "X（推特）", text: "三" }])[0].id).toBe("IN-3");
  });

  it("reads the project's .pi/requirements.json over the defaults", () => {
    const root = tempDir();
    mkdirSync(join(root, ".pi"));
    process.env.PI_CODING_AGENT_DIR = tempDir();
    expect(loadConfig(root)).toEqual(DEFAULT_CONFIG);
    writeFileSync(
      join(root, ".pi", "requirements.json"),
      JSON.stringify({
        limits: { jobs: 5 },
        models: { bot: "gateway/flash" },
        agents: { executor: "干活机器人" },
      }),
    );
    const config = loadConfig(root);
    expect(config.limits).toEqual({ ...DEFAULT_CONFIG.limits, jobs: 5 });
    expect(config.models).toEqual({ bot: "gateway/flash" });
    expect(config.agents.executor).toBe("干活机器人");
    expect(config.agents.intake).toBe(DEFAULT_CONFIG.agents.intake);
    const agentDir = tempDir();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    expect(storeDirFor(root)).toMatch(
      new RegExp(`^${agentDir}/projects/[0-9a-f]{8}--[^/]+/requirements$`),
    );
  });

  it("prints the kanban by lane with capacity", () => {
    const store = storeWith({ limits: { ...DEFAULT_CONFIG.limits, jobs: 2 } });
    store.create({
      title: "甲",
      source: "手动输入",
      points: [],
      raw: [{ source: "手动输入", text: "甲" }],
    });
    const board = store.kanbanText();
    expect(board).toContain("待计划 1");
    expect(board).toContain("- REQ-1 甲（手动输入）");
    expect(board).toContain("进行中 0 · 额度 0/2");
    expect(board).toContain("拉取时段 00:00–23:59 · 隔离空间 0/3 · 主分支 main");
    expect(board).not.toMatch(/undefined|NaN/);
  });
});

describe("pure helpers", () => {
  it("normalizes ids and finds them in task text", () => {
    expect(normalizeReqId("3")).toBe("REQ-3");
    expect(normalizeReqId("req-12")).toBe("REQ-12");
    expect(normalizeReqId(" REQ-7 ")).toBe("REQ-7");
    expect(() => normalizeReqId("abc")).toThrow("需求编号看不懂");
    expect(reqIdOf("REQ-12 执行任务（从头跟到结束）")).toBe("REQ-12");
    expect(reqIdOf("把按钮改大一点")).toBeNull();
    expect(reqIdOf("req_4 验收")).toBe("REQ-4");
  });

  it("reads the acceptance verdict out of a reply", () => {
    const ok = parseVerdict(
      '```json\n{"req":"REQ-1","pass":true,"needs_user":false,"summary":"好","criteria":[{"text":"a","pass":true}],"problems":[]}\n```',
    );
    expect(ok).toEqual({
      pass: true,
      needs_user: false,
      summary: "好",
      criteria: [{ text: "a", pass: true }],
      problems: [],
    });
    const bare = parseVerdict(
      '结果：{"pass": false, "summary": "含 } 引号 \\" 和换行\\n", "problems": ["x", 3]}',
    );
    expect(bare).toMatchObject({ pass: false, needs_user: undefined, problems: ["x"] });
    expect(parseVerdict("我觉得还行")).toBeNull();
    expect(parseVerdict('{"ok": true}')).toBeNull();
  });

  it("only treats a report with a status line as final", () => {
    expect(isFinalReport("【状态】done")).toBe(true);
    expect(isFinalReport("在改了")).toBe(false);
  });

  it("bumps the version by how many requirements ship together", () => {
    expect(nextVersion([], 1)).toBe("v0.1.0");
    expect(nextVersion([], 3)).toBe("v1.0.0");
    expect(nextVersion(["v1.2.0", "v1.0.4"], 1)).toBe("v1.2.1");
    expect(nextVersion(["v1.2.0", "v1.0.4"], 2)).toBe("v1.3.0");
    expect(nextVersion(["v2.0.0", "v1.9.9"], 2)).toBe("v2.1.0");
  });

  it("checks the pull window on local time, both ends included", () => {
    const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00`);
    const limits = { ...DEFAULT_CONFIG.limits, from: "09:00", to: "18:00" };
    expect(inWindow(at("09:00"), limits)).toBe(true);
    expect(inWindow(at("12:30"), limits)).toBe(true);
    expect(inWindow(at("18:00"), limits)).toBe(true);
    expect(inWindow(at("08:59"), limits)).toBe(false);
    expect(inWindow(at("18:01"), limits)).toBe(false);
  });
});
