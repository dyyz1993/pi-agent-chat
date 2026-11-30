#!/usr/bin/env bun
/**
 * 代验收 C1~C3（施工图 docs/plans/2026-11-30-cli-mcp-headless-surface.md §4.1）：
 * 在真 pty 里驱动 `pi-chat` 的 REPL（expect 脚本 repl-pty-smoke.exp），对着隔离的真实 app server + 假模型。
 *
 *   bun scripts/acceptance/run-repl-pty-smoke.ts [--out <dir>]
 *
 * 断言（任何一条不满足都以非 0 退出）：
 *   - expect 的每一步都命中（C1 流式 / 工具单行；C2 运行中 Ctrl-C 停本轮不退出、空闲 Ctrl-C 退出、Ctrl-D 退出；
 *     C3 权限审批的呈现、n 被拦、y 放行，askUserQuestion 的 1a）
 *   - 放行的那条命令真的执行了：项目里的 scratch-dir/keep.txt 被删掉
 *   - token 不出现在终端记录里
 * 产物：<out>/transcript.txt（完整 pty 记录）、<out>/summary.json。
 *
 * 隔离：server 经 test/helpers/integration-server.ts 起（HOME / PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR / LOG_DIR
 * 全在一次性目录里），agent 目录指向假模型；不读写真实的 ~/.pi/agent。需要机器上有 expect（macOS 自带）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { startTestServer, stopTestServer } from "../../test/helpers/integration-server";
import {
  DANGEROUS_COMMAND,
  pointAgentDirAtMock,
  startMockModel,
} from "../../test/helpers/mock-model";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_ENTRY = path.join(repoRoot, "cli", "pi-chat.mjs");
const EXPECT_SCRIPT = path.join(repoRoot, "scripts", "acceptance", "repl-pty-smoke.exp");
const TOKEN = `repl-smoke-${Date.now()}`;
/** repl-pty-smoke.exp 里 ">>> OK" 的个数（少一个就是有步骤没命中） */
const EXPECTED_STEPS = 13;

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function runExpect(
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn("expect", ["-f", EXPECT_SCRIPT], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    // stdout 和 stderr 都进记录（权限 / 工具行走 stderr，正文走 stdout）；
    // 用 StringDecoder 拼接：pty 的块会把多字节的中文切开，逐块 toString 会出乱码
    const decoder = new StringDecoder("utf8");
    let output = "";
    const append = (chunk: Buffer) => {
      output += decoder.write(chunk);
    };
    proc.stdout!.on("data", append);
    proc.stderr!.on("data", append);
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("expect timed out after 5 minutes"));
    }, 5 * 60_000);
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output: output + decoder.end() });
    });
  });
}

let child: ChildProcess | null = null;

const outDir = argValue("--out") ?? path.join(tmpdir(), `pi-repl-pty-smoke-${Date.now()}`);
mkdirSync(outDir, { recursive: true });

const mock = await startMockModel();
const server = await startTestServer({ authToken: TOKEN });
pointAgentDirAtMock(server.agentDir, mock.baseUrl);
const projectDir = path.join(server.tmpDir, "project");
mkdirSync(path.join(projectDir, "scratch-dir"), { recursive: true });
// 待删的目录：权限审批选 y 之后，DANGEROUS_COMMAND 会把它删掉
writeFileSync(
  path.join(projectDir, "scratch-dir", "keep.txt"),
  "removed only if the permission is granted\n",
);
writeFileSync(path.join(projectDir, "README.md"), "# repl smoke\n");

const summary: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  outDir,
  steps: [] as string[],
};
let exitCode = 1;
try {
  const result = await runExpect(
    {
      PATH: process.env.PATH ?? "",
      HOME: path.join(server.tmpDir, "home"),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LANG: "en_US.UTF-8",
      PI_CHAT_URL: `ws://127.0.0.1:${server.port}`,
      PI_CHAT_TOKEN: TOKEN,
      PI_SMOKE_CLI: CLI_ENTRY,
      PI_SMOKE_PROJECT: projectDir,
    },
    projectDir,
  );
  writeFileSync(path.join(outDir, "transcript.txt"), result.output);
  const steps = [...result.output.matchAll(/^>>> OK (.+)$/gm)].map((m) => m[1]);
  const scratchRemoved = !existsSync(path.join(projectDir, "scratch-dir", "keep.txt"));
  const tokenLeaked = result.output.includes(TOKEN);
  summary.steps = steps;
  summary.expectExitCode = result.code;
  summary.approvedCommandRan = scratchRemoved;
  summary.tokenLeaked = tokenLeaked;
  const failures = [
    ...(result.code !== 0 ? [`expect exited ${result.code}`] : []),
    ...(steps.length < EXPECTED_STEPS
      ? [`only ${steps.length}/${EXPECTED_STEPS} steps passed`]
      : []),
    ...(!scratchRemoved ? [`approved command did not run (${DANGEROUS_COMMAND})`] : []),
    ...(tokenLeaked ? ["token appeared in the transcript"] : []),
  ];
  summary.failures = failures;
  exitCode = failures.length === 0 ? 0 : 1;
} catch (error) {
  summary.failures = [error instanceof Error ? error.message : String(error)];
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  summary.finishedAt = new Date().toISOString();
  writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  await stopTestServer(server);
  await mock.close();
}

const s = summary as { steps: string[]; failures: string[] };
console.log(
  `repl pty smoke: ${s.steps.length}/${EXPECTED_STEPS} steps, failures: ${s.failures.length}`,
);
for (const step of s.steps) console.log(`  ✓ ${step}`);
for (const failure of s.failures) console.log(`  ✗ ${failure}`);
console.log(`transcript: ${path.join(outDir, "transcript.txt")}`);
process.exit(exitCode);
