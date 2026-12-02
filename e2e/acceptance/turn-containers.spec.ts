/**
 * 一问一答（第 2 期 PR-D）验收：一轮 = 用户 + 一个助手容器；中间步骤折进「过程」；状态标签；更早的轮默认折起。
 *
 * 隔离 API server + 假模型 + vite（e2e/acceptance/stack.ts），零 token。设了 PI_ACCEPTANCE_EVIDENCE_DIR 就截图。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { FINAL_TEXT } from "../../test/helpers/mock-model";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-turns1";

let stack: AcceptanceStack;

async function screenshot(page: Page, name: string): Promise<void> {
  const dir = process.env.PI_ACCEPTANCE_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name), fullPage: false });
}

/** 经 RPC 建会话并跑一轮（权限先切到 yolo，bash 工具调用才不会卡在审批上） */
async function seedTurn(projectPath: string, text: string): Promise<string> {
  const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
  await stack.rpcCall("agent.start", {
    sessionId: created.sessionId,
    projectPath,
    sessionPath: created.sessionPath,
  });
  await stack.rpcCall("agent.setPermissionMode", { sessionId: created.sessionId, mode: "yolo" });
  const settled = stack.waitForAgentEvent(created.sessionId, "agent_settled");
  await stack.rpcCall("agent.send", { sessionId: created.sessionId, content: text });
  await settled;
  return created.sessionId;
}

test.describe("一问一答 · 轮容器", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("一轮只有一个助手容器；「过程」点开才看到工具卡；状态标签跟着运行走；更早的轮折起", async ({ page }) => {
    test.setTimeout(180_000);
    const projectPath = path.join(stack.api.tmpDir, "turns-project");
    mkdirSync(projectPath, { recursive: true });
    // 第一轮：模型调一次 bash，然后收尾
    const sessionId = await seedTurn(projectPath, "TOOLCALL please");

    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    const chat = page.locator('[data-testid="chat-input"]');
    await expect(chat).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(FINAL_TEXT).first()).toBeVisible({ timeout: 60_000 });

    // 一轮 = 一个助手卡片；中间那条（工具调用）折在「过程」里
    const turnIds = await page.locator("[data-turn-id]").evaluateAll((els) =>
      Array.from(new Set(els.map((el) => el.getAttribute("data-turn-id")))),
    );
    expect(turnIds.length, "one turn in this session").toBe(1);
    const turnSelector = `[data-turn-id="${turnIds[0]}"]`;
    // 轮里的卡片：用户 1 张 + 助手 **1 张**（中间那条工具调用消息折在「过程」里，整行不渲染）
    const cards = page.locator(`${turnSelector} [data-msg-card-id]`);
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText("TOOLCALL please");
    await expect(page.locator(`${turnSelector} [data-testid="turn-process-toggle"]`)).toContainText(
      /Process · 1 steps · ran 1/,
    );
    // 工具卡现在不在 DOM 里（整行不渲染），不是 CSS 藏起来的
    await expect(page.getByText("mock-tool-ran")).toHaveCount(0);
    // 一轮一个 π：助手卡不画自己的"Assistant ▾ 时间"头，头在轮容器上（π + 过程开关 + 时间）
    await expect(page.locator(`${turnSelector} [data-testid="turn-avatar"]`)).toHaveCount(1);
    await expect(page.locator(`${turnSelector} [data-msg-card-id][data-chrome="body"]`)).toHaveCount(1);
    await expect(page.locator(`${turnSelector} [data-msg-card-id][data-chrome="body"]`)).not.toContainText(
      /Assistant/,
    );
    await expect(page.locator(`${turnSelector} [data-testid="turn-header"]`)).toContainText(/mock\/mock-1|mock-1/);
    await screenshot(page, "turn-1-collapsed.png");
    // 聊天区要撑满内容区：输入框贴着底（2026-12-01 PR-E 回归过一次——聊天区缩成半截、下面一片空）
    const viewportHeight = page.viewportSize()?.height ?? 720;
    const inputBox = await chat.boundingBox();
    expect(inputBox, "composer is laid out").not.toBeNull();
    expect((inputBox?.y ?? 0) + (inputBox?.height ?? 0)).toBeGreaterThan(viewportHeight - 120);

    // 点「过程」→ 中间那条助手消息出现，带 bash 工具卡（输出那一行是可见的；命令那一段在卡片的 Input 里默认收着）
    await page.locator(`${turnSelector} [data-testid="turn-process-toggle"]`).click();
    await expect(cards).toHaveCount(3);
    await expect(page.locator(`${turnSelector} [data-testid="turn-process-toggle"]`)).toHaveAttribute("aria-expanded", "true");
    // 第 4 期 K6（工具一行式）：每个工具一行「Ran · print a marker string」，输出要点开那一行才看得到
    const toolRow = page.locator(`${turnSelector} [data-testid^="tool-row-"]`).first();
    await expect(toolRow).toBeVisible();
    await expect(toolRow).toContainText(/Ran/);
    await expect(toolRow).toContainText("print a marker string");
    await expect(page.getByText("mock-tool-ran")).toHaveCount(0);
    await toolRow.locator("button").first().click();
    await expect(page.getByText("mock-tool-ran").last()).toBeVisible();
    // 展开后头像跟到第一条中间消息上面，整轮仍然只有一个 π
    await expect(page.locator(`${turnSelector} [data-testid="turn-avatar"]`)).toHaveCount(1);
    await expect(page.locator(`${turnSelector} [data-msg-card-id][data-chrome="body"]`)).toHaveCount(2);
    await screenshot(page, "turn-2-expanded.png");
    // 再点收起
    await page.locator(`${turnSelector} [data-testid="turn-process-toggle"]`).click();
    await expect(cards).toHaveCount(2);

    // 第二轮（在界面上发）：跑的时候容器头部是 Running，跑完标签消失（SLOW 流 25 个 tok<n> 片）
    await chat.fill("SLOW:25 while this runs");
    await chat.press("Enter");
    await expect(page.getByTestId("turn-status-running").last()).toBeVisible({ timeout: 30_000 });
    await screenshot(page, "turn-2b-running.png");
    await expect(page.getByText(/tok24/).last()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("turn-status-running")).toHaveCount(0, { timeout: 30_000 });

    // 第三轮：权限切回询问，危险命令 → 容器头部黄色「Awaiting approval」
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "normal" });
    await chat.fill("DANGEROUS please");
    await chat.press("Enter");
    await expect(page.getByTestId("turn-status-waiting").last()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("turn-status-waiting").last()).toContainText(/Awaiting approval/);
    await screenshot(page, "turn-3-waiting.png");

    // 三轮了：更早的轮（第 1 轮）默认折起，点按钮才出来（侧栏行标题也是这句话，所以只数消息卡片）
    const fold = page.getByTestId("turn-older-fold");
    await expect(fold).toBeVisible();
    await expect(fold).toContainText(/Previous 1 turns/);
    const firstUserCard = page.locator("[data-msg-card-id]", { hasText: "TOOLCALL please" });
    await expect(firstUserCard).toHaveCount(0);
    await fold.click();
    await expect(firstUserCard).toHaveCount(1);
    await expect(firstUserCard).toBeVisible();
    await expect(page.locator("[data-msg-card-id]", { hasText: FINAL_TEXT }).first()).toBeVisible();
    await expect(fold).toContainText(/Collapse the 1 earlier turns/);
    await screenshot(page, "turn-4-older-open.png");
  });
});
