#!/usr/bin/env node
// OpenAI-compatible mock model server for pi RPC contract captures.
//
// The same scenario has to run unchanged against the fork CLI and upstream pi,
// so responses are routed from the conversation the runtime sends us instead of
// being queued in a fixed order (the two runtimes do not make the same number
// of model calls):
//
//   - last message is a tool result  -> final text answer
//   - last user text contains TOOLCALL -> one bash tool call
//   - last user text starts with SLOW:<n> -> n throttled text chunks
//   - anything else                  -> short text answer

import { createServer } from "node:http";

export const TOOLCALL_MARKER = "TOOLCALL";
export const SLOW_PREFIX = "SLOW:";

const DEFAULT_TEXT = "Hello from mock model.";
const TOOL_RESULT_TEXT = "The tool ran. Final answer from mock model.";

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && block.type === "text" ? block.text : "",
      )
      .join("");
  }
  return "";
}

/** Decide what to answer from the request body. Exposed for unit tests. */
export function routeRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.at(-1);
  if (last && last.role === "tool") {
    return { route: "tool-result", kind: "text", text: TOOL_RESULT_TEXT };
  }
  let lastUser;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "user") {
      lastUser = messages[index];
      break;
    }
  }
  const text = lastUser ? textOf(lastUser.content) : "";
  if (text.includes(TOOLCALL_MARKER)) {
    return {
      route: "toolcall",
      kind: "toolcall",
      toolCall: { name: "bash", arguments: { command: "echo mock-tool-ran" } },
    };
  }
  if (text.startsWith(SLOW_PREFIX)) {
    const count = Number.parseInt(text.slice(SLOW_PREFIX.length).trim(), 10);
    return {
      route: "slow",
      kind: "slow",
      chunks: Number.isFinite(count) && count > 0 ? count : 60,
    };
  }
  return { route: "text", kind: "text", text: DEFAULT_TEXT };
}

function splitText(text) {
  const words = text.split(" ");
  const chunks = [];
  for (const word of words) chunks.push(`${word} `);
  return chunks;
}

function chunk(id, created, model, delta, finishReason = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function writeSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleStreaming(res, body, decision, options) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const id = `chatcmpl-mock-${options.nextId()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = typeof body.model === "string" ? body.model : "mock-1";

  if (decision.kind === "toolcall") {
    writeSse(res, chunk(id, created, model, { role: "assistant", content: "" }));
    writeSse(
      res,
      chunk(id, created, model, {
        tool_calls: [
          {
            index: 0,
            id: `call_mock_${options.nextId()}`,
            type: "function",
            function: {
              name: decision.toolCall.name,
              arguments: JSON.stringify(decision.toolCall.arguments),
            },
          },
        ],
      }),
    );
    writeSse(res, chunk(id, created, model, {}, "tool_calls"));
    writeSse(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: usageOf(1, 3),
    });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const pieces =
    decision.kind === "slow"
      ? Array.from({ length: decision.chunks }, (_, index) => `tok${index} `)
      : splitText(decision.text);
  const delayMs = decision.kind === "slow" ? options.slowChunkDelayMs : options.textChunkDelayMs;

  writeSse(res, chunk(id, created, model, { role: "assistant", content: "" }));
  for (const piece of pieces) {
    if (res.destroyed) return;
    if (delayMs > 0) await sleep(delayMs);
    writeSse(res, chunk(id, created, model, { content: piece }));
  }
  writeSse(res, chunk(id, created, model, {}, "stop"));
  writeSse(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [],
    usage: usageOf(4, pieces.length),
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function handleJson(res, body, decision, options) {
  const id = `chatcmpl-mock-${options.nextId()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = typeof body.model === "string" ? body.model : "mock-1";
  let message;
  let finishReason;
  if (decision.kind === "toolcall") {
    message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_mock_${options.nextId()}`,
          type: "function",
          function: {
            name: decision.toolCall.name,
            arguments: JSON.stringify(decision.toolCall.arguments),
          },
        },
      ],
    };
    finishReason = "tool_calls";
  } else {
    const text =
      decision.kind === "slow"
        ? Array.from({ length: decision.chunks }, (_, index) => `tok${index} `).join("")
        : decision.text;
    message = { role: "assistant", content: text };
    finishReason = "stop";
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: usageOf(4, 4),
    }),
  );
}

function usageOf(promptTokens, completionTokens) {
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

const MAX_RECORDED_TURNS = 64;
const MAX_RECORDED_TURN_CHARS = 2000;

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function userTextsOf(body) {
  if (!Array.isArray(body.messages)) return [];
  return body.messages
    .filter((message) => message && message.role === "user")
    .slice(-MAX_RECORDED_TURNS)
    .map((message) => textOfContent(message.content).slice(0, MAX_RECORDED_TURN_CHARS));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    req.on("data", (part) => parts.push(part));
    req.on("end", () => {
      const raw = Buffer.concat(parts).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`mock model server: request body is not JSON: ${error.message}`));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Start the mock on 127.0.0.1 with an ephemeral port.
 * Returns { port, baseUrl, calls, close }.
 */
export async function startMockModelServer(options = {}) {
  const settings = {
    slowChunkDelayMs: options.slowChunkDelayMs ?? 40,
    textChunkDelayMs: options.textChunkDelayMs ?? 0,
  };
  let counter = 0;
  const nextId = () => ++counter;
  const calls = [];

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
        return;
      }
      if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `mock model server: no route for ${req.method} ${req.url}` },
          }),
        );
        return;
      }
      const body = await readBody(req);
      const decision = routeRequest(body);
      calls.push({
        index: calls.length,
        path: req.url,
        stream: body.stream === true,
        messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
        toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
        // What the model was actually shown as user turns (system turns are not
        // part of this wire format): lets a test prove an extension's context
        // injection reached the provider. Bounded: last 64 turns, 2000 chars each.
        userTexts: userTextsOf(body),
        route: decision.route,
      });
      if (body.stream === true) {
        await handleStreaming(res, body, decision, { ...settings, nextId });
      } else {
        handleJson(res, body, decision, { ...settings, nextId });
      }
    } catch (error) {
      calls.push({
        index: calls.length,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: String(error instanceof Error ? error.message : error) },
        }),
      );
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
