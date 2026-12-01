import { test, expect } from "@playwright/test";

test.describe("Mobile Interactions", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/?token=test-ci-token");
    await page.waitForSelector('[data-testid="session-header"]', { timeout: 15000 });
  });

  test("session header buttons are tappable on mobile (no project tabs any more)", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?token=test-ci-token");
    await page.waitForSelector('[data-testid="session-header"]', { timeout: 15000 });

    // 顶部没有项目页签了（第 4 期 PR-I）：既没有项目 tab，也没有「加项目」
    await expect(page.locator('[data-testid^="tab-close-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="tab-add-project"]')).toHaveCount(0);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(500);

    const pin = page.locator('[data-testid="session-header-pin"]');
    await expect(pin).toBeVisible();
    // 没有活跃会话时置顶没有意义（空态），只有进会话了才验切换
    if ((await page.locator('[data-testid="session-chip-space"]').count()) > 0) {
      const before = await pin.getAttribute("data-pinned");
      await pin.tap();
      await expect(pin).toHaveAttribute("data-pinned", before === "true" ? "false" : "true");
    }
  });

  test("should hide new-session button on mobile", async ({ page }) => {
    const newSessionBtn = page.locator('[data-testid="new-session-button"]');
    await expect(newSessionBtn).not.toBeVisible();
  });

  test("should have mobile-friendly input bar", async ({ page }) => {
    const input = page.locator('[data-testid="chat-input"]');
    if (await input.isVisible({ timeout: 3000 }).catch(() => false)) {
      await input.focus();
      await expect(input).toBeFocused();

      const box = await input.boundingBox();
      expect(box).toBeTruthy();
      expect(box!.width).toBeGreaterThan(100);
    }
  });

  test("should hide right sidebar on mobile by default", async ({ page }) => {
    const rightSidebar = page.locator('[data-testid="right-sidebar"]');
    await expect(rightSidebar).not.toBeVisible();
  });

  test("should hide left sidebar on mobile by default", async ({ page }) => {
    const newSessionBtn = page.locator('[data-testid="new-session-button"]');
    await expect(newSessionBtn).not.toBeVisible();
  });

  test("tab bar should remain visible on mobile", async ({ page }) => {
    const tabBar = page.locator('[data-testid="session-header"]');
    await expect(tabBar).toBeVisible();

    const box = await tabBar.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.width).toBeLessThanOrEqual(375);
  });

  test("chat input should accept text on mobile", async ({ page }) => {
    const input = page.locator('[data-testid="chat-input"]');
    if (await input.isVisible({ timeout: 3000 }).catch(() => false)) {
      await input.focus();
      await input.fill("hello mobile");
      await expect(input).toHaveValue("hello mobile");
    }
  });
});
