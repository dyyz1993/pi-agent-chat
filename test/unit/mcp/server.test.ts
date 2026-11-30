/**
 * @vitest-environment node
 *
 * MCP 服务端（cli/mcp-server.mjs）：经注入的 stdin / stdout 流走真实的 MCP JSON-RPC
 * （@modelcontextprotocol/sdk 的 StdioServerTransport + 低层 Server），连接是假的。
 * 验证：握手、tools/list 形状、tools/call 的结果 / 错误形状、连不上时 tools/list 仍可用而调用明确报错。
 */
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { createMcpServer, toMcpError, toMcpResult } from "../../../cli/mcp-server.mjs";
import { ConnectionError } from "../../../cli/lib/client.mjs";
import { ToolError } from "../../../cli/lib/mcp-tools.mjs";
import { FakeConnection, textRun } from "../cli/helpers/fake-connection";

const SESSION = "sess-mcp-server-1";

interface JsonRpcResponse {
  id?: string | number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** 起一个 MCP server，经 stdin / stdout 和它说 JSON-RPC */
async function startMcp(connection: FakeConnection) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let errText = "";
  stderr.on("data", (chunk: Buffer) => {
    errText += chunk.toString();
  });
  let buffer = "";
  const waiters = new Map<
    string,
    { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id !== undefined) waiters.get(String(msg.id))?.resolve(msg);
      }
      index = buffer.indexOf("\n");
    }
  });
  const handle = await createMcpServer({
    stdin,
    stdout,
    stderr,
    createConnection: () => connection,
  });
  let seq = 0;
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<JsonRpcResponse>((resolve, reject) => {
      const id = `req-${++seq}`;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`no response for ${method}`));
      }, 5_000);
      waiters.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject,
      });
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const notify = (method: string, params: Record<string, unknown> = {}) =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  return { handle, request, notify, errText: () => errText };
}

function liveConnection() {
  const connection = new FakeConnection().respond("agent.getState", () => ({
    isStreaming: false,
    model: { provider: "mock", id: "mock-1" },
  }));
  connection.respond("agent.send", (params) => {
    const id = String(params.sessionId);
    setTimeout(() => {
      for (const [, event] of textRun(id, "done!")) connection.emit(id, event);
    }, 1);
    return { ok: true };
  });
  return connection;
}

const handles: Array<{ close: () => void; server: { close: () => void } }> = [];
afterEach(async () => {
  for (const h of handles.splice(0)) {
    h.close();
    h.server.close();
  }
});

describe("result / error shaping", () => {
  it("toMcpResult gives text JSON plus the same structuredContent; toMcpError marks isError with a code", () => {
    const ok = toMcpResult({ a: 1 });
    expect(ok).toEqual({
      content: [{ type: "text", text: '{"a":1}' }],
      structuredContent: { a: 1 },
    });
    const err = toMcpError(new ToolError('缺少必填参数 "sessionId"', { code: "invalid_args" }));
    expect(err).toEqual({
      isError: true,
      content: [{ type: "text", text: '缺少必填参数 "sessionId"（code: invalid_args）' }],
      structuredContent: { ok: false, error: '缺少必填参数 "sessionId"', code: "invalid_args" },
    });
    // 非 ToolError：code 取 error.code（rpc-core 的错误码）或 "error"
    expect(
      toMcpError(new ConnectionError("连不上", { code: "unauthorized" })).structuredContent,
    ).toEqual({ ok: false, error: "连不上", code: "unauthorized" });
    expect(toMcpError(new Error("plain")).structuredContent).toEqual({
      ok: false,
      error: "plain",
      code: "error",
    });
    expect(toMcpError("not an error").structuredContent.code).toBe("error");
  });
});

describe("MCP server over stdio", () => {
  it("handshake, tools/list, a tool call and tool errors all speak MCP JSON-RPC", async () => {
    const mcp = await startMcp(liveConnection());
    handles.push(mcp.handle);

    const init = await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "unit-test", version: "0.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect(init.result?.serverInfo).toMatchObject({ name: "pi-agent-chat" });
    expect(typeof (init.result?.serverInfo as { version: string }).version).toBe("string");
    expect(init.result?.capabilities).toHaveProperty("tools");
    expect(typeof init.result?.instructions).toBe("string");
    mcp.notify("notifications/initialized");

    const list = await mcp.request("tools/list");
    const tools = list.result?.tools as Array<{
      name: string;
      description: string;
      inputSchema: { type: string };
    }>;
    expect(tools).toHaveLength(16);
    expect(tools.map((t) => t.name).slice(0, 3)).toEqual([
      "sessions_list",
      "session_create",
      "send",
    ]);
    expect(tools.every((t) => t.description && t.inputSchema.type === "object")).toBe(true);

    const sent = await mcp.request("tools/call", {
      name: "send",
      arguments: { sessionId: SESSION, content: "do it" },
    });
    expect(sent.error).toBeUndefined();
    const result = sent.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
    };
    expect(result.isError).toBeUndefined();
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({
      sessionId: SESSION,
      outcome: "done",
      answer: "done!",
    });

    const invalid = await mcp.request("tools/call", {
      name: "send",
      arguments: { sessionId: SESSION },
    });
    expect((invalid.result as { isError?: boolean }).isError).toBe(true);
    expect((invalid.result as { structuredContent: { code: string } }).structuredContent.code).toBe(
      "invalid_args",
    );

    const unknown = await mcp.request("tools/call", { name: "no_such_tool", arguments: {} });
    expect((unknown.result as { structuredContent: { code: string } }).structuredContent.code).toBe(
      "unknown_tool",
    );
    expect(mcp.errText()).toBe("");
  });

  it("when the app server is unreachable, tools/list still works and every call reports why", async () => {
    const connection = new FakeConnection();
    connection.status = "disconnected";
    connection.connectError = new ConnectionError(
      "app server 拒绝了连接：PI_CHAT_TOKEN 与 server 的 AUTH_TOKEN 不一致。",
      {
        code: "unauthorized",
      },
    );
    const mcp = await startMcp(connection);
    handles.push(mcp.handle);
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    });
    mcp.notify("notifications/initialized");

    expect(((await mcp.request("tools/list")).result?.tools as unknown[]).length).toBe(16);
    for (const [name, args] of [
      ["sessions_list", {}],
      ["status", { sessionId: SESSION }],
    ] as const) {
      const reply = await mcp.request("tools/call", { name, arguments: args });
      const result = reply.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: { code: string };
      };
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text).toContain("PI_CHAT_TOKEN");
      expect(result.structuredContent.code, name).toBe("unauthorized");
    }
    // 协议层不崩：之后还能继续请求
    expect(((await mcp.request("tools/list")).result?.tools as unknown[]).length).toBe(16);
  });

  it("server errors from the app (403 etc.) surface as isError with the server's message and code", async () => {
    // 归属闸门对任何带这个 sessionId 的请求都回 403；连接层（PiConnection.call）把 "Forbidden:" 文案映射回 code 403
    const connection = liveConnection().respond("agent.getStatus", () => {
      throw Object.assign(new Error("Forbidden: session belongs to another user"), { code: 403 });
    });
    const mcp = await startMcp(connection);
    handles.push(mcp.handle);
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    });
    mcp.notify("notifications/initialized");
    const reply = await mcp.request("tools/call", {
      name: "status",
      arguments: { sessionId: SESSION },
    });
    const result = reply.result as {
      isError?: boolean;
      structuredContent: { error: string; code: number };
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: "Forbidden: session belongs to another user",
      code: 403,
    });
  });
});
