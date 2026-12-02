/**
 * 集成测试用的假模型（OpenAI 兼容 /v1/chat/completions，SSE 流式）+ 把隔离 agent 目录指到它。
 *
 * 目的：任何起真实 app server 并发消息的测试都**零 token、零外网**。隔离 agent 目录
 * （test/helpers/integration-server.ts 建的）里的 models.json 只留 mock 一个 provider，
 * 删掉从真实 agent 目录拷进来的凭据（auth.json / models-store.json），settings.json 清空。
 * 要在第一个 agent.start 之前调用（CLI 子进程启动时才读这些文件）。
 *
 * 路由按会话内容（不看请求顺序）：
 *   最后一条是 tool 结果 → 收尾文本；用户文本含 TOOLCALL → bash；含 DANGEROUS → 危险命令（触发权限审批）；
 *   含 ASKUSER → ask-user-question；SLOW:<n> → n 个慢 chunk（每个 100ms）；其它 → 短文本。
 *   含 LONGRUN → 前台跑一条几分钟的 sleep（中断 / 续跑 / 孤儿进程验收用）；含 BACKGROUND → 同样的 sleep
 *   但 1 秒后转后台。两条都是一个会话里只触发一次：之后再问到（比如续跑后模型又看到同一句用户消息）
 *   就回答 "The run resumed."。sleep 的秒数带每个假模型实例独有的小数尾巴，ps 里一眼能认出来。
 * bash 的参数要带 description：这个 app 的 bash 工具是 bash-ext 扩展给的，description 必填。
 *
 * `mock.failNextRequests = n`：接下来 n 个模型请求回 500。用户消息含 `MODELFAIL` 时回 500（上游不重试，
 * 这一轮以 error 收尾）——app 里起标题 / 记忆预取这类旁路请求也会调模型，按内容失败才不会被它们吃掉。
 *
 * 用户文本以 `ACCEPT:<场景>` 开头时改走脚本化场景（scriptedDecide）：给"外部 Agent"用——
 * 外部 Agent（上游 pi 的 print 模式）经 MCP 调本 app 的工具，假模型按对话里已有的工具结果
 * 决定下一步调哪个 MCP 工具，走完"列会话 → 建会话 → 发任务 → 回报"（M1）或
 * "发任务 → status 看到权限请求 → respond_ui → 等收尾 → messages 取回答"（M2）。
 */
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export const MOCK_MODEL = "mock/mock-1";
export const HELLO_TEXT = "Hello from mock model.";
export const FINAL_TEXT = "The tool ran. Final answer from mock model.";
/** 续跑之后（同一句用户消息又被问到）的回答 */
export const RESUMED_TEXT = "The run resumed.";

export interface MockModel {
  baseUrl: string;
  /** 每次模型请求的消息文本（按顺序；一条消息一项） */
  requests: string[][];
  /** 本实例的两条 sleep 命令（LONGRUN / BACKGROUND 路由）；小数尾巴每个实例不同 */
  sleep: MockSleepCommands;
  /** 设成 N：接下来 N 个模型请求回 500（这一轮以 error 收尾）。 */
  failNextRequests: number;
  close: () => Promise<void>;
}

export interface MockSleepCommands {
  /** LONGRUN：前台 sleep，几分钟 */
  foreground: string;
  /** BACKGROUND：1 秒后转后台的 sleep，几分钟 */
  background: string;
}

export interface MockModelOptions {
  slowChunkDelayMs?: number;
  /** 脚本化场景里 session_create 用的项目目录（缺省 = 进程 cwd） */
  projectPath?: string;
  /**
   * 监听地址（缺省 127.0.0.1）。远端机器上的 CLI 也要打到它时（SSH 真机验收）传 "0.0.0.0"，
   * 再把 models.json 的 baseUrl 写成本机的 LAN IP——baseUrl 字段本身仍是 127.0.0.1，给本机用。
   */
  listenHost?: string;
}

interface Message {
  role?: string;
  content: unknown;
}

export type Decision =
  | { kind: "text"; text: string }
  | { kind: "slow"; chunks: number }
  | { kind: "tool"; name: string; args: Record<string, unknown> };

function textOf(content: unknown): string {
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

/** 最后一条 user 消息的文本（工具结果消息不算） */
export function lastUserText(messages: Message[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  return textOf(lastUser?.content);
}

/** 触发真实权限审批的危险命令（dangerous-command provider 命中 rm -rf）；放行后也只是删一个不存在的目录 */
export const DANGEROUS_COMMAND = "rm -rf ./scratch-dir";

/** 每个假模型实例独有的 sleep 尾巴：ps 里按它认进程，不会和机器上别的 sleep 混 */
function makeSleepCommands(): MockSleepCommands {
  const tag = Math.floor(Math.random() * 900_000 + 100_000);
  return { foreground: `sleep 300.${tag}`, background: `sleep 301.${tag}` };
}

/** 对话里出现过这个词的 user 消息（续跑标记会变成新的 user 消息，所以不能只看最后一条） */
function anyUserTextIncludes(messages: Message[], keyword: string): boolean {
  return messages.some((m) => m.role === "user" && textOf(m.content).includes(keyword));
}

/** 用户消息含 MODELFAIL：这一轮的模型请求一律 500（上游不重试，以 error 收尾）。续跑后标记取代它成为最后一条 user 消息，就恢复正常 */
export const MODEL_FAIL_MARKER = "MODELFAIL";

/** MULTITOOL 场景收尾时模型说的最后一句（验收按它等这一轮结束） */
export const MULTITOOL_DONE = "MULTITOOL-DONE all three tools ran.";
/** MANYTOOLS 场景：一轮里连着跑这么多条命令（给「过程分页」的截图和验收用：一次只展开 10 条） */
export const MANYTOOLS_COUNT = 13;
export const MANYTOOLS_DONE = "MANYTOOLS-DONE all commands ran.";

/** MANYTOOLS：最后一条用户消息之后的工具结果数 < MANYTOOLS_COUNT 就再发一条 bash，否则收尾 */
function decideManytools(messages: Message[]): Decision {
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const done = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
  if (done >= MANYTOOLS_COUNT) return { kind: "text", text: MANYTOOLS_DONE };
  const n = done + 1;
  return {
    kind: "tool",
    name: "bash",
    args: { command: `echo step-${n}`, description: `step ${n} of ${MANYTOOLS_COUNT}` },
  };
}
/** MULTITOOL 场景：README.md 被改成这样（edit 工具的 oldText → newText） */
export const MULTITOOL_EDIT = {
  path: "README.md",
  oldText: "改过一行。",
  newText: "改过一行。\n\n工具一行式验收加的一行。",
};

/**
 * MULTITOOL：一轮里连着调三种工具（read → bash → edit），给「过程」一行一行的截图和验收用。
 * 按最后一条用户消息之后已经有几个工具结果决定下一步：0 读文件、1 跑命令、2 改文件、3 收尾。
 */
function decideMultitool(messages: Message[]): Decision | null {
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const toolResults = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
  if (toolResults === 0) return { kind: "tool", name: "read", args: { path: "README.md" } };
  if (toolResults === 1) {
    return {
      kind: "tool",
      name: "bash",
      args: { command: "echo mock-tool-ran && wc -l README.md", description: "count lines in README" },
    };
  }
  if (toolResults === 2) return { kind: "tool", name: "edit", args: MULTITOOL_EDIT };
  return { kind: "text", text: MULTITOOL_DONE };
}

export function decide(messages: Message[], sleepCommands?: MockSleepCommands): Decision {
  const last = messages.at(-1);
  const text = lastUserText(messages);
  if (text.includes("MULTITOOL")) {
    const step = decideMultitool(messages);
    if (step) return step;
  }
  if (text.includes("MANYTOOLS")) return decideManytools(messages);
  if (last?.role === "tool") return { kind: "text", text: FINAL_TEXT };
  // 这个会话里模型已经要过这条命令（之后模型又看到同一句用户消息，比如续跑时）→ 直接收尾
  const alreadyRequested = (command: string | undefined) =>
    command !== undefined && JSON.stringify(messages).includes(command);
  if (sleepCommands && anyUserTextIncludes(messages, "LONGRUN")) {
    if (alreadyRequested(sleepCommands.foreground)) return { kind: "text", text: RESUMED_TEXT };
    return {
      kind: "tool",
      name: "bash",
      args: {
        command: sleepCommands.foreground,
        description: "sleep for five minutes in the foreground",
      },
    };
  }
  if (sleepCommands && anyUserTextIncludes(messages, "BACKGROUND")) {
    if (alreadyRequested(sleepCommands.background)) return { kind: "text", text: HELLO_TEXT };
    return {
      kind: "tool",
      name: "bash",
      args: {
        command: sleepCommands.background,
        description: "start a long sleep that moves to the background",
        backgroundAfter: 1,
      },
    };
  }
  if (text.includes("TOOLCALL")) {
    return {
      kind: "tool",
      name: "bash",
      args: { command: "echo mock-tool-ran", description: "print a marker string" },
    };
  }
  if (text.includes("DANGEROUS")) {
    return {
      kind: "tool",
      name: "bash",
      args: { command: DANGEROUS_COMMAND, description: "remove scratch directory" },
    };
  }
  if (text.includes("ASKUSER")) {
    return {
      kind: "tool",
      name: "ask-user-question",
      args: {
        title: "Pick one",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            options: [
              { label: "A", description: "option a" },
              { label: "B", description: "option b" },
            ],
          },
        ],
      },
    };
  }
  if (text.startsWith("SLOW:")) {
    const count = Number.parseInt(text.slice("SLOW:".length).trim(), 10);
    return { kind: "slow", chunks: Number.isFinite(count) && count > 0 ? count : 5 };
  }
  return { kind: "text", text: HELLO_TEXT };
}

// ── 脚本化场景（外部 Agent 经 MCP 调本 app）────────────────────────────────────

const ACCEPT_PREFIX = "ACCEPT:";
/** 上游 pi 把 MCP 工具命名为 mcp__<server>__<tool>，且 server 名里除字母 / 数字 / _ 以外的字符都换成 _ */
export const MCP_SERVER_NAME = "pi-agent-chat";
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME.replace(/[^a-zA-Z0-9_]/g, "_")}__`;
/** 轮询类步骤（status）最多调这么多次，超过就报失败收尾，避免死循环 */
const POLL_LIMIT = 200;
/** "Tool … not found"（MCP server 还没连上）最多重试这么多次，每次之间隔 NOT_FOUND_RETRY_DELAY_MS */
const NOT_FOUND_RETRY_LIMIT = 40;
const NOT_FOUND_RETRY_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ToolOutcome {
  name: string;
  text: string;
  /** 当时调用的参数（"Tool not found" 重试时原样再发） */
  args: Record<string, unknown>;
}

/** 对话里的工具结果（按 tool_call_id 回查工具名和参数） */
function toolOutcomes(messages: Message[]): ToolOutcome[] {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  for (const message of messages) {
    const toolCalls = (
      message as {
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      }
    ).tool_calls;
    for (const call of toolCalls ?? []) {
      if (!call.id || !call.function?.name) continue;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments ?? "{}") as Record<string, unknown>;
      } catch {
        /* 参数不是 JSON 就按空参数重试 */
      }
      calls.set(call.id, { name: call.function.name, args });
    }
  }
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => {
      const call = calls.get((m as { tool_call_id?: string }).tool_call_id ?? "");
      return {
        name: call?.name ?? "",
        text: textOf(m.content),
        args: call?.args ?? {},
      };
    });
}

/** 工具结果文本 → 对象；不是 JSON（isError 的报错文案等）时给 { __raw }，场景据此报失败 */
function parseToolJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value))
        return value as Record<string, unknown>;
    } catch {
      /* 落到下面按原文返回 */
    }
  }
  return { __raw: text.slice(0, 300) };
}

/**
 * 场景决策（无状态：只看对话里已有的工具结果）。
 *   M1：sessions_list → session_create → send(TOOLCALL) → 回报 "ACCEPT-M1-DONE …"
 *   M2：session_create → send(DANGEROUS, 不等待) → status（轮询到有未决请求）→ respond_ui（照 responseExample）
 *       → status（轮询到不在跑）→ messages → 回报 "ACCEPT-M2-DONE …"
 * 任一工具报错（结果不是 JSON）→ 以 "ACCEPT-<场景>-FAIL …" 收尾。
 */
export function scriptedDecide(
  messages: Message[],
  scenario: string,
  projectPath: string,
): Decision {
  const outcomes = toolOutcomes(messages);
  const mcp = (name: string) => MCP_TOOL_PREFIX + name;
  const latest = (name: string) => {
    const outcome = [...outcomes].reverse().find((o) => o.name === mcp(name));
    return outcome ? parseToolJson(outcome.text) : null;
  };
  const calls = (name: string) => outcomes.filter((o) => o.name === mcp(name)).length;
  const tool = (name: string, args: Record<string, unknown>): Decision => ({
    kind: "tool",
    name: mcp(name),
    args,
  });
  const fail = (name: string, result: Record<string, unknown>) => ({
    kind: "text" as const,
    text: `ACCEPT-${scenario}-FAIL ${name}: ${String(result.__raw)}`,
  });

  // 上游 pi 的 print 模式：首个 prompt 可能早于 MCP server 连上，工具报 "Tool … not found"
  // （交互模式里用户打字够慢，碰不到）。真的 Agent 会重试；这里原样再发同一个调用，有上限。
  const lastOutcome = outcomes.at(-1);
  if (lastOutcome && /^Tool .* not found/i.test(lastOutcome.text.trim())) {
    const notFoundSoFar = outcomes.filter((o) => /^Tool .* not found/i.test(o.text.trim())).length;
    if (notFoundSoFar < NOT_FOUND_RETRY_LIMIT) {
      return { kind: "tool", name: lastOutcome.name, args: lastOutcome.args };
    }
    return {
      kind: "text",
      text: `ACCEPT-${scenario}-FAIL tool ${lastOutcome.name} still not found after ${notFoundSoFar} tries`,
    };
  }

  if (scenario === "M1") {
    const sessions = latest("sessions_list");
    if (!sessions) return tool("sessions_list", {});
    if (sessions.__raw !== undefined) return fail("sessions_list", sessions);
    const created = latest("session_create");
    if (!created) return tool("session_create", { projectPath });
    if (created.__raw !== undefined) return fail("session_create", created);
    const sent = latest("send");
    if (!sent)
      return tool("send", {
        sessionId: created.sessionId,
        content: "TOOLCALL please run the echo",
      });
    if (sent.__raw !== undefined) return fail("send", sent);
    return {
      kind: "text",
      text: `ACCEPT-M1-DONE sessions=${String(sessions.total)} session=${String(created.sessionId)} outcome=${String(sent.outcome)} answer=${String(sent.answer)}`,
    };
  }

  if (scenario === "M2") {
    const created = latest("session_create");
    if (!created) return tool("session_create", { projectPath });
    if (created.__raw !== undefined) return fail("session_create", created);
    const sessionId = String(created.sessionId);
    const sent = latest("send");
    if (!sent) {
      return tool("send", {
        sessionId,
        content: "DANGEROUS please clean the scratch directory",
        waitForSettled: false,
      });
    }
    if (sent.__raw !== undefined) return fail("send", sent);
    if (!latest("respond_ui")) {
      const status = latest("status");
      if (!status) return tool("status", { sessionId });
      if (status.__raw !== undefined) return fail("status", status);
      const pending =
        (status.pendingUIRequests as Array<{ id: string; responseExample: unknown }>) ?? [];
      if (pending.length === 0) {
        if (calls("status") >= POLL_LIMIT)
          return { kind: "text", text: "ACCEPT-M2-FAIL never saw a pending request" };
        return tool("status", { sessionId });
      }
      return tool("respond_ui", {
        sessionId,
        requestId: pending[0].id,
        response: pending[0].responseExample,
      });
    }
    const responded = latest("respond_ui");
    if (responded.__raw !== undefined) return fail("respond_ui", responded);
    const history = latest("messages");
    if (!history) {
      const status = latest("status");
      if (status && status.__raw === undefined && status.isStreaming === false) {
        return tool("messages", { sessionId, limit: 50 });
      }
      if (calls("status") >= POLL_LIMIT)
        return { kind: "text", text: "ACCEPT-M2-FAIL never went idle" };
      return tool("status", { sessionId });
    }
    if (history.__raw !== undefined) return fail("messages", history);
    const lastAssistant = [...(history.messages as Array<{ role: string; text?: string }>)]
      .reverse()
      .find((m) => m.role === "assistant" && typeof m.text === "string");
    return {
      kind: "text",
      text: `ACCEPT-M2-DONE responded=${String(responded.ok)} queued=${String(sent.status)} answer=${lastAssistant?.text ?? ""}`,
    };
  }

  return { kind: "text", text: `ACCEPT-UNKNOWN scenario ${scenario}` };
}

export async function startMockModel(options: MockModelOptions = {}): Promise<MockModel> {
  const { slowChunkDelayMs = 100, projectPath = process.cwd(), listenHost = "127.0.0.1" } = options;
  const requests: string[][] = [];
  const sleepCommands = makeSleepCommands();
  const state = { failNextRequests: 0 };
  let counter = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages?: Message[]; model?: string };
    const messages = parsed.messages ?? [];
    requests.push(messages.map((m) => textOf(m.content)));
    const outage = () => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock model outage", type: "server_error" } }));
    };
    if (state.failNextRequests > 0) {
      state.failNextRequests -= 1;
      outage();
      return;
    }
    // 按对话内容失败（不被起标题 / 记忆预取这类旁路请求吃掉）
    if (lastUserText(messages).includes(MODEL_FAIL_MARKER)) {
      outage();
      return;
    }
    const userText = lastUserText(messages);
    // "Tool … not found" 重试之间留一点时间给 MCP server 连接（外部 pi 的 print 模式不等到它连上）
    const lastText = textOf(messages.at(-1)?.content);
    if (/^Tool .* not found/i.test(lastText.trim())) await sleep(NOT_FOUND_RETRY_DELAY_MS);
    // 场景名是 ACCEPT: 后面的第一个词（"ACCEPT:M1 list the sessions…" → M1）
    const decision = userText.startsWith(ACCEPT_PREFIX)
      ? scriptedDecide(
          messages,
          userText.slice(ACCEPT_PREFIX.length).trim().split(/\s+/)[0],
          projectPath,
        )
      : decide(messages, sleepCommands);

    const id = `chatcmpl-mock-${++counter}`;
    const created = Math.floor(Date.now() / 1000);
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1";
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
    const done = (promptTokens: number, completionTokens: number) => {
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    };

    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    if (decision.kind === "tool") {
      chunk({ role: "assistant", content: "" });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_mock_${counter}`,
            type: "function",
            function: { name: decision.name, arguments: JSON.stringify(decision.args) },
          },
        ],
      });
      chunk({}, "tool_calls");
      done(1, 3);
      return;
    }
    // 词间带空格、结尾不带：模型正文是什么样，调用方收到的就是什么样
    const pieces =
      decision.kind === "slow"
        ? Array.from({ length: decision.chunks }, (_, index) => `tok${index} `)
        : decision.text
            .split(" ")
            .map((word, index, all) => (index < all.length - 1 ? `${word} ` : word));
    chunk({ role: "assistant", content: "" });
    for (const piece of pieces) {
      if (res.destroyed) return;
      if (decision.kind === "slow") {
        await new Promise((resolve) => setTimeout(resolve, slowChunkDelayMs));
      }
      chunk({ content: piece });
    }
    chunk({}, "stop");
    done(4, pieces.length);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, listenHost, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    sleep: sleepCommands,
    get failNextRequests() {
      return state.failNextRequests;
    },
    set failNextRequests(value: number) {
      state.failNextRequests = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 把隔离 agent 目录指到假模型（见文件头）。 */
export function pointAgentDirAtMock(agentDir: string, baseUrl: string): void {
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `${baseUrl}/v1`,
          apiKey: "mock-key",
          api: "openai-completions",
          models: [
            {
              id: "mock-1",
              name: "Mock Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  for (const name of ["auth.json", "models-store.json"]) {
    rmSync(path.join(agentDir, name), { force: true });
  }
}
