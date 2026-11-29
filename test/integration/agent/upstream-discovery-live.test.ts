/**
 * @vitest-environment node
 *
 * 上游扩展发现 live 回归。app 现在只显式挂载自带的 extensions/，不传 `-ne`；用户装插件的
 * 四条路都交给上游 CLI 自己发现。2026-11-29 之前 app 一直 `-ne`，这四条全是静默缺口：
 *  - 用户目录 `<agentDir>/extensions/`（用户新丢的扩展文件不用重启 app）；
 *  - `pi install` 的包（settings 的 `packages`，这里用一个本地目录包代替）；
 *  - 项目级 `<cwd>/.pi/extensions/`——只在项目受信任时加载（app 的信任记录靠 `--approve` /
 *    `--no-approve` 传给上游，上游读不到 app 的 trust 文件）；
 *  - 内置扩展（`/mcp`），子代理用 `--no-mcp` 关掉。
 * 最后一条用例用 app 的真实参数 + 一个用户扩展，断言两者合在一起、各出现一次。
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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

/** 只注册一条斜杠命令的最小扩展（命令名 = 用来断言"这个扩展被加载了"的探针）。 */
const commandExtension = (commandName: string): string =>
  [
    `export default function ext(pi) {`,
    `  pi.registerCommand(${JSON.stringify(commandName)}, {`,
    `    description: "discovery live test",`,
    `    async handler() {},`,
    `  });`,
    `}`,
    ``,
  ].join("\n");

interface Started {
  client: UpstreamRpcClient;
  pid: number;
}

const workDirs: string[] = [];
const started: Started[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-discovery-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

async function startCli(options: {
  root: string;
  agentDir: string;
  cwd: string;
  extraArgs: string[];
}) {
  const client = new UpstreamRpcClient({
    cliPath: UPSTREAM_CLI,
    cwd: options.cwd,
    env: isolatedCliEnv(options.root, options.agentDir, { PATH: process.env.PATH ?? "" }),
    extraArgs: options.extraArgs,
    readyTimeoutMs: 90_000,
  });
  await client.start();
  const pid = client.getProcessSnapshot().pid ?? 0;
  started.push({ client, pid });
  return client;
}

const commandNames = async (client: UpstreamRpcClient): Promise<string[]> =>
  ((await client.getCommands()) as Array<{ name: string }>).map((command) => command.name);

describe.skipIf(!UPSTREAM_AVAILABLE)("upstream 扩展发现 live（不传 -ne）", () => {
  let root: string;
  let agentDir: string;
  let projectPath: string;

  beforeAll(() => {
    root = makeWorkDir("main");
    agentDir = path.join(root, "agent");
    projectPath = path.join(root, "project");
    for (const dir of [agentDir, projectPath]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
    // ① 用户目录里的扩展（子目录 + index.ts）
    mkdirSync(path.join(agentDir, "extensions", "user-ext"), { recursive: true });
    writeFileSync(
      path.join(agentDir, "extensions", "user-ext", "index.ts"),
      commandExtension("user-hello"),
    );
    // ② `pi install <本地目录>` 的结果：settings.packages 里一条本地目录包，包内有 extensions/
    const packageDir = path.join(root, "pkg-ext");
    mkdirSync(path.join(packageDir, "extensions"), { recursive: true });
    writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "pkg-ext" }));
    writeFileSync(path.join(packageDir, "extensions", "index.ts"), commandExtension("pkg-hello"));
    writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));
    // ③ 项目级扩展
    mkdirSync(path.join(projectPath, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      path.join(projectPath, ".pi", "extensions", "proj-ext.ts"),
      commandExtension("proj-hello"),
    );
  }, 30_000);

  afterAll(async () => {
    for (const { client, pid } of started) {
      await client.stop().catch(() => {});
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

  it("用户目录的扩展和 pi install 的本地包都被加载；项目级扩展在未信任时不加载", async () => {
    const client = await startCli({ root, agentDir, cwd: projectPath, extraArgs: [] });
    const names = await commandNames(client);
    expect(names).toEqual(expect.arrayContaining(["user-hello", "pkg-hello", "mcp"]));
    expect(names).not.toContain("proj-hello");
  }, 90_000);

  it("项目受信任（--approve）时项目级扩展才加载", async () => {
    const client = await startCli({
      root,
      agentDir,
      cwd: projectPath,
      extraArgs: ["--approve"],
    });
    const names = await commandNames(client);
    expect(names).toEqual(expect.arrayContaining(["user-hello", "pkg-hello", "proj-hello"]));
  }, 90_000);

  it("显式 --no-approve 压过上游自己的判断：项目级扩展不加载", async () => {
    const client = await startCli({
      root,
      agentDir,
      cwd: projectPath,
      extraArgs: ["--no-approve"],
    });
    const names = await commandNames(client);
    expect(names).toContain("user-hello");
    expect(names).not.toContain("proj-hello");
  }, 90_000);

  it("子代理的 --no-mcp：内置 MCP 关掉，其余发现照常", async () => {
    const client = await startCli({
      root,
      agentDir,
      cwd: projectPath,
      extraArgs: ["--no-mcp"],
    });
    const names = await commandNames(client);
    expect(names).not.toContain("mcp");
    expect(names).toContain("user-hello");
    expect(names).toContain("pkg-hello");
  }, 90_000);

  it("app 的真实参数 + 用户扩展合在一起：扩展列表两边都有、各一次", async () => {
    const client = await startCli({
      root,
      agentDir,
      cwd: projectPath,
      extraArgs: discoverUpstreamExtensionArgs(),
    });
    const names = await commandNames(client);
    expect(names).toContain("user-hello");
    const extensions = await client.getExtensions();
    const paths = extensions.map((extension) => extension.path);
    expect(paths).toContain(path.join(repoRoot, "extensions", "_host", "index.ts"));
    const userExtPaths = paths.filter((p) => p.includes(`${path.sep}user-ext${path.sep}`));
    expect(userExtPaths).toHaveLength(1);
    // 内置扩展不是插件：不进 agent.getExtensions
    expect(paths.some((p) => p.startsWith("builtin:"))).toBe(false);
  }, 150_000);
});
