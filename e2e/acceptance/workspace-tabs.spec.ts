/**
 * 工作区页签（第 2 期 PR-E）验收：右上角只留「+」（设置挪到侧栏表头）；聊天区顶上「对话」+ 从「+」加的面板页签，
 * 面板占满内容区；页签可关、关了从「+」恢复；文件页签里点文件在右边预览；有待处理时页签条右侧出「待处理 N」。
 *
 * 隔离 API server + 假模型 + vite（e2e/acceptance/stack.ts），零 token。设了 PI_ACCEPTANCE_EVIDENCE_DIR 就截图。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FINAL_TEXT } from "../../test/helpers/mock-model";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-tabs1";

let stack: AcceptanceStack;

async function screenshot(page: Page, name: string): Promise<void> {
  const dir = process.env.PI_ACCEPTANCE_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name), fullPage: false });
}

/** 聊天区被面板盖住时，App 把它标成 inert（滚动位置、流式都留着，只是不可交互） */
const chatCovered = (page: Page) =>
  page.evaluate(() => Boolean(document.querySelector('[data-testid="chat-input"]')?.closest("[inert]")));

async function addPanel(page: Page, panel: string): Promise<void> {
  await page.getByTestId("workspace-tab-add").click();
  await page.getByTestId(`workspace-tab-option-${panel}`).click();
}

test.describe("工作区页签 · 右上角只留 +", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("加 5 种页签能切能关能恢复；文件页签里点文件在右边看；待处理 N 直达审批", async ({ page }) => {
    test.setTimeout(180_000);
    const projectPath = path.join(stack.api.tmpDir, "tabs-project");
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(path.join(projectPath, "README.md"), "# tabs project\n");
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    await stack.rpcCall("agent.start", {
      sessionId: created.sessionId,
      projectPath,
      sessionPath: created.sessionPath,
    });
    await stack.rpcCall("agent.setPermissionMode", { sessionId: created.sessionId, mode: "yolo" });
    const settled = stack.waitForAgentEvent(created.sessionId, "agent_settled");
    await stack.rpcCall("agent.send", { sessionId: created.sessionId, content: "TOOLCALL please" });
    await settled;

    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${created.sessionId}`);
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(FINAL_TEXT).first()).toBeVisible({ timeout: 60_000 });

    // 顶部是会话头、没有项目页签（第 4 期 PR-I）；设置在侧栏表头
    await expect(page.getByTestId("session-header")).toBeVisible();
    await expect(page.getByTestId("tab-add-project")).toHaveCount(0);
    await expect(page.locator('[data-testid^="tab-close-"]')).toHaveCount(0);
    await expect(page.getByTestId("settings-open-btn")).toBeVisible();
    await expect(page.locator('[data-testid="session-header"] [data-testid="settings-open-btn"]')).toHaveCount(0);
    // 右栏缺省不再常驻
    await expect(page.getByTestId("right-sidebar")).toHaveCount(0);

    // 页签条：只有「对话」（选中）+「+」
    const strip = page.getByTestId("workspace-tabs");
    await expect(strip).toBeVisible();
    await expect(page.getByTestId("workspace-tab-chat")).toHaveAttribute("aria-selected", "true");
    await expect(strip.locator('[role="tab"]')).toHaveCount(1);
    await expect(page.getByTestId("workspace-pending")).toHaveCount(0);
    await screenshot(page, "tabs-1-chat.png");

    // 加 4 种：文件 → 审查 → Git → 状态（没有 Bash 了：工具调用是「过程」里的一行行）
    for (const panel of ["files", "review", "git", "status"]) await addPanel(page, panel);
    await expect(strip.locator('[role="tab"]')).toHaveCount(5);
    for (const panel of ["files", "review", "git", "status"]) {
      await expect(page.getByTestId(`workspace-tab-${panel}`)).toBeVisible();
    }
    // 最后加的是当前：面板占满内容区，聊天区被盖住
    await expect(page.getByTestId("workspace-panel-status")).toBeVisible();
    expect(await chatCovered(page)).toBe(true);
    // 只有当前页签带关闭钮
    await expect(page.getByTestId("workspace-tab-close-status")).toBeVisible();
    await expect(page.getByTestId("workspace-tab-close-git")).toHaveCount(0);
    await screenshot(page, "tabs-2-status.png");

    // 切到文件：左边文件树，点一个文件在右边预览（不盖聊天区）
    await page.getByTestId("workspace-tab-files").click();
    await expect(page.getByTestId("workspace-panel-files")).toBeVisible();
    await expect(page.getByTestId("workspace-tab-close-files")).toBeVisible();
    const filesBody = page.getByTestId("workspace-panel-files-body");
    await expect(filesBody.getByText("README.md")).toBeVisible({ timeout: 30_000 });
    await filesBody.getByText("README.md").click();
    await expect(filesBody.getByText("# tabs project")).toBeVisible({ timeout: 30_000 });
    await screenshot(page, "tabs-3-files.png");

    // 切回「对话」：面板没了，聊天区可交互
    await page.getByTestId("workspace-tab-chat").click();
    await expect(page.getByTestId("workspace-panel-files")).toHaveCount(0);
    expect(await chatCovered(page)).toBe(false);
    await expect(page.getByTestId("workspace-tab-files")).toHaveAttribute("aria-selected", "false");

    // 关掉 Git（先切过去）：回到「对话」，「+」里又能加回来
    await page.getByTestId("workspace-tab-git").click();
    await page.getByTestId("workspace-tab-close-git").click();
    await expect(page.getByTestId("workspace-tab-git")).toHaveCount(0);
    await expect(page.getByTestId("workspace-tab-chat")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("workspace-tab-add").click();
    await expect(page.getByTestId("workspace-tab-option-git")).toBeVisible();
    await page.keyboard.press("Escape");

    // 待处理：权限切回询问，发危险命令 → 页签条右侧「Pending 1」→ 点开审批页签
    await stack.rpcCall("agent.setPermissionMode", { sessionId: created.sessionId, mode: "normal" });
    await page.getByTestId("chat-input").fill("DANGEROUS please");
    await page.getByTestId("chat-input").press("Enter");
    const chip = page.getByTestId("workspace-pending");
    await expect(chip).toBeVisible({ timeout: 60_000 });
    await expect(chip).toContainText(/Pending 1/);
    await chip.click();
    await expect(page.getByTestId("workspace-panel-approvals")).toBeVisible();
    await expect(
      page.getByTestId("workspace-panel-approvals-body").getByText("Confirm command", { exact: true }),
    ).toBeVisible();
    await screenshot(page, "tabs-4-approvals.png");
  });

  test("手机宽度：页签条能横向滚，面板占满内容区，关掉回对话", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const projectPath = path.join(stack.api.tmpDir, "tabs-mobile");
    mkdirSync(projectPath, { recursive: true });
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    await stack.rpcCall("agent.start", {
      sessionId: created.sessionId,
      projectPath,
      sessionPath: created.sessionPath,
    });
    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${created.sessionId}`);
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("workspace-tabs")).toBeVisible();
    await addPanel(page, "status");
    await expect(page.getByTestId("workspace-panel-status")).toBeVisible();
    expect(await chatCovered(page)).toBe(true);
    const box = await page.getByTestId("workspace-panel-status").boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(300);
    await page.getByTestId("workspace-tab-close-status").click();
    await expect(page.getByTestId("workspace-panel-status")).toHaveCount(0);
    expect(await chatCovered(page)).toBe(false);
    await screenshot(page, "tabs-5-mobile.png");
  });
});
