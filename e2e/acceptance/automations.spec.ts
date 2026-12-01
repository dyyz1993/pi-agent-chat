/**
 * 自动化面板（第 3 期 PR-F）验收：从页签条「+」加「自动化」→ 新建一个定时任务 → 行出现 → **刷新页面还在**
 * （以前新建的任务根本不落盘、列表也永远加载不出来）→ 暂停 → 刷新还是暂停 → 改名 → 删除要确认 → 刷新也没了。
 *
 * 隔离 API server + 假模型 + vite（e2e/acceptance/stack.ts），零 token；直接核对隔离 agent 目录里的 settings.json。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-automation1";

let stack: AcceptanceStack;
let sessionId = "";

const rows = (page: Page) => page.locator('[data-testid^="automation-panel-row-"]');

function settingsLoops(): Array<{ name: string; enabled: boolean }> {
  const file = JSON.parse(readFileSync(path.join(stack.api.agentDir, "settings.json"), "utf8")) as {
    loopScheduler?: { loops?: Array<{ name: string; enabled: boolean }> };
  };
  return file.loopScheduler?.loops ?? [];
}

async function openAutomations(page: Page): Promise<void> {
  const url = `${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`;
  // 同一个带 hash 的 URL 再 goto 一次浏览器只当"跳到锚点"、不刷新；要真刷新就用 reload()
  if (page.url().startsWith(stack.appUrl)) await page.reload();
  else await page.goto(url);
  await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("workspace-tab-add")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  await page.getByTestId("workspace-tab-add").click();
  await page.getByTestId("workspace-tab-option-automations").click();
  await expect(page.getByTestId("workspace-panel-automations")).toBeVisible();
}

test.describe("自动化面板 · 新建要落盘", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
    const projectPath = path.join(stack.api.tmpDir, "automation-project");
    mkdirSync(projectPath, { recursive: true });
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    sessionId = created.sessionId;
    await stack.rpcCall("agent.start", {
      sessionId,
      projectPath,
      sessionPath: created.sessionPath,
    });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("create → row → reload keeps it → pause → reload keeps pause → rename → delete → reload gone", async ({ page }) => {
    test.setTimeout(180_000);
    await openAutomations(page);
    await expect(page.getByTestId("automation-panel")).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByTestId("automation-panel")).toContainText(/No automations yet|还没有自动化/);

    // 新建：名称 + 预设「每小时」+ 提示词 + 投递方式
    await page.getByTestId("automation-new").click();
    await expect(page.getByTestId("automation-form")).toBeVisible();
    await page.getByTestId("automation-form-save").click();
    await expect(page.getByTestId("automation-form-error")).toContainText(/Give it a name|先起个名字/);
    await page.getByTestId("automation-form-name").fill("hourly log check");
    await page.getByTestId("automation-preset-hourly").click();
    await expect(page.getByTestId("automation-form-cron")).toHaveValue("0 * * * *");
    await page.getByTestId("automation-form-prompt").fill("Check the build logs and summarize failures");
    await page.getByTestId("automation-form-deliver-steer").click();
    await page.getByTestId("automation-form-save").click();

    const row = rows(page).first();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(row).toContainText("hourly log check");
    await expect(row).toContainText(/Hourly at :0|每小时第 0 分/);
    await expect(row).toHaveAttribute("data-state", "ok");
    await expect(page.getByTestId("automation-form")).toHaveCount(0);
    // 证据截图（设了目录才截）
    if (process.env.PI_ACCEPTANCE_EVIDENCE_DIR) {
      mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, "automations-1-created.png"),
      });
    }

    // 落盘了：settings.json 里有它
    await expect.poll(() => settingsLoops().map((l) => l.name)).toEqual(["hourly log check"]);
    expect(settingsLoops()[0].enabled).toBe(true);

    // 刷新页面：任务还在（以前到这一步就没了）
    await openAutomations(page);
    const rowAfterReload = rows(page).first();
    await expect(rowAfterReload).toBeVisible({ timeout: 30_000 });
    await expect(rowAfterReload).toContainText("hourly log check");

    // 暂停 → 行状态变「已暂停」→ 刷新还是暂停
    await page.locator('[data-testid^="automation-panel-toggle-"]').first().click();
    await expect(rowAfterReload).toHaveAttribute("data-state", "off", { timeout: 15_000 });
    // 行是乐观更新的；settings.json 落盘在 RPC 之后——轮询等它
    await expect.poll(() => settingsLoops()[0]?.enabled).toBe(false);
    await openAutomations(page);
    await expect(rows(page).first()).toHaveAttribute("data-state", "off", { timeout: 30_000 });

    // 编辑：改名字
    await page.locator('[data-testid^="automation-panel-edit-"]').first().click();
    await expect(page.getByTestId("automation-form-name")).toHaveValue("hourly log check");
    await page.getByTestId("automation-form-name").fill("hourly log check v2");
    await page.getByTestId("automation-form-save").click();
    await expect(rows(page).first()).toContainText("hourly log check v2", { timeout: 30_000 });
    await expect.poll(() => settingsLoops().map((l) => l.name)).toEqual(["hourly log check v2"]);

    // 删除要确认 → 刷新也没了
    await page.locator('[data-testid^="automation-panel-delete-"]').first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Delete|删除/ }).click();
    await expect(rows(page)).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => settingsLoops()).toEqual([]);
    await openAutomations(page);
    await expect(rows(page)).toHaveCount(0);
  });
});
