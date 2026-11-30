#!/usr/bin/env node
/**
 * pi-agent-chat 的 MCP 服务端（stdio）。
 *
 * 外部 Agent（Claude Code / Codex / Cursor…）在自己 的 MCP 配置里 spawn 本脚本，本脚本经
 * app server 的 WebSocket（和网页 / CLI 同一套 RPC）把"对话 + 观察 + 审批 + 回退"主干暴露成 16 个工具
 * （工具面在 ./lib/mcp-tools.mjs）。协议细节以 @modelcontextprotocol/sdk 的低层 Server 为准。
 *
 *   node cli/mcp-server.mjs          # stdin / stdout 走 MCP JSON-RPC（换行分隔）
 *
 * 环境变量：PI_CHAT_URL（默认 ws://127.0.0.1:3100）、PI_CHAT_TOKEN（只经 env，永不打印）。
 * stdout 是协议通道：任何日志都只写 stderr。
 * 连接是惰性的：第一个工具调用时才连 app server；连不上时每个调用都返回 isError 的明确原因，
 * tools/list 照常可用。
 */

import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { PiConnection, readAppVersion, resolveConfig } from "./lib/client.mjs";
import { createToolRuntime, publicToolList, ToolError } from "./lib/mcp-tools.mjs";

const SERVER_NAME = "pi-agent-chat";
const INSTRUCTIONS =
  "Tools for driving pi-agent-chat sessions: list/create sessions, send tasks (blocking by default), read messages, answer permission or question requests, review file changes, roll back snapshots. Start with sessions_list or session_create.";

/** 普通结果 → CallToolResult（text = JSON；structuredContent 同内容） */
export function toMcpResult(value) {
  const text = JSON.stringify(value);
  return { content: [{ type: "text", text }], structuredContent: value };
}

/** ToolError / 其它异常 → isError 的 CallToolResult；文案里带上怎么修 */
export function toMcpError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof ToolError ? error.code : (error?.code ?? "error");
  return {
    isError: true,
    content: [{ type: "text", text: `${message}（code: ${code}）` }],
    structuredContent: { ok: false, error: message, code },
  };
}

/**
 * 起一个 MCP server。io 可注入（stdin / stdout 流、连接工厂），返回 { server, connection }。
 */
export async function createMcpServer({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  createConnection,
  sendTimeoutMs,
} = {}) {
  const config = resolveConfig();
  const debug =
    process.env.PI_CHAT_DEBUG === "1"
      ? (message) => stderr.write(`[pi-chat-mcp] ${message}\n`)
      : () => {};
  const connection = createConnection
    ? createConnection(config)
    : new PiConnection({ ...config, log: debug });
  const runtime = createToolRuntime(connection, {
    defaultSendTimeoutMs: sendTimeoutMs,
    log: debug,
  });

  let connecting = null;
  /** 惰性连接（并发首调共用同一次连接） */
  async function ensureConnected() {
    if (connection.status === "connected" || connection.status === "reconnecting") return;
    if (!connecting) {
      connecting = connection.connect().finally(() => {
        connecting = null;
      });
    }
    return connecting;
  }

  const server = new Server(
    { name: SERVER_NAME, version: readAppVersion() },
    { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: publicToolList() }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      await ensureConnected();
      return toMcpResult(await runtime.call(name, args));
    } catch (error) {
      return toMcpError(error);
    }
  });

  await server.connect(new StdioServerTransport(stdin, stdout));
  return { server, connection, close: () => connection.close() };
}

async function run() {
  const { server, close } = await createMcpServer();
  const shutdown = () => {
    close();
    server.close();
    process.exitCode = 0;
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // 外部 Agent 关掉 stdin → transport 关闭 → 这里把 WS 也关掉，进程自然退出
  server.onclose = () => close();
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    // stdout 是协议通道，起不来只能写 stderr
    process.stderr.write(
      `pi-agent-chat MCP server 启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
