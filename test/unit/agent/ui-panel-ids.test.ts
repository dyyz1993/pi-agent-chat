/**
 * 插件面板 id 的三种形态（第 4 期 PR-H）：扩展侧 `<ext>:<id>` ↔ app 侧 `plugin:<ext>:<id>`。
 * 2026-12-02 验收抓到：handler 把 app 侧 id 原样发给扩展 → "panel not found: plugin:…"；事件方向同样要对上。
 */
import { describe, expect, it } from "vitest";
import { toAppPanelId, toExtensionPanelId, toUiPanelDescriptor } from "../../../src/shared/agent/ui-panel-ids";

describe("ui panel ids", () => {
  it("descriptor carries the app-side id and keeps extension / panelId split", () => {
    expect(toUiPanelDescriptor({ extension: "demo", id: "notes", title: "Notes", html: "<p>x</p>" })).toEqual({
      id: "plugin:demo:notes",
      extension: "demo",
      panelId: "notes",
      title: "Notes",
      html: "<p>x</p>",
    });
    expect(toUiPanelDescriptor({ extension: "demo", id: "b", title: "", icon: "sparkles", html: "" })).toMatchObject({
      id: "plugin:demo:b",
      title: "b",
      icon: "sparkles",
    });
  });

  it("round-trips between the app id and the extension registry key (panel ids may contain colons)", () => {
    for (const key of ["demo:notes", "demo:with:colons", "demo:noid"]) {
      expect(toExtensionPanelId(toAppPanelId(key))).toBe(key);
    }
    expect(toExtensionPanelId("plugin:demo:notes")).toBe("demo:notes");
    expect(toExtensionPanelId("demo:notes")).toBe("demo:notes");
    expect(toAppPanelId("demo:notes")).toBe("plugin:demo:notes");
    expect(toAppPanelId("plugin:demo:notes")).toBe("plugin:demo:notes");
  });
});
