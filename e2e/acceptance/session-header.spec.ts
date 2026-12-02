/**
 * 会话头（第 4 期 PR-I，按原型 v7 renderSession / ctxChips）验收：聊天视图顶部是会话（＋ 新会话 / 标题 /
 * 空间·隔离·机器·智能体·模型·权限·思考 胶囊 / 复制链接 / 置顶），**没有项目页签**。
 * 隔离 API server + 假模型 + vite（e2e/acceptance/stack.ts），零 token。桌面和手机各截一张，和原型并排给用户看。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-sessionheader1";

let stack: AcceptanceStack;
let sessionId = "";
let secondSessionId = "";

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.PI_ACCEPTANCE_EVIDENCE_DIR) return;
  mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, name) });
}

async function openSession(page: Page, id: string): Promise<void> {
  const url = `${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${id}`;
  // 同一个带 hash 的地址再 goto 一次浏览器只当"跳到锚点"、不刷新（首页还开着）——要真打开就 reload
  if (page.url().startsWith(stack.appUrl)) {
    await page.goto(url);
    await page.reload();
  } else {
    await page.goto(url);
  }
  await expect(page.getByTestId("session-header")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
}

test.describe("会话头 · 顶部以会话为单位", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
    const projectPath = path.join(stack.api.tmpDir, "header-project");
    mkdirSync(projectPath, { recursive: true });
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    sessionId = created.sessionId;
    await stack.rpcCall("agent.start", { sessionId, projectPath, sessionPath: created.sessionPath });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
    await stack.rpcCall("agent.setThinkingLevel", { sessionId, level: "medium" });
    await stack.rpcCall("session.rename", { sessionId, sessionPath: created.sessionPath, newName: "Fix the login bug" });

    const otherPath = path.join(stack.api.tmpDir, "other-project");
    mkdirSync(otherPath, { recursive: true });
    const second = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath: otherPath });
    secondSessionId = second.sessionId;
    await stack.rpcCall("session.rename", { sessionId: secondSessionId, sessionPath: second.sessionPath, newName: "Write the release notes" });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("desktop: session header replaces the project tab bar; chips, rename, pin, copy link, ＋", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await openSession(page, sessionId);

    // 没有项目页签了
    await expect(page.getByTestId("session-header")).toBeVisible();
    await expect(page.locator('[data-testid="tab-bar"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="tab-add-project"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="tab-close-"]')).toHaveCount(0);
    // 会话头在最上面，工作区页签在它下面
    const headerBox = (await page.getByTestId("session-header").boundingBox())!;
    const tabsBox = (await page.getByTestId("workspace-tabs").boundingBox())!;
    expect(headerBox.y).toBeLessThan(tabsBox.y);

    // 侧栏照原型 v7（K1）：品牌头 + ＋新会话、搜索框常驻、分段切换、底部一行；老的底部控件（主题 / 模型那坨）没了
    await expect(page.getByTestId("new-session-button")).toContainText(/New chat|新会话/);
    await expect(page.getByTestId("session-search")).toBeVisible();
    await expect(page.getByTestId("sidebar-segment-recent")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("sidebar-machines")).toHaveAttribute("data-online", "1");
    await expect(page.getByTestId("session-sidebar")).not.toContainText(/Theme:|Model:/);
    // 会话列表来自服务端扫描，机器忙时要等一下
    await expect(page.getByTestId(`recent-session-${sessionId}`).getByTestId("session-title")).toHaveText("Fix the login bug", { timeout: 30_000 });

    // 标题 + 六个胶囊（按原型 ctxChips）
    await expect(page.getByTestId("session-header-title")).toHaveText("Fix the login bug");
    await expect(page.getByTestId("session-chip-space")).toContainText("header-project");
    await expect(page.getByTestId("session-chip-machine")).toContainText(/This Mac|本机/);
    await expect(page.getByTestId("session-chip-agent")).toContainText(/Default|默认/);
    await expect(page.getByTestId("session-chip-model")).toContainText(/mock/i);
    await expect(page.getByTestId("session-chip-permission")).toContainText(/Allow all|全部允许/);
    // 思考等级：假模型没有 reasoning，运行时只会报 off——这里只断言胶囊存在且有值（level 由模型能力决定）
    await expect(page.getByTestId("session-chip-thinking")).toContainText(/\S+/);
    await expect(page.getByTestId("session-chip-isolated")).toHaveCount(0);

    // 模型胶囊能点开（换模型走左栏底部同一套逻辑）
    await page.getByTestId("session-chip-model").click();
    await expect(page.locator("[data-model-picker-dropdown]")).toBeVisible();
    // 再点一下胶囊收起（截图时别挡着）；ModelPickerButton 把 200ms 内的连点并成一次，先等一下
    await page.waitForTimeout(300);
    await page.getByTestId("session-chip-model").click();
    await expect(page.locator("[data-model-picker-dropdown]")).toHaveCount(0);

    // 复制链接 = 当前页面地址 + #/s/<id>
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("session-header-copy-link").click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${stack.appUrl}/?token=${TOKEN}#/s/${sessionId}`);

    // 置顶 → 刷新还在
    const pin = page.getByTestId("session-header-pin");
    await expect(pin).toHaveAttribute("data-pinned", "false");
    await pin.click();
    await expect(pin).toHaveAttribute("data-pinned", "true");

    // 点标题改名 → 侧栏行同步
    await page.getByTestId("session-header-title").click();
    const input = page.getByTestId("session-header-title-input");
    await expect(input).toHaveValue("Fix the login bug");
    await input.fill("Login bug — fixed");
    await input.press("Enter");
    await expect(page.getByTestId("session-header-title")).toHaveText("Login bug — fixed");
    await expect(page.getByTestId(`recent-session-${sessionId}`)).toContainText("Login bug — fixed");
    await shot(page, "session-header-1-desktop.png");

    // ＋ 新会话 → 首页，机器 / 空间继承当前会话（继承态的空间胶囊文案是「沿用当前会话的空间」）
    await page.getByTestId("session-header-new").click();
    await expect(page.getByTestId("home-view")).toBeVisible();
    await expect(page.getByTestId("home-chip-space")).toContainText(/Current session's space|沿用/);

    // 刷新回到上次活跃的会话（不是回到某个项目 tab），置顶也还在
    await openSession(page, sessionId);
    await page.reload();
    await expect(page.getByTestId("session-header")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("session-header-title")).toHaveText("Login bug — fixed");
    await expect(page.getByTestId("session-header-pin")).toHaveAttribute("data-pinned", "true");
  });

  test("reload lands on the last active session across projects", async ({ page }) => {
    test.setTimeout(120_000);
    await openSession(page, sessionId);
    // 从侧栏切到另一个项目里的会话，再刷新：还停在它上面
    await page.getByTestId(`recent-session-${secondSessionId}`).click();
    await expect(page.getByTestId("session-header-title")).toHaveText("Write the release notes");
    await expect(page.getByTestId("session-chip-space")).toContainText("other-project");
    await page.reload();
    await expect(page.getByTestId("session-header")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("session-header-title")).toHaveText("Write the release notes");
  });

  test("mobile: header stays one row, chips scroll sideways, ＋ reachable", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await openSession(page, sessionId);
    const box = (await page.getByTestId("session-header").boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(390);
    expect(box.height).toBeLessThanOrEqual(48);
    await expect(page.getByTestId("session-header-new")).toBeVisible();
    await expect(page.getByTestId("session-chip-machine")).toBeVisible();
    await expect(page.locator('[data-testid="tab-add-project"]')).toHaveCount(0);
    await shot(page, "session-header-2-mobile.png");
  });
});
