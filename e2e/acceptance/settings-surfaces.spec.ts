/**
 * 设置面补齐（第 3 期 PR-G）验收，走真实 RPC（隔离 server + vite，零 token 消耗）：
 *   ① 机器：添加 → 落盘（project.listSshProfiles 查得到）→ 测试连接（端口 1 必拒绝）→ 编辑 → 删除要确认
 *   ② 默认空间根目录：手填保存 → RPC 查得到
 *   ③ 扩展与资源：首页没有会话布局时面板入口禁用；跳「网络」/「外部 Agent」能用
 *   ④ 外部 Agent：片段里 token 只是占位符，真 token 不出现在页面上
 *   ⑤ 进了会话：从设置一键打开「插件」面板
 *   ⑥ 档位标签是文案不是 i18n key
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { startAcceptanceStack, type AcceptanceStack } from "./stack";

const TOKEN = "acceptance-e2e-token-settings1";

let stack: AcceptanceStack;
let sessionId = "";

const machineRows = (page: Page) => page.locator('[data-testid^="machines-row-"]');

async function openHome(page: Page): Promise<void> {
  await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/`);
  await expect(page.getByTestId("settings-open-btn")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("settings-open-btn").click();
  await expect(page.getByTestId("settings-panel")).toBeVisible();
}

async function gotoTab(page: Page, group: string, tab: string): Promise<void> {
  await page.getByTestId(`settings-group-${group}`).click();
  await page.getByTestId(`settings-tab-${tab}`).click();
  await expect(page.getByTestId(`settings-tab-${tab}`)).toHaveAttribute("aria-current", "page");
}

/** 设了 PI_ACCEPTANCE_EVIDENCE_DIR 才截图（留证据） */
async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.PI_ACCEPTANCE_EVIDENCE_DIR) return;
  mkdirSync(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: path.join(process.env.PI_ACCEPTANCE_EVIDENCE_DIR, name) });
}

test.describe("设置面 · 机器 / 默认空间 / 资源入口 / 外部 Agent", () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    stack = await startAcceptanceStack({ token: TOKEN });
  });

  test.afterAll(async () => {
    await stack?.stop();
  });

  test("machines: add → persisted → test (refused) → edit → delete with confirmation", async ({ page }) => {
    test.setTimeout(120_000);
    await openHome(page);
    await gotoTab(page, "workspace", "machines");
    await expect(page.getByTestId("settings-machines")).toBeVisible();
    await expect(page.getByTestId("settings-machines")).toContainText(/No machines yet|还没有添加机器/);

    // 校验：没名字就报错
    await page.getByTestId("machines-add").click();
    await page.getByTestId("machines-form-save").click();
    await expect(page.getByTestId("machines-error")).toContainText(/Give this machine a name|先给这台机器起个名字/);
    // 通用按钮文案走 common 命名空间（以前英文界面下这里是中文「取消 / 保存」）
    await expect(page.getByTestId("machines-form-cancel")).toHaveText("Cancel");
    await expect(page.getByTestId("machines-form-save")).toHaveText("Save");

    await page.getByTestId("machines-form-name").fill("ci box");
    await page.getByTestId("machines-form-host").fill("127.0.0.1");
    await page.getByTestId("machines-form-sshargs").fill("-p 1 -o BatchMode=yes -o ConnectTimeout=3");
    await page.getByTestId("machines-form-save").click();

    const row = machineRows(page).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("ci box");
    await expect(row).toContainText("127.0.0.1");
    await expect(row).toContainText("-p 1 -o BatchMode=yes -o ConnectTimeout=3");
    await expect(page.getByTestId("machines-form")).toHaveCount(0);

    // 落盘：server 的配置里有它，ssh 参数是数组
    const listed = await stack.rpcCall<{ profiles: Array<{ id: string; name: string; host: string; sshArgs?: string[] }> }>(
      "project.listSshProfiles",
      {},
    );
    expect(listed.profiles).toHaveLength(1);
    expect(listed.profiles[0]).toMatchObject({ name: "ci box", host: "127.0.0.1" });
    expect(listed.profiles[0].sshArgs).toEqual(["-p", "1", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3"]);
    const id = listed.profiles[0].id;

    // 测试连接：端口 1 没人听 → 必拒绝，结果行要显示出来（不是假成功）
    await page.getByTestId(`machines-test-${id}`).click();
    const result = page.getByTestId(`machines-test-result-${id}`);
    await expect(result).toHaveAttribute("data-ok", "false", { timeout: 45_000 });
    await shot(page, "settings-0-machines.png");

    // 编辑
    await page.getByTestId(`machines-edit-${id}`).click();
    await expect(page.getByTestId("machines-form-name")).toHaveValue("ci box");
    await page.getByTestId("machines-form-name").fill("ci box 2");
    await page.getByTestId("machines-form-save").click();
    await expect(machineRows(page).first()).toContainText("ci box 2", { timeout: 15_000 });

    // 删除要确认（设置面板自己也是 role=dialog，所以要按 testid 认确认框）
    await page.getByTestId(`machines-delete-${id}`).click();
    await expect(machineRows(page)).toHaveCount(1);
    const dialog = page.getByTestId("machines-delete-dialog");
    await expect(dialog).toBeVisible();
    // 英文界面下按钮文案不能混进中文（common 命名空间的 delete）
    await expect(dialog.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(machineRows(page)).toHaveCount(0, { timeout: 15_000 });
    const after = await stack.rpcCall<{ profiles: unknown[] }>("project.listSshProfiles", {});
    expect(after.profiles).toEqual([]);
  });

  test("default space root: typed path is saved and reported back", async ({ page }) => {
    test.setTimeout(90_000);
    await openHome(page);
    await gotoTab(page, "workspace", "project");
    await expect(page.getByTestId("settings-default-space-configured")).toContainText(/Not set|未设置/, { timeout: 15_000 });

    const root = path.join(stack.api.tmpDir, "space-root");
    await page.getByTestId("settings-default-space-edit").click();
    await page.getByTestId("settings-default-space-input").fill(root);
    await page.getByTestId("settings-default-space-save").click();
    await expect(page.getByTestId("settings-default-space-configured")).toHaveText(root, { timeout: 15_000 });
    await expect(page.getByTestId("settings-default-space-resolved")).toContainText(root);

    const got = await stack.rpcCall<{ dir: string | null; resolved: string }>("project.getDefaultSpaceDir", {});
    expect(got.dir).toBe(root);
    expect(got.resolved.startsWith(root)).toBe(true);
  });

  test("resources entries: panel jumps need a session layout; tab jumps work; token stays a placeholder", async ({ page }) => {
    test.setTimeout(90_000);
    await openHome(page);
    await gotoTab(page, "workspace", "resources");
    await expect(page.getByTestId("settings-resources-layers")).toBeVisible();
    // 首页没有会话布局：面板入口禁用并说明原因
    const layersBtn = page.getByTestId("settings-resources-open-layers");
    await expect(layersBtn).toBeDisabled();
    await expect(layersBtn).toContainText(/Open a session first|先进一个会话/);

    // 跳「网络」
    await page.getByTestId("settings-resources-open-preview").click();
    await expect(page.getByTestId("settings-tab-network")).toHaveAttribute("aria-current", "page");
    // 跳「外部 Agent」
    await gotoTab(page, "connection", "external");
    await expect(page.getByTestId("settings-external")).toBeVisible();
    await expect(page.getByTestId("settings-external-mcp")).toContainText("<AUTH_TOKEN>");
    await expect(page.getByTestId("settings-external-mcp")).toContainText("cli/mcp-server.mjs");
    await expect(page.getByTestId("settings-external-cli")).toContainText("PI_CHAT_TOKEN=<AUTH_TOKEN>");
    await expect(page.getByTestId("settings-external-wsurl")).toContainText("ws://");
    // 真 token 不出现在设置面上
    await expect(page.getByTestId("settings-external")).not.toContainText(TOKEN);
    await shot(page, "settings-2-external-agents.png");

    // 档位标签是文案（以前显示的是 tierFast 这种 key）
    await gotoTab(page, "agent", "models");
    await expect(page.getByTestId("settings-panel")).toContainText(/Fast|快/);
    await expect(page.getByTestId("settings-panel")).not.toContainText("tierFast");
  });

  test("in a session: settings opens the plugins panel as a workspace tab", async ({ page }) => {
    test.setTimeout(180_000);
    const projectPath = path.join(stack.api.tmpDir, "settings-project");
    mkdirSync(projectPath, { recursive: true });
    const created = await stack.rpcCall<{ sessionId: string; sessionPath: string }>("session.create", { projectPath });
    sessionId = created.sessionId;
    // 「插件」面板里列的是这个会话实际加载的扩展 / 资源（__host 通道），要把 agent 拉起来才有内容
    await stack.rpcCall("agent.start", {
      sessionId,
      projectPath,
      sessionPath: created.sessionPath,
    });
    await stack.rpcCall("agent.setPermissionMode", { sessionId, mode: "yolo" });
    await page.goto(`${stack.appUrl}/?token=${encodeURIComponent(TOKEN)}#/s/${sessionId}`);
    await expect(page.getByTestId("chat-input")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("workspace-tab-add")).toBeVisible({ timeout: 30_000 });

    await page.getByTestId("settings-open-btn").click();
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await gotoTab(page, "workspace", "resources");
    const pluginsBtn = page.getByTestId("settings-resources-open-plugins");
    await expect(pluginsBtn).toBeEnabled({ timeout: 15_000 });
    await pluginsBtn.click();
    await expect(page.getByTestId("settings-panel")).toHaveCount(0);
    await expect(page.getByTestId("workspace-tab-plugins")).toBeVisible();
    await expect(page.getByTestId("workspace-panel-plugins")).toBeVisible();
    // 面板里有真实加载到的条目（扩展 / 上下文文件 / agent……），不是一直 Loading
    await expect(page.locator('[data-testid^="resource-item-"]').first()).toBeVisible({ timeout: 60_000 });
    await shot(page, "settings-3-plugins-panel.png");
  });
});
