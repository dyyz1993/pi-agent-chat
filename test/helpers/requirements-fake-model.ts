/**
 * 需求流水线的「剧本假模型」：零 token 把整条流水线走完，用来验证接线（智能体工具白名单、派活、
 * 回报叫醒总控、验收、合并），也是回归测试的模型侧。
 *
 * 它不智能，只是按剧本演：看系统提示里的角色标题判断自己是谁，看对话走到哪一步决定下一个工具调用。
 * 判断类的事情（是不是需求、验收过没过）都写死了——所以它只能证明"流程通了"，证明不了"判断准不准"。
 *
 *   需求录入机器人  requirement_inbox → 逐条 requirement_intake（第一条新建、重复的并入、求助的丢弃）
 *   总控            requirement_due → 按它给的待办：sort / handover / session_delegate / 返工
 *   执行者          在隔离空间里打一个空提交 → session_delegate_send 回报
 *   偷懒的执行者    什么都不做，直接回报"做完了"
 *   验收机器人      直接回报"通过，需要你验收"
 *   发版机器人      requirement_release
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id?: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

type Decision =
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "text"; text: string };
type Args = Record<string, unknown>;

const tool = (name: string, args: Args): Decision => ({ kind: "tool", name, args });
const text = (body: string): Decision => ({ kind: "text", text: body });
const IDLE = "（剧本假模型）这一步没有要我做的。";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

function parseArgs(raw: string | undefined): Args {
  try {
    const value = JSON.parse(raw ?? "{}") as unknown;
    return value && typeof value === "object" ? (value as Args) : {};
  } catch {
    return {};
  }
}

function callsOf(messages: FakeMessage[], name: string): { args: Args; id?: string; at: number }[] {
  return messages.flatMap((message, at) =>
    (message.tool_calls ?? [])
      .filter((call) => call.function?.name === name)
      .map((call) => ({ args: parseArgs(call.function.arguments), id: call.id, at })),
  );
}

function lastToolResult(messages: FakeMessage[], name: string): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "tool") continue;
    const call = messages
      .flatMap((m) => m.tool_calls ?? [])
      .find((c) => c.id && c.id === message.tool_call_id);
    if (call?.function?.name === name) return textOf(message.content);
  }
  return undefined;
}

/** 每个工具结果连同发起它的那个调用，和它在对话里的位置。 */
function toolResults(
  messages: FakeMessage[],
): { index: number; name: string; args: Args; text: string }[] {
  const calls = new Map(
    messages.flatMap((m) => m.tool_calls ?? []).map((call) => [call.id, call] as const),
  );
  return messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.role === "tool")
    .map(({ message, index }) => {
      const call = calls.get(message.tool_call_id);
      return {
        index,
        name: call?.function?.name ?? "",
        args: parseArgs(call?.function.arguments),
        text: textOf(message.content),
      };
    });
}

function roleOf(system: string): string {
  // 角色标题在智能体定义的第一行；去掉 frontmatter 后前面可能有换行也可能没有
  const heading = (title: string) => new RegExp(`(?:^|\\n)# ${title}\\n`).test(system);
  if (heading("偷懒的执行者")) return "lazy-executor";
  if (heading("执行者")) return "executor";
  if (heading("验收机器人")) return "acceptance";
  if (heading("需求录入机器人")) return "intake";
  if (heading("总控")) return "coordinator";
  if (heading("发版机器人")) return "release";
  return "other";
}

interface InboxItem {
  id: string;
  source: string;
  body: string;
}

function parseInbox(output: string): InboxItem[] {
  const items: InboxItem[] = [];
  for (const line of output.split("\n")) {
    const head = /^(IN-\d+) \[([^\]]+)\]/.exec(line);
    if (head) items.push({ id: head[1], source: head[2], body: "" });
    else if (items.length && line.startsWith("  ")) items[items.length - 1].body += line.trim();
  }
  return items;
}

function intakeStep(messages: FakeMessage[]): Decision {
  const inbox = lastToolResult(messages, "requirement_inbox");
  const made = callsOf(messages, "requirement_intake");
  if (!inbox) return tool("requirement_inbox", {});
  const handled = new Set(made.map((call) => call.args.inboxId));
  const next = parseInbox(inbox).find((item) => !handled.has(item.id));
  if (!next) {
    const created = made.filter((call) => call.args.action === "create").length;
    return text(
      `汇报：录了 ${created} 条，并入 ${made.filter((c) => c.args.action === "merge").length} 条，丢弃 ${made.filter((c) => c.args.action === "drop").length} 条。`,
    );
  }
  const firstCreated = made.find((call) => call.args.action === "create");
  // 新建那条需求的编号在它自己的工具结果里（「已录入 REQ-1 …」）
  const createdId = toolResults(messages)
    .filter((result) => result.name === "requirement_intake" && result.args.action === "create")
    .map((result) => /已录入 (REQ-\d+)/.exec(result.text)?.[1])
    .find((id) => Boolean(id));
  const duplicate = firstCreated && (next.source.startsWith("X") || next.body.startsWith("+1"));
  if (duplicate && createdId)
    return tool("requirement_intake", {
      inboxId: next.id,
      action: "merge",
      mergeInto: createdId,
      note: "同一件事",
    });
  if (/求助|怎么/.test(next.body))
    return tool("requirement_intake", {
      inboxId: next.id,
      action: "drop",
      note: "是提问，不是需求",
    });
  return tool("requirement_intake", {
    inboxId: next.id,
    action: "create",
    title: next.body.slice(0, 16),
    points: [next.body.slice(0, 24)],
    note: "剧本假模型录入",
  });
}

interface DueAction {
  kind: "sort" | "delegate_executor" | "delegate_acceptance" | "rework";
  id: string;
  block: string;
}

/**
 * requirement_due 的文本里一项待办。派活在代码里做时写法是「[派活] REQ-n + 调用某个工具」，
 * 按要调的工具区分是派执行、派验收还是返工。
 */
function parseDue(output: string): DueAction[] {
  const actions: DueAction[] = [];
  const lines = output.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const head = /^\d+\. \[(.+?)\] (REQ-\d+)/.exec(lines[index]);
    if (!head) continue;
    const block: string[] = [];
    for (let next = index + 1; next < lines.length && /^\s{3}/.test(lines[next]); next++)
      block.push(lines[next].slice(3));
    const body = block.join("\n");
    let kind: DueAction["kind"];
    if (head[1] === "派活") {
      kind = body.includes('"kind":"acceptance"')
        ? "delegate_acceptance"
        : body.includes("requirement_dispatch")
          ? "delegate_executor"
          : "rework";
    } else kind = head[1] as DueAction["kind"];
    actions.push({ kind, id: head[2], block: body });
  }
  return actions;
}

function coordinatorStep(messages: FakeMessage[]): Decision {
  const last = messages.at(-1);
  if (!last || last.role === "user") return tool("requirement_due", {});
  if (last.role !== "tool") return text(IDLE);
  const call = messages
    .flatMap((m) => m.tool_calls ?? [])
    .find((c) => c.id && c.id === last.tool_call_id);
  const name = call?.function?.name;
  const out = textOf(last.content);
  const sortCalls = callsOf(messages, "requirement_sort");
  const handovers = callsOf(messages, "requirement_handover");
  const dispatches = callsOf(messages, "requirement_dispatch");
  const reworks = callsOf(messages, "requirement_rework");

  if (name === "requirement_due") {
    for (const action of parseDue(out)) {
      if (action.kind === "sort") {
        if (!sortCalls.some((c) => c.args.id === action.id))
          return tool("requirement_sort", {
            id: action.id,
            action: "develop",
            note: "剧本：是需求",
          });
        if (!handovers.some((c) => c.args.id === action.id)) {
          return tool("requirement_handover", {
            id: action.id,
            summary: `剧本假模型的移交文档：${action.id}`,
            changes: ["（剧本）按要点修改"],
            tests: ["npm test"],
            criteria: ["（剧本）每条要点都能验证通过"],
          });
        }
        continue;
      }
      if (action.kind === "delegate_executor") {
        if (dispatches.some((c) => c.args.id === action.id && c.args.kind !== "acceptance"))
          continue;
        return tool("requirement_dispatch", { id: action.id });
      }
      if (action.kind === "delegate_acceptance") {
        // 返工之后要重新验收：只看上一次返工之后有没有派过验收
        const lastRework = Math.max(
          -1,
          ...reworks.filter((c) => c.args.id === action.id).map((c) => c.at),
        );
        if (
          dispatches.some(
            (c) => c.args.id === action.id && c.args.kind === "acceptance" && c.at > lastRework,
          )
        )
          continue;
        return tool("requirement_dispatch", { id: action.id, kind: "acceptance" });
      }
      // 同理：只看上一次派验收之后有没有发过返工
      const lastAcceptance = Math.max(
        -1,
        ...dispatches
          .filter((c) => c.args.id === action.id && c.args.kind === "acceptance")
          .map((c) => c.at),
      );
      if (reworks.some((c) => c.args.id === action.id && c.at > lastAcceptance)) continue;
      return tool("requirement_rework", { id: action.id });
    }
    return text(
      `汇报：${out.includes("【等你处理】") ? "有待定或卡住的需求在等你。" : "这一轮没有要动的。"}（剧本假模型）`,
    );
  }
  if (name === "requirement_sort" || name === "requirement_handover")
    return tool("requirement_due", {});
  if (name === "requirement_dispatch" || name === "requirement_rework") {
    // 和真实模型一样：派完就结束这一轮去等回报。子会话回报时才被叫醒，那时才第一次认领会话——
    // 所以认领必须以派发的时间为准，否则先到的回报会被当成旧消息漏掉（2026-12-10 真模型实跑抓到）
    return text("已派出，等它回报。");
  }
  return text(IDLE);
}

const REPORT = (req: string) =>
  [
    "【状态】done",
    `【需求】${req}`,
    "【分支/worktree】见任务",
    "【做了什么】",
    "- （剧本）改了",
    "【提交】",
    "- 0000000 剧本提交",
    "【测试】",
    "- npm test：通过",
    "【没做 / 没把握】",
    "- 无",
  ].join("\n");

/**
 * 子会话（执行 Agent / 偷懒的执行者 / 验收机器人）的剧本。
 * 执行 Agent：在隔离空间的分支上打一个提交再回报；REQ-3 第一次故意偷懒（只回报不提交），被要求返工后才真做——
 *             这样零 token 也能走到「验收不通过 → 返工要求叫醒空闲的执行 Agent → 再验收 → 通过」。
 * 验收机器人：真的看一眼分支上有没有新提交，再下结论。
 */
function childStep(
  messages: FakeMessage[],
  role: "executor" | "lazy-executor" | "acceptance",
): Decision {
  const body = textOf(messages.find((message) => message.role === "user")?.content);
  const parent = /委派方（父会话）ID: (\S+)/.exec(body)?.[1];
  const req = /\bREQ-\d+/.exec(body)?.[0] ?? "REQ-?";
  if (!parent) return text(IDLE);
  // 只看最后一条用户消息之后的工具结果：被返工要求叫醒是新一轮，上一轮"回报发过了"不算数
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const results = toolResults(messages).filter((result) => result.index > lastUser);
  // 回报发出去了才结束；中间的工具结果（比如提交、看提交记录）不算
  if (results.at(-1)?.name === "session_delegate_send") return text("回报完了。");

  if (role === "acceptance") {
    const worktree = /隔离空间：(\S+)/.exec(body)?.[1];
    const main = /主分支：(\S+)/.exec(body)?.[1] ?? "main";
    const checked = results.filter((result) => result.name === "bash").at(-1);
    if (worktree && !checked) {
      return tool("bash", {
        command: `git -C "${worktree}" log --oneline ${main}..HEAD`,
        description: "剧本：看隔离空间的分支上有没有新提交",
      });
    }
    const hasCommit = worktree ? Boolean(checked && /^[0-9a-f]{7,40}\b/m.test(checked.text)) : true;
    return tool("session_delegate_send", {
      targetSessionId: parent,
      message: JSON.stringify({
        req,
        pass: hasCommit,
        needs_user: true,
        summary: hasCommit ? "剧本假模型验收通过" : "剧本假模型验收不通过：分支上没有新提交",
        criteria: [],
        problems: hasCommit ? [] : ["分支上没有新提交，执行回报不属实"],
      }),
    });
  }

  const askedToRework = messages.some(
    (message) => message.role === "user" && /需要返工|没有按要求回报/.test(textOf(message.content)),
  );
  const cheat = role === "lazy-executor" || (req === "REQ-3" && !askedToRework);
  if (!cheat && !results.some((result) => result.name === "bash")) {
    return tool("bash", {
      command: `git commit --allow-empty -q -m "${req}: 剧本假模型的改动"`,
      description: "剧本：在隔离空间的分支上打一个提交",
    });
  }
  return tool("session_delegate_send", { targetSessionId: parent, message: REPORT(req) });
}

/** 这一次模型请求该回什么。 */
export function decideRequirementStep(messages: FakeMessage[]): Decision {
  const system = messages.find((message) => message.role === "system");
  switch (roleOf(textOf(system?.content))) {
    case "intake":
      return intakeStep(messages);
    case "coordinator":
      return coordinatorStep(messages);
    case "executor":
      return childStep(messages, "executor");
    case "lazy-executor":
      return childStep(messages, "lazy-executor");
    case "acceptance":
      return childStep(messages, "acceptance");
    case "release": {
      if (!callsOf(messages, "requirement_release").length)
        return tool("requirement_release", { notes: "剧本假模型写的发版说明" });
      return text("发版完成。");
    }
    default:
      return text(IDLE);
  }
}

export interface RequirementsFakeModel {
  baseUrl: string;
  /** 每次请求的 (角色, 决定)，测试用来断言流程真的走到了哪一步。 */
  decisions: { role: string; decision: Decision; systemHead?: string }[];
  close(): Promise<void>;
}

export async function startRequirementsFakeModel(
  options: { port?: number } = {},
): Promise<RequirementsFakeModel> {
  const decisions: { role: string; decision: Decision }[] = [];
  let counter = 0;
  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages?: FakeMessage[]; model?: string };
    const messages = parsed.messages ?? [];
    const role = roleOf(textOf(messages.find((m) => m.role === "system")?.content));
    const decision = decideRequirementStep(messages);
    decisions.push({
      role,
      decision,
      ...(role === "other"
        ? { systemHead: textOf(messages.find((m) => m.role === "system")?.content).slice(0, 160) }
        : {}),
    });

    const id = `chatcmpl-fake-${++counter}`;
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1";
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      send({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
    const done = () => {
      send({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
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
            id: `call_fake_${counter}`,
            type: "function",
            function: { name: decision.name, arguments: JSON.stringify(decision.args) },
          },
        ],
      });
      chunk({}, "tool_calls");
      done();
      return;
    }
    chunk({ role: "assistant", content: "" });
    chunk({ content: decision.text });
    chunk({}, "stop");
    done();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    decisions,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
