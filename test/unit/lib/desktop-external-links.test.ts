import { describe, expect, it } from "vitest";
import {
  externalLinkLabel,
  externalLinkTarget,
  isInternalDesktopUrl,
} from "../../../src/shared/lib/desktop-external-links";

/**
 * 桌面端外部链接：页面的 window.open / target=_blank 触发 electrobun 的 new-window-open，
 * 主进程决定要不要用系统浏览器打开。以前读错了事件字段，这个拦截从来没生效过。
 */
describe("isInternalDesktopUrl", () => {
  it("keeps the app's own pages in the webview", () => {
    expect(isInternalDesktopUrl("views://mainview/index.html")).toBe(true);
    expect(isInternalDesktopUrl("http://localhost:5173/?piDesktopIpc=1")).toBe(true);
    expect(isInternalDesktopUrl("http://127.0.0.1:5173/some/route")).toBe(true);
    expect(isInternalDesktopUrl("")).toBe(true);
  });

  it("keeps page-local resources in the webview", () => {
    expect(isInternalDesktopUrl("about:blank")).toBe(true);
    expect(isInternalDesktopUrl("blob:views://mainview/7b2f…")).toBe(true);
    expect(isInternalDesktopUrl("data:text/html,<h1>hi</h1>")).toBe(true);
  });

  it("treats a custom dev server as internal, and only that origin", () => {
    expect(isInternalDesktopUrl("http://localhost:5174/", "http://localhost:5174")).toBe(true);
    expect(isInternalDesktopUrl("http://localhost:5174/", "http://localhost:5173")).toBe(false);
    expect(isInternalDesktopUrl("http://localhost:5174.evil.test/", "http://localhost:5174")).toBe(
      false,
    );
    expect(isInternalDesktopUrl("http://localhost:5174/", null)).toBe(false);
  });

  it("hands everything else to the system", () => {
    expect(isInternalDesktopUrl("https://example.com/docs?a=1")).toBe(false);
    expect(isInternalDesktopUrl("http://localhost:3000/preview")).toBe(false);
    expect(isInternalDesktopUrl("http://192.168.0.4:3100/")).toBe(false);
    expect(isInternalDesktopUrl("mailto:someone@example.com")).toBe(false);
  });
});

describe("externalLinkTarget", () => {
  // electrobun 1.13.1 的 OnBeforeBrowse / OnBeforePopup 给的 payload 形状
  const popupPayload = {
    url: "https://example.com/post?q=pi",
    isCmdClick: false,
    targetDisposition: 4,
    userGesture: true,
  };

  it("takes the url out of the electrobun payload object", () => {
    expect(externalLinkTarget(popupPayload)).toBe("https://example.com/post?q=pi");
  });

  it("accepts a bare URL string", () => {
    expect(externalLinkTarget("https://example.com/")).toBe("https://example.com/");
  });

  it("does nothing for the app's own addresses, so internal popups stay blocked", () => {
    expect(externalLinkTarget({ url: "http://localhost:5173/x" })).toBeNull();
    expect(externalLinkTarget({ url: "views://mainview/index.html" })).toBeNull();
    expect(externalLinkTarget({ url: "blob:https://example.com/1f2a" })).toBeNull();
    expect(externalLinkTarget({ url: "data:application/pdf;base64,JVBERi0" })).toBeNull();
  });

  it("does nothing for a missing or malformed payload", () => {
    expect(externalLinkTarget(undefined)).toBeNull();
    expect(externalLinkTarget(null)).toBeNull();
    expect(externalLinkTarget({})).toBeNull();
    expect(externalLinkTarget({ url: "" })).toBeNull();
    expect(externalLinkTarget({ url: 42 })).toBeNull();
    expect(externalLinkTarget("")).toBeNull();
  });

  it("gives non-web schemes to the system handler", () => {
    expect(externalLinkTarget("mailto:someone@example.com")).toBe("mailto:someone@example.com");
  });
});

describe("externalLinkLabel", () => {
  it("keeps only the origin of a web address, so a token in the query never reaches the log", () => {
    expect(externalLinkLabel("https://example.com/docs?token=secret#frag")).toBe(
      "https://example.com",
    );
    expect(externalLinkLabel("http://localhost:3000/preview/x")).toBe("http://localhost:3000");
  });

  it("keeps only the scheme of an address without an origin", () => {
    expect(externalLinkLabel("mailto:someone@example.com?subject=hi")).toBe("mailto:");
    expect(externalLinkLabel("slack://user/team/message/123")).toBe("slack:");
  });
});
