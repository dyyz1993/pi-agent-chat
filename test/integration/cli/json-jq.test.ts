/**
 * @vitest-environment node
 *
 * 代验收 C4（施工图 §4.1）：`pi-chat --json` 的输出能被**真的 jq** 消费。
 * 不是在测试里 JSON.parse 一下就完事——跑一段 bash，用 jq 过滤 / 取值 / 做断言，
 * 外部脚本以后就是这么接的。机器上没有 jq 时整文件跳过。
 *
 * 隔离真 app server × 假模型，零 token。
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import {
  FINAL_TEXT,
  MOCK_MODEL,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../helpers/mock-model";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI_ENTRY = path.join(repoRoot, "cli", "pi-chat.mjs");
const AUTH_TOKEN = "jq-acceptance-token-93ab";
const hasJq = spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;

let server: TestServerResult;
let mock: MockModel;
let projectDir: string;
let workDir: string;

/**
 * 在 bash 里跑一段用 jq 处理 CLI 输出的脚本；返回 { code, stdout, stderr }。
 * 必须是异步的：假模型就跑在本测试进程里，用 spawnSync 会把事件循环堵住，
 * 内部 Agent 的模型请求永远得不到响应（CLI 表现为等到超时、退出码 4）。
 */
function bash(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn("bash", ["-c", script], {
      cwd: projectDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: workDir,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        LANG: "en_US.UTF-8",
        PI_CHAT_URL: `ws://127.0.0.1:${server.port}`,
        PI_CHAT_TOKEN: AUTH_TOKEN,
        PI_CHAT_RUN_TIMEOUT: "60000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`bash script timed out\n${stderr.slice(-800)}`));
    }, 120_000);
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(!hasJq)("pi-chat --json is consumable by jq (C4)", () => {
  beforeAll(async () => {
    server = await startTestServer({ authToken: AUTH_TOKEN });
    mock = await startMockModel();
    pointAgentDirAtMock(server.agentDir, mock.baseUrl);
    projectDir = path.join(server.tmpDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path.join(projectDir, "README.md"), "# jq acceptance\n");
    workDir = mkdtempSync(path.join(tmpdir(), "pi-jq-acceptance-"));
  }, 60_000);

  afterAll(async () => {
    await stopTestServer(server);
    await mock.close();
    rmSync(workDir, { recursive: true, force: true });
  }, 60_000);

  it("every stdout line is valid JSON and the answer / tools / session id are one jq filter away", async () => {
    const run = await bash(`
      set -euo pipefail
      out=$(node ${JSON.stringify(CLI_ENTRY)} -p "TOOLCALL please run the echo" --json --model ${MOCK_MODEL})
      echo "lines=$(printf '%s\\n' "$out" | wc -l | tr -d ' ')"
      echo "all_valid=$(printf '%s\\n' "$out" | jq -c . >/dev/null && echo yes || echo no)"
      echo "types=$(printf '%s\\n' "$out" | jq -r .type | uniq | tr '\\n' ',')"
      echo "deltas=$(printf '%s\\n' "$out" | jq -r 'select(.type=="text_delta") | .delta' | wc -l | tr -d ' ')"
      echo "answer=$(printf '%s\\n' "$out" | jq -r 'select(.type=="result") | .answer')"
      echo "outcome=$(printf '%s\\n' "$out" | jq -r 'select(.type=="result") | .outcome')"
      echo "tool=$(printf '%s\\n' "$out" | jq -r 'select(.type=="tool_end") | .name + ":" + .output')"
      echo "session_ok=$(printf '%s\\n' "$out" | jq -r 'select(.type=="result") | .sessionId' | jq -R 'test("^[0-9a-f-]{36}$")')"
    `);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("all_valid=yes");
    // 事件类型按出现顺序（流式正文是逐词的 text_delta，所以用 uniq）
    expect(run.stdout).toContain(
      "types=start,toolcall,tool_start,tool_end,text_delta,settled,result,",
    );
    // 回答是逐词流出来的：把 delta 拼起来正好等于最终回答
    expect(run.stdout).toMatch(/deltas=[2-9]/);
    expect(run.stdout).toContain(`answer=${FINAL_TEXT}`);
    expect(run.stdout).toContain("outcome=done");
    expect(run.stdout).toContain("tool=bash:mock-tool-ran");
    expect(run.stdout).toContain("session_ok=true");
    expect(run.stderr).not.toContain(AUTH_TOKEN);
  }, 120_000);

  it("--quiet --json is a single result line; stderr stays empty", async () => {
    const run = await bash(`
      set -euo pipefail
      out=$(node ${JSON.stringify(CLI_ENTRY)} -p "just say hello" --json --quiet --model ${MOCK_MODEL})
      echo "lines=$(printf '%s\\n' "$out" | wc -l | tr -d ' ')"
      echo "type=$(printf '%s\\n' "$out" | jq -r .type)"
      echo "keys=$(printf '%s\\n' "$out" | jq -c 'keys')"
    `);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("lines=1");
    expect(run.stdout).toContain("type=result");
    expect(run.stdout).toMatch(/keys=\["answer"|"outcome"/);
    expect(run.stderr).toBe("");
  }, 120_000);

  it("a driver can spot the ui_request line and read its id with jq (then answer on stdin)", async () => {
    // stdin 已经关上：问题按取消处理。这里只验证 JSON 契约——ui_request 行带 id / method，能用 jq 取出来
    const run = await bash(`
      set -euo pipefail
      node ${JSON.stringify(CLI_ENTRY)} -p "ASKUSER which scope?" --json --model ${MOCK_MODEL} </dev/null > "$TMPDIR/jq-ui.jsonl"
      echo "ui=$(jq -c 'select(.type=="ui_request") | {id, method, permission}' "$TMPDIR/jq-ui.jsonl")"
      echo "id_type=$(jq -r 'select(.type=="ui_request") | .id | type' "$TMPDIR/jq-ui.jsonl")"
      echo "outcome=$(jq -r 'select(.type=="result") | .outcome' "$TMPDIR/jq-ui.jsonl")"
      rm -f "$TMPDIR/jq-ui.jsonl"
    `);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("id_type=string");
    expect(run.stdout).toMatch(/ui=\{"id":"[^"]+","method":"askUserQuestion","permission":null\}/);
    expect(run.stdout).toContain("outcome=done");
  }, 120_000);

  it("exit codes survive a jq pipeline: done → 0, aborted → 1, bad session id → 2 (with pipefail)", async () => {
    const run = await bash(`
      set -uo pipefail
      node ${JSON.stringify(CLI_ENTRY)} -p "just say hello" --json --quiet --model ${MOCK_MODEL} | jq -c . >/dev/null; echo "done_exit=$?"
      node ${JSON.stringify(CLI_ENTRY)} -p "SLOW:60" --json --model ${MOCK_MODEL} > "$TMPDIR/jq-slow.jsonl" &
      cli=$!
      for _ in $(seq 1 100); do grep -q '"type":"text_delta"' "$TMPDIR/jq-slow.jsonl" 2>/dev/null && break; sleep 0.1; done
      kill -INT $cli; wait $cli; echo "aborted_exit=$?"
      jq -r 'select(.type=="result") | .outcome' "$TMPDIR/jq-slow.jsonl" | sed 's/^/aborted_outcome=/'
      rm -f "$TMPDIR/jq-slow.jsonl"
      node ${JSON.stringify(CLI_ENTRY)} -p "x" --json --session nope-0000 2>/dev/null | jq -c . >/dev/null; echo "usage_exit=$?"
    `);
    expect(run.stdout).toContain("done_exit=0");
    expect(run.stdout).toContain("aborted_exit=1");
    expect(run.stdout).toContain("aborted_outcome=aborted");
    expect(run.stdout).toContain("usage_exit=2");
  }, 120_000);
});
