/**
 * 会话优先首页（第 1 期）验收：打开就能聊 / 默认空间 / 继承 / 会话地址 / 最近列表 / 手机。
 *
 * 自己起隔离的 API server + 假模型 + 指向它们的一台 vite（和 run-resume.spec.ts 同一套），零 token，
 * 不碰 ~/.pi/agent。开局是"什么都没有"：没有项目、没有会话——所以落到的就是首页。
 *
 * 走一遍用户说的三条入口：
 *   1. 啥也不选，直接打字 → 会话落在默认空间（~/pi-space/<日期>，目录由 app 建），地址栏变成 #/s/<id>；
 *   2. 点一下选个项目再聊 → 会话落在那个项目；
 *   3. 按「+」回首页，默认沿用当前会话的空间；点一下「默认」就回默认空间。
 * 外加：最近列表跨项目、点一行打开它；分组 / 筛选段；刷新后还在同一个会话；手机上左栏是抽屉。
 *
 * 设了 PI_ACCEPTANCE_EVIDENCE_DIR 就把关键画面截进去；CI 不设。
 */
import { test, expect, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
const TOKEN = "acceptance-e2e-token-home1";

let api: TestServerResult;
let mock: MockModel;
let vite: ChildProcess | null = null;
let appUrl: string;
let viteLog = "";

interface SessionMetaLike {
  sessionId: string;
  projectPath: string;
  sessionPath: string;
  name: string;
  firstMessage: string;
  messageCount: number;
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
    }, 30_000);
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

/** 经 RPC 起一个会话并发一句话（给"另一个项目的会话"做种子）。 */
async function seedSession(projectPath: string, text: string): Promise<SessionMetaLike> {
  const created = await rpcCall<{ sessionId: string; sessionPath: string }>("session.create", {
    projectPath,
  });
  await rpcCall("agent.start", {
    sessionId: created.sessionId,
    projectPath,
    sessionPath: created.sessionPath,
  });
  // 先订阅再发（订阅要赶在事件之前，否则收不到 agent_settled）
  const ws = await connect();
  const settled = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("seed session did not settle")), 60_000);
    ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as {
        type: string;
        eventType?: string;
        payload?: { sessionId?: string; event?: { type: string } };
      };
      if (
        frame.type === "event" &&
        frame.payload?.sessionId === created.sessionId &&
        frame.payload.event?.type === "agent_settled"
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  ws.send(
    JSON.stringify({
      type: "subscribe",
      id: randomUUID(),
      eventType: "agent.event",
      filter: {},
    }),
  );
  await rpcCall("agent.send", { sessionId: created.sessionId, content: text });
  await settled;
  ws.close();
  return { ...created, projectPath, name: "", firstMessage: text, messageCount: 1 };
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

/** 点开 ErrorBoundary 的「Error details」并把错误文本吐出来（渲染崩了的时候排查用）。 */
async function dumpBoundaryError(page: Page, label: string): Promise<string> {
  const details = page.locator("text=Error details").first();
  if (await details.isVisible().catch(() => false)) {
    await details.click();
    const pre = page.locator("pre").first();
    const message = (await pre.textContent().catch(() => "")) ?? "";
    console.log(`[boundary] ${label}: ${message.slice(0, 800)}`);
    return message;
  }
  return "";
}

const homeView = (page: Page) => page.locator('[data-testid="home-view"]');
const tabBar = (page: Page) => page.locator('[data-testid="session-header"]');
const chatInput = (page: Page) => page.locator('[data-testid="chat-input"]');

async function sendFromHome(page: Page, text: string): Promise<void> {
  await expect(homeView(page)).toBeVisible({ timeout: 30_000 });
  // 等胶囊行画出来再打字：首页刚挂上、参数还在初始化时打进去的字会被冲掉（2026-12-02 实测，场景 6）
  await expect(page.locator('[data-testid="home-chips"]')).toBeVisible({ timeout: 30_000 });
  await chatInput(page).fill(text);
  await expect(chatInput(page)).toHaveValue(text);
  await page.locator('[data-testid="home-send"]').click();
}

test.describe("session-first home · 打开就能聊", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    mock = await startMockModel();
    api = await startTestServer({ authToken: TOKEN });
    pointAgentDirAtMock(api.agentDir, mock.baseUrl);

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

  test("1 · 什么都没有时打开就是首页；直接打字 → 会话落在默认空间，地址栏 #/s/<id>，刷新还在", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await expect(homeView(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid="session-sidebar"]')).toBeVisible();
    await expect(page.locator('[data-testid="home-chips"]')).toBeVisible();
    await screenshot(page, "home-01-open.png");

    await sendFromHome(page, "hello from the home box");
    // 建会话 → 起智能体 → 发送 → 切到聊天视图
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("hello from the home box").first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 90_000 });
    await screenshot(page, "home-02-after-first-send.png");

    // 地址栏 = 这个会话
    const hash = await page.evaluate(() => window.location.hash);
    expect(hash).toMatch(/^#\/s\/[A-Za-z0-9_-]+$/);
    const sessionId = hash.slice("#/s/".length);

    // 会话真的在默认空间（隔离 HOME 下的 ~/pi-space/<日期>），目录被建出来了，tab 名带「默认」
    const recent = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    const created = recent.sessions.find((s) => s.sessionId === sessionId);
    expect(created?.projectPath).toMatch(/\/home\/pi-space\/\d{4}-\d{2}-\d{2}$/);
    expect(existsSync(created?.projectPath ?? "")).toBe(true);
    // tab 上有「默认 · 日期」（英文环境也没有关系：zh-CN 是回退语言）
    await expect(
      tabBar(page).getByText(/默认 · \d{4}-\d{2}-\d{2}|Default · \d{4}-\d{2}-\d{2}/),
    ).toBeVisible({ timeout: 30_000 });

    // 刷新：地址栏带着会话 → 回到同一个会话
    await page.reload();
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("hello from the home box").first()).toBeVisible({
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.location.hash)).toBe(hash);
  });

  test("2 · 另一个项目的会话出现在「最近」里；点一行打开它；分组按项目", async ({ page }) => {
    test.setTimeout(180_000);
    const projectB = path.join(api.tmpDir, "project-b");
    mkdirSync(projectB, { recursive: true });
    const seeded = await seedSession(projectB, "seeded in project b");

    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await tabBar(page)
      .waitFor({ timeout: 60_000 })
      .catch(() => {});
    // 回首页：左栏「+」
    await page.locator('[data-testid="new-session-button"]').first().click();
    const appeared = await homeView(page)
      .waitFor({ timeout: 30_000 })
      .then(() => true)
      .catch(async () => {
        await dumpBoundaryError(page, "scenario 2");
        return false;
      });
    expect(appeared, "home view should appear after clicking +").toBe(true);
    const row = page.locator(`[data-testid="recent-session-${seeded.sessionId}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    // 一行能看清：标题（模型回答进了会话名，firstMessage）、项目、本机
    await expect(row).toContainText(HELLO_TEXT);
    await expect(row).toContainText("project-b");
    await screenshot(page, "home-03-recent-list.png");

    // 分组段：至少两个项目组
    await page.locator('[data-testid="sidebar-segment-groups"]').click();
    await expect(page.locator('[data-testid="sidebar-session-group"]')).toHaveCount(2, {
      timeout: 10_000,
    });
    await expect(
      page.locator('[data-testid="sidebar-session-group"]').filter({ hasText: "project-b" }),
    ).toBeVisible();
    // 筛选段：置顶 / 今天 / 运行中 都能点，不崩
    await page.locator('[data-testid="sidebar-segment-filters"]').click();
    await page.locator('[data-testid="sidebar-filter-chips"] button').nth(2).click();
    await expect(page.locator('[data-testid="session-list"]')).toBeVisible();

    // 点一行 → 打开那个会话（聊天视图，tab 里有 project-b，地址栏跟着变）
    await page.locator('[data-testid="sidebar-segment-recent"]').click();
    await row.click();
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(tabBar(page).getByText("project-b")).toBeVisible();
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 60_000 });
    expect(await page.evaluate(() => window.location.hash)).toBe(`#/s/${seeded.sessionId}`);
  });

  test("3 · 「+」回首页默认沿用当前会话；点一下选「默认」→ 新会话回默认空间", async ({ page }) => {
    test.setTimeout(180_000);
    const projectC = path.join(api.tmpDir, "project-c");
    mkdirSync(projectC, { recursive: true });
    const seeded = await seedSession(projectC, "seeded in project c");

    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${seeded.sessionId}`);
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 60_000 });

    await page.locator('[data-testid="new-session-button"]').first().click();
    await expect(homeView(page)).toBeVisible({ timeout: 30_000 });
    const spaceChip = page.locator('[data-testid="home-chip-space"]');
    await expect(spaceChip).toContainText(/沿用当前会话|Current session/);
    await expect(page.locator('[data-testid="home-chip-machine"]')).toContainText(/本机|This Mac/);

    // 换成默认空间（选项的文字 = 标签 + 说明，按说明里的「轻量会话」找）
    await spaceChip.click();
    await page
      .locator('[data-testid="home-chip-space-menu"] [role="option"]')
      .filter({ hasText: /轻量会话|Lightweight/ })
      .click();
    await expect(spaceChip).toContainText(/默认|Default/);

    const before = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    await sendFromHome(page, "goes to the default space");
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 90_000 });
    const after = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    const fresh = after.sessions.find(
      (s) => !before.sessions.some((b) => b.sessionId === s.sessionId),
    );
    expect(fresh?.projectPath).toMatch(/\/home\/pi-space\/\d{4}-\d{2}-\d{2}$/);
    await screenshot(page, "home-04-default-space-from-plus.png");
  });

  test("4 · 点一下选个项目再聊：项目胶囊 → 会话落在那个项目", async ({ page }) => {
    test.setTimeout(180_000);
    const projectD = path.join(api.tmpDir, "project-d");
    mkdirSync(projectD, { recursive: true });
    await rpcCall("project.open", { path: projectD });

    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await tabBar(page)
      .waitFor({ timeout: 60_000 })
      .catch(() => {});
    await page.locator('[data-testid="new-session-button"]').first().click();
    await expect(homeView(page)).toBeVisible({ timeout: 30_000 });
    // 「或者选个项目再聊」里有它（最近项目）
    await page.locator(`[data-testid="home-project-${projectD}"]`).click();
    await expect(page.locator('[data-testid="home-chip-space"]')).toContainText("project-d");

    const before = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    await sendFromHome(page, "chat inside project d");
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 90_000 });
    const after = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    const fresh = after.sessions.find(
      (s) => !before.sessions.some((b) => b.sessionId === s.sessionId),
    );
    expect(fresh?.projectPath).toBe(projectD);
  });

  test("5 · 手机：左栏是抽屉，照样能从首页开始聊", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    // 手机上开局可能在首页（没有恢复出 tab）或在聊天视图（恢复了 tab，左栏是抽屉）；两条路都能到首页。
    // isVisible 不等待、开局还在连 RPC 时会误判，所以先给首页 8 秒的等待窗口再下结论。
    const alreadyHome = await homeView(page)
      .waitFor({ timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
    if (!alreadyHome) {
      await enterChatView(page, "scenario entry");
      await page
        .locator('button[title="Open session panel"], button[title="打开会话面板"]')
        .first()
        .click();
      await page.locator('[data-testid="new-session-button"]').first().click();
    }
    await expect(homeView(page)).toBeVisible({ timeout: 30_000 });

    // 从聊天视图带着打开的抽屉过来：点遮罩收起来 → 首页左上角出现打开按钮
    const sidebar = page.locator('[data-testid="session-sidebar"]');
    if (await sidebar.isVisible().catch(() => false)) {
      await page.mouse.click(385, 420);
      await expect(sidebar).toHaveCount(0);
    }
    const openButton = page.locator('[data-testid="sidebar-open"]');
    await expect(openButton).toBeVisible();
    await openButton.click();
    await expect(sidebar).toBeVisible();
    await screenshot(page, "home-05-mobile-drawer.png");
    await page.mouse.click(385, 420);
    await expect(sidebar).toHaveCount(0);

    await sendFromHome(page, "hello from a phone");
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 90_000 });
  });

  // ───────── 第 1 期 PR-B：聊天视图的左栏也是这个侧栏 ─────────

  /** 起一个项目目录 + 会话 + 发一句话（不等收尾；给"别的会话在跑"的场景用）。 */
  async function startSessionViaRpc(projectPath: string, text: string): Promise<SessionMetaLike> {
    mkdirSync(projectPath, { recursive: true });
    const created = await rpcCall<{ sessionId: string; sessionPath: string }>("session.create", {
      projectPath,
    });
    await rpcCall("agent.start", {
      sessionId: created.sessionId,
      projectPath,
      sessionPath: created.sessionPath,
    });
    await rpcCall("agent.send", { sessionId: created.sessionId, content: text });
    return { ...created, projectPath, name: "", firstMessage: text, messageCount: 1 };
  }

  /** 排查用：把页面上看得见的 testid 和文字打出来（CI 看不到截图时靠它）。 */
  async function dumpPageState(page: Page, label: string): Promise<void> {
    const state = await page.evaluate(() => ({
      testids: Array.from(document.querySelectorAll("[data-testid]"))
        .slice(0, 60)
        .map((el) => el.getAttribute("data-testid")),
      hash: window.location.hash,
      text: (document.body.innerText ?? "").slice(0, 400),
    }));
    console.log(`[page-state] ${label}: ${JSON.stringify(state)}`);
  }

  /** 进聊天视图：等 tab 栏；等不到就把页面状态打出来再失败。 */
  async function enterChatView(page: Page, label: string): Promise<void> {
    const ok = await tabBar(page)
      .waitFor({ timeout: 60_000 })
      .then(() => true)
      .catch(async () => {
        await dumpPageState(page, label);
        await dumpBoundaryError(page, label);
        return false;
      });
    expect(ok, `${label}: chat view (tab bar) should appear`).toBe(true);
  }

  /** 一定要在聊天视图里（重试时 server 可能是全新的、只有首页）：在首页就先从输入框发一句进会话。
   *  先等页面真的画出来（首页或聊天视图二选一）再判断——goto 一回来就 isVisible 只会拿到 false，
   *  然后跳过发送、干等一个永远不会出现的聊天视图（2026-12-02 场景 6）。 */
  async function ensureChatView(page: Page, label: string): Promise<void> {
    const landed = await Promise.race([
      homeView(page)
        .waitFor({ timeout: 60_000 })
        .then(() => "home" as const),
      tabBar(page)
        .waitFor({ timeout: 60_000 })
        .then(() => "chat" as const),
    ]).catch(async () => {
      await dumpPageState(page, label);
      await dumpBoundaryError(page, label);
      return "none" as const;
    });
    expect(landed, `${label}: neither home nor chat view appeared`).not.toBe("none");
    if (landed === "home") {
      await sendFromHome(page, `hello from ${label}`);
    }
    await enterChatView(page, label);
  }

  /** 侧栏在就行（首页和聊天视图是同一个组件）。 */
  async function enterAnyView(page: Page): Promise<void> {
    await expect(page.locator('[data-testid="session-sidebar"]')).toBeVisible({ timeout: 60_000 });
  }

  test("6 · 聊天视图的左栏就是同一个会话优先侧栏；折叠成图标栏，点圆点回会话，再展开", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await ensureChatView(page, "scenario 6");
    const sidebar = page.locator('[data-testid="session-sidebar"]');
    await expect(sidebar).toBeVisible();
    // 四段都在（和首页同一个组件）
    for (const seg of ["recent", "groups", "filters", "automations"]) {
      await expect(page.locator(`[data-testid="sidebar-segment-${seg}"]`)).toBeVisible();
    }
    // 档位 / 模型控制在会话头的胶囊上（第 4 期 K1 照原型：侧栏底部不再挂那坨控件）
    await expect(page.getByTestId("session-chip-model")).toBeVisible({ timeout: 15_000 });
    await expect(sidebar.getByText(/Fast|快速|Pro|Max/).first()).toHaveCount(0);

    // 折叠 → 56px 图标栏
    await page.locator('[data-testid="sidebar-collapse"]').click();
    const rail = page.locator('[data-testid="session-rail"]');
    await expect(rail).toBeVisible();
    await expect(sidebar).toHaveCount(0);
    const circles = rail.locator('[data-testid^="rail-session-"]');
    // 列表来自服务端扫描，刚建的会话要等一下才出现
    await expect(circles.first()).toBeVisible({ timeout: 15_000 });
    expect(await circles.count()).toBeGreaterThan(0);
    await screenshot(page, "home-06-rail.png");

    // 点第一个圆点 → 回到那个会话（聊天视图还在）
    await circles.first().click();
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid="chat-input"]')).toBeVisible({ timeout: 60_000 });

    // 展开
    await page.locator('[data-testid="sidebar-expand"]').click();
    await expect(sidebar).toBeVisible();
    await expect(rail).toHaveCount(0);
  });

  test("7 · 搜索：常驻搜索框 → 输入 → 只剩匹配的行；Esc 清掉", async ({ page }) => {
    test.setTimeout(180_000);
    const target = await startSessionViaRpc(
      path.join(api.tmpDir, "project-search"),
      "searchme-7f3a",
    );
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await enterAnyView(page);
    const row = page.locator(`[data-testid="recent-session-${target.sessionId}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });

    const input = page.locator('[data-testid="session-search"]');
    await input.fill("searchme-7f3a");
    await expect(row).toBeVisible();
    await expect(page.locator('[data-testid^="recent-session-"]')).toHaveCount(1, {
      timeout: 10_000,
    });
    await input.fill("zzz-no-such-session");
    await expect(page.locator('[data-testid="session-list"]')).toContainText(
      /没有符合|No sessions match/,
    );
    // 搜索框常驻（原型 v7，K1）：Esc 只清空、不收起
    await input.press("Escape");
    await expect(input).toHaveValue("");
    await expect(row).toBeVisible({ timeout: 10_000 });
  });

  test("8 · 行操作：改名 / 置顶 / 删除（⋯ 菜单 + 删除要确认）", async ({ page }) => {
    test.setTimeout(180_000);
    const target = await startSessionViaRpc(path.join(api.tmpDir, "project-row"), "row actions");
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await enterAnyView(page);
    const row = page.locator(`[data-testid="recent-session-${target.sessionId}"]`);
    const menuButton = page.locator(`[data-testid="session-row-menu-${target.sessionId}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });

    // 改名：行内输入，Enter 确认
    await menuButton.click();
    await page.getByRole("menuitem", { name: /rename|重命名/i }).click();
    const renameInput = row.locator("input");
    await renameInput.fill("renamed by e2e");
    await renameInput.press("Enter");
    await expect(row).toContainText("renamed by e2e", { timeout: 15_000 });

    // 置顶：菜单项变成「取消置顶」，行上出现图钉
    await menuButton.click();
    await page.getByRole("menuitem", { name: /^置顶$|^Pin$/ }).click();
    await expect(row.locator("svg.lucide-pin")).toHaveCount(1, { timeout: 15_000 });

    // 删除：先弹确认，确认后行消失
    await menuButton.click();
    await page.getByRole("menuitem", { name: /^删除$|^Delete$/ }).click();
    await page.getByRole("button", { name: /^删除$|^Delete$/ }).click();
    await expect(row).toHaveCount(0, { timeout: 30_000 });
    // 文件真的被删了（agent.stop → session.delete 是异步的，轮询等它）
    await expect
      .poll(
        async () => {
          const recent = await rpcCall<{ sessions: SessionMetaLike[] }>(
            "project.scanRecentSessions",
            {},
          );
          return recent.sessions.some((s) => s.sessionId === target.sessionId);
        },
        { timeout: 30_000 },
      )
      .toBe(false);
  });

  test("9 · 自动化段能打开、空状态可读；别的会话在跑 → 行上有状态，跑完出现未读点", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    // 首页和聊天视图是同一个侧栏：这里不假设开局落在哪个视图（重试时 server 可能是全新的、什么 tab 都没有）
    await expect(page.locator('[data-testid="session-sidebar"]')).toBeVisible({ timeout: 60_000 });

    await page.locator('[data-testid="sidebar-segment-automations"]').click();
    const automations = page.locator('[data-testid="sidebar-automations"]');
    await expect(automations).toBeVisible();
    // 空状态：有会话 → "还没有自动化"；全新 server 没有任何会话 → "先打开或开始一个会话"
    await expect(automations).toContainText(
      /还没有自动化|No automations|定时任务|先打开或开始一个会话|Open or start a session/,
    );
    // 「新建」只在聊天视图里有（首页没有状态面板）
    await expect(page.locator('[data-testid="sidebar-segment-recent"]')).toBeVisible();
    await page.locator('[data-testid="sidebar-segment-recent"]').click();

    // 另一个会话经 RPC 起来并慢慢跑：server 推状态 → 列表刷新出行、行上转圈；跑完 → 未读点
    const projectLive = path.join(api.tmpDir, "project-live");
    mkdirSync(projectLive, { recursive: true });
    const live = await startSessionViaRpc(projectLive, "SLOW:30");
    const row = page.locator(`[data-testid="recent-session-${live.sessionId}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    // 等它跑完（mock 的 SLOW:30 大约 3 秒），未读点出现（它不是当前会话）
    await expect(row.locator('[data-testid="unread-dot"]')).toHaveCount(1, { timeout: 60_000 });
    await screenshot(page, "home-09-unread.png");
    // 点进去 → 未读点清掉
    await row.click();
    await expect(page.locator('[data-testid="chat-input"]')).toBeVisible({ timeout: 60_000 });
    await expect(row.locator('[data-testid="unread-dot"]')).toHaveCount(0, { timeout: 30_000 });
  });

  // ───────── 第 1 期 PR-C：机器 / 隔离环境 ─────────

  test("10 · 隔离环境：选一个 git 项目 + 点「隔离」→ 会话落在新 worktree 里，主目录不动", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const repo = path.join(api.tmpDir, "repo-isolated");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@test.local", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    git("init", "-q");
    writeFileSync(path.join(repo, "README.md"), "# main\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    await rpcCall("project.open", { path: repo });

    await page.goto(`${appUrl}/?token=${encodeURIComponent(TOKEN)}`);
    await enterAnyView(page);
    // 回首页（在首页就本来在）
    if (
      !(await homeView(page)
        .isVisible()
        .catch(() => false))
    ) {
      await page.locator('[data-testid="new-session-button"]').first().click();
    }
    await expect(homeView(page)).toBeVisible({ timeout: 30_000 });
    // 选项目胶囊（「或者选个项目再聊」里）
    await page.locator(`[data-testid="home-project-${repo}"]`).click();
    await expect(page.locator('[data-testid="home-chip-space"]')).toContainText("repo-isolated");
    // 隔离胶囊变成可点：点之前是「共用目录」，点一下变「隔离环境」
    const isolatedChip = page.locator('[data-testid="home-chip-isolated"]');
    await expect(isolatedChip).toHaveText(/共用目录|Shared folder/);
    await isolatedChip.click();
    await expect(isolatedChip).toHaveText(/隔离环境|Isolated/);

    const before = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
    await sendFromHome(page, "isolated please");
    await expect(tabBar(page)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-msg-card-id]').getByText(HELLO_TEXT).first()).toBeVisible({ timeout: 90_000 });
    // 刚建的会话要等扫描扫到（2026-12-02：聊天视图已经出来了，扫描结果里还没有）
    let fresh: SessionMetaLike | null = null;
    await expect
      .poll(
        async () => {
          const after = await rpcCall<{ sessions: SessionMetaLike[] }>("project.scanRecentSessions", {});
          fresh = after.sessions.find((s) => !before.sessions.some((b) => b.sessionId === s.sessionId)) ?? null;
          return fresh;
        },
        { timeout: 20_000 },
      )
      .not.toBeNull();
    // 会话在 server 进程的 ~/.pi/worktrees/<仓库>-<分支>/ 里（测试 server 的 HOME 是隔离的临时目录）
    expect(fresh?.projectPath).toMatch(/\/home\/\.pi\/worktrees\/repo-isolated-chat-\d{8}-\d{6}$/);
    expect(existsSync(fresh?.projectPath ?? "")).toBe(true);
    expect(existsSync(path.join(fresh?.projectPath ?? "", "README.md"))).toBe(true);
    // 主目录没有多出任何东西（worktree 不在仓库里）
    expect(existsSync(path.join(repo, ".worktrees"))).toBe(false);
    // tab 名：「仓库 · 隔离」（不是「仓库 · chat-时间戳」——那个 32 字就被 tab 栏截断成 repo-isolated ***0261201-191512）；分支在侧栏行上
    const tabNames = await tabBar(page).innerText().catch(() => "<tab bar unreadable>");
    await expect(
      tabBar(page).getByText(/repo-isolated · (Isolated|隔离)/),
      `tab bar text: ${JSON.stringify(tabNames)}`,
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.locator(`[data-testid="recent-session-${fresh?.sessionId}"] [data-testid="session-branch"]`),
    ).toContainText(/chat-\d{8}-\d{6}/, { timeout: 15_000 });
    // 只发了一次：会话文件里只有一条用户消息（本地跑时聊天区出现过两轮一样的，查实是哪一层重复）
    const sessionFile = readFileSync(fresh!.sessionPath, "utf8");
    const userEntries = sessionFile
      .split("\n")
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
      .filter((entry) => entry.type === "message" && entry.message?.role === "user");
    expect(userEntries, `user entries in ${fresh!.sessionPath}`).toHaveLength(1);
    // 界面上也只有一轮（本地第一次跑时聊天区画了两遍同样的 You/Assistant——那次 tab 断言等了 30 秒才截的图，
    // 所以这里也等 8 秒再数；助手那句不能按全文数——侧栏行标题也是它）
    await page.waitForTimeout(8_000);
    await expect(page.getByText("isolated please")).toHaveCount(1, { timeout: 10_000 });
    await screenshot(page, "home-10-isolated.png");
  });
});
