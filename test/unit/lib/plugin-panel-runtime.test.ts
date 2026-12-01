/**
 * 插件面板运行时（第 4 期 PR-H）的纯函数：消息解析只认带标记且形状对的、注入位置、主题读取。
 */
import { describe, expect, it } from "vitest";
import {
  PANEL_MESSAGE_MARK,
  PANEL_RUNTIME_SCRIPT,
  injectPanelRuntime,
  markInbound,
  parsePanelOutbound,
  readPanelTheme,
} from "../../../src/mainview/lib/plugin-panel-runtime";

describe("parsePanelOutbound", () => {
  it("accepts ready and well-formed call frames", () => {
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "ready" })).toEqual({ type: "ready" });
    expect(
      parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "call", id: 3, method: "echo", params: { text: "x" } }),
    ).toEqual({ type: "call", id: 3, method: "echo", params: { text: "x" } });
    // params 缺了 / 不是对象 → 空对象（不让 undefined 漏到扩展那边）
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "call", id: 4, method: "m" })).toEqual({
      type: "call",
      id: 4,
      method: "m",
      params: {},
    });
  });

  it("drops everything else: no mark, wrong mark, bad ids, unknown types, non-objects", () => {
    expect(parsePanelOutbound({ type: "ready" })).toBeNull();
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: "1", type: "ready" })).toBeNull();
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "call", id: "3", method: "m" })).toBeNull();
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "call", id: Number.NaN, method: "m" })).toBeNull();
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "call", id: 1, method: 42 })).toBeNull();
    expect(parsePanelOutbound({ [PANEL_MESSAGE_MARK]: 1, type: "init", context: {} })).toBeNull(); // 面板不该往父窗口发 init
    expect(parsePanelOutbound("ready")).toBeNull();
    expect(parsePanelOutbound(null)).toBeNull();
    expect(parsePanelOutbound([PANEL_MESSAGE_MARK, 1])).toBeNull();
  });
});

describe("markInbound", () => {
  it("stamps the mark so the panel accepts the message", () => {
    expect(markInbound({ type: "event", data: { a: 1 } })).toEqual({
      [PANEL_MESSAGE_MARK]: 1,
      type: "event",
      data: { a: 1 },
    });
  });
});

describe("injectPanelRuntime", () => {
  it("inserts the runtime right after <head>, after <html>, or at the very start — always before the panel's own scripts", () => {
    const withHead = injectPanelRuntime("<html><head><title>x</title></head><body><script>window.mine = 1</script></body></html>");
    expect(withHead.indexOf("<script>(function")).toBeLessThan(withHead.indexOf("<title>x</title>"));
    expect(withHead).toContain("<script>window.mine = 1</script>");

    const noHead = injectPanelRuntime("<html><body><p>hi</p></body></html>");
    expect(noHead.startsWith("<html><script>(function")).toBe(true);

    const fragment = injectPanelRuntime("<div>hi</div>");
    expect(fragment.startsWith("<script>(function")).toBe(true);
    expect(fragment.endsWith("<div>hi</div>")).toBe(true);

    // 大小写和属性都认
    expect(injectPanelRuntime('<HTML ><HEAD lang="zh"></HEAD></HTML>').startsWith('<HTML ><HEAD lang="zh"><script>(function')).toBe(true);
  });

  it("the runtime never contains a closing script tag (it would cut its own <script> short)", () => {
    expect(PANEL_RUNTIME_SCRIPT).not.toMatch(/<\/script/i);
    expect(injectPanelRuntime("<p>x</p>").match(/<script>/g)).toHaveLength(1);
    expect(injectPanelRuntime("<p>x</p>").match(/<\/script>/g)).toHaveLength(1);
  });
});

describe("readPanelTheme", () => {
  it("reads the dark class off <html>", () => {
    const doc = { documentElement: { classList: { contains: (c: string) => c === "dark" } } } as unknown as Document;
    expect(readPanelTheme(doc)).toBe("dark");
    const light = { documentElement: { classList: { contains: () => false } } } as unknown as Document;
    expect(readPanelTheme(light)).toBe("light");
    expect(readPanelTheme(undefined)).toBe("light");
  });
});
