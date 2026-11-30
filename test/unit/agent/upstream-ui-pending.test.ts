/**
 * @vitest-environment node
 *
 * 桥来源的交互式 UI 请求要进 getState 的 pendingUIRequests（src/shared/agent/upstream-backend/upstream-ui.ts）：
 * 上游 `get_state` 只报它自己的原生对话框，fork 机制的 askUserQuestion / 权限确认走 `__ui` 桥，
 * 不记账的话断线重连的客户端和 MCP 的 status 工具都看不到它们。
 */
import { describe, expect, it } from "vitest";

import {
  UpstreamUIChannel,
  UpstreamUIRegistry,
  mergePendingUiRequests,
} from "../../../src/shared/agent/upstream-backend/upstream-ui";
import type { ExtensionUIRequestEvent } from "../../../src/shared/agent/protocol";

function channel() {
  return new UpstreamUIChannel({ writeToStdin: () => true, bridgeCallRespond: () => {} });
}

const ask = (id: string) => ({
  type: "extension_ui_request",
  id,
  method: "askUserQuestion",
  title: "Pick",
  questions: [],
});
const confirm = (id: string) => ({
  type: "extension_ui_request",
  id,
  method: "confirm",
  title: "执行？",
  permissionMeta: { type: "dangerous_bash", command: "rm x" },
});

describe("UpstreamUIRegistry · bridge requests", () => {
  it("keeps interactive bridge requests, not one-way ones nor stdout ones", () => {
    const registry = new UpstreamUIRegistry();
    registry.noteRequest("a", "bridge", ask("a") as ExtensionUIRequestEvent);
    registry.noteRequest("c", "bridge", confirm("c") as ExtensionUIRequestEvent);
    registry.noteRequest("n", "bridge", {
      type: "extension_ui_request",
      id: "n",
      method: "notify",
      message: "x",
    } as unknown as ExtensionUIRequestEvent);
    registry.noteRequest("s", "stdout", ask("s") as ExtensionUIRequestEvent);
    expect(registry.pendingBridgeRequests().map((r) => r.id)).toEqual(["a", "c"]);
    expect(registry.size).toBe(4);
  });

  it("resolving (answered / timeout / aborted / respondUI) removes the request; reset / resetBridge clear", () => {
    const registry = new UpstreamUIRegistry();
    registry.noteRequest("a", "bridge", ask("a") as ExtensionUIRequestEvent);
    registry.noteRequest("b", "bridge", confirm("b") as ExtensionUIRequestEvent);
    registry.noteRequest("s", "stdout", ask("s") as ExtensionUIRequestEvent);
    registry.noteResolved("a");
    expect(registry.pendingBridgeRequests().map((r) => r.id)).toEqual(["b"]);
    registry.resetBridge();
    expect(registry.pendingBridgeRequests()).toEqual([]);
    expect(registry.sourceOf("s")).toBe("stdout");
    registry.noteRequest("b2", "bridge", confirm("b2") as ExtensionUIRequestEvent);
    registry.reset();
    expect(registry.size).toBe(0);
    expect(registry.pendingBridgeRequests()).toEqual([]);
  });
});

describe("UpstreamUIChannel · bridge frames feed the pending list", () => {
  it("a bridge ask is pending until its resolved frame or the app's respondUI", () => {
    const ui = channel();
    expect(ui.onBridgeFrame(ask("q1"))).toMatchObject({ type: "extension_ui_request", id: "q1" });
    expect(ui.onBridgeFrame(confirm("p1"))).toMatchObject({ id: "p1" });
    expect(ui.pendingBridgeRequests().map((r) => r.id)).toEqual(["q1", "p1"]);

    // 扩展侧 answered / timeout / aborted → resolved 帧
    expect(
      ui.onBridgeFrame({ type: "extension_ui_resolved", id: "q1", reason: "timeout" }),
    ).toMatchObject({ id: "q1", reason: "timeout" });
    expect(ui.pendingBridgeRequests().map((r) => r.id)).toEqual(["p1"]);

    // app 自己回答 → 回桥 → 也不再未决
    ui.respondUI("p1", { confirmed: true });
    expect(ui.pendingBridgeRequests()).toEqual([]);
  });

  it("one-way bridge frames are forwarded as events but never become pending", () => {
    const ui = channel();
    expect(
      ui.onBridgeFrame({ type: "extension_ui_request", id: "n", method: "notify", message: "hi" }),
    ).toMatchObject({ id: "n" });
    expect(ui.pendingBridgeRequests()).toEqual([]);
  });
});

describe("mergePendingUiRequests", () => {
  const upstream = [
    { type: "extension_ui_request", id: "u1", method: "select", title: "native" },
  ] as ExtensionUIRequestEvent[];
  const bridge = [ask("b1") as ExtensionUIRequestEvent, confirm("b2") as ExtensionUIRequestEvent];

  it("appends bridge requests after upstream ones and dedupes by id", () => {
    const client = { getPendingBridgeUiRequests: () => [...bridge, upstream[0]] };
    expect(mergePendingUiRequests(upstream, client).map((r) => r.id)).toEqual(["u1", "b1", "b2"]);
  });

  it("returns only upstream when the client cannot report bridge requests (ion backend etc.)", () => {
    expect(mergePendingUiRequests(upstream, {})).toEqual(upstream);
    expect(mergePendingUiRequests(upstream, null)).toEqual(upstream);
    expect(
      mergePendingUiRequests(undefined, { getPendingBridgeUiRequests: () => bridge }).map(
        (r) => r.id,
      ),
    ).toEqual(["b1", "b2"]);
    expect(mergePendingUiRequests(undefined, undefined)).toEqual([]);
  });
});
