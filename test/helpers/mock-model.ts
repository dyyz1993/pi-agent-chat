/**
 * 集成测试用的假模型（OpenAI 兼容 /v1/chat/completions，SSE 流式）+ 把隔离 agent 目录指到它。
 *
 * 目的：任何起真实 app server 并发消息的测试都**零 token、零外网**。隔离 agent 目录
 * （test/helpers/integration-server.ts 建的）里的 models.json 只留 mock 一个 provider，
 * 删掉从真实 agent 目录拷进来的凭据（auth.json / models-store.json），settings.json 清空。
 * 要在第一个 agent.start 之前调用（CLI 子进程启动时才读这些文件）。
 *
 * 路由按会话内容（不看请求顺序）：
 *   最后一条是 tool 结果 → 收尾文本；用户文本含 TOOLCALL → bash；含 ASKUSER → ask-user-question；
 *   SLOW:<n> → n 个慢 chunk（每个 100ms）；其它 → 短文本。
 * bash 的参数要带 description：这个 app 的 bash 工具是 bash-ext 扩展给的，description 必填。
 */
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export const MOCK_MODEL = "mock/mock-1";
export const HELLO_TEXT = "Hello from mock model.";
export const FINAL_TEXT = "The tool ran. Final answer from mock model.";

export interface MockModel {
  baseUrl: string;
  /** 每次模型请求的消息文本（按顺序；一条消息一项） */
  requests: string[][];
  close: () => Promise<void>;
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

export function decide(messages: Message[]): Decision {
  const last = messages.at(-1);
  if (last?.role === "tool") return { kind: "text", text: FINAL_TEXT };
  const text = lastUserText(messages);
  if (text.includes("TOOLCALL")) {
    return {
      kind: "tool",
      name: "bash",
      args: { command: "echo mock-tool-ran", description: "print a marker string" },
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

export async function startMockModel({ slowChunkDelayMs = 100 } = {}): Promise<MockModel> {
  const requests: string[][] = [];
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
    const decision = decide(messages);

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
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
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
