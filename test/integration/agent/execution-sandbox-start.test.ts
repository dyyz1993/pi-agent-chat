/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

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
import { getProjectTrustStorePath } from "../../../src/shared/lib/pi-agent-paths";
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

  it("never passes -ne; subagents get --no-mcp and no lsp; project trust reaches the CLI as a flag", async () => {
    const projectPath = join(tempRoot, "project");
    await mkdir(projectPath, { recursive: true });
    // app 侧的信任记录（project-scoped 的 trust.json）：上游读不到这个文件，只能靠 flag
    const trustStorePath = getProjectTrustStorePath(projectPath);
    mkdirSync(dirname(trustStorePath), { recursive: true });
    writeFileSync(trustStorePath, JSON.stringify({ decision: true }));
    const manager = new AgentProcessManager(makeServer() as never);

    await manager.start("session-main", projectPath, join(tempRoot, "session-main.jsonl"));
    await manager.start("session-sub", projectPath, join(tempRoot, "session-sub.jsonl"), {
      forceNewProcess: true,
    });

    const argsOf = (index: number) => rpcClientConstructors[index]?.extraArgs as string[];
    // 不传 -ne：上游的扩展发现（用户扩展 / pi install 的包 / 项目级扩展 / 内置 MCP）保持打开
    expect(argsOf(0)).not.toContain("-ne");
    expect(argsOf(0)).not.toContain("--no-mcp");
    expect(argsOf(0).some((arg) => arg.endsWith(join("extensions", "_host", "index.ts")))).toBe(
      true,
    );
    // 用户在 app 里信任过这个项目 → --approve，项目级 .pi/ 才会加载
    expect(argsOf(0)).toContain("--approve");
    expect(argsOf(0)).not.toContain("--no-approve");
    // 子代理：--no-mcp（多个进程不抢同一个 stdio server）、不带 lsp
    expect(argsOf(1)[0]).toBe("--no-mcp");
    expect(argsOf(1)).not.toContain("-ne");
    expect(argsOf(1).some((arg) => arg.includes(`${sep}lsp${sep}index.ts`))).toBe(false);
    expect(argsOf(1)).toContain("--approve");
  });

  it("passes --no-approve for projects the user distrusted, and nothing when there is no decision", async () => {
    const distrusted = join(tempRoot, "distrusted");
    const undecided = join(tempRoot, "undecided");
    await mkdir(distrusted, { recursive: true });
    await mkdir(undecided, { recursive: true });
    const trustStorePath = getProjectTrustStorePath(distrusted);
    mkdirSync(dirname(trustStorePath), { recursive: true });
    writeFileSync(trustStorePath, JSON.stringify({ decision: false }));
    const manager = new AgentProcessManager(makeServer() as never);

    await manager.start("session-a", distrusted, join(tempRoot, "session-a.jsonl"));
    await manager.start("session-b", undecided, join(tempRoot, "session-b.jsonl"));

    const argsOf = (index: number) => rpcClientConstructors[index]?.extraArgs as string[];
    expect(argsOf(0)).toContain("--no-approve");
    expect(argsOf(0)).not.toContain("--approve");
    expect(argsOf(1)).not.toContain("--approve");
    expect(argsOf(1)).not.toContain("--no-approve");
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
