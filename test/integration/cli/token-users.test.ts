/**
 * @vitest-environment node
 *
 * 多用户部署（TOKEN_USERS）下 CLI 的会话隔离：子 token 用不了别人的会话（server 回 Forbidden，
 * CLI 翻译成"无权使用会话"、退出码 2），管理员 token 可以；错 token 被拒且报错指向 PI_CHAT_TOKEN。
 *
 * 实测到的 server 事实：TOKEN_USERS 下 `project.scanSessions` 列的是项目里**所有**会话（不按 owner
 * 过滤），归属检查发生在 agent.start。这是 server 的既有行为，这里只钉住"别人的会话用不了"。
 * 真实隔离 server + 假模型（零 token）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  HELLO_TEXT,
  MOCK_MODEL,
  killSpawnedCli,
  pointAgentDirAtMock,
  runCli,
  startMockModel,
  type CliRun,
  type MockModel,
} from "./helpers/live-harness";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";

const ADMIN_TOKEN = "cli-tu-admin-token-91c2";
const ALICE_TOKEN = "cli-tu-alice-token";
const BOB_TOKEN = "cli-tu-bob-token";
const TOKENS = [ADMIN_TOKEN, ALICE_TOKEN, BOB_TOKEN];

let server: TestServerResult;
let mock: MockModel;
let projectDir: string;
const outputs: string[] = [];

beforeAll(async () => {
  mock = await startMockModel();
  server = await startTestServer({
    authToken: ADMIN_TOKEN,
    env: { TOKEN_USERS: `${ALICE_TOKEN}=alice,${BOB_TOKEN}=bob` },
  });
  pointAgentDirAtMock(server.agentDir, mock.baseUrl);
  projectDir = path.join(server.tmpDir, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, "README.md"), "# token users\n");
}, 60_000);

afterAll(async () => {
  await killSpawnedCli();
  await stopTestServer(server);
  await mock.close();
}, 60_000);

function cli(token: string, args: string[]): CliRun {
  return runCli({
    args: ["--json", "--model", MOCK_MODEL, ...args],
    url: `ws://127.0.0.1:${server.port}`,
    token,
    cwd: projectDir,
  });
}

async function finish(run: CliRun) {
  const result = await run.done;
  outputs.push(result.stdout, result.stderr);
  return result;
}

/** 断言退出码，失败信息里带 stderr */
function expectExit(result: Awaited<ReturnType<typeof finish>>, code: number) {
  expect(
    result.code,
    `exit ${result.code} (want ${code}); stderr:\n${result.stderr}\nstdout:\n${result.stdout.slice(0, 600)}`,
  ).toBe(code);
}

describe("TOKEN_USERS isolation through the CLI", () => {
  it("a wrong token is rejected (exit 3) and the message points at PI_CHAT_TOKEN", async () => {
    const result = await finish(cli("not-a-valid-token", ["-p", "hello"]));
    expectExit(result, 3);
    expect(result.stderr).toContain("PI_CHAT_TOKEN");
  }, 60_000);

  it("bob cannot continue alice's session by id prefix, but admin can", async () => {
    const alice = await finish(cli(ALICE_TOKEN, ["-p", "alice starts a session"]));
    expectExit(alice, 0);
    const aliceSession = String(alice.result?.sessionId);
    expect(alice.result).toMatchObject({ outcome: "done", text: HELLO_TEXT });

    // server 对别人的会话回 Forbidden；CLI 翻译成"无权使用会话"、退出码 2（不是模糊的 1）
    const bob = await finish(
      cli(BOB_TOKEN, ["-p", "bob tries to intrude", "--session", aliceSession.slice(0, 8)]),
    );
    expectExit(bob, 2);
    expect(bob.stderr).toContain("无权使用会话");
    expect(bob.stderr).toContain("belongs to another user");
    expect(bob.result).toBeUndefined();

    const admin = await finish(
      cli(ADMIN_TOKEN, [
        "-p",
        "admin continues alice's session",
        "--session",
        aliceSession.slice(0, 8),
      ]),
    );
    expectExit(admin, 0);
    expect(admin.result).toMatchObject({ sessionId: aliceSession });
  }, 120_000);

  it("each token-user gets their own sessions; the other user's cannot be opened", async () => {
    const bob = await finish(cli(BOB_TOKEN, ["-p", "bob starts his own"]));
    expectExit(bob, 0);
    const bobSession = String(bob.result?.sessionId);

    const alice = await finish(
      cli(ALICE_TOKEN, ["-p", "alice cannot use bob's", "--session", bobSession.slice(0, 8)]),
    );
    expectExit(alice, 2);
    expect(alice.stderr).toContain("无权使用会话");
    expect(alice.result).toBeUndefined();

    const bobAgain = await finish(
      cli(BOB_TOKEN, ["-p", "bob continues his own", "--session", bobSession.slice(0, 8)]),
    );
    expectExit(bobAgain, 0);
    expect(bobAgain.result).toMatchObject({ sessionId: bobSession });
  }, 120_000);

  it("no token (admin or user) ever appears in CLI output", () => {
    expect(outputs.length).toBeGreaterThanOrEqual(4);
    for (const text of outputs) {
      for (const token of TOKENS) expect(text).not.toContain(token);
    }
  });
});
