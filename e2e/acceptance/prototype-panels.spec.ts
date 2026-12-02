/**
 * 原型对照截图 · 面板（第 4 期 K5）：zh-CN、1280×720 下把「＋」里能加的每个面板各截一张，
 * 和 docs/ui/prototypes/session-first-home/index.html 的面板（evidence/shoot-prototype.mjs 的 proto-6-panel-*）并排看。
 * 设了 PI_ACCEPTANCE_EVIDENCE_DIR 才截；隔离 server + 假模型，零 token。
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-panels1";
let stack: AcceptanceStack;

// 没有 bash 了（第 4 期 K6）：工具调用是「过程」里的一行行
const PANELS = ["files", "review", "git", "status", "automations", "plugins"] as const;

async function shot(page: Page, name: string, selector?: string): Promise<void> {
  const dir = process.env.PI_ACCEPTANCE_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const target = selector ? page.locator(selector).first() : page;
  await target.screenshot({ path: path.join(dir, name) }).catch(() => {});
  // 整窗也留一张（和原型的整窗截图配对看：用户要的是「原型 vs 现在」，不是改前改后）
  if (selector) await page.screenshot({ path: path.join(dir, name.replace(/\.png$/, "") + "--full.png") }).catch(() => {});
}

async function addPanel(page: Page, panel: string): Promise<void> {
  await page.getByTestId("workspace-tab-add").click();
  await page.getByTestId(`workspace-tab-option-${panel}`).click();
  await expect(page.getByTestId(`workspace-panel-${panel}`)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
}

test.describe("原型对照截图 · 面板", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
    const projectPath = path.join(stack.api.tmpDir, "panels-project");
    mkdirSync(path.join(projectPath, "src"), { recursive: true });
    // Git 面板要有东西看（照原型 v7 的样子：3 次提交 + 改动 / 新增 / 暂存各一些）。每次提交都得有真实改动，
    // 不然 git commit 报 nothing to commit（2026-12-03 第一次跑就栽在这）
    const git = (...args: string[]) => execFileSync("git", args, { cwd: projectPath, stdio: "pipe" });
    const gc = (...args: string[]) =>
      git("-c", "user.name=acceptance", "-c", "user.email=acceptance@example.com", ...args);
    const write = (rel: string, content: string) => writeFileSync(path.join(projectPath, rel), content);
    git("init", "-q", "-b", "main");
    write("README.md", "# panels project\n");
    gc("add", ".");
    gc("commit", "-q", "-m", "init: panels project");
    write("src/main.ts", "export const answer = 42;\n");
    gc("add", ".");
    gc("commit", "-q", "-m", "feat: session-first home prototype v3");
    write("README.md", "# panels project\n\n第二个文件在 src/ 里。\n");
    gc("add", ".");
    gc("commit", "-q", "-m", "docs(ui): session-first home prototype v4");
    // 工作区：改 2 个（一个暂存）、新增 1 个未跟踪——文件行要显示状态字母 + 等宽完整路径
    write("README.md", "# panels project\n\n第二个文件在 src/ 里。\n\n改过一行。\n");
    write("src/main.ts", "export const answer = 43;\n");
    gc("add", "src/main.ts");
    write("src/run.ts", "export const run = true;\n");
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("every panel (zh-CN, 1280x720)", async ({ browser }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 720 } });
    await context.addInitScript(() => {
      try {
        localStorage.setItem("pi-language", "zh-CN");
      } catch {
        /* ignore */
      }
    });
    const page = await context.newPage();
    const projectPath = path.join(stack.api.tmpDir, "panels-project");
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    const sessionId = created.sessionId;
    await stack.rpcCall("agent.start", { sessionId, projectPath, sessionPath: created.sessionPath });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
    await stack.rpcCall("session.rename", { sessionId, sessionPath: created.sessionPath, newName: "把首页改成点一下就能聊" });
    // 一轮带工具调用的对话：Bash 面板 / 审查面板里才有东西
    const settled = stack.waitForAgentEvent(sessionId, "agent_settled");
    await stack.rpcCall("agent.send", { sessionId, content: "TOOLCALL please" });
    await settled;

    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await page.reload();
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(800);

    for (const panel of PANELS) {
      await addPanel(page, panel);
      if (panel === "git") {
        // K8 照原型：头部有「提交」「推送」文字键 + 领先/落后；文件行 = 状态字母 + 等宽完整路径；提交列表默认展开
        const gp = page.getByTestId("workspace-panel-git");
        await expect(gp.getByTestId("git-commit-button")).toContainText("提交");
        await expect(gp.getByTestId("git-push-button")).toContainText("推送");
        await expect(gp.getByTestId("git-ahead-behind")).toContainText("领先");
        await expect(gp.getByTestId("git-file-row").first()).toContainText(/^[MADRC?]/);
        await expect(gp.getByTestId("git-file-row").filter({ hasText: "README.md" }).first()).toBeVisible();
        await expect(gp.getByTestId("git-commits-toggle")).toHaveAttribute("aria-expanded", "true");
        await expect(gp.getByTestId("git-commit-row")).toHaveCount(3);
        await expect(gp.getByTestId("git-commit-hash").first()).toHaveText(/^\w{7,}$/);
        await expect(gp).not.toContainText("Staged Changes");
      }
      if (panel === "status") {
        // K9 照原型：顶部先给 4 行摘要（模型 / 扩展 / MCP / 机器），细节分区照旧在下面
        const sp = page.getByTestId("workspace-panel-status");
        await expect(sp.getByTestId("status-summary")).toBeVisible();
        await expect(sp.getByTestId("status-summary-model")).toContainText("mock");
        await expect(sp.getByTestId("status-summary-extensions")).toContainText(/\d/);
        await expect(sp.getByTestId("status-summary-machine")).toContainText("本机");
      }
      if (panel === "plugins") {
        // K10 照原型：独立扩展卡片 + 开关，不再借用资源面板；不按路径猜「项目级」
        const pp = page.getByTestId("workspace-panel-plugins");
        await expect(pp.getByTestId("plugins-panel")).toBeVisible();
        await expect(pp.locator('[data-testid^="plugin-card-"]').first()).toBeVisible({ timeout: 30_000 });
        await expect(pp).not.toContainText("项目级");
      }
      await shot(page, `app-4-panel-${panel}.png`, `[data-testid="workspace-panel-${panel}"]`);
    }
    // 侧栏「分组」段（和原型的分组视图配对）
    await page.getByTestId("workspace-tab-chat").click();
    await page.getByTestId("sidebar-segment-groups").click();
    await page.waitForTimeout(400);
    await shot(page, "app-6-groups.png");
    await page.getByTestId("sidebar-segment-recent").click();
    // 文件面板：点一个文件，右边看内容
    await page.getByTestId("workspace-tab-files").click();
    const filesBody = page.getByTestId("workspace-panel-files-body");
    await filesBody.getByText("README.md").click();
    await expect(filesBody.getByText("panels project")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shot(page, "app-4-panel-files-open.png", '[data-testid="workspace-panel-files"]');

    // 审批面板：权限切回询问，发危险命令 → 「待处理」
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "normal" });
    await page.getByTestId("workspace-tab-chat").click();
    await page.getByTestId("chat-input").fill("DANGEROUS please");
    await page.getByTestId("chat-input").press("Enter");
    const chip = page.getByTestId("workspace-pending");
    await expect(chip).toBeVisible({ timeout: 60_000 });
    await chip.click();
    await expect(page.getByTestId("workspace-panel-approvals")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(500);
    await shot(page, "app-4-panel-approvals.png", '[data-testid="workspace-panel-approvals"]');

    // 设置页：默认页 + 模型 / 档位 / MCP / 机器 / 默认空间 / 配置层级 / 插件 / 外部 Agent（和原型的设置页配对）
    await page.getByTestId("settings-open-btn").click();
    await expect(page.getByTestId("settings-panel")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shot(page, "app-5-settings.png");
    // K7 起设置是单级导航（settings-tab-*），没有分组层
    const settingsPages = ["models", "tiers", "mcp", "machines", "space", "config", "resources", "external"];
    for (const tab of settingsPages) {
      await page.getByTestId(`settings-tab-${tab}`).click();
      await page.waitForTimeout(400);
      await shot(page, `app-5-settings-${tab}.png`);
    }
    await page.keyboard.press("Escape");
    await context.close();

    // 手机：会话视图 + 首页（和原型的手机视图配对）
    const mobile = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await mobile.addInitScript(() => {
      try {
        localStorage.setItem("pi-language", "zh-CN");
      } catch {
        /* ignore */
      }
    });
    const mpage = await mobile.newPage();
    await mpage.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await mpage.reload();
    await expect(mpage.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await mpage.waitForTimeout(800);
    await shot(mpage, "app-7-mobile-session.png");
    await mpage.getByTestId("session-header-new").click();
    await expect(mpage.getByTestId("home-view")).toBeVisible({ timeout: 30_000 });
    await mpage.waitForTimeout(800);
    await shot(mpage, "app-7-mobile-home.png");
    await mobile.close();
  });
});
