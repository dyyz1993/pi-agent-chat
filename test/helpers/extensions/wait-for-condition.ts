/**
 * 轮询等待（真实 CLI 集成测试用）：直到 `fn` 返回真值或超时。
 *
 * `fn` 可以是 async 的——这里会 await 它的结果再判断。之前各 live 测试自带的
 * 同名小函数都写成 `const value = fn();`，传进来的 async 谓词返回的是 Promise
 * （永远为真值），所以"等扩展 hello 注册完成"实际上一次都没等过：机器一慢，
 * 第一个断言能力表的用例就会读到还没注册的 channel。
 */
export async function waitForCondition<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs: number,
  label: string,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // 轮询是串行的：必须 await 谓词的结果再判断
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
