/**
 * 原型对照截图（第 4 期 K1~K4）：在 zh-CN、1280×720 下把首页 / 会话视图 / 侧栏 / 会话头 / 输入框各截一张，
 * 和 docs/ui/prototypes/session-first-home/index.html 的同区域截图（evidence/shoot-prototype.mjs）做像素对照。
 * 设了 PI_ACCEPTANCE_EVIDENCE_DIR 才截；隔离 server + 假模型，零 token。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MANYTOOLS_DONE } from "../../test/helpers/mock-model";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-parity1";
let stack: AcceptanceStack;
let sessionId = "";
let secondSessionId = "";

async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!process.env.PI_ACCEPTANCE_EVIDENCE_DIR) return;
  mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
  const target = selector ? page.locator(selector).first() : page;
  await target.screenshot({ path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, name) }).catch(() => {});
}

test.describe("原型对照截图", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
    const projectPath = path.join(stack.api.tmpDir, "header-project");
    mkdirSync(projectPath, { recursive: true });
    // MULTITOOL 那一轮要读 / 改这个文件（没有它 read / edit 会真的失败——那也该显示成「执行失败」）
    writeFileSync(path.join(projectPath, "README.md"), "# header project\n\n改过一行。\n");
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    sessionId = created.sessionId;
    await stack.rpcCall("agent.start", { sessionId, projectPath, sessionPath: created.sessionPath });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
    await stack.rpcCall("session.rename", { sessionId, sessionPath: created.sessionPath, newName: "把首页改成点一下就能聊" });
    const otherPath = path.join(stack.api.tmpDir, "drel");
    mkdirSync(otherPath, { recursive: true });
    const second = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath: otherPath });
    secondSessionId = second.sessionId;
    await stack.rpcCall("session.rename", { sessionId: secondSessionId, sessionPath: second.sessionPath, newName: "帮我看看这段日志为什么 502" });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("home + session view (zh-CN, 1280x720)", async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 720 } });
    await context.addInitScript(() => {
      try {
        localStorage.setItem("pi-language", "zh-CN");
      } catch {
        /* ignore */
      }
    });
    const page = await context.newPage();

    // 刷新会回到上次活跃会话，不是首页：先落到会话，再点「＋ 新会话」回首页（首页 = 以这个会话为来源）
    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await expect(page.getByTestId("session-header")).toBeVisible({ timeout: 60_000 });
    await page.getByTestId("session-header-new").click();
    await expect(page.getByTestId("home-view")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1_200);
    await page.screenshot({ path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR ?? ".", "app-1-home.png") });
    await shot(page, "app-1-home--composer.png", '[data-testid="home-composer"]');

    // 同一个带 hash 的地址再 goto 不刷新：要真打开得 reload
    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await page.reload();
    await expect(page.getByTestId("session-header")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("recent-session-" + sessionId)).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1_200);
    const out = process.env.PI_ACCEPTANCE_EVIDENCE_DIR ?? ".";
    mkdirSync(out, { recursive: true });
    await page.screenshot({ path: path.join(out, "app-2-session.png") });
    await shot(page, "app-2-session--sidebar.png", '[data-testid="session-sidebar"]');
    await shot(page, "app-2-session--top.png", '[data-testid="session-header"]');
    await shot(page, "app-2-session--tabs.png", '[data-testid="workspace-tabs"]');
    await shot(page, "app-2-session--composer.png", '[data-testid="chat-composer"]');

    // 一轮连着调三种工具（read → bash → edit）的对话（K3c 轮头部 / K3d 消息卡 / K6 工具一行式的对照）：
    // 经 RPC 跑一轮，界面上点开「过程」= 每个工具一行；再点开其中一行看详情
    const settled = stack.waitForAgentEvent(sessionId, "agent_settled");
    await stack.rpcCall("agent.send", { sessionId, content: "MULTITOOL please" });
    await settled;
    await page.reload();
    const toggle = page.getByTestId("turn-process-toggle").first();
    await expect(toggle).toBeVisible({ timeout: 60_000 });
    await toggle.click();
    const rows = page.locator('[data-testid^="tool-row-"]');
    await expect(rows).toHaveCount(3, { timeout: 30_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(out, "app-3-turn.png") });
    await shot(page, "app-3-turn--turn.png", "[data-turn-id]");
    // 点开第二行（bash）：详情里能看到命令输出；卡头不重复画
    await rows.nth(1).locator("button").first().click();
    await expect(page.getByText("mock-tool-ran").last()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".tool-row-detail [data-tool-card-header]").first()).toBeHidden();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "app-3-turn-row-open.png") });
    await shot(page, "app-3-turn-row-open--turn.png", "[data-turn-id]");
    // 文件行点一下 = 联动右侧「文件」面板（不是展开）：README.md 在右边打开
    await rows.nth(0).locator("button").first().click();
    await expect(page.getByTestId("workspace-panel-files")).toBeVisible({ timeout: 30_000 });
    const filesBody = page.getByTestId("workspace-panel-files-body");
    await expect(filesBody.getByText("# header project")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "app-3-turn-file-opens-panel.png") });
    // 过程分页（用户 2026-12-02：不要一次性把所有工具全部展开）：13 条命令的一轮，点开只露 10 条 + 「还有 3 个」
    const manySettled = stack.waitForAgentEvent(sessionId, "agent_settled");
    await stack.rpcCall("agent.send", { sessionId, content: "MANYTOOLS please" });
    await manySettled;
    await page.getByTestId("workspace-tab-chat").click();
    await page.reload();
    const lastToggle = page.getByTestId("turn-process-toggle").last();
    await expect(lastToggle).toBeVisible({ timeout: 60_000 });
    await lastToggle.click();
    const lastTurnId = await lastToggle.evaluate((el) => el.closest("[data-turn-id]")?.getAttribute("data-turn-id") ?? "");
    const pagedRows = page.locator(`[data-turn-id="${lastTurnId}"] [data-testid^="tool-row-"]`);
    await expect(pagedRows).toHaveCount(10, { timeout: 30_000 });
    const more = page.getByTestId("turn-more-steps");
    await expect(more).toBeVisible();
    await expect(more).toContainText(/3/);
    await more.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "app-3-turn-paged.png") });
    await more.click();
    await expect(pagedRows).toHaveCount(13, { timeout: 30_000 });
    await expect(page.getByTestId("turn-more-steps")).toHaveCount(0);

    await context.close();
  });
});
