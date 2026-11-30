#!/usr/bin/env node
/**
 * pi-chat —— pi-agent-chat 的终端客户端。
 *
 * 连的是 **app server 的 WebSocket**（和网页前端同一套 RPC：`src/shared/modules/*.ts`），
 * 不是上游 pi 的进程内 SDK——扩展、权限、file-review、run-resume 这些 app 层能力全部经 server 生效。
 *
 *   node cli/pi-chat.mjs -p "任务"            一次性：跑完退出（stdout 不是终端时自动 --json）
 *   node cli/pi-chat.mjs                     REPL：/help 看命令
 *
 * 连接：PI_CHAT_URL（默认 ws://127.0.0.1:3100）/ --url；PI_CHAT_TOKEN（token 只从 env 读，永不打印、不落盘）。
 * 退出码：0 完成；1 运行没正常收尾（中止 / 出错 / 截断）或发送失败；2 用法错误；
 *        3 连不上 / 鉴权失败 / 断线后重连失败；4 等收尾超时（会话仍在跑）；130 连按两次 Ctrl-C。
 */

import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { HELP, ArgError, parseArgs } from "./lib/args.mjs";
import { runCommand } from "./lib/commands.mjs";
import { ConnectionError, PiConnection, findRepoRoot, resolveConfig } from "./lib/client.mjs";
import { createRenderer } from "./lib/render.mjs";
import {
  SessionError,
  fetchPendingUiRequests,
  findSessionByIdPrefix,
  listSessions,
  openSession,
  sendAndWait,
  stopRun,
} from "./lib/session.mjs";
import { formatRequest, parseAnswer } from "./lib/ui-request.mjs";

export const EXIT = Object.freeze({
  ok: 0,
  /** 运行没正常收尾：中止 / 出错 / 截断；或发送失败 */
  runFailed: 1,
  usage: 2,
  /** 连不上 / 鉴权失败 / 断线后重连失败 */
  connection: 3,
  /** 等收尾超时（会话仍在跑） */
  timeout: 4,
});

/** 等答案时被 Ctrl-C 打断（与 stdin 结束的 null 区分：提示文案不同） */
export const INTERRUPTED = Symbol("interrupted");

const REPL_PROMPT = "π> ";
/** 同一个问题的答案看不懂时最多重问几次 */
const MAX_ANSWER_ATTEMPTS = 25;
/** 没人等时最多攒这么多行 stdin（再多说明没人在问，丢掉避免无限增长） */
const MAX_LINE_BACKLOG = 64;

/**
 * stdin 的行来源：FIFO——每行交给最早的等待者；stdin 结束 → null；Ctrl-C → INTERRUPTED。
 * 没人等时行先攒进有界积压队列（read() 优先取）：驱动脚本可能在 CLI 再次提问之前就把答案写进来，
 * 不攒着这行就丢了、之后永远等不到。attach=true 时自己挂一个非终端 readline（终端回显交给内核，
 * 不设 raw mode）；REPL 模式 attach=false，行由带提示符的 readline 经 feed() 送进来。
 */
export function createLineSource(stdin, { attach = true } = {}) {
  const waiters = [];
  const backlog = [];
  let rl = null;
  let ended = stdin.readableEnded === true || stdin.destroyed;
  const settle = (value) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve(value);
      return;
    }
    if (value !== null && value !== INTERRUPTED && backlog.length < MAX_LINE_BACKLOG)
      backlog.push(value);
  };
  return {
    get hasWaiter() {
      return waiters.length > 0;
    },
    read() {
      if (backlog.length > 0) return Promise.resolve(backlog.shift());
      if (ended) return Promise.resolve(null);
      if (!rl && attach) {
        rl = createInterface({ input: stdin, terminal: false });
        rl.on("line", (line) => settle(line));
        rl.on("close", () => {
          ended = true;
          while (waiters.length > 0) waiters.shift().resolve(null);
        });
      }
      return new Promise((resolve) => waiters.push({ resolve }));
    },
    feed: settle,
    interrupt: () => settle(INTERRUPTED),
    end() {
      ended = true;
    },
    close() {
      rl?.close();
      rl = null;
    },
  };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const isTTY = Boolean(stdin.isTTY);

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof ArgError)) throw error;
    stderr.write(`错误：${error.message}\n\n${HELP}`);
    return EXIT.usage;
  }
  if (args.help) {
    stdout.write(HELP);
    return EXIT.ok;
  }
  if (args.version) {
    stdout.write(`${readVersion()}\n`);
    return EXIT.ok;
  }
  if (args.unknown.length > 0) {
    stderr.write(`错误：不认识的参数 ${args.unknown.join(" ")}\n\n${HELP}`);
    return EXIT.usage;
  }
  const maxTurns = args.maxTurns ?? 0;
  if (!Number.isInteger(maxTurns) || maxTurns < 0) {
    stderr.write(`错误：--max-turns 要是正整数，收到 "${args.maxTurns}"\n`);
    return EXIT.usage;
  }
  const interactive = args.prompt === null;
  if (interactive && !isTTY) {
    stderr.write(
      '错误：stdin 不是终端，进不了 REPL。一次性用法：node cli/pi-chat.mjs -p "<任务>"\n',
    );
    return EXIT.usage;
  }
  if (args.resume === true && !isTTY) {
    stderr.write("错误：非交互终端不能挑会话，请用 --resume <id> 或 --session <id>\n");
    return EXIT.usage;
  }

  const json = args.json || !stdout.isTTY;
  const renderer = createRenderer({
    json,
    showThinking: args.thinking,
    quiet: args.quiet,
    out: stdout,
    err: stderr,
  });
  const debug =
    process.env.PI_CHAT_DEBUG === "1" ? (msg) => stderr.write(`[debug] ${msg}\n`) : () => {};
  const projectPath = resolvePath(args.project ?? process.cwd());
  if (!isDirectory(projectPath)) {
    stderr.write(`错误：项目目录不存在：${projectPath}\n`);
    return EXIT.usage;
  }

  const config = resolveConfig({ url: args.url });
  // 测试可注入假连接（io.createConnection(config) → PiConnection 形状的对象）
  const connection = io.createConnection
    ? io.createConnection(config)
    : new PiConnection({ ...config, log: debug });
  const lines = createLineSource(stdin, { attach: !interactive });
  let session = null;
  let rl = null;
  let current = null;
  let switching = false;
  let exiting = false;

  connection.onStatus((status, extra) => {
    if (status === "reconnecting")
      renderer.info(`· 与 app server 断开，重连中（${extra.attempt}/${extra.attempts}）…`);
    else if (status === "reconnected") {
      renderer.info("· 已重连（断线期间的事件可能缺失）");
      if (session && !current) void recoverPendingUi();
    } else if (status === "failed") {
      renderer.warn("重连失败：确认 app server 在运行（bun run dev:web）后重新执行");
    }
  });
  try {
    await connection.connect();
  } catch (error) {
    if (error instanceof ConnectionError) {
      stderr.write(`错误：${error.message}\n`);
      return EXIT.connection;
    }
    throw error;
  }

  const busy = () => current !== null;

  /** 打开（或新建）会话并套上 --model。 */
  async function openTarget(target) {
    try {
      session = await openSession(connection, {
        projectPath,
        sessionId: target?.sessionId,
        sessionPath: target?.sessionPath,
        log: debug,
      });
    } catch (error) {
      // 多用户部署：server 对别人的会话回 Forbidden（scanSessions 列得出，用不了）
      if (/forbidden|belongs to another user/i.test(describe(error))) {
        throw new SessionError(`无权使用会话 ${target?.sessionId ?? ""}（${describe(error)}）`, {
          code: "forbidden",
        });
      }
      throw error;
    }
    if (args.model) {
      await connection.call("agent.setModel", { sessionId: session.sessionId, model: args.model });
    }
  }

  /** 在终端问一个问题，直到看懂为止。没答案（stdin 结束 / Ctrl-C）= 取消。 */
  async function askInTerminal(request) {
    const formatted = formatRequest(request);
    for (let attempt = 0; attempt < MAX_ANSWER_ATTEMPTS; attempt += 1) {
      renderer.request(request, formatted);
      const line = await lines.read();
      if (line === INTERRUPTED) {
        renderer.requestLine("\n");
        renderer.info("（已取消这个请求）");
        return { cancelled: true };
      }
      if (line === null) {
        renderer.requestLine("\n");
        renderer.info("（stdin 已结束：这个请求按取消处理）");
        return { cancelled: true };
      }
      // pipe 没有回显：把答案写到诊断流，日志里看得到答了什么
      if (!isTTY) renderer.requestLine(`${line}\n`);
      const parsed = parseAnswer(request, line);
      if (parsed.error) {
        renderer.requestError(request, parsed.error);
        continue;
      }
      return parsed.response;
    }
    return { cancelled: true };
  }

  /** 重连后（空闲时）把未决的问题重新拿出来问；一轮运行中的由 sendAndWait 自己处理。 */
  const answeredIds = new Set();
  async function recoverPendingUi() {
    let pending = [];
    try {
      pending = await fetchPendingUiRequests(connection, session.sessionId);
    } catch {
      return;
    }
    for (const request of pending) {
      if (answeredIds.has(request.id)) continue;
      answeredIds.add(request.id);
      const response = await askInTerminal(request);
      await connection
        .call("agent.respondUI", { sessionId: session.sessionId, requestId: request.id, response })
        .catch(() => {});
    }
  }

  /** 一轮运行：发送（content 为 null 则只等收尾）→ 渲染 → 等 settled。 */
  function run({ content, deliverAs = "send" }) {
    let toolTurns = 0;
    let stoppedForMaxTurns = false;
    return sendAndWait(connection, {
      sessionId: session.sessionId,
      content,
      deliverAs,
      timeoutMs: readRunTimeout(process.env.PI_CHAT_RUN_TIMEOUT),
      onEvent: (event) => {
        // --max-turns：助手每发一批工具调用算一轮，超过就停
        if (
          maxTurns > 0 &&
          !stoppedForMaxTurns &&
          event?.type === "message_end" &&
          event.message?.role === "assistant" &&
          event.message.stopReason === "toolUse"
        ) {
          toolTurns += 1;
          if (toolTurns > maxTurns) {
            stoppedForMaxTurns = true;
            renderer.warn(`工具轮次超过 --max-turns ${maxTurns}，正在停止`);
            void connection.call("agent.abort", { sessionId: session.sessionId }).catch(() => {});
          }
        }
      },
      onAction: (action) => {
        if (action.kind === "ui_request") return; // 问题在 answerUi 里打印
        renderer.action(action);
      },
      answerUi: askInTerminal,
      log: debug,
    });
  }

  function describeRunError(error) {
    if (error instanceof SessionError && error.code === "timeout")
      return "等待收尾超时（会话仍在跑，/status 查看）";
    if (error instanceof SessionError && error.code === "disconnected") return error.message;
    return describe(error);
  }

  function runErrorCode(error) {
    if (error instanceof SessionError) {
      if (error.code === "timeout") return EXIT.timeout;
      if (error.code === "disconnected") return EXIT.connection;
    }
    if (error instanceof ConnectionError) return EXIT.connection;
    return EXIT.runFailed;
  }

  /** --resume（不带 id）：列出最近会话让用户挑。返回 { target } 或 { error }。 */
  async function pickSessionInteractive() {
    const sessions = (await listSessions(connection, projectPath))
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (sessions.length === 0) return { target: null };
    const rows = sessions
      .slice(0, 15)
      .map(
        (s, index) =>
          `  ${String(index + 1).padStart(2)}. ${s.sessionId.slice(0, 8)}  ${String(s.messageCount ?? 0).padStart(4)} 条  ${fmtTime(s.updatedAt)}  ${truncate(s.name || s.firstMessage || "", 50)}`,
      );
    stderr.write(`最近的会话（直接回车 = 新建）：\n${rows.join("\n")}\n编号或 id: `);
    const line = await lines.read();
    if (!isTTY) stderr.write("\n");
    const text = line?.trim();
    if (!text) return { target: null };
    const n = Number(text);
    const meta =
      Number.isInteger(n) && n >= 1 && n <= sessions.length
        ? sessions[n - 1]
        : await findSessionByIdPrefix(connection, projectPath, text);
    return meta
      ? { target: { sessionId: meta.sessionId, sessionPath: meta.sessionPath } }
      : { error: `没有编号 / id 为 "${text}" 的会话` };
  }

  async function resolveTarget() {
    if (typeof args.session === "string" && args.session.length > 0) {
      const meta = await findSessionByIdPrefix(connection, projectPath, args.session);
      if (!meta) {
        throw new SessionError(
          `在项目 ${projectPath} 下找不到会话 "${args.session}"（别的项目的会话请加 --project；id 可以只写前缀）`,
          {
            code: "session_not_found",
          },
        );
      }
      return { sessionId: meta.sessionId, sessionPath: meta.sessionPath };
    }
    if (args.resume === true) {
      const picked = await pickSessionInteractive();
      if (picked.error) throw new SessionError(picked.error, { code: "session_not_found" });
      return picked.target;
    }
    return null;
  }

  /** 一次性模式。 */
  async function once() {
    let sigints = 0;
    const onSigint = () => {
      sigints += 1;
      if (sigints > 1) process.exit(130);
      renderer.warn("正在停止（再按一次 Ctrl-C 立即退出）…");
      void stopRun(connection, session.sessionId, { waitMs: 10_000 }).catch(() => {});
    };
    process.on("SIGINT", onSigint);
    try {
      const summary = await run({ content: args.prompt });
      // 结果行带上会话 id：脚本拿它接 --session 继续。
      // answer 与 MCP 的 send 工具同名（= 最终回答）；text 保留，和老脚本兼容
      renderer.result({
        ...summary,
        answer: summary.text,
        sessionId: session.sessionId,
        sessionPath: session.sessionPath,
      });
      return summary.outcome === "done" ? EXIT.ok : EXIT.runFailed;
    } catch (error) {
      if (error instanceof SessionError || error instanceof ConnectionError) {
        renderer.warn(describeRunError(error));
        return runErrorCode(error);
      }
      throw error;
    } finally {
      process.off("SIGINT", onSigint);
    }
  }

  /** REPL。 */
  async function repl() {
    rl = createInterface({ input: stdin, output: stdout, terminal: true, prompt: REPL_PROMPT });
    const closed = new Promise((resolve) => rl.on("close", resolve));

    function startRun(content, deliverAs = "send") {
      const promise = run({ content, deliverAs })
        .then((summary) => {
          renderer.result(summary);
        })
        .catch((error) => {
          renderer.warn(describeRunError(error));
        })
        .finally(() => {
          current = null;
          if (!exiting && !switching) {
            renderer.eol();
            rl.prompt();
          }
        });
      current = { promise };
    }

    async function switchSession(target) {
      switching = true;
      try {
        if (busy()) {
          await stopRun(connection, session.sessionId, { waitMs: 10_000 }).catch(() => {});
          await current?.promise;
        }
        await connection
          .call("agent.stop", { sessionId: session.sessionId }, { timeoutMs: 5_000 })
          .catch(() => {});
        await openTarget(target);
        renderer.info(`· 会话 ${session.sessionId}`);
      } finally {
        switching = false;
      }
    }

    async function handleCommand(text) {
      try {
        const result = await runCommand(connection, {
          text,
          projectPath,
          sessionId: session.sessionId,
          sessionPath: session.sessionPath,
        });
        if (result.lines?.length) stdout.write(`${result.lines.join("\n")}\n`);
        if (result.quit) {
          rl.close();
          return;
        }
        if (result.newSession) await switchSession(null);
        else if (result.switchTo) await switchSession(result.switchTo);
        else if (result.waitRun) startRun(null);
      } catch (error) {
        renderer.warn(describe(error));
      }
      if (!busy() && !exiting) rl.prompt();
    }

    function onInput(raw) {
      const text = raw.trim();
      if (text === "") {
        if (!busy()) rl.prompt();
        return;
      }
      if (text.startsWith("/")) {
        void handleCommand(text);
        return;
      }
      if (busy()) {
        // 流式中输入 = 插话：server 已有队列语义，这里只是转发
        void connection
          .call("agent.steer", { sessionId: session.sessionId, content: text })
          .then(() => renderer.info("· 已插话（steer）"))
          .catch((error) => renderer.warn(`插话失败：${describe(error)}`));
        return;
      }
      startRun(text);
    }

    rl.on("line", (line) => {
      if (lines.hasWaiter) {
        lines.feed(line);
        return;
      }
      if (exiting) return;
      onInput(line);
    });
    rl.on("SIGINT", async () => {
      if (lines.hasWaiter) {
        stdout.write("^C\n");
        lines.interrupt();
        return;
      }
      if (busy()) {
        stdout.write("^C\n");
        renderer.warn("正在停止…");
        await stopRun(connection, session.sessionId, { waitMs: 10_000 }).catch(() => {});
        return;
      }
      rl.close();
    });
    rl.on("close", () => {
      exiting = true;
      lines.end();
    });

    stdout.write(
      `项目 ${projectPath}\n会话 ${session.sessionId}\n（回答进行中直接输入 = 插话；Ctrl-C 停止本轮；Ctrl-D 退出；/help 看命令）\n`,
    );
    rl.prompt();
    await closed;
    return EXIT.ok;
  }

  let code = EXIT.ok;
  try {
    await openTarget(await resolveTarget());
    code = interactive ? await repl() : await once();
  } catch (error) {
    if (error instanceof SessionError || error instanceof ConnectionError) {
      stderr.write(`错误：${describeRunError(error)}\n`);
      code =
        error.code === "session_not_found" || error.code === "forbidden"
          ? EXIT.usage
          : runErrorCode(error);
    } else {
      throw error;
    }
  } finally {
    // 两种模式退出都把 agent 进程停掉（app 自己停的不清后台进程，见 AGENTS.md「孤儿清理」）
    if (session) {
      await connection
        .call("agent.stop", { sessionId: session.sessionId }, { timeoutMs: 5_000 })
        .catch(() => {});
    }
    rl?.close();
    lines.close();
    connection.close();
  }
  return code;
}

/** 命令行入口：把已知错误转成退出码；未知错误打一行（PI_CHAT_DEBUG=1 带栈）。 */
export async function run(argv = process.argv.slice(2), io = {}) {
  const stderr = io.stderr ?? process.stderr;
  try {
    return await main(argv, io);
  } catch (error) {
    stderr.write(`错误：${describe(error)}\n`);
    if (process.env.PI_CHAT_DEBUG === "1") stderr.write(`${error?.stack ?? ""}\n`);
    return EXIT.runFailed;
  }
}

function describe(error) {
  if (error === null || error === undefined) return String(error);
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : JSON.stringify(error);
}

/** 等收尾的上限：env PI_CHAT_RUN_TIMEOUT（毫秒；非法或缺省 = 10 分钟）。 */
export function readRunTimeout(raw, fallbackMs = 10 * 60_000) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : fallbackMs;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readVersion() {
  try {
    const pkg = JSON.parse(
      readFileSync(resolvePath(findRepoRoot(import.meta.url), "package.json"), "utf8"),
    );
    return `pi-chat ${pkg.version}（pi-agent-chat）`;
  } catch {
    return "pi-chat（版本未知）";
  }
}

function truncate(text, max) {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function fmtTime(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`错误：${describe(error)}\n`);
      process.exitCode = EXIT.runFailed;
    },
  );
}
