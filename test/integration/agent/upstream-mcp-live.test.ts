/**
 * @vitest-environment node
 *
 * 内置 MCP 扩展 live 回归：app 用 `-ne -e …` 拉起上游 CLI，而 `-ne` 连上游内置扩展
 * 一起关——MCP 连接器（dist/extensions/mcp）就是内置扩展。2026-11-29 实测：不带
 * `builtin:mcp` 时 mcp.json 里的 server 一个都不连（fork 时代有、重构后静默丢失的
 * 能力）。本测试用 app 真实的扩展参数（discoverUpstreamExtensionArgs）+ 一个最小的
 * stdio echo MCP server，断言：
 *  - `/mcp` 命令已注册（内置 MCP 扩展确实被加载）；
 *  - server 的工具以 `mcp__echo__echo` 出现在活跃工具里（真的连上了，不只是加载了）；
 *  - 结束按 PID 清理，SIGKILL 兜底，无残留子进程。
 *
 * 隔离 HOME / PI_CODING_AGENT_DIR，完全离线，不消耗 token。上游包不可达时整文件跳过。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { discoverUpstreamExtensionArgs } from "../../../src/shared/agent/agent-runtime-config";
import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";
import { waitForCondition } from "../../helpers/extensions/wait-for-condition";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

/** 最小 stdio MCP server：initialize + tools/list（一个 echo 工具）+ tools/call。stdin 关闭即退出。 */
const ECHO_MCP_SERVER = `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "0.0.1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: m.params?.arguments?.text ?? "" }] } });
  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
});
`;

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-mcp-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "upstream 内置 MCP 扩展 live（app 真实扩展参数 + echo server）",
  () => {
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let client: UpstreamRpcClient;

    beforeAll(async () => {
      root = makeWorkDir("main");
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      agentDir = path.join(root, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
      const serverScript = path.join(root, "echo-mcp.mjs");
      writeFileSync(serverScript, ECHO_MCP_SERVER);
      writeFileSync(
        path.join(agentDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            // exposure 直接曝光：工具进活跃工具表（默认 codemode 是经脚本间接调用，不在表里）
            echo: { command: process.execPath, args: [serverScript], exposure: "direct" },
          },
        }),
      );
      // 与 app 真实布局一致：session 落在 <agentDir>/sessions/<bucket>/ 下
      const sessionsDir = path.join(agentDir, "sessions", "--bucket--");
      mkdirSync(sessionsDir, { recursive: true });
      const sessionPath = path.join(sessionsDir, "session.jsonl");
      writeFileSync(
        sessionPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: `mcp-it-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd: projectPath,
        })}\n`,
      );
      // PATH：MCP server 的 command 要能被上游按 PATH 解析到（这里直接给 node 的绝对路径，
      // 仍然带上 PATH 以免上游 / 其它扩展起子进程时找不到基本命令）
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: isolatedCliEnv(root, agentDir, { PATH: process.env.PATH ?? "" }),
        extraArgs: discoverUpstreamExtensionArgs({ includeUser: false }),
        readyTimeoutMs: 90_000,
      });
      await client.start();
      const pid = client.getProcessSnapshot().pid;
      if (pid) spawnedPids.push(pid);
    }, 150_000);

    afterAll(async () => {
      await client?.stop().catch(() => {});
      for (const pid of spawnedPids) {
        try {
          process.kill(pid, 0);
          process.kill(pid, "SIGKILL");
        } catch {
          // 已退出
        }
      }
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it("app 的扩展参数里显式带着内置 MCP 三件套", () => {
      const args = discoverUpstreamExtensionArgs({ includeUser: false });
      expect(args[0]).toBe("-ne");
      expect(args).toContain("builtin:mcp");
      expect(args).toContain("builtin:codemode");
      expect(args).toContain("builtin:tool-search");
      expect(args).toContain(path.join(repoRoot, "extensions", "_host", "index.ts"));
    });

    it("内置 MCP 扩展已加载：/mcp 命令在斜杠命令表里", async () => {
      const commands = (await client.getCommands()) as Array<{ name: string }>;
      expect(commands.map((command) => command.name)).toContain("mcp");
    }, 30_000);

    it("mcp.json 里的 server 真的被连上：mcp__echo__echo 进活跃工具表", async () => {
      const toolNames = await waitForCondition(
        async () => {
          const names = (await client.getActiveTools()) as string[];
          return names.includes("mcp__echo__echo") ? names : undefined;
        },
        30_000,
        "mcp__echo__echo in active tools",
      );
      expect(toolNames).toContain("mcp__echo__echo");
    }, 60_000);
  },
);
