/**
 * 插件 UI 面板（第 4 期 PR-H）验收：一个"用户扩展"（放在隔离 agent 目录的 extensions/ 下、上游自己发现）
 * 声明面板 → 工作区「+」菜单出现「插件面板」组 → 加成页签 → 沙箱 iframe 里的页面能调扩展方法、
 * 被拒绝时会 reject、agent 跑完能收到事件；面板碰不到父窗口和 localStorage。
 *
 * 隔离 API server + 假模型 + vite（e2e/acceptance/stack.ts），零 token。扩展必须在 server 起来之前落盘
 * （启动就预热进程池），所以走 startAcceptanceStack 的 prepareAgentDir。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, copyFileSync } from "node:fs";
import path from "node:path";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-pluginpanel1";
const FIXTURE = path.resolve(__dirname, "fixtures", "acceptance-demo-panel", "index.ts");
const PANEL_ID = "plugin:acceptance-demo:notes";

let stack: AcceptanceStack;
let sessionId = "";

/** 设了 PI_ACCEPTANCE_EVIDENCE_DIR 才截图 */
async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.PI_ACCEPTANCE_EVIDENCE_DIR) return;
  mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, name) });
}

test.describe("插件 UI 面板 · 扩展声明 → 「+」菜单 → 沙箱页签", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({
      token: TOKEN,
      prepareAgentDir: async (agentDir) => {
        const dir = path.join(agentDir, "extensions", "acceptance-demo");
        mkdirSync(dir, { recursive: true });
        copyFileSync(FIXTURE, path.join(dir, "index.ts"));
      },
    });
    const projectPath = path.join(stack.api.tmpDir, "plugin-panel-project");
    mkdirSync(projectPath, { recursive: true });
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    sessionId = created.sessionId;
    await stack.rpcCall("agent.start", { sessionId, projectPath, sessionPath: created.sessionPath });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("the extension's panel shows up in '+', runs sandboxed, calls back into the extension, and gets events", async ({ page }) => {
    test.setTimeout(180_000);
    // server 侧：清单来自这个会话的 agent 真的加载了的扩展
    const listed = await stack.rpcCall<{ panels: Array<{ id: string; title: string; html: string }> }>("ui-panels.list", { sessionId });
    expect(listed.panels.map((p) => p.id)).toEqual([PANEL_ID]);
    expect(listed.panels[0].title).toBe("Demo notes");
    expect(listed.panels[0].html).toContain("Demo notes");
    // 没起 agent 的会话 = 没有面板
    const otherProject = path.join(stack.api.tmpDir, "other");
    mkdirSync(otherProject, { recursive: true });
    const other = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath: otherProject });
    const none = await stack.rpcCall<{ panels: unknown[] }>("ui-panels.list", { sessionId: other.sessionId });
    expect(none.panels).toEqual([]);

    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("workspace-tab-add")).toBeVisible({ timeout: 30_000 });

    // 「+」→「插件面板」组里有它
    await page.getByTestId("workspace-tab-add").click();
    const option = page.getByTestId("workspace-tab-option-plugin-acceptance-demo-notes");
    await expect(option).toBeVisible({ timeout: 15_000 });
    await expect(option).toHaveAttribute("data-kind", "plugin");
    await expect(page.getByTestId("workspace-tab-menu")).toContainText(/Plugin panels|插件面板/);
    await shot(page, "plugin-panels-1-menu.png");

    // 加成页签 → 面板占满内容区 → iframe 起来说 ready
    await option.click();
    const tab = page.getByTestId(`workspace-tab-${PANEL_ID}`);
    await expect(tab).toHaveAttribute("data-kind", "plugin");
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).toContainText("Demo notes");
    const panel = page.getByTestId(`workspace-panel-${PANEL_ID}`);
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(/plugin · sandboxed|插件 · 沙箱/);

    const frame = page.frameLocator('[data-testid="plugin-panel-frame"]');
    await expect(frame.locator('[data-demo="status"]')).toHaveText("ready", { timeout: 30_000 });
    await expect(frame.locator('[data-demo="panel"]')).toContainText(PANEL_ID);
    await expect(frame.locator('[data-demo="panel"]')).toContainText(sessionId);
    await expect(frame.locator('[data-demo="theme"]')).toHaveText(/^(dark|light)$/);

    // 沙箱：碰不到父窗口的 DOM，也碰不到 localStorage
    await expect(frame.locator('[data-demo="parent"]')).toHaveText(/^blocked \(/);
    await expect(frame.locator('[data-demo="storage"]')).toHaveText(/^blocked \(/);

    // 面板 → 扩展方法（经 app → fd 3）
    await frame.locator('[data-demo="input"]').fill("hello panel");
    await frame.locator('[data-demo="echo"]').click();
    await expect(frame.locator('[data-demo="result"]')).toContainText('"upper":"HELLO PANEL"');
    await expect(frame.locator('[data-demo="result"]')).toContainText('"echoed":"hello panel"');
    // 扩展里抛错 → reject（不是一直转圈）
    await frame.locator('[data-demo="fail"]').click();
    await expect(frame.locator('[data-demo="result"]')).toHaveText("error: demo failure", { timeout: 15_000 });
    await shot(page, "plugin-panels-2-panel.png");

    // agent 跑完一轮 → 扩展 panel.emit → 面板收到事件
    const settled = stack.waitForAgentEvent(sessionId, "agent_end", 120_000);
    await stack.rpcCall("agent.send", { sessionId, content: "TOOLCALL please" });
    await settled;
    await expect(frame.locator('[data-demo="log"]')).toContainText('"kind":"settled"', { timeout: 30_000 });
    await shot(page, "plugin-panels-3-event.png");

    // 关掉 → 从「+」能再加回来；面板页签下聊天仍挂着（切回去不丢）
    await page.getByTestId(`workspace-tab-close-${PANEL_ID}`).click();
    await expect(tab).toHaveCount(0);
    await expect(page.getByTestId("workspace-tab-chat")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("workspace-tab-add").click();
    await expect(page.getByTestId("workspace-tab-option-plugin-acceptance-demo-notes")).toBeVisible();
  });
});
