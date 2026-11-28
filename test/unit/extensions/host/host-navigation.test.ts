/**
 * `_compat/host-navigation` 的 skipFiles 信号桥单测 + file-snapshot 的消费接线。
 *
 * fork 语义：`navigateTree(targetId, { skipFiles: true })` 不做文件恢复；上游
 * 1.6.1 的 SessionTreeEvent 没有该字段，`__host` 在导航前 arm 全进程标志，
 * file-snapshot 的 session_tree 处理器消费（读后即清）。这里验证标志的
 * arm/consume/disarm 语义与 globalThis 共享（jiti 复制安全）。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  armSkipNextFileRestore,
  consumeSkipNextFileRestore,
  disarmSkipNextFileRestore,
  peekSkipNextFileRestoreForTests,
  resetSkipNextFileRestoreForTests,
} from "../../../../extensions/_compat/host-navigation";

afterEach(() => {
  resetSkipNextFileRestoreForTests();
});

describe("host-navigation skipFiles 信号桥", () => {
  it("默认不跳过", () => {
    expect(peekSkipNextFileRestoreForTests()).toBe(false);
    expect(consumeSkipNextFileRestore()).toBe(false);
  });

  it("arm 后一次消费即清（fork skipFiles 的一次性语义）", () => {
    armSkipNextFileRestore();
    expect(peekSkipNextFileRestoreForTests()).toBe(true);
    expect(consumeSkipNextFileRestore()).toBe(true);
    expect(consumeSkipNextFileRestore()).toBe(false);
    expect(peekSkipNextFileRestoreForTests()).toBe(false);
  });

  it("disarm 清除未消费的标志（导航取消时不影响下一次导航）", () => {
    armSkipNextFileRestore();
    disarmSkipNextFileRestore();
    expect(consumeSkipNextFileRestore()).toBe(false);
  });
});
