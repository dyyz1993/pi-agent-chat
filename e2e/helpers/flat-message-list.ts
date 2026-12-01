/**
 * 一问一答（轮容器）默认开着：一轮只渲染最终一条助手消息，中间步骤折进「过程」，更早的轮折起。
 * 几个老 spec（消息类型 / 压缩 / 回滚 / 发送-修改-删除）断言的是"一条消息一行"的平铺结构，
 * 跑它们之前把这个开关关掉——它们验的是各自的机制，不是轮容器。
 *
 * 用法：`test.beforeEach(async ({ page }) => { await page.addInitScript(FLAT_MESSAGE_LIST_INIT); });`
 */
export const FLAT_MESSAGE_LIST_INIT = (): void => {
  localStorage.setItem(
    "pi-display-settings",
    JSON.stringify({ state: { turnContainers: false }, version: 1 }),
  );
};
