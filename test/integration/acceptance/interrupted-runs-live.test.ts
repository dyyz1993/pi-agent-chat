/**
 * @vitest-environment node
 *
 * 代验收 A1~A5（PR #209「中断后续跑」）/ B1~B3（PR #210「孤儿进程清理」）——原计划写的是"人工验收，等用户"，
 * 2026-11-30 用户要求改成自动化（"你直接自动化验收就好了呀，为什么还要我嘞"）。
 *
 * 全部走前端同款的 RPC（use-resume-store：agent.getResumeStatus / continue / autoResume），对着隔离的
 * 真实 app server + 真实上游 CLI + 假模型（零 token）。"强退 app" = SIGKILL 整个 app server 进程再重开
 * （同端口、同目录）——这条路径之前只有"杀 CLI 进程"的版本被测过，整 app 暴死是这次才验的，
 * 而且一验就红了：上游在 stdin 断开时会把正在跑的一轮正常中止，会话里留下的和"用户点停止"一模一样，
 * 重开后判成 aborted、不自动续跑。修法是扩展每轮开始时也记一条 run_resume_started（见 analyze.ts）。
 *
 * 进程只按 PID 处理：sleep 命令带每个假模型实例独有的小数尾巴，ps 里按整条命令认出来再 kill。
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import {
  HELLO_TEXT,
  MODEL_FAIL_MARKER,
  RESUMED_TEXT,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../helpers/mock-model";

const AUTH_TOKEN = "interrupted-runs-acceptance-token-4c7e";
const RPC_TIMEOUT = 60_000;
const HOUR_MS = 60 * 60 * 1000;

// ── 进程观察（只读 ps；kill 只按 PID）───────────────────────────────────────

interface PsRow {
  pid: number;
  ppid: number;
  command: string;
}

function psTable(): PsRow[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, ppid, ...rest] = line.split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), command: rest.join(" ") };
    });
}

/** 命令行恰好是这条命令的进程（sleep 的小数尾巴每个假模型实例独有） */
function pidsRunning(command: string): number[] {
  return psTable()
    .filter((row) => row.command === command)
    .map((row) => row.pid);
}

/** 从 pid 往上走父进程链，看会不会经过 ancestor */
function hasAncestor(pid: number, ancestor: number): boolean {
  const table = psTable();
  const byPid = new Map(table.map((row) => [row.pid, row]));
  let current = byPid.get(pid);
  for (let depth = 0; current && depth < 12; depth += 1) {
    if (current.pid === ancestor) return true;
    current = byPid.get(current.ppid);
  }
  return false;
}

function killPids(pids: number[]): void {
  for (const pid of pids) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已经没了 */
    }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  what: string,
  predicate: () => T | false | undefined | null,
  timeoutMs: number,
  intervalMs = 100,
): Promise<{ value: T; elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return { value, elapsedMs: Date.now() - started };
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

// ── 裸 WS RPC 客户端（前端 / CLI 同一套帧）──────────────────────────────────

interface RpcReply {
  id: string;
  type: "response";
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface AgentEventFrame {
  eventType: string;
  payload: { sessionId?: string; event?: { type?: string; aborted?: boolean } };
}

class Client {
  private ws: WebSocket;
  private pending = new Map<
    string,
    { resolve: (r: RpcReply) => void; timer: ReturnType<typeof setTimeout> }
  >();
  /** sessionId → 收到的 agent 事件 */
  events = new Map<string, Array<{ type: string; aborted?: boolean }>>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as RpcReply & Partial<AgentEventFrame>;
      if (msg.type === "response" && msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        entry.resolve(msg);
      } else if (msg.type === "event" && msg.eventType === "agent.event") {
        const { sessionId, event } = msg.payload ?? {};
        if (!sessionId || !event?.type) return;
        const list = this.events.get(sessionId) ?? [];
        list.push({ type: event.type, aborted: event.aborted });
        this.events.set(sessionId, list);
      }
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.ws.send(
      JSON.stringify({ type: "subscribe", id: randomUUID(), eventType: "agent.event", filter: {} }),
    );
  }

  call(method: string, params: Record<string, unknown>): Promise<RpcReply> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, RPC_TIMEOUT);
      this.pending.set(id, { resolve, timer });
      this.ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  }

  async result<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const reply = await this.call(method, params);
    if (reply.error) throw new Error(`${method} failed: ${reply.error.message}`);
    return reply.result as T;
  }

  eventCount(sessionId: string, type: string): number {
    return (this.events.get(sessionId) ?? []).filter((e) => e.type === type).length;
  }

  close(): void {
    this.ws.close();
  }
}

// ── 会话文件 ───────────────────────────────────────────────────────────────

interface SessionEntryLike {
  type: string;
  customType?: string;
  timestamp?: string;
  data?: Record<string, unknown>;
  details?: Record<string, unknown>;
  message?: { role?: string; stopReason?: string; content?: unknown };
}

function textOfMessage(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : "",
      )
      .join("");
  }
  return "";
}

describe("interrupted runs & orphan processes (acceptance A1~A5 / B1~B3)", () => {
  let server: TestServerResult;
  let mock: MockModel;
  let projectDir: string;
  let client: Client;
  const clients: Client[] = [];

  const allSleepPids = () => [
    ...pidsRunning(mock.sleep.foreground),
    ...pidsRunning(mock.sleep.background),
  ];

  function sessionPath(sessionId: string): string {
    const root = path.join(server.agentDir, "sessions");
    const relative = (readdirSync(root, { recursive: true, encoding: "utf-8" }) as string[]).find(
      (f) => f.endsWith(`${sessionId}.jsonl`),
    );
    if (!relative) throw new Error(`session file not found for ${sessionId}`);
    return path.join(root, relative);
  }

  const entriesOf = (sessionId: string): SessionEntryLike[] =>
    readFileSync(sessionPath(sessionId), "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as SessionEntryLike);

  /**
   * 给模型看的续跑标记（`custom_message/run_resume`，带 details）。会话里另有一条同名的普通
   * `custom/run_resume` 条目是给界面画胶囊的（带 data），只按 customType 找会先撞上它。
   */
  const resumeMarkerOf = (sessionId: string): SessionEntryLike | undefined =>
    entriesOf(sessionId).find((e) => e.type === "custom_message" && e.customType === "run_resume");
  /** 界面胶囊读的那条普通条目（`custom/run_resume`，data 和标记的 details 一致）。 */
  const resumeNoticeOf = (sessionId: string): SessionEntryLike | undefined =>
    entriesOf(sessionId).find((e) => e.type === "custom" && e.customType === "run_resume");

  async function newSession(): Promise<{ sessionId: string; sessionPath: string }> {
    const created = await client.result<{ sessionId: string; sessionPath: string }>(
      "session.create",
      {
        projectPath: projectDir,
      },
    );
    return created;
  }

  const startAgent = (s: { sessionId: string; sessionPath: string }) =>
    client.result("agent.start", {
      sessionId: s.sessionId,
      projectPath: projectDir,
      sessionPath: s.sessionPath,
    });

  /** 发一条会跑前台 sleep 的消息，等到 sleep 进程真的出现 */
  async function startLongRun(s: { sessionId: string }, label: string) {
    await client.result("agent.send", {
      sessionId: s.sessionId,
      content: `${label} LONGRUN please sleep`,
    });
    return until(
      "the foreground sleep process to appear",
      () => {
        const pids = pidsRunning(mock.sleep.foreground);
        return pids.length > 0 ? pids : false;
      },
      60_000,
    );
  }

  const resumeStatus = (sessionId: string) =>
    client.result<{
      supported: boolean;
      canContinue: boolean;
      interrupted: { kind: string; at?: number } | null;
      reason?: string;
    }>("agent.getResumeStatus", { sessionId });

  beforeAll(async () => {
    server = await startTestServer({ authToken: AUTH_TOKEN });
    mock = await startMockModel();
    pointAgentDirAtMock(server.agentDir, mock.baseUrl);
    projectDir = path.join(server.tmpDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path.join(projectDir, "README.md"), "# interrupted runs acceptance\n");
    client = new Client(`ws://127.0.0.1:${server.port}/ws?token=${AUTH_TOKEN}`);
    clients.push(client);
    await client.open();
  }, 60_000);

  afterAll(async () => {
    for (const c of clients) c.close();
    // 兜底：验收里起的长命令（后台那条是故意留给"正常停止后还在"的）按 PID 清掉
    killPids(allSleepPids());
    await stopTestServer(server).catch(() => {});
    await mock.close();
  }, 60_000);

  let stopped: { sessionId: string; sessionPath: string };

  it("A1 + B1: stopping a run mid-command leaves an interrupted (aborted) session that can be continued but is not auto-resumed", async () => {
    stopped = await newSession();
    await startAgent(stopped);
    const { elapsedMs } = await startLongRun(stopped, "first");
    // B1：长命令在跑，而且是 app server 起的 CLI 的后代
    const pids = pidsRunning(mock.sleep.foreground);
    expect(pids).toHaveLength(1);
    expect(hasAncestor(pids[0], server.proc.pid!)).toBe(true);
    expect(elapsedMs).toBeGreaterThan(0);

    // 流式中点停止（前端发 agent.abort）
    await client.result("agent.abort", { sessionId: stopped.sessionId });
    await until(
      "agent_settled after abort",
      () => (client.eventCount(stopped.sessionId, "agent_settled") >= 1 ? true : false),
      30_000,
    );
    const settled = client.events.get(stopped.sessionId)!.find((e) => e.type === "agent_settled");
    expect(settled).toMatchObject({ aborted: true });
    await until(
      "the foreground sleep to be gone",
      () => (pidsRunning(mock.sleep.foreground).length === 0 ? true : false),
      10_000,
    );

    // 播放键 = canContinue；用户点停止不自动续跑
    expect(await resumeStatus(stopped.sessionId)).toMatchObject({
      supported: true,
      canContinue: true,
      interrupted: { kind: "aborted" },
    });
    expect(await client.result("agent.autoResume", { sessionId: stopped.sessionId })).toEqual({
      started: false,
      reason: "manual_only",
    });
    // 会话文件：开了头（run_resume_started）、也收了尾（run_resume_settled: aborted）
    const types = entriesOf(stopped.sessionId).map((e) => `${e.type}/${e.customType ?? ""}`);
    expect(types).toContain("custom/run_resume_started");
    expect(types).toContain("custom/run_resume_settled");
  }, 120_000);

  it("A2: continue resumes on the same context without resending the user message (manual trigger)", async () => {
    const before = mock.requests.length;
    expect(await client.result("agent.continue", { sessionId: stopped.sessionId })).toEqual({
      started: true,
    });
    await until(
      "a second agent_settled after continue",
      () => (client.eventCount(stopped.sessionId, "agent_settled") >= 2 ? true : false),
      60_000,
    );

    const entries = entriesOf(stopped.sessionId);
    const userMessages = entries.filter((e) => e.message?.role === "user");
    expect(userMessages).toHaveLength(1);
    const markerIndex = entries.findIndex(
      (e) => e.type === "custom_message" && e.customType === "run_resume",
    );
    expect(markerIndex).toBeGreaterThan(entries.indexOf(userMessages[0]));
    expect(entries[markerIndex].details).toMatchObject({ trigger: "manual", kind: "aborted" });
    const afterMarker = entries
      .slice(markerIndex + 1)
      .filter((e) => e.message?.role === "assistant");
    expect(textOfMessage(afterMarker.at(-1)?.message?.content)).toBe(RESUMED_TEXT);
    // 没有再跑一次 sleep：续跑后模型直接收尾
    expect(pidsRunning(mock.sleep.foreground)).toEqual([]);
    // 模型被告知上次是被停掉的
    expect(
      mock.requests
        .slice(before)
        .flat()
        .some((text) => text.includes("The user stopped the previous run")),
    ).toBe(true);
    expect(await resumeStatus(stopped.sessionId)).toMatchObject({
      canContinue: false,
      interrupted: null,
    });
  }, 120_000);

  let failed: { sessionId: string; sessionPath: string };

  it("A3: a model failure leaves the play button (never auto); continue answers after the model recovers", async () => {
    failed = await newSession();
    await startAgent(failed);
    await client.result("agent.send", {
      sessionId: failed.sessionId,
      content: `${MODEL_FAIL_MARKER} hello, are you there?`,
    });
    await until(
      "agent_settled after the model error",
      () => (client.eventCount(failed.sessionId, "agent_settled") >= 1 ? true : false),
      60_000,
    );

    const status = await resumeStatus(failed.sessionId);
    expect(status).toMatchObject({ canContinue: true, interrupted: { kind: "error" } });
    expect(await client.result("agent.autoResume", { sessionId: failed.sessionId })).toEqual({
      started: false,
      reason: "manual_only",
    });

    expect(await client.result("agent.continue", { sessionId: failed.sessionId })).toEqual({
      started: true,
    });
    await until(
      "a second agent_settled after continue",
      () => (client.eventCount(failed.sessionId, "agent_settled") >= 2 ? true : false),
      60_000,
    );
    const assistants = entriesOf(failed.sessionId).filter((e) => e.message?.role === "assistant");
    expect(textOfMessage(assistants.at(-1)?.message?.content)).toBe(HELLO_TEXT);
    const marker = resumeMarkerOf(failed.sessionId);
    expect(marker?.details).toMatchObject({ trigger: "manual", kind: "error" });
    // 界面胶囊读的那条普通条目也在，data 和标记的 details 一致
    expect(resumeNoticeOf(failed.sessionId)?.data).toEqual(marker?.details);
    expect(await resumeStatus(failed.sessionId)).toMatchObject({ canContinue: false });
  }, 120_000);

  let crashed: { sessionId: string; sessionPath: string };
  let stale: { sessionId: string; sessionPath: string };

  it("A4 + B2: force-quitting the app mid-command takes the long command with it; reopening auto-resumes the interrupted session", async () => {
    // 两个会话同时在跑长命令时 app 暴死：一个马上重开（A4），一个留到 A5 当"隔了很久"
    crashed = await newSession();
    stale = await newSession();
    await startAgent(crashed);
    await startAgent(stale);
    await startLongRun(crashed, "crash");
    await startLongRun(stale, "stale");
    const { elapsedMs } = await until(
      "both foreground sleeps to be running",
      () => {
        const pids = pidsRunning(mock.sleep.foreground);
        return pids.length >= 2 ? pids : false;
      },
      60_000,
    );
    expect(elapsedMs).toBeGreaterThan(0);
    const oldServerPid = server.proc.pid!;
    // 上游 CLI 进程在 ps 里的命令行就叫 "pi"（node_modules/.bin/pi 起的），是 app server 的直接子进程；
    // 预热池里待命的那个也是
    const cliChildren = () =>
      psTable()
        .filter(
          (row) =>
            row.ppid === oldServerPid &&
            (row.command === "pi" || row.command.includes("pi-coding-agent")),
        )
        .map((row) => row.pid);
    expect(cliChildren().length).toBeGreaterThan(0);

    // 强退 app：SIGKILL 整个 app server（桌面端"强制退出"就是这样）
    const killedAt = Date.now();
    server.proc.kill("SIGKILL");
    await until(
      "the app server to be gone",
      () => {
        try {
          process.kill(oldServerPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      10_000,
    );
    // B2：长命令和 CLI 在几秒内消失（上游在 stdin 断开时自己收掉）
    const gone = await until(
      "the long commands and the CLIs to disappear",
      () => (allSleepPids().length === 0 && cliChildren().length === 0 ? true : false),
      20_000,
      250,
    );
    expect(Date.now() - killedAt - gone.elapsedMs).toBeLessThan(15_000);
    // 会话文件：开了头、没收尾、末尾却是 aborted——修复前这就是"被你停止"
    const tail = entriesOf(crashed.sessionId);
    expect(tail.some((e) => e.customType === "run_resume_started")).toBe(true);
    expect(tail.some((e) => e.customType === "run_resume_settled")).toBe(false);
    const lastMessage = tail.filter((e) => e.type === "message").at(-1);
    expect(lastMessage?.message).toMatchObject({ role: "assistant", stopReason: "aborted" });

    // 重开 app（同端口、同目录），进会话
    server = await startTestServer({
      port: server.port,
      authToken: AUTH_TOKEN,
      tmpDir: server.tmpDir,
    });
    client = new Client(`ws://127.0.0.1:${server.port}/ws?token=${AUTH_TOKEN}`);
    clients.push(client);
    await client.open();
    await startAgent(crashed);

    const status = await resumeStatus(crashed.sessionId);
    expect(status).toMatchObject({
      supported: true,
      canContinue: true,
      interrupted: { kind: "crash" },
    });
    // 前端进会话后调一次 autoResume
    const before = mock.requests.length;
    expect(await client.result("agent.autoResume", { sessionId: crashed.sessionId })).toEqual({
      started: true,
    });
    await until(
      "agent_settled after the automatic resume",
      () => (client.eventCount(crashed.sessionId, "agent_settled") >= 1 ? true : false),
      60_000,
    );
    const entries = entriesOf(crashed.sessionId);
    expect(entries.filter((e) => e.message?.role === "user")).toHaveLength(1);
    const marker = entries.find(
      (e) => e.type === "custom_message" && e.customType === "run_resume",
    );
    expect(marker?.details).toMatchObject({ trigger: "auto", kind: "crash" });
    // 胶囊条目排在标记之前（时间戳上胶囊在续跑的回答前面）
    const noticeIndex = entries.findIndex(
      (e) => e.type === "custom" && e.customType === "run_resume",
    );
    expect(noticeIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeLessThan(entries.indexOf(marker!));
    expect(entries[noticeIndex].data).toEqual(marker?.details);
    const resumed = entries
      .slice(entries.indexOf(marker!) + 1)
      .filter((e) => e.message?.role === "assistant");
    expect(textOfMessage(resumed.at(-1)?.message?.content)).toBe(RESUMED_TEXT);
    expect(
      mock.requests
        .slice(before)
        .flat()
        .some((text) => text.includes("the agent process died")),
    ).toBe(true);
    expect(await resumeStatus(crashed.sessionId)).toMatchObject({
      canContinue: false,
      interrupted: null,
    });
  }, 180_000);

  it("A5: an interruption older than the window is not auto-resumed on reopen; the play button still works", async () => {
    // 另一个同样被暴死打断的会话：把它的会话文件整体拨回 25 小时前再打开
    const file = sessionPath(stale.sessionId);
    const backdated = readFileSync(file, "utf8")
      .split("\n")
      .map((line) => {
        if (!line.trim()) return line;
        const entry = JSON.parse(line) as { timestamp?: string };
        if (entry.timestamp)
          entry.timestamp = new Date(Date.parse(entry.timestamp) - 25 * HOUR_MS).toISOString();
        return JSON.stringify(entry);
      })
      .join("\n");
    writeFileSync(file, backdated);
    await startAgent(stale);

    const status = await resumeStatus(stale.sessionId);
    expect(status).toMatchObject({ canContinue: true, interrupted: { kind: "crash" } });
    expect(Date.now() - (status.interrupted?.at ?? Date.now())).toBeGreaterThan(24 * HOUR_MS);
    expect(await client.result("agent.autoResume", { sessionId: stale.sessionId })).toEqual({
      started: false,
      reason: "window_elapsed",
    });
    // 只留播放键：手动还能续
    expect(await client.result("agent.continue", { sessionId: stale.sessionId })).toEqual({
      started: true,
    });
    await until(
      "agent_settled after the manual continue",
      () => (client.eventCount(stale.sessionId, "agent_settled") >= 1 ? true : false),
      60_000,
    );
    const marker = resumeMarkerOf(stale.sessionId);
    expect(marker?.details).toMatchObject({ trigger: "manual", kind: "crash" });
  }, 120_000);

  let backgrounded: { sessionId: string; sessionPath: string };

  it("B3: a process the agent moved to the background survives a normal stop of the session", async () => {
    backgrounded = await newSession();
    await startAgent(backgrounded);
    await client.result("agent.send", {
      sessionId: backgrounded.sessionId,
      content: "BACKGROUND please keep this running",
    });
    // 1 秒后转后台 → 工具返回 → 模型收尾
    await until(
      "agent_settled after the command moved to the background",
      () => (client.eventCount(backgrounded.sessionId, "agent_settled") >= 1 ? true : false),
      60_000,
    );
    const pids = pidsRunning(mock.sleep.background);
    expect(pids).toHaveLength(1);

    // 正常停止会话（= 前端停会话 / 闲置回收走的 agent.stop）
    await client.result("agent.stop", { sessionId: backgrounded.sessionId });
    await sleep(2_000);
    expect(pidsRunning(mock.sleep.background)).toEqual(pids);
    expect(existsSync(sessionPath(backgrounded.sessionId))).toBe(true);
  }, 120_000);
});
