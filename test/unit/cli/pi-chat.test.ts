/**
 * @vitest-environment node
 *
 * 入口（cli/pi-chat.mjs）：一次性模式的退出码、JSON 行、问题应答、参数校验。
 * 连接用假的（io.createConnection），stdin / stdout 是 PassThrough。
 * 真 server + 真模型链路见 test/integration/cli/。
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EXIT,
  INTERRUPTED,
  createLineSource,
  main,
  readRunTimeout,
} from "../../../cli/pi-chat.mjs";
import { ConnectionError } from "../../../cli/lib/client.mjs";
import {
  FakeConnection,
  textRun,
  type FakeConnection as FakeConnectionType,
} from "./helpers/fake-connection";

const SESSION = "sess-1234-abcd";
const SESSION_PATH = "/tmp/sess.jsonl";

interface Io {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  connection: FakeConnectionType;
  outText: () => string;
  errText: () => string;
}

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["PI_CHAT_RUN_TIMEOUT", "PI_CHAT_DEBUG", "PI_CHAT_URL", "PI_CHAT_TOKEN"];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function makeIo(options: { tty?: boolean; connectError?: Error } = {}): Io {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  if (options.tty) {
    Object.defineProperty(stdout, "isTTY", { value: true });
    Object.defineProperty(stdin, "isTTY", { value: true });
  }
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on("data", (c: Buffer) => outChunks.push(c));
  stderr.on("data", (c: Buffer) => errChunks.push(c));
  const connection = new FakeConnection();
  if (options.connectError) connection.connectError = options.connectError;
  return {
    stdin,
    stdout,
    stderr,
    connection,
    outText: () => Buffer.concat(outChunks).toString("utf8"),
    errText: () => Buffer.concat(errChunks).toString("utf8"),
  };
}

/** 标准脚本：建会话 → start → send 推一轮事件 → stop */
function scriptStandard(
  io: Io,
  options: { answer?: string; stopReason?: string; events?: Array<[string, unknown]> } = {},
) {
  const { connection } = io;
  connection
    .respond("session.create", () => ({ sessionId: SESSION, sessionPath: SESSION_PATH }))
    .respond("agent.start", () => ({ agentId: "a1", status: "started" }))
    .respond("agent.send", (params) => {
      const sessionId = String(params.sessionId);
      const events =
        options.events ?? textRun(sessionId, options.answer ?? "Hello", options.stopReason);
      for (const [sid, event] of events) setTimeout(() => connection.emit(sid, event), 1);
      return { ok: true };
    })
    .respond("agent.getState", () => ({ isStreaming: false }))
    .respond("agent.stop", () => ({ ok: true }));
}

function runCli(io: Io, argv: string[], env: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  return main(argv, {
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    createConnection: () => io.connection,
  });
}

const jsonLines = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("usage", () => {
  it("--help / --version exit 0 without connecting", async () => {
    const io = makeIo();
    expect(await runCli(io, ["--help"])).toBe(EXIT.ok);
    expect(io.outText()).toContain("pi-chat ——");
    expect(io.connection.calls).toEqual([]);
    expect(await runCli(io, ["-v"])).toBe(EXIT.ok);
    expect(io.outText()).toContain("pi-chat 1.");
  });

  it("usage errors exit 2 and explain", async () => {
    expect(await runCli(makeIo(), ["--bogus"])).toBe(EXIT.usage);
    expect(await runCli(makeIo(), ["-p"])).toBe(EXIT.usage);
    expect(await runCli(makeIo(), ["-p", "x", "--max-turns", "abc"])).toBe(EXIT.usage);
    expect(await runCli(makeIo(), ["-p", "x", "--project", "/definitely/not/here"])).toBe(
      EXIT.usage,
    );
    // stdin 不是终端：进不了 REPL、也不能交互挑会话
    expect(await runCli(makeIo(), [])).toBe(EXIT.usage);
    expect(await runCli(makeIo(), ["--resume"])).toBe(EXIT.usage);
    expect(await runCli(makeIo(), ["-p", "x", "--resume"])).toBe(EXIT.usage);
  });
});

describe("one-shot exit codes", () => {
  it("done → 0; JSON mode by default when stdout is not a TTY; the session is stopped afterwards", async () => {
    const io = makeIo();
    scriptStandard(io);
    expect(await runCli(io, ["-p", "TOOLCALL please"])).toBe(EXIT.ok);
    const lines = jsonLines(io.outText());
    expect(lines[0]).toEqual({ type: "start" });
    expect(lines.map((l) => l.type)).toEqual(["start", "text_delta", "settled", "result"]);
    expect(lines.at(-1)).toMatchObject({
      type: "result",
      outcome: "done",
      text: "Hello",
      // answer = 最终回答，和 MCP 的 send 工具同名；text 保留给老脚本
      answer: "Hello",
      sessionId: SESSION,
      sessionPath: SESSION_PATH,
    });
    expect(io.errText()).toBe("");
    expect(io.connection.paramsOf("agent.send")).toEqual([
      { sessionId: SESSION, content: "TOOLCALL please" },
    ]);
    expect(io.connection.paramsOf("agent.stop")).toEqual([{ sessionId: SESSION }]);
    expect(io.connection.closed).toBe(true);
  });

  it("aborted / error / length → 1", async () => {
    for (const stopReason of ["aborted", "error", "length"]) {
      const io = makeIo();
      scriptStandard(io, { stopReason, events: textRun(SESSION, "x", stopReason) });
      const code = await runCli(io, ["-p", "hi"]);
      expect(code, stopReason).toBe(EXIT.runFailed);
      expect(jsonLines(io.outText()).at(-1)).toMatchObject({ outcome: stopReason });
    }
  });

  it("human mode on a TTY: answer on stdout, result line on stderr; --quiet prints only the answer", async () => {
    const io = makeIo({ tty: true });
    scriptStandard(io);
    expect(await runCli(io, ["-p", "hi"])).toBe(EXIT.ok);
    expect(io.outText()).toBe("Hello\n\n");
    expect(io.errText()).toBe("— 完成\n");

    const quiet = makeIo({ tty: true });
    scriptStandard(quiet);
    expect(await runCli(quiet, ["-p", "hi", "--quiet"])).toBe(EXIT.ok);
    expect(quiet.outText()).toBe("Hello\n");
    expect(quiet.errText()).toBe("— 完成\n");

    const forced = makeIo({ tty: true });
    scriptStandard(forced);
    expect(await runCli(forced, ["-p", "hi", "--json"])).toBe(EXIT.ok);
    expect(jsonLines(forced.outText()).at(-1)).toMatchObject({ type: "result" });
  });

  it("send failure → 1 with the message on stderr", async () => {
    const io = makeIo();
    scriptStandard(io);
    io.connection.respond("agent.send", () => {
      throw new Error("boom");
    });
    expect(await runCli(io, ["-p", "hi"])).toBe(EXIT.runFailed);
    expect(io.errText()).toContain("发送失败：boom");
  });

  it("timeout waiting for settle → 4 and the session is not aborted", async () => {
    const io = makeIo();
    scriptStandard(io);
    io.connection.respond("agent.send", () => ({ ok: true }));
    expect(await runCli(io, ["-p", "hi"], { PI_CHAT_RUN_TIMEOUT: "40" })).toBe(EXIT.timeout);
    expect(io.connection.paramsOf("agent.abort")).toEqual([]);
    expect(io.errText()).toContain("等待收尾超时");
  });

  it("connection refused / unauthorized → 3", async () => {
    for (const code of ["refused", "unauthorized"]) {
      const io = makeIo({
        connectError: new ConnectionError(`cannot connect (${code})`, { code }),
      });
      expect(await runCli(io, ["-p", "hi"]), code).toBe(EXIT.connection);
      expect(io.errText()).toContain("cannot connect");
    }
  });

  it("--session <prefix> resolves the full id; unknown id → 2; the existing session is reused (no create)", async () => {
    const io = makeIo();
    scriptStandard(io);
    io.connection.respond("project.scanSessions", () => ({
      sessions: [{ sessionId: SESSION, sessionPath: SESSION_PATH }],
    }));
    expect(await runCli(io, ["-p", "继续", "--session", "sess-1234"])).toBe(EXIT.ok);
    expect(io.connection.paramsOf("session.create")).toEqual([]);
    expect(io.connection.paramsOf("agent.start")).toEqual([
      { sessionId: SESSION, projectPath: process.cwd(), sessionPath: SESSION_PATH },
    ]);

    const missing = makeIo();
    scriptStandard(missing);
    missing.connection.respond("project.scanSessions", () => ({ sessions: [] }));
    expect(await runCli(missing, ["-p", "继续", "--session", "nope"])).toBe(EXIT.usage);
    expect(missing.errText()).toContain("找不到会话");
    expect(missing.connection.paramsOf("agent.start")).toEqual([]);
  });

  it("a session owned by another user (Forbidden from the server) → exit 2 with a clear message", async () => {
    const io = makeIo();
    scriptStandard(io);
    io.connection
      .respond("project.scanSessions", () => ({
        sessions: [{ sessionId: SESSION, sessionPath: SESSION_PATH }],
      }))
      .respond("agent.start", () => {
        throw new Error("Forbidden: session belongs to another user");
      });
    expect(await runCli(io, ["-p", "继续", "--session", SESSION.slice(0, 8)])).toBe(EXIT.usage);
    expect(io.errText()).toContain("无权使用会话");
    expect(io.errText()).toContain("belongs to another user");
    expect(io.connection.paramsOf("agent.send")).toEqual([]);
  });

  it("--model is applied after the session opens", async () => {
    const io = makeIo();
    scriptStandard(io);
    io.connection.respond("agent.setModel", (params) => ({
      provider: String(params.model).split("/")[0],
      id: "m",
    }));
    expect(await runCli(io, ["-p", "hi", "--model", "mock/mock-1"])).toBe(EXIT.ok);
    expect(io.connection.paramsOf("agent.setModel")).toEqual([
      { sessionId: SESSION, model: "mock/mock-1" },
    ]);
  });

  it("--max-turns aborts the run once the assistant keeps calling tools", async () => {
    const io = makeIo();
    const toolTurn = [
      [
        SESSION,
        { type: "message_end", message: { role: "assistant", content: [], stopReason: "toolUse" } },
      ],
    ] as Array<[string, unknown]>;
    scriptStandard(io, {
      events: [
        [SESSION, { type: "agent_start" }],
        ...toolTurn,
        ...toolTurn,
        [SESSION, { type: "agent_settled", aborted: true }],
      ],
    });
    expect(await runCli(io, ["-p", "hi", "--max-turns", "1"])).toBe(EXIT.runFailed);
    expect(io.connection.paramsOf("agent.abort")).toEqual([{ sessionId: SESSION }]);
    expect(io.errText()).toContain("--max-turns 1");
  });
});

describe("interactive requests in one-shot mode", () => {
  const confirm = (id: string) => ({
    type: "extension_ui_request",
    id,
    method: "confirm",
    title: "执行命令？",
  });

  it("stdin provides the answer line after the ui_request event → respondUI carries it", async () => {
    const io = makeIo();
    scriptStandard(io, {
      events: [
        [SESSION, confirm("r1")],
        [
          SESSION,
          {
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              stopReason: "stop",
            },
          },
        ],
        [SESSION, { type: "agent_settled", aborted: false }],
      ],
    });
    io.connection.respond("agent.respondUI", () => ({ ok: true }));
    // 看到 ui_request 行就把答案写进 stdin
    let answered = false;
    io.stdout.on("data", () => {
      if (answered || !io.outText().includes('"ui_request"')) return;
      answered = true;
      io.stdin.write("y\n");
    });
    expect(await runCli(io, ["-p", "hi", "--json"])).toBe(EXIT.ok);
    expect(answered).toBe(true);
    expect(io.connection.paramsOf("agent.respondUI")).toEqual([
      { sessionId: SESSION, requestId: "r1", response: { confirmed: true } },
    ]);
    const types = jsonLines(io.outText()).map((l) => l.type);
    expect(types).toEqual(["ui_request", "text_delta", "settled", "result"]);
    expect(jsonLines(io.outText()).at(-1)).toMatchObject({ outcome: "done", text: "ok" });
  });

  it("a malformed answer gets a ui_error line and the question is asked again (an answer written before the re-ask is kept)", async () => {
    const io = makeIo();
    scriptStandard(io, {
      events: [
        [
          SESSION,
          {
            type: "extension_ui_request",
            id: "r2",
            method: "select",
            title: "选",
            options: ["a", "b"],
          },
        ],
        [SESSION, { type: "agent_settled", aborted: false }],
      ],
    });
    let seen = 0;
    io.stdout.on("data", () => {
      const lines = jsonLines(io.outText());
      const errors = lines.filter((l) => l.type === "ui_error").length;
      if (errors > seen) {
        // 看到错误立刻写正确答案——此时 CLI 可能还没来得及重新提问
        seen = errors;
        io.stdin.write("2\n");
      } else if (lines.some((l) => l.type === "ui_request") && seen === 0) {
        io.stdin.write("9\n");
      }
    });
    expect(await runCli(io, ["-p", "hi"])).toBe(EXIT.ok);
    expect(seen).toBe(1);
    expect(io.connection.paramsOf("agent.respondUI")).toEqual([
      { sessionId: SESSION, requestId: "r2", response: { value: "b" } },
    ]);
  });

  it("stdin already closed → the request is cancelled", async () => {
    const io = makeIo();
    scriptStandard(io, {
      events: [
        [SESSION, confirm("r3")],
        [SESSION, { type: "agent_settled", aborted: false }],
      ],
    });
    io.stdin.end();
    expect(await runCli(io, ["-p", "hi"])).toBe(EXIT.ok);
    expect(io.connection.paramsOf("agent.respondUI")).toEqual([
      { sessionId: SESSION, requestId: "r3", response: { cancelled: true } },
    ]);
    expect(io.errText()).toContain("stdin 已结束");
  });

  it("human mode shows the question on stderr", async () => {
    const io = makeIo({ tty: true });
    scriptStandard(io, {
      events: [
        [
          SESSION,
          {
            type: "extension_ui_request",
            id: "r4",
            method: "confirm",
            title: "执行命令？",
            permissionMeta: { type: "dangerous_bash", command: "rm -rf build" },
          },
        ],
        [SESSION, { type: "agent_settled", aborted: false }],
      ],
    });
    io.stderr.on("data", () => {
      if (io.errText().includes("[y/N]")) io.stdin.write("n\n");
    });
    expect(await runCli(io, ["-p", "hi"])).toBe(EXIT.ok);
    expect(io.errText()).toContain("rm -rf build");
    // 终端下答案由内核回显，CLI 不重复写
    expect(io.errText()).toContain("允许？[y/N] ");
    expect(io.connection.paramsOf("agent.respondUI")?.[0].response).toEqual({ confirmed: false });
  });
});

describe("readRunTimeout / createLineSource", () => {
  it("readRunTimeout parses positive integers, falls back otherwise", () => {
    expect(readRunTimeout("250")).toBe(250);
    expect(readRunTimeout("abc")).toBe(600_000);
    expect(readRunTimeout("-5")).toBe(600_000);
    expect(readRunTimeout(undefined)).toBe(600_000);
    expect(readRunTimeout("1", 50)).toBe(1);
  });

  it("attached source reads stdin lines FIFO and yields null after EOF", async () => {
    const stdin = new PassThrough();
    const source = createLineSource(stdin);
    const first = source.read();
    const second = source.read();
    expect(source.hasWaiter).toBe(true);
    stdin.write("one\ntwo\n");
    expect(await first).toBe("one");
    expect(await second).toBe("two");
    const third = source.read();
    stdin.end();
    expect(await third).toBeNull();
    expect(await source.read()).toBeNull();
  });

  it("detached source: feed / interrupt drive waiters; end() makes read resolve null", async () => {
    const stdin = new PassThrough();
    const source = createLineSource(stdin, { attach: false });
    const a = source.read();
    const b = source.read();
    source.feed("answer");
    source.interrupt();
    expect(await a).toBe("answer");
    expect(await b).toBe(INTERRUPTED);
    source.end();
    expect(await source.read()).toBeNull();
    source.close();
  });

  it("lines written before anyone waits are kept (bounded) and served first", async () => {
    const stdin = new PassThrough();
    const source = createLineSource(stdin);
    source.feed("early-1");
    source.feed("early-2");
    expect(source.hasWaiter).toBe(false);
    expect(await source.read()).toBe("early-1");
    expect(await source.read()).toBe("early-2");
    source.close();
  });
});
