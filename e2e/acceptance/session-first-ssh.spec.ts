/**
 * 第 1 期 PR-C「机器胶囊」的真机验收（**不在 CI 跑**，要真 ssh）：首页选一台 SSH 机器 → 选那台机器上打开过的
 * 远程项目 → 发送 → 会话在远端跑起来（remote-agent-child）→ 假模型收到这一轮。
 *
 * env 门控（缺一个就整组跳过）：
 *   PI_ACCEPTANCE_SSH_HOST   ssh 目标（走用户自己的 ssh config，如 xyz-mac）
 *   PI_ACCEPTANCE_SSH_PATH   远端项目目录（spec 会 mkdir -p）
 *   PI_ACCEPTANCE_SSH_ARGS   可选，JSON 数组，追加给每一次 ssh（隔离 HOME 里没有 ~/.ssh，所以通常要
 *                            ["-F","<真 HOME>/.ssh/config","-o","UserKnownHostsFile=<真 HOME>/.ssh/known_hosts"]）
 *   PI_ACCEPTANCE_LAN_IP     可选，假模型给远端用的地址（缺省取第一块非回环 IPv4）
 *
 * 边界：本机 server / agent 目录照旧隔离（HOME 在 tmp 下）；远端用专门的 agent 目录（REMOTE_PI_AGENT_DIR），
 * 只放一份指向假模型的 models.json——远端机器上用户自己的 auth / models 一个字节不碰，不花 token；
 * Remote Resource Sync 关掉，不往远端同步本机资源。
 *
 * 设了 PI_ACCEPTANCE_EVIDENCE_DIR 就把关键画面截进去。
 */
import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../test/helpers/integration-server";
import {
  HELLO_TEXT,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../test/helpers/mock-model";

const repoRoot = path.resolve(__dirname, "../..");
const TOKEN = "acceptance-e2e-token-ssh1";

const HOST = process.env.PI_ACCEPTANCE_SSH_HOST ?? "";
const REMOTE_PATH = process.env.PI_ACCEPTANCE_SSH_PATH ?? "";
const SSH_ARGS = JSON.parse(process.env.PI_ACCEPTANCE_SSH_ARGS ?? "[]") as string[];
/** 远端专门的 agent 目录（只放 models.json），不和远端用户自己的 ~/.pi/agent 混 */
const REMOTE_AGENT_DIR = "~/.pi/agent/remote-runtime/acceptance-agent";
const PROMPT = "ssh machine chip please";

function lanIp(): string | null {
  const override = process.env.PI_ACCEPTANCE_LAN_IP;
  if (override) return override;
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal && !address.address.startsWith("169.254.")) {
        return address.address;
      }
    }
  }
  return null;
}

test.describe("session-first home · 机器胶囊 → SSH 机器（真机）", () => {
  test.skip(!HOST || !REMOTE_PATH, "needs PI_ACCEPTANCE_SSH_HOST + PI_ACCEPTANCE_SSH_PATH (real ssh; never in CI)");

  let api: TestServerResult;
  let mock: MockModel;
  let vite: ChildProcess | null = null;
  let appUrl: string;
  let viteLog = "";
  const sshArgs: string[] = SSH_ARGS;

  /** 异步跑 ssh：假模型和这个 spec 在同一个进程里，spawnSync 会堵住事件循环，远端 curl 探活就超时（2026-12-01 踩到） */
  function ssh(remoteCommand: string, input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", ...sshArgs, HOST, remoteCommand],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`ssh ${HOST} ${remoteCommand} timed out`));
      }, 120_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new Error(`ssh ${HOST} ${remoteCommand} failed (${code}): ${stderr || stdout}`),
          );
          return;
        }
        resolve(stdout);
      });
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    });
  }

  function connect(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${TOKEN}`);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });
  }

  async function rpcCall<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const ws = await connect();
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`RPC ${method} timed out`));
      }, 60_000);
      ws.on("message", (data: Buffer) => {
        const payload = JSON.parse(data.toString()) as {
          id?: string;
          error?: { message?: string };
          result?: T;
        };
        if (payload.id !== id) return;
        clearTimeout(timer);
        ws.close();
        if (payload.error) reject(new Error(payload.error.message ?? `RPC ${method} failed`));
        else resolve(payload.result as T);
      });
      ws.send(JSON.stringify({ id, type: "request", method, params }));
    });
  }

  async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
  }

  async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const response = await fetch(url);
        if (response.ok) return;
      } catch {
        /* 还没起来 */
      }
      if (Date.now() > deadline)
        throw new Error(`vite did not come up at ${url}\n${viteLog.slice(-1500)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.PI_ACCEPTANCE_EVIDENCE_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, name), fullPage: false });
  }

  const homeView = (page: Page) => page.locator('[data-testid="home-view"]');
  const tabBar = (page: Page) => page.locator('[data-testid="session-header"]');
  const machineMenu = (page: Page) =>
    page.locator('[data-testid="home-chip-machine-menu"] [role="option"]');
  const spaceMenu = (page: Page) =>
    page.locator('[data-testid="home-chip-space-menu"] [role="option"]');

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    // 远端 node 要能打到本机的假模型：绑 0.0.0.0，models.json 写 LAN IP
    mock = await startMockModel({ listenHost: "0.0.0.0" });
    const port = Number(new URL(mock.baseUrl).port);
    const ip = lanIp();
    if (!ip) throw new Error("no non-loopback IPv4 address on this Mac (set PI_ACCEPTANCE_LAN_IP)");
    const probeUrl = `http://${ip}:${port}/v1/models`;
    const reachable = (
      await ssh(`curl -s -o /dev/null -m 8 -w "%{http_code}" ${probeUrl}; echo " exit=$?"`)
    ).trim();
    console.log(`[ssh-acceptance] probe from ${HOST}: ${JSON.stringify(reachable)}`);
    if (!/^200\b/.test(reachable)) {
      throw new Error(`${HOST} cannot reach the mock model at ${probeUrl}: ${reachable}`);
    }

    api = await startTestServer({
      authToken: TOKEN,
      env: {
        // 远端 agent 目录：只有我们放进去的 models.json，不碰远端用户自己的 auth
        REMOTE_PI_AGENT_DIR: REMOTE_AGENT_DIR,
        // PI_ACCEPTANCE_FRESH_RUNTIME=1：用一个全新的远端运行时目录，强制走"第一次往远端传运行时"那条路
        ...(process.env.PI_ACCEPTANCE_FRESH_RUNTIME === "1"
          ? { REMOTE_CHILD_REMOTE_RUNTIME_DIR: `~/.pi/agent/remote-runtime/acceptance-${Date.now()}` }
          : {}),
      },
    });
    pointAgentDirAtMock(api.agentDir, `http://${ip}:${port}`);
    // 本机 models.json 给的是 LAN 地址（本地 server 自己不调模型，远端 CLI 调）；同一份上传到远端专门目录
    const modelsJson = readFileSync(path.join(api.agentDir, "models.json"), "utf8");
    await ssh(`mkdir -p ${REMOTE_AGENT_DIR} && cat > ${REMOTE_AGENT_DIR}/models.json`, modelsJson);
    await ssh(`mkdir -p ${REMOTE_PATH} && test -d ${REMOTE_PATH}`);
    const nodeVersion = (await ssh('sh -lc "node --version"')).trim();
    console.log(`[ssh-acceptance] remote node ${nodeVersion}, remote dir ${REMOTE_PATH}`);
    const [major, minor] = nodeVersion.replace(/^v/, "").split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 19)) {
      throw new Error(`remote node too old: ${nodeVersion} (need >= 22.19)`);
    }

    const vitePort = await freePort();
    vite = spawn(
      process.execPath,
      [
        path.join(repoRoot, "node_modules", "vite", "bin", "vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        String(vitePort),
        "--strictPort",
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          VITE_API_TARGET: `http://127.0.0.1:${api.port}`,
          VITE_AUTH_TOKEN: TOKEN,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    vite.stdout?.on("data", (chunk: Buffer) => {
      viteLog += chunk.toString();
    });
    vite.stderr?.on("data", (chunk: Buffer) => {
      viteLog += chunk.toString();
    });
    appUrl = `http://127.0.0.1:${vitePort}`;
    await waitForHttp(appUrl, 120_000);
  });

  test.afterAll(async () => {
    if (vite && vite.exitCode === null) {
      vite.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          vite?.kill("SIGKILL");
          resolve(null);
        }, 5_000);
        vite?.once("exit", () => {
          clearTimeout(timer);
          resolve(null);
        });
      });
    }
    await stopTestServer(api).catch(() => {});
    await mock?.close().catch(() => {});
  });

  test("机器胶囊选 SSH 机器 → 空间胶囊列那台机器的远程项目 → 发送 → 会话在远端跑起来，假模型收到这一轮", async ({
    page,
  }) => {
    test.setTimeout(420_000);
    const projectName = path.basename(REMOTE_PATH);

    // 经 RPC 配一台 SSH 机器并打开远端目录（= 用户在 SSH 向导里做过的事；向导本身是既有代码，这里不点它）
    const { profile } = await rpcCall<{ profile: { id: string; host: string } }>(
      "project.upsertSshProfile",
      { name: HOST, host: HOST, sshArgs },
    );
    const opened = await rpcCall<{ projectPath: string; name: string }>("project.openSshProject", {
      profileId: profile.id,
      host: HOST,
      remotePath: REMOTE_PATH,
      projectName,
      sshArgs,
      // 不往远端同步本机资源（隔离 agent 目录里也没东西可同步）
      remoteResourceSync: { enabled: false },
    });
    expect(opened.projectPath).toMatch(/\/remote-projects\/ssh-/);
    expect(opened.name).toBe(projectName);

    // 先订阅再开页面：恢复流程一进页面就会给远程项目 tab 起会话，整条时间线（连接状态 + 会话状态）都要看到
    const events = await connect();
    const timeline: Array<{ t: string; kind: string; sessionId?: string; status?: string; error?: string }> = [];
    const agentEvents: string[] = [];
    events.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as {
        type: string;
        eventType?: string;
        payload?: {
          sessionId?: string;
          status?: string | { status: string; error?: string };
          event?: { type: string };
        };
      };
      if (frame.type !== "event" || !frame.payload) return;
      if (frame.eventType === "agent.ssh_connection_changed" && typeof frame.payload.status === "object") {
        timeline.push({
          t: new Date().toISOString().slice(11, 23),
          kind: "ssh",
          sessionId: frame.payload.sessionId?.slice(0, 8),
          status: frame.payload.status.status,
          error: frame.payload.status.error?.slice(0, 160),
        });
      } else if (frame.eventType === "agent.session_status_changed") {
        timeline.push({
          t: new Date().toISOString().slice(11, 23),
          kind: "session",
          sessionId: frame.payload.sessionId?.slice(0, 8),
          status: frame.payload.status as string,
        });
      } else if (frame.eventType === "agent.event" && frame.payload.event?.type) {
        agentEvents.push(frame.payload.event.type);
      }
    });
    for (const eventType of ["agent.ssh_connection_changed", "agent.session_status_changed", "agent.event"]) {
      events.send(JSON.stringify({ type: "subscribe", id: randomUUID(), eventType, filter: {} }));
    }

    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    // openSshProject 把远程项目记进了最近项目 → 有保存的 tab 就回聊天视图；按侧栏「+」回首页
    await expect(page.locator('[data-testid="session-header"], [data-testid="home-view"]').first()).toBeVisible({
      timeout: 60_000,
    });
    if (!(await homeView(page).isVisible().catch(() => false))) {
      await page.locator('[data-testid="new-session-button"]').first().click();
    }
    await expect(homeView(page)).toBeVisible({ timeout: 30_000 });

    // 机器胶囊：本机 + 这台 SSH 机器 + 「其它机器…」
    await page.locator('[data-testid="home-chip-machine"]').click();
    await expect(machineMenu(page).filter({ hasText: HOST })).toHaveCount(1);
    await machineMenu(page).filter({ hasText: HOST }).click();
    await expect(page.locator('[data-testid="home-chip-machine"]')).toContainText(HOST);

    // 空间胶囊：只列这台机器上打开过的远程项目 + 「浏览远端目录…」；没选之前（即使已经打了字）发送键灰 + 提示
    await page.locator('[data-testid="chat-input"]').fill(PROMPT);
    await expect(page.locator('[data-testid="home-pick-remote-hint"]')).toBeVisible();
    await expect(page.locator('[data-testid="home-send"]')).toBeDisabled();
    await page.locator('[data-testid="home-chip-space"]').click();
    await expect(spaceMenu(page).filter({ hasText: projectName })).toHaveCount(1);
    await spaceMenu(page).filter({ hasText: projectName }).click();
    await expect(page.locator('[data-testid="home-chip-space"]')).toContainText(projectName);
    await expect(page.locator('[data-testid="home-pick-remote-hint"]')).toHaveCount(0);
    // 选好远程项目 → 发送键亮
    await expect(page.locator('[data-testid="home-send"]')).toBeEnabled();
    await screenshot(page, "home-ssh-1-chips.png");

    const sentAt = Date.now();
    await page.locator('[data-testid="home-send"]').click();
    // 首次要往远端传运行时（几十秒到一分钟），之后是秒级
    await expect(tabBar(page)).toBeVisible({ timeout: 120_000 });
    const chatAt = Date.now();
    await expect(page.getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 300_000 });
    const answeredAt = Date.now();
    console.log(
      `[ssh-acceptance] send→chat view ${Math.round((chatAt - sentAt) / 1000)}s, →answer ${Math.round((answeredAt - chatAt) / 1000)}s`,
    );
    // 再看几秒：跑完之后远端连接是不是还在
    await page.waitForTimeout(6_000);
    console.log(`[ssh-acceptance] timeline: ${JSON.stringify(timeline)}`);
    console.log(`[ssh-acceptance] agent events: ${JSON.stringify(agentEvents)}`);
    // 机器名：会话头的机器胶囊和侧栏这一行都标出 SSH 机器（原型 v7；第 4 期 PR-J），不是一律「本机」
    await expect(page.getByTestId("session-chip-machine")).toContainText(HOST);
    await expect(
      page.locator('[data-testid^="recent-session-"] [data-testid="session-machine"][data-remote="true"]').first(),
    ).toContainText(HOST);
    await screenshot(page, "home-ssh-2-answer.png");
    if (process.env.PI_ACCEPTANCE_EVIDENCE_DIR) {
      mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
      writeFileSync(
        path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, "timeline.json"),
        JSON.stringify({ timeline, agentEvents }, null, 2),
      );
      const logsDir = path.join(api.tmpDir, "logs");
      const merged: string[] = [];
      for (const name of existsSync(logsDir) ? readdirSync(logsDir) : []) {
        merged.push(`===== ${name} =====\n${readFileSync(path.join(logsDir, name), "utf8")}`);
      }
      writeFileSync(path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, "server.log"), merged.join("\n"));
    }
    events.close();
    const sshStates = timeline.filter((e) => e.kind === "ssh");

    // 这一轮是远端 CLI 打到假模型的
    await expect
      .poll(() => mock.requests.some((messages) => messages.some((m) => m.includes(PROMPT))), {
        timeout: 30_000,
      })
      .toBe(true);

    // 会话镜像在影子目录下（本地）：恢复流程也会在这里建空会话，所以要找带着这句话的那个
    const scan = await rpcCall<{ sessions: Array<{ projectPath: string; sessionPath: string }> }>(
      "project.scanRecentSessions",
      {},
    );
    const candidates = scan.sessions.filter((s) => s.projectPath === opened.projectPath);
    expect(candidates.length, "sessions under the shadow path").toBeGreaterThan(0);
    const mine = candidates.find((s) => {
      try {
        return readFileSync(s.sessionPath, "utf8").includes(PROMPT);
      } catch {
        return false;
      }
    });
    expect(mine, "the session holding our prompt").toBeTruthy();
    const sessionFile = readFileSync(mine!.sessionPath, "utf8");
    expect(sessionFile).toContain(HELLO_TEXT);
    expect(existsSync(opened.projectPath)).toBe(true);
    // 状态面板走的就是这两个 RPC：它们报什么，界面就信什么
    for (const method of ["agent.remoteSshGetStatus", "agent.remoteSshTestConnection"]) {
      try {
        const result = await rpcCall<unknown>(method, {
          sessionId: mine!.sessionId,
          host: HOST,
          remoteCwd: REMOTE_PATH,
        });
        console.log(`[ssh-acceptance] ${method}: ${JSON.stringify(result)}`);
      } catch (err) {
        console.log(`[ssh-acceptance] ${method} failed: ${String(err)}`);
      }
    }
    // 跑完之后连接不能掉（掉了就是"Remote connection lost"，下一条消息发不出去）
    expect(
      sshStates.map((s) => s.status),
      "remote connection states over the run",
    ).not.toContain("disconnected");
    // 输入框上面不能挂着"Remote connection lost"的横幅（第一次真机验收时挂着：恢复流程的 30 秒超时把 tab 标成了断连）
    await expect(page.locator('[data-testid="composer-remote-disconnected"]')).toHaveCount(0, {
      timeout: 10_000,
    });
  });
});
