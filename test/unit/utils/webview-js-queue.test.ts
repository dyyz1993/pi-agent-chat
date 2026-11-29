import { describe, expect, it } from "vitest";

import { createWebviewJsQueue } from "../../../src/shared/lib/webview-js-queue";

// CEF 的 browser 建好之前 evaluateJavaScript 会让进程 CHECK 崩溃（2026-11-29 Intel 小屏冒烟抓到），
// 所以 dom-ready 之前的注入必须排队。
describe("createWebviewJsQueue", () => {
  it("queues JS until the page is ready, then replays it in order", () => {
    const sent: string[] = [];
    const queue = createWebviewJsQueue((js) => sent.push(js));
    expect(queue.isReady()).toBe(false);
    expect(queue.exec("a")).toBe(false);
    expect(queue.exec("b")).toBe(false);
    expect(sent).toEqual([]);

    expect(queue.markReady()).toBe(2);
    expect(queue.isReady()).toBe(true);
    expect(sent).toEqual(["a", "b"]);

    expect(queue.exec("c")).toBe(true);
    expect(sent).toEqual(["a", "b", "c"]);
  });

  it("marks ready without replaying anything when nothing was queued", () => {
    const sent: string[] = [];
    const queue = createWebviewJsQueue((js) => sent.push(js));
    expect(queue.markReady()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("drops queued JS on request", () => {
    const sent: string[] = [];
    const queue = createWebviewJsQueue((js) => sent.push(js));
    queue.exec("a");
    queue.exec("b");
    expect(queue.dropPending()).toBe(2);
    expect(queue.markReady()).toBe(0);
    expect(sent).toEqual([]);
  });
});
