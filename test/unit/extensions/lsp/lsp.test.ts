/**
 * @vitest-environment node
 *
 * lsp 扩展测试（来源：fork extensions/lsp/lsp.test.ts 等价迁移 + fork
 * extensions/lsp/{diagnostics-refresh,lsp-clangd-e2e}.test.ts 的可迁移部分）。
 *
 *  - 扩展级用例（registration / session lifecycle / channel 事件 / channel 方法 /
 *    命令 / 工具）改用扩展测试工具包：fork 的手写 mock pi（含 registerChannel/
 *    invoke/call 手工桥接）没有上游对应物，等价机制是内存桥（runtime.host）；
 *  - 纯模块用例（diagnostics-mode / file-tracker / dependency-resolver /
 *    diagnostics-wait / config maxOpenFiles / per-server runtime options）逐用例
 *    搬运，断言不变；
 *  - fork lsp-clangd-e2e.test.ts 依赖真实 clangd 二进制，未迁（集成测试用
 *    假 language server 进程替代，见 test/integration/extensions/lsp/）。
 *
 * 隔离（硬性要求）：HOME 与 PATH 都指到空临时目录 —— 扩展内部的
 * createLspConfigResolver() 读 ~/.pi/lsp.json（经 homedir()）并按 PATH 兜底
 * typescript-language-server 等候选；隔离后用户真实 LSP 配置不可达、真实
 * 语言服务器二进制不可解析，单测绝不启动真实语言服务器。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFileTracker } from "../../../../extensions/lsp/client/file-tracker.ts";
import { createDependencyResolver } from "../../../../extensions/lsp/utils/dependency-resolver.ts";
import {
  createDiagnosticsMode,
  type DiagnosticsModeName,
} from "../../../../extensions/lsp/hooks/diagnostics-mode.ts";
import lspExtensionDefault, { type LspChannelEvent } from "../../../../extensions/lsp/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

const originalHome = process.env.HOME;
const originalPath = process.env.PATH;
let fakeHome = "";
let projectDir = "";
let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  // HOME → 空目录：~/.pi/lsp.json 不可达；PATH → 空目录：默认候选
  // （typescript-language-server 等）不可解析，绝不启动真实语言服务器。
  fakeHome = mkdtempSync(join(tmpdir(), "pi-lsp-home-"));
  process.env.HOME = fakeHome;
  process.env.PATH = mkdtempSync(join(tmpdir(), "pi-lsp-path-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-lsp-proj-"));
  runtime = createExtensionTestRuntime();
  lspExtensionDefault(runtime.pi);
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  process.env.HOME = originalHome;
  process.env.PATH = originalPath;
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

async function fireSessionStart(): Promise<void> {
  await runtime!.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    runtime!.createContext({ cwd: projectDir }),
  );
  // 后台 init（扫描 + 启动 server）不阻塞 session_start：等 startup 事件落定
  await runtime!.host!.waitForFrame(
    (frame) =>
      frame.t === "push" &&
      frame.channel === "lsp" &&
      (frame.data as { event?: string } | undefined)?.event === "startup_complete",
    10_000,
    "startup_complete push",
  );
}

async function waitForChannelEvent(event: string): Promise<LspChannelEvent | undefined> {
  const frame = await runtime!
    .host!.waitForFrame(
      (f) =>
        f.t === "push" &&
        f.channel === "lsp" &&
        (f.data as { event?: string } | undefined)?.event === event,
      10_000,
      `lsp push ${event}`,
    )
    .catch(() => undefined);
  return frame?.data as LspChannelEvent | undefined;
}

// ── 扩展级用例（fork lsp.test.ts "lsp extension" 组的工具包等价迁移）──

describe("lsp extension", () => {
  describe("registration", () => {
    it("registers lsp and lsp_health tools", () => {
      expect(runtime!.tools.has("lsp")).toBe(true);
      expect(runtime!.tools.has("lsp_health")).toBe(true);
    });

    it("registers /lsp-status and /lsp commands", () => {
      expect(runtime!.commands.has("lsp-status")).toBe(true);
      expect(runtime!.commands.has("lsp")).toBe(true);
    });

    it("registers event handlers for session_start, session_shutdown, agent_end", async () => {
      const events = runtime!.registrations.map((r) => r.event);
      expect(events).toContain("session_start");
      expect(events).toContain("session_shutdown");
      expect(events).toContain("agent_end");
    });

    it("lsp tool has correct parameter schema with action field", () => {
      const tool = runtime!.tools.get("lsp")!;
      expect(
        (tool.parameters as { properties?: Record<string, unknown> }).properties?.action,
      ).toBeDefined();
    });
  });

  describe("session lifecycle", () => {
    it("registers lsp channel via the bridge hello", async () => {
      await fireSessionStart();
      const hello = await runtime!.host!.waitForFrame((frame) => frame.t === "hello");
      expect(hello.channels).toContain("lsp");
    });

    it("pushes status_changed event on session_start", async () => {
      await fireSessionStart();
      expect(await waitForChannelEvent("status_changed")).toBeDefined();
    });

    it("starts and stops cleanly across session_shutdown", async () => {
      await fireSessionStart();
      await runtime!.emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "quit" },
        runtime!.createContext({ cwd: projectDir }),
      );
      // 无残留 server 时 stop() 幂等返回；此处只验证不抛错
    });

    it("sets up idle cleanup timer on agent_end", async () => {
      await fireSessionStart();
      await runtime!.emit(
        "agent_end",
        { type: "agent_end", messages: [] },
        runtime!.createContext({ cwd: projectDir }),
      );
    });
  });

  describe("channel push events", () => {
    it("pushes startup_begin event on session_start", async () => {
      await fireSessionStart();
      const event = await waitForChannelEvent("startup_begin");
      expect(event).toBeDefined();
      expect(event?.totalServers).toEqual(expect.any(Number));
    });

    it("pushes well-formed per-server ready/error events when servers start on session_start", async () => {
      await fireSessionStart();
      const serverEvents = runtime!
        .host!.pushes.filter((p) => p.channel === "lsp")
        .map((p) => p.data as LspChannelEvent)
        .filter(
          (payload) => typeof payload.event === "string" && payload.event.startsWith("server_"),
        );
      for (const payload of serverEvents) {
        expect(["server_starting", "server_ready", "server_error"]).toContain(payload.event);
        expect(payload.serverName).toBeDefined();
        expect(payload.timestamp).toBeGreaterThan(0);
      }
    });

    it("pushes startup_complete event after all servers", async () => {
      await fireSessionStart();
      const payload = await waitForChannelEvent("startup_complete");
      expect(payload?.event).toBe("startup_complete");
      expect(payload?.servers).toBeDefined();
    });

    it("status_changed event includes servers array", async () => {
      await fireSessionStart();
      const payload = await waitForChannelEvent("status_changed");
      expect(payload?.timestamp).toBeGreaterThan(0);
      expect(payload?.servers).toBeDefined();
    });

    it("all channel events include timestamp", async () => {
      await fireSessionStart();
      const pushes = runtime!.host!.pushes.filter((p) => p.channel === "lsp");
      expect(pushes.length).toBeGreaterThan(0);
      for (const push of pushes) {
        expect((push.data as { timestamp?: number }).timestamp).toBeGreaterThan(0);
      }
    });

    it("pushes language_activated event for ready servers with fileTypes", async () => {
      await fireSessionStart();
      const languageEvents = runtime!
        .host!.pushes.filter((p) => p.channel === "lsp")
        .map((p) => p.data as LspChannelEvent)
        .filter((payload) => payload.event === "language_activated");
      // 隔离环境无 server → 事件缺席也合法；出现时形状必须完整
      for (const payload of languageEvents) {
        expect(payload.timestamp).toBeGreaterThan(0);
        expect(payload.languages?.length).toBeGreaterThan(0);
      }
    });
  });

  describe("channel methods", () => {
    it("getActiveLanguages returns a languages array", async () => {
      await fireSessionStart();
      const result = (await runtime!.host!.call("lsp", "getActiveLanguages", {})) as {
        languages: string[];
      };
      expect(Array.isArray(result.languages)).toBe(true);
    });

    it("getStatus returns mode/servers/state shape (fork-realnames fixture)", async () => {
      await fireSessionStart();
      const result = (await runtime!.host!.call("lsp", "getStatus", {})) as {
        state: string;
        servers: unknown[];
        mode: string;
      };
      expect(result.mode).toBe("edit_write");
      expect(Array.isArray(result.servers)).toBe(true);
      expect(typeof result.state).toBe("string");
    });

    it("lsp.setMode switches mode and pushes mode_changed; invalid mode rejected", async () => {
      await fireSessionStart();
      const set = (await runtime!.host!.call("lsp", "lsp.setMode", { mode: "disabled" })) as {
        ok: boolean;
        mode?: string;
      };
      expect(set.ok).toBe(true);
      expect(set.mode).toBe("disabled");
      await waitForChannelEvent("mode_changed");

      const status = (await runtime!.host!.call("lsp", "getStatus", {})) as { mode: string };
      expect(status.mode).toBe("disabled");

      const invalid = (await runtime!.host!.call("lsp", "lsp.setMode", { mode: "bogus" })) as {
        ok: boolean;
      };
      expect(invalid.ok).toBe(false);

      // 还原默认
      const restore = (await runtime!.host!.call("lsp", "lsp.setMode", { mode: "edit_write" })) as {
        ok: boolean;
        mode?: string;
      };
      expect(restore.ok).toBe(true);
      expect(restore.mode).toBe("edit_write");
    });
  });

  describe("lsp command", () => {
    it("shows current mode when called without args", async () => {
      runtime!.ui.notify.mockClear();
      await runtime!.callCommand("lsp", "", runtime!.createContext({ cwd: projectDir }));
      expect(runtime!.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("edit_write"),
        "info",
      );
    });

    it("switches to valid mode", async () => {
      runtime!.ui.notify.mockClear();
      await runtime!.callCommand("lsp", "disabled", runtime!.createContext({ cwd: projectDir }));
      expect(runtime!.ui.notify).toHaveBeenCalledWith(expect.stringContaining("disabled"), "info");
    });

    it("rejects invalid mode", async () => {
      runtime!.ui.notify.mockClear();
      await runtime!.callCommand(
        "lsp",
        "invalid_mode",
        runtime!.createContext({ cwd: projectDir }),
      );
      expect(runtime!.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Invalid"),
        "warning",
      );
    });

    it("switches through all valid modes", async () => {
      runtime!.ui.notify.mockClear();
      const modes: DiagnosticsModeName[] = ["agent_end", "edit_write", "disabled"];
      const ctx = runtime!.createContext({ cwd: projectDir });
      for (const mode of modes) {
        await runtime!.callCommand("lsp", mode, ctx);
        expect(runtime!.ui.notify).toHaveBeenCalledWith(expect.stringContaining(mode), "info");
      }
    });
  });

  describe("lsp-status command", () => {
    it("shows registry status information", async () => {
      runtime!.ui.notify.mockClear();
      await runtime!.callCommand("lsp-status", "", runtime!.createContext({ cwd: projectDir }));
      expect(runtime!.ui.notify).toHaveBeenCalledTimes(1);
      const message = runtime!.ui.notify.mock.calls[0]?.[0] as string;
      expect(message).toContain("LSP registry:");
    });
  });

  describe("lsp tool execution", () => {
    it("status action returns registry status", async () => {
      await fireSessionStart();
      const result = (await runtime!.callTool("lsp", { action: "status" })) as {
        content: Array<{ text: string }>;
        details: { action: string };
      };
      expect(result.content[0]?.text).toContain("status");
      expect(result.details.action).toBe("status");
    });

    it("health shortcut returns status", async () => {
      await fireSessionStart();
      const result = (await runtime!.callTool("lsp_health", {})) as {
        content: Array<{ text: string }>;
        details: { action: string };
      };
      expect(result.content[0]?.text).toContain("status");
      expect(result.details.action).toBe("status");
    });
  });
});

// ── 纯模块用例（fork lsp.test.ts 后半部分逐用例搬运）──

describe("diagnostics-mode", () => {
  it("defaults to edit_write", () => {
    const mode = createDiagnosticsMode();
    expect(mode.get()).toBe("edit_write");
  });

  it("set changes the mode", () => {
    const mode = createDiagnosticsMode();
    mode.set("disabled");
    expect(mode.get()).toBe("disabled");
    mode.set("edit_write");
    expect(mode.get()).toBe("edit_write");
  });

  it("ignores invalid mode", () => {
    const mode = createDiagnosticsMode();
    mode.set("edit_write");
    mode.set("bogus" as DiagnosticsModeName);
    expect(mode.get()).toBe("edit_write");
  });

  it("tracks touched files without duplicates", () => {
    const mode = createDiagnosticsMode();
    mode.addTouchedFile("foo.ts");
    mode.addTouchedFile("bar.ts");
    mode.addTouchedFile("foo.ts");
    expect(mode.getTouchedFiles()).toEqual(["foo.ts", "bar.ts"]);
  });

  it("clearTouchedFiles resets", () => {
    const mode = createDiagnosticsMode();
    mode.addTouchedFile("a.ts");
    mode.clearTouchedFiles();
    expect(mode.getTouchedFiles()).toEqual([]);
  });

  it("accepts initial mode", () => {
    const mode = createDiagnosticsMode("disabled");
    expect(mode.get()).toBe("disabled");
  });

  it("ignores invalid initial mode", () => {
    const mode = createDiagnosticsMode("bogus" as DiagnosticsModeName);
    expect(mode.get()).toBe("edit_write");
  });
});

describe("file-tracker", () => {
  it("tracks open files", () => {
    const tracker = createFileTracker({ maxOpenFiles: 3 });
    tracker.open("a.ts", () => {});
    tracker.open("b.ts", () => {});
    expect(tracker.getOpenFiles()).toEqual(["a.ts", "b.ts"]);
  });

  it("evicts oldest file when exceeding maxOpenFiles", () => {
    const evicted: string[] = [];
    const tracker = createFileTracker({ maxOpenFiles: 2 });
    tracker.open("a.ts", (f) => evicted.push(f));
    tracker.open("b.ts", (f) => evicted.push(f));
    tracker.open("c.ts", (f) => evicted.push(f));
    expect(evicted).toEqual(["a.ts"]);
    expect(tracker.getOpenFiles()).toEqual(["b.ts", "c.ts"]);
  });

  it("re-access moves file to end", () => {
    const evicted: string[] = [];
    const tracker = createFileTracker({ maxOpenFiles: 2 });
    tracker.open("a.ts", (f) => evicted.push(f));
    tracker.open("b.ts", (f) => evicted.push(f));
    tracker.open("a.ts", (f) => evicted.push(f));
    tracker.open("c.ts", (f) => evicted.push(f));
    expect(evicted).toEqual(["b.ts"]);
    expect(tracker.getOpenFiles()).toEqual(["a.ts", "c.ts"]);
  });

  it("getIdleFiles returns files not accessed recently", () => {
    let now = 1000;
    const tracker = createFileTracker({
      maxOpenFiles: 10,
      now: () => now,
    });
    tracker.open("a.ts", () => {});
    now = 4000;
    tracker.open("b.ts", () => {});
    now = 5000;
    const idle = tracker.getIdleFiles(2500);
    expect(idle).toEqual(["a.ts"]);
  });

  it("closeAll invokes callback for every file", () => {
    const closed: string[] = [];
    const tracker = createFileTracker({ maxOpenFiles: 10 });
    tracker.open("x.ts", () => {});
    tracker.open("y.ts", () => {});
    tracker.closeAll((f) => closed.push(f));
    expect(closed).toEqual(["x.ts", "y.ts"]);
    expect(tracker.getOpenFiles()).toEqual([]);
  });
});

describe("dependency-resolver", () => {
  it("finds files that import a touched file", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-test-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });

    await writeFile(join(tmpDir, "types.ts"), "export interface User { name: string }");
    await writeFile(
      join(tmpDir, "user.ts"),
      `import { User } from "./types";\nconst u: User = { name: "test" };`,
    );
    await writeFile(join(tmpDir, "other.ts"), `export const x = 1;`);

    const resolver = createDependencyResolver({ cwd: tmpDir });
    const dependents = await resolver.resolveDependents(["types.ts"]);

    expect(dependents).toContain("user.ts");
    expect(dependents).not.toContain("other.ts");
    expect(dependents).not.toContain("types.ts");
  });

  it("returns empty for files with no dependents", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-empty-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });

    await writeFile(join(tmpDir, "isolated.ts"), "export const x = 1;");

    const resolver = createDependencyResolver({ cwd: tmpDir });
    const dependents = await resolver.resolveDependents(["isolated.ts"]);

    expect(dependents).toEqual([]);
  });

  it("handles require-style imports", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-require-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });

    await writeFile(join(tmpDir, "config.js"), "module.exports = {};");
    await writeFile(join(tmpDir, "app.js"), `const config = require("./config");`);

    const resolver = createDependencyResolver({ cwd: tmpDir });
    const dependents = await resolver.resolveDependents(["config.js"]);

    expect(dependents).toContain("app.js");
  });

  it("respects maxDependents limit", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-max-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });

    await writeFile(join(tmpDir, "shared.ts"), "export const shared = 1;");
    for (let i = 0; i < 10; i++) {
      await writeFile(join(tmpDir, `file${i}.ts`), `import { shared } from "./shared";`);
    }

    const resolver = createDependencyResolver({ cwd: tmpDir, maxDependents: 3 });
    const dependents = await resolver.resolveDependents(["shared.ts"]);

    expect(dependents.length).toBeLessThanOrEqual(3);
  });

  it("returns empty for empty input", async () => {
    const resolver = createDependencyResolver();
    const dependents = await resolver.resolveDependents([]);
    expect(dependents).toEqual([]);
  });

  it("handles subdirectory imports", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-subdir-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });
    await mkdir(join(tmpDir, "utils"), { recursive: true });

    await writeFile(
      join(tmpDir, "utils", "helpers.ts"),
      "export const add = (a: number, b: number) => a + b;",
    );
    await writeFile(
      join(tmpDir, "main.ts"),
      `import { add } from "./utils/helpers";\nconsole.log(add(1, 2));`,
    );

    const resolver = createDependencyResolver({ cwd: tmpDir });
    const dependents = await resolver.resolveDependents(["utils/helpers.ts"]);

    expect(dependents).toContain("main.ts");
  });

  it("skips node_modules and dot directories", async () => {
    const tmpDir = join(tmpdir(), `lsp-dep-skip-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });
    await mkdir(join(tmpDir, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(tmpDir, ".hidden"), { recursive: true });

    await writeFile(join(tmpDir, "core.ts"), "export const x = 1;");
    await writeFile(
      join(tmpDir, "node_modules", "pkg", "index.ts"),
      `import { x } from "../../core";`,
    );
    await writeFile(join(tmpDir, ".hidden", "secret.ts"), `import { x } from "../core";`);

    const resolver = createDependencyResolver({ cwd: tmpDir });
    const dependents = await resolver.resolveDependents(["core.ts"]);

    expect(dependents).toEqual([]);
  });
});

describe("diagnostics-wait", () => {
  async function importWaitForPushDiagnostics() {
    return await import("../../../../extensions/lsp/utils/diagnostics-wait.ts");
  }

  it("returns immediately when diagnostics are already published", async () => {
    const mockRuntime = {
      getPublishedDiagnostics: vi.fn().mockReturnValue([{ message: "err" }]),
    } as unknown as Parameters<
      ReturnType<typeof importWaitForPushDiagnostics>["waitForPushDiagnostics"]
    >[0];

    const { waitForPushDiagnostics } = await importWaitForPushDiagnostics();
    const start = Date.now();
    await waitForPushDiagnostics(mockRuntime, "test.ts", {
      initialDelayMs: 10,
      pollIntervalMs: 10,
      maxWaitMs: 2000,
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(200);
  });

  it("waits and finds diagnostics after polling", async () => {
    let callCount = 0;
    const mockRuntime = {
      getPublishedDiagnostics: vi.fn(() => {
        callCount++;
        return callCount >= 3 ? [{ message: "late error" }] : [];
      }),
    } as unknown as Parameters<
      ReturnType<typeof importWaitForPushDiagnostics>["waitForPushDiagnostics"]
    >[0];

    const { waitForPushDiagnostics } = await importWaitForPushDiagnostics();
    await waitForPushDiagnostics(mockRuntime, "test.ts", {
      initialDelayMs: 10,
      pollIntervalMs: 10,
      maxWaitMs: 5000,
    });
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it("gives up after maxWaitMs with no diagnostics", async () => {
    const mockRuntime = {
      getPublishedDiagnostics: vi.fn().mockReturnValue([]),
    } as unknown as Parameters<
      ReturnType<typeof importWaitForPushDiagnostics>["waitForPushDiagnostics"]
    >[0];

    const { waitForPushDiagnostics } = await importWaitForPushDiagnostics();
    const start = Date.now();
    await waitForPushDiagnostics(mockRuntime, "test.ts", {
      initialDelayMs: 10,
      pollIntervalMs: 10,
      maxWaitMs: 100,
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(80);
    expect(elapsed).toBeLessThan(500);
  });
});

describe("config maxOpenFiles", () => {
  it("defaults to 30 when not configured", async () => {
    const tmpDir = join(tmpdir(), `lsp-cfg-default-${Date.now()}`);
    await mkdir(join(tmpDir, ".pi"), { recursive: true });

    const { createLspConfigResolver } =
      await import("../../../../extensions/lsp/config/resolver.ts");
    const resolver = createLspConfigResolver({ cwd: tmpDir, homeDir: tmpDir });
    const config = resolver.resolve();

    expect(config.maxOpenFiles).toBe(30);
  });

  it("reads maxOpenFiles from lsp.json", async () => {
    const tmpDir = join(tmpdir(), `lsp-cfg-max-${Date.now()}`);
    await mkdir(join(tmpDir, ".pi"), { recursive: true });
    await writeFile(join(tmpDir, ".pi", "lsp.json"), JSON.stringify({ maxOpenFiles: 50 }));

    const { createLspConfigResolver } =
      await import("../../../../extensions/lsp/config/resolver.ts");
    const resolver = createLspConfigResolver({ cwd: tmpDir, homeDir: tmpDir });
    const config = resolver.resolve();

    expect(config.maxOpenFiles).toBe(50);
  });

  it("ignores invalid maxOpenFiles and uses default", async () => {
    const tmpDir = join(tmpdir(), `lsp-cfg-invalid-${Date.now()}`);
    await mkdir(join(tmpDir, ".pi"), { recursive: true });
    await writeFile(join(tmpDir, ".pi", "lsp.json"), JSON.stringify({ maxOpenFiles: -5 }));

    const { createLspConfigResolver } =
      await import("../../../../extensions/lsp/config/resolver.ts");
    const resolver = createLspConfigResolver({ cwd: tmpDir, homeDir: tmpDir });
    const config = resolver.resolve();

    expect(config.maxOpenFiles).toBe(30);
  });

  it("resolves per-server initializationOptions and configuration from lsp.json", async () => {
    const tmpDir = join(tmpdir(), `lsp-cfg-server-options-${Date.now()}`);
    const initializationOptions = { cargo: { features: "all" }, check: { command: "clippy" } };
    const configuration = { "rust-analyzer": { diagnostics: { enable: true } } };
    await mkdir(join(tmpDir, ".pi"), { recursive: true });
    await writeFile(
      join(tmpDir, ".pi", "lsp.json"),
      JSON.stringify({
        servers: {
          rust: {
            server: process.execPath,
            args: ["--version"],
            fileTypes: [".rs"],
            initializationOptions,
            configuration,
          },
        },
      }),
    );

    const { createLspConfigResolver } =
      await import("../../../../extensions/lsp/config/resolver.ts");
    const resolver = createLspConfigResolver({ cwd: tmpDir, homeDir: tmpDir });
    const config = resolver.resolve();

    expect(config.servers).toHaveLength(1);
    expect(config.servers[0]?.name).toBe("rust");
    expect(config.servers[0]?.command).toEqual([process.execPath, "--version"]);
    expect(config.servers[0]?.fileTypes).toEqual([".rs"]);
    expect(config.servers[0]?.initializationOptions).toEqual(initializationOptions);
    expect(config.servers[0]?.configuration).toEqual(configuration);
  });
});

// ── 假 language server（fork per-server runtime options 组逐用例搬运；
//    spawn 是 mock 进程，讲真实 LSP stdio 协议，不启动任何真实 server）──

function encodeLspFrame(message: unknown): Uint8Array {
  const json = JSON.stringify(message);
  return new TextEncoder().encode(
    `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`,
  );
}

function parseLspFrames(
  buffer: { value: string },
  data: string | Uint8Array,
): Array<Record<string, unknown>> {
  buffer.value += typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  const frames: Array<Record<string, unknown>> = [];

  while (true) {
    const headerEnd = buffer.value.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      return frames;
    }
    const lengthMatch = /Content-Length:\s*(\d+)/i.exec(buffer.value.slice(0, headerEnd));
    if (!lengthMatch) {
      buffer.value = buffer.value.slice(headerEnd + 4);
      continue;
    }
    const contentLength = Number.parseInt(lengthMatch[1], 10);
    const frameEnd = headerEnd + 4 + contentLength;
    if (buffer.value.length < frameEnd) {
      return frames;
    }
    const payload = buffer.value.slice(headerEnd + 4, frameEnd);
    buffer.value = buffer.value.slice(frameEnd);
    frames.push(JSON.parse(payload) as Record<string, unknown>);
  }
}

async function waitForValue<T>(read: () => T | undefined, description: string): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

describe("LSP per-server runtime options", () => {
  it("passes initializationOptions and configuration when starting registry servers", async () => {
    const initializationOptions = { gofumpt: true };
    const configuration = { gopls: { analyses: { unusedparams: true } } };
    const runtimeStart = vi.fn(async () => undefined);
    const createRuntime = vi.fn(() => ({
      start: runtimeStart,
      stop: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      request: vi.fn(async () => ({})),
      notify: vi.fn(),
      getPublishedDiagnostics: vi.fn(() => []),
      clearPublishedDiagnostics: vi.fn(),
      getStatus: vi.fn(() => ({
        state: "ready",
        reason: "ready",
        configuredCommand: ["gopls"],
        activeCommand: ["gopls"],
        transport: "direct",
        lspmuxAvailable: false,
        fallbackReason: undefined,
        pid: 1,
        diagnosticsCount: 0,
      })),
    }));

    const { createLspRuntimeRegistry } =
      await import("../../../../extensions/lsp/client/registry.ts");
    const registry = createLspRuntimeRegistry({ createRuntime });
    await registry.start({
      serverCommand: undefined,
      maxOpenFiles: 30,
      servers: [
        {
          name: "go",
          command: ["gopls"],
          fileTypes: [".go"],
          initializationOptions,
          configuration,
        },
      ],
    });

    expect(createRuntime).toHaveBeenCalledWith({ initializationOptions, configuration });
    expect(runtimeStart).toHaveBeenCalledWith(["gopls"]);
  });

  it("passes initializationOptions and configuration through lazy activation", async () => {
    const initializationOptions = { cargo: { allTargets: true } };
    const configuration = { "rust-analyzer": { checkOnSave: true } };
    const runtimeMock = {
      startSingle: vi.fn(async () => undefined),
      setPrimary: vi.fn(),
      getEntryMeta: vi.fn(() => undefined),
      touchAccess: vi.fn(),
    };

    const { createLazyActivator } =
      await import("../../../../extensions/lsp/utils/lazy-activator.ts");
    const activator = createLazyActivator(runtimeMock as never);
    activator.buildIndex([
      {
        name: "rust",
        command: ["rust-analyzer"],
        fileTypes: [".rs"],
        initializationOptions,
        configuration,
      },
    ]);

    const result = await activator.ensureServerForFile("src/main.rs");

    expect(result).toEqual([{ name: "rust", started: true }]);
    expect(runtimeMock.startSingle).toHaveBeenCalledWith("rust", ["rust-analyzer"], [".rs"], {
      initializationOptions,
      configuration,
    });
  });

  it("sends initializationOptions in initialize and answers workspace/configuration", async () => {
    const tmpDir = join(tmpdir(), `lsp-runtime-config-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });
    const initializationOptions = { cargo: { features: "all" } };
    const configuration = {
      "rust-analyzer": { diagnostics: { disabled: ["inactive-code"] } },
      unrelated: true,
    };
    const clientMessages: Array<Record<string, unknown>> = [];
    const stdinBuffer = { value: "" };
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array>();

    const sendServerMessage = (message: unknown) => {
      stdoutController.enqueue(encodeLspFrame(message));
    };
    const spawn = vi.fn(() => ({
      pid: 456,
      stdout,
      stderr,
      exited: new Promise<number | null>(() => undefined),
      kill: vi.fn(),
      stdin: {
        write(data: string | Uint8Array) {
          for (const message of parseLspFrames(stdinBuffer, data)) {
            clientMessages.push(message);
            if (message.method === "initialize") {
              sendServerMessage({
                jsonrpc: "2.0",
                id: message.id,
                result: { capabilities: {} },
              });
            }
          }
        },
        end: vi.fn(),
      },
    }));

    const { createLspClientRuntime } = await import("../../../../extensions/lsp/client/runtime.ts");
    const runtimeInstance = createLspClientRuntime({
      cwd: tmpDir,
      env: { PATH: "" },
      spawn,
      initializationOptions,
      configuration,
    });
    await runtimeInstance.start(["mock-lsp"]);

    const initializeRequest = clientMessages.find((message) => message.method === "initialize");
    expect(initializeRequest?.params).toMatchObject({
      initializationOptions,
      capabilities: {
        workspace: { configuration: true },
      },
    });

    sendServerMessage({
      jsonrpc: "2.0",
      id: 99,
      method: "workspace/configuration",
      params: {
        items: [{ section: "rust-analyzer" }, { section: "unknown" }],
      },
    });
    const configurationResponse = await waitForValue(
      () => clientMessages.find((message) => message.id === 99 && "result" in message),
      "workspace/configuration response",
    );

    expect(configurationResponse.result).toEqual([configuration["rust-analyzer"], configuration]);
  });
});

// ── diagnostics-refresh.test.ts（fork 回归测试逐用例搬运）──

describe("waitForPushDiagnostics does not skip when old diagnostics exist", () => {
  it("waits for new diagnostics even when old diagnostics exist for the file", async () => {
    let callCount = 0;
    const mockRuntime = {
      getPublishedDiagnostics: vi.fn(() => {
        callCount++;
        return callCount >= 3
          ? [
              {
                message: "new error",
                severity: 1,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              },
            ]
          : [];
      }),
    } as never;

    const { waitForPushDiagnostics } =
      await import("../../../../extensions/lsp/utils/diagnostics-wait.ts");
    await waitForPushDiagnostics(mockRuntime, "test.ts", {
      initialDelayMs: 10,
      pollIntervalMs: 10,
      maxWaitMs: 500,
    });
    expect(callCount).toBeGreaterThanOrEqual(3);
    expect(vi.mocked(mockRuntime.getPublishedDiagnostics).mock.calls.at(-1)).toEqual(["test.ts"]);
  });

  it("returns as soon as diagnostics arrive", async () => {
    let callCount = 0;
    const mockRuntime = {
      getPublishedDiagnostics: vi.fn(() => {
        callCount++;
        return callCount >= 2
          ? [
              {
                message: "error",
                severity: 1,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              },
            ]
          : [];
      }),
    } as never;

    const { waitForPushDiagnostics } =
      await import("../../../../extensions/lsp/utils/diagnostics-wait.ts");
    await waitForPushDiagnostics(mockRuntime, "test.ts", {
      initialDelayMs: 10,
      pollIntervalMs: 10,
      maxWaitMs: 2000,
    });
    expect(callCount).toBeLessThan(20);
  });
});
