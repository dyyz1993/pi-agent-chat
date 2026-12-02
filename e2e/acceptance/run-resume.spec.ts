/**
 * L5 acceptance · 中断后续跑的界面部分（PR #209 验收项 A1 / A2 里"眼睛看"的那一半）。
 *
 * 行为那一半（判定、续跑、强退 app）在 test/integration/acceptance/interrupted-runs-live.test.ts 里用 RPC 验过了；
 * 这里验的是输入框那颗按钮和会话里的胶囊：
 *   流式中点停止 → 发送键变成播放键；打字 → 变回发送键；清空 → 又是播放键；
 *   点播放 → 出现「Resumed · Previous run was stopped by you」胶囊，模型接着答，不用重发；
 *   刷新页面 → 胶囊还在、只有一条（历史加载经 customEntries 重建，和实时事件不重复）。
 *
 * 不用 playwright.config.ts 的公共 webServer（那个连真实的 agent 目录、没有假模型）：这里自己起
 * 隔离的 API server（test/helpers/integration-server.ts）+ 假模型（test/helpers/mock-model.ts）
 * + 指向它们的一台 vite。零 token，不碰 ~/.pi/agent。
 *
 * 设了 PI_ACCEPTANCE_EVIDENCE_DIR 就把关键画面截进去（留证据）；CI 不设。
 */
import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../test/helpers/integration-server";
import {
  RESUMED_TEXT,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../test/helpers/mock-model";

// 别用 import.meta.url：Playwright 一看到它就按 ESM 加载这个 spec，而 import 被编译成 require，
// 直接 "require is not defined in ES module scope"。仓库没声明 type:module，spec 走的是 CJS。
const repoRoot = path.resolve(__dirname, "../..");
const TOKEN = "acceptance-e2e-token-5d8a";

let api: TestServerResult;
let mock: MockModel;
let vite: ChildProcess | null = null;
let appUrl: string;
let projectDir: string;
let viteLog = "";

function rpcCall<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const id = randomUUID();
  return new Promise<T>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${TOKEN}`);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC ${method} timed out`));
    }, 30_000);
    ws.on("open", () => {
      ws.send(JSON.stringify({ id, type: "request", method, params }));
    });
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
    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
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

/** 排查用：PI_ACCEPTANCE_DEBUG=1 时把消息列表的卡片 id / 文字和会话文件里的 run_resume 条目打出来。 */
async function debugDump(page: Page, label: string): Promise<void> {
  if (!process.env.PI_ACCEPTANCE_DEBUG) return;
  const cards = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-msg-card-id]")).map(
      (node) =>
        `${node.getAttribute("data-msg-card-id")} :: ${(node.textContent ?? "").slice(0, 70)}`,
    ),
  );
  console.log(`[debug] ${label} cards:\n  ${cards.join("\n  ")}`);
  const sessionsRoot = path.join(api!.tmpDir);
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      // agent 目录里有悬空软链（prompts/*.md），lstat 不跟随、直接跳过
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(full, depth + 1);
      else if (name.endsWith(".jsonl")) {
        for (const line of readFileSync(full, "utf8").split("\n")) {
          if (line.includes("run_resume")) found.push(line.slice(0, 220));
        }
      }
    }
  };
  try {
    walk(sessionsRoot, 0);
  } catch (error) {
    found.push(`(walk failed: ${String(error)})`);
  }
  console.log(`[debug] ${label} session entries mentioning run_resume:\n  ${found.join("\n  ")}`);
}

test.describe("L5 acceptance · interrupted-run resume in the UI", () => {
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    mock = await startMockModel();
    api = await startTestServer({ authToken: TOKEN });
    pointAgentDirAtMock(api.agentDir, mock.baseUrl);
    projectDir = path.join(api.tmpDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const port = await freePort();
    vite = spawn(
      process.execPath,
      [
        path.join(repoRoot, "node_modules", "vite", "bin", "vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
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
    appUrl = `http://127.0.0.1:${port}`;
    await waitForHttp(appUrl, 120_000);
    await rpcCall("project.open", { path: projectDir });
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
    await mock.close();
  });

  test("stop → play button; typing → send; clear → play; play → resumed pill and the model continues", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await page.waitForSelector('[data-testid="session-header"]', { timeout: 60_000 });

    const input = page.locator('[data-testid="chat-input"]');
    const sendButton = page.locator('button[aria-label="Send"]');
    // 停止键只在流式时出现（第 4 期 K3b 照原型：空闲时不画一个灰掉的停止键）——所以空闲断言用 count 0、流式断言用 enabled
    const stopButton = page.locator('button[aria-label="Stop"]');
    const playButton = page.locator('button[aria-label="Continue"]');

    // 发一条会跑长命令的消息（假模型让它 sleep 几分钟），等到进入流式
    await expect(input).toBeVisible({ timeout: 30_000 });
    await input.fill("LONGRUN please sleep");
    await expect(sendButton).toBeEnabled({ timeout: 90_000 });
    await input.press("Enter");
    await expect(stopButton).toBeEnabled({ timeout: 60_000 });
    await expect(playButton).toHaveCount(0);

    // A1：流式中点停止 → 发送键变成播放键
    await stopButton.click();
    await expect(stopButton).toHaveCount(0, { timeout: 30_000 });
    await expect(playButton).toBeVisible({ timeout: 30_000 });
    await screenshot(page, "ui-01-play-button-after-stop.png");

    // A1：打字后变回发送键；清空后又是播放键
    await input.fill("a draft I might send");
    await expect(playButton).toHaveCount(0);
    await expect(sendButton).toBeVisible();
    await input.fill("");
    await expect(playButton).toBeVisible();

    // A2：点播放 → 「Resumed」胶囊（上次：被你停止），模型接着答，原消息不用重发
    await playButton.click();
    if (process.env.PI_ACCEPTANCE_DEBUG) {
      await expect(page.getByText(RESUMED_TEXT, { exact: false })).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(1500);
      await debugDump(page, "after-resume");
    }
    await expect(page.getByText("Resumed", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Previous run was stopped by you")).toBeVisible();
    await expect(page.getByText(RESUMED_TEXT, { exact: false })).toBeVisible({ timeout: 60_000 });
    await expect(stopButton).toHaveCount(0, { timeout: 30_000 });
    // 用户消息只有一条；胶囊也只有一条（实时事件一条，不重复）。
    // 用户消息按消息卡数：刷新后侧栏的会话标题也是这句话，整页 getByText 会数到两个
    const userMessage = page
      .locator("[data-msg-card-id]")
      .filter({ hasText: "LONGRUN please sleep" });
    await expect(userMessage).toHaveCount(1);
    await expect(page.getByText("Resumed", { exact: true })).toHaveCount(1);
    await screenshot(page, "ui-02-resumed-pill-and-answer.png");

    // 刷新后胶囊还在、且只有一条：历史加载经 getFullMessages.customEntries 重建，和实时事件不重复
    await page.reload();
    await expect(page.getByText(RESUMED_TEXT, { exact: false })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Resumed", { exact: true })).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByText("Previous run was stopped by you")).toBeVisible();
    await expect(userMessage).toHaveCount(1);
    await screenshot(page, "ui-03-resumed-pill-after-reload.png");
  });
});
