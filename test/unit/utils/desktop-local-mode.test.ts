/**
 * @vitest-environment node
 *
 * 桌面本地模式不需要 Auth Token：渲染层经 IPC 直连自己进程里的引擎，没有网关可拒。
 * bundled views 拿不到 Vite 注入的 VITE_AUTH_TOKEN，以前每次首开都卡在 Token 输入页。
 * 浏览器端和"桌面连远程网关"模式仍然需要 token。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.unmock("../../../src/mainview/lib/api-client");

vi.mock("@dyyz1993/rpc-core", () => ({
  createTypedClient: vi.fn(),
  IPCTransport: class {},
  WebSocketTransport: class {},
}));

vi.mock("../../../src/mainview/lib/auth", () => ({
  resolveAuthToken: () => "",
  appendToken: (url: string) => url,
}));

import { isDesktopLocalMode, isDesktopRemoteMode } from "../../../src/mainview/lib/api-client";

const originalWindow = globalThis.window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

function installWindow(options: { bridge?: boolean; remoteUrl?: string | null }): void {
  const storage = new Map<string, string>();
  if (options.remoteUrl) storage.set("rpc-websocket-url", options.remoteUrl);
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  const fake = {
    __electrobunBunBridge: options.bridge ? { postMessage: vi.fn() } : undefined,
    localStorage,
  };
  // 浏览器里 window.localStorage 与全局 localStorage 是同一个对象；node 环境要两个都给
  const globals = globalThis as unknown as { window: unknown; localStorage: unknown };
  globals.window = fake;
  globals.localStorage = localStorage;
}

afterEach(() => {
  const globals = globalThis as unknown as { window: unknown; localStorage?: unknown };
  globals.window = originalWindow;
  if (originalLocalStorage === undefined) delete globals.localStorage;
  else globals.localStorage = originalLocalStorage;
});

describe("isDesktopLocalMode", () => {
  it("browser (no electrobun bridge): needs a token", () => {
    installWindow({ bridge: false });
    expect(isDesktopLocalMode()).toBe(false);
    expect(isDesktopRemoteMode()).toBe(false);
  });

  it("desktop with the embedded IPC engine: no token needed", () => {
    installWindow({ bridge: true });
    expect(isDesktopLocalMode()).toBe(true);
    expect(isDesktopRemoteMode()).toBe(false);
  });

  it("desktop pointed at a remote gateway (rpc-websocket-url): needs a token", () => {
    installWindow({ bridge: true, remoteUrl: "ws://example.invalid/ws" });
    expect(isDesktopLocalMode()).toBe(false);
    expect(isDesktopRemoteMode()).toBe(true);
  });

  it("no window at all (SSR / tests): needs a token", () => {
    const globals = globalThis as unknown as { window: unknown };
    globals.window = undefined;
    expect(isDesktopLocalMode()).toBe(false);
  });
});

describe("App token gate", () => {
  const source = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "src", "mainview", "App.tsx"),
    "utf8",
  );

  it("the gate opens for the desktop local mode", () => {
    expect(source).toContain("useState(() => !!resolveAuthToken() || isDesktopLocalMode())");
  });
});
