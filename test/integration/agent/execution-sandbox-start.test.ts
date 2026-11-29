/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rpcClientConstructors = vi.hoisted(() => [] as Array<Record<string, unknown> | undefined>);

// 在 upstream-backend 接缝上替身：记录 UpstreamRpcClient 构造参数（extraArgs/env）。
vi.mock("../../../src/shared/agent/upstream-backend", () => ({
  UpstreamRpcClient: class {
    options: Record<string, unknown> | undefined;

    constructor(options?: Record<string, unknown>) {
      this.options = options;
      rpcClientConstructors.push(options);
    }

    async start() {}
    async stop() {}
    onEvent() {
      return () => {};
    }
    channel() {
      return { onReceive: () => () => {} };
    }
    getProcessSnapshot() {
      return { pid: 4242, exitCode: null, signalCode: null };
    }
  },
  asRpcClientAPI: (client: unknown) => client,
}));

vi.mock("../../../src/server-config", () => ({
  config: {
    piCliPath: "/bin/echo",
    piExtensionsDir: "/tmp/pi-agent-chat-test-missing-extensions",
  },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { AgentProcessManager } from "../../../src/shared/agent/process-manager";
import { writeProjectExecutionSandbox } from "../../../src/shared/lib/execution-sandbox-config";

let oldAgentDir: string | undefined;
let tempRoot: string;

beforeEach(async () => {
  oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  tempRoot = await mkdtemp(join(tmpdir(), "pi-agent-start-sandbox-test-"));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
  rpcClientConstructors.length = 0;
});

afterEach(async () => {
  if (oldAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  }
  await rm(tempRoot, { recursive: true, force: true });
});

function makeServer() {
  return {
    emitEvent: vi.fn().mockResolvedValue(undefined),
  };
}

describe("AgentProcessManager execution sandbox start env", () => {
  it("passes PI_SANDBOX_RUNTIME to new agent processes for filesystem mode", async () => {
    const projectPath = join(tempRoot, "project");
    await mkdir(projectPath, { recursive: true });
    writeProjectExecutionSandbox(projectPath, "filesystem");

    const manager = new AgentProcessManager(makeServer() as never);
    await manager.start("session-1", projectPath, join(tempRoot, "session-1.jsonl"), {
      forceNewProcess: true,
    });

    expect(rpcClientConstructors).toHaveLength(1);
    expect(rpcClientConstructors[0]?.env).toMatchObject({
      PI_SANDBOX_RUNTIME: "1",
      NODE_OPTIONS: "--max-old-space-size=8192",
    });
  });

  it("names the built-in MCP extensions for the main process and leaves them out for subagents", async () => {
    const projectPath = join(tempRoot, "project");
    await mkdir(projectPath, { recursive: true });
    const manager = new AgentProcessManager(makeServer() as never);

    await manager.start("session-main", projectPath, join(tempRoot, "session-main.jsonl"));
    await manager.start("session-sub", projectPath, join(tempRoot, "session-sub.jsonl"), {
      forceNewProcess: true,
    });

    const argsOf = (index: number) => rpcClientConstructors[index]?.extraArgs as string[];
    // -ne 关掉了上游内置扩展，MCP 连接器是其中之一：主进程必须显式点名加回来
    expect(argsOf(0)[0]).toBe("-ne");
    expect(argsOf(0)).toContain("builtin:mcp");
    expect(argsOf(0)).toContain("builtin:codemode");
    expect(argsOf(0)).toContain("builtin:tool-search");
    // 子代理不连 MCP（多个进程抢同一个 stdio server）
    expect(argsOf(1)[0]).toBe("-ne");
    expect(argsOf(1)).not.toContain("builtin:mcp");
    expect(argsOf(1).some((arg) => arg.startsWith("builtin:"))).toBe(false);
  });

  it("removes PI_SANDBOX_RUNTIME for off mode", async () => {
    process.env.PI_SANDBOX_RUNTIME = "1";
    const projectPath = join(tempRoot, "project");
    await mkdir(projectPath, { recursive: true });
    writeProjectExecutionSandbox(projectPath, "off");

    const manager = new AgentProcessManager(makeServer() as never);
    await manager.start("session-1", projectPath, join(tempRoot, "session-1.jsonl"), {
      forceNewProcess: true,
    });

    expect(rpcClientConstructors).toHaveLength(1);
    expect(
      (rpcClientConstructors[0]?.env as Record<string, string>).PI_SANDBOX_RUNTIME,
    ).toBeUndefined();
  });
});
