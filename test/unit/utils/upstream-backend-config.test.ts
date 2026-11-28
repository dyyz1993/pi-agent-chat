/**
 * @vitest-environment node
 *
 * server-config 的 agentBackend 选择 + pi CLI 路径解析。
 *
 * 放在独立文件而不是 runtime-config.test.ts：那个文件顶层 vi.mock 了
 * server-config，同文件内无法再动态导入真实模块做 env 矩阵测试。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const savedEnv: Record<string, string | undefined> = {};

function withEnv(modifications: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(modifications)) {
    savedEnv[key] ??= process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
});

async function importServerConfig() {
  // dotenv 用 ??= 写入，不会覆盖上面显式设置的 env；
  // resetModules 让 config 在每次导入时按当前 env 重新求值
  vi.resetModules();
  return import("../../../src/server-config");
}

describe("agentBackend selection（server-config）", () => {
  it("缺省是 upstream（上游原装 pi）", async () => {
    withEnv({ PI_BACKEND: undefined });
    const { config } = await importServerConfig();
    expect(config.agentBackend).toBe("upstream");
  });

  it("PI_BACKEND 大小写不敏感；ion 需要显式声明", async () => {
    withEnv({ PI_BACKEND: "upstream" });
    expect((await importServerConfig()).config.agentBackend).toBe("upstream");
    withEnv({ PI_BACKEND: "ION" });
    expect((await importServerConfig()).config.agentBackend).toBe("ion");
    withEnv({ PI_BACKEND: "UpStream" });
    expect((await importServerConfig()).config.agentBackend).toBe("upstream");
  });

  it("非法 PI_BACKEND 值启动即抛错（不静默强转到默认后端）", async () => {
    withEnv({ PI_BACKEND: "pi" });
    await expect(importServerConfig()).rejects.toThrow(/Invalid PI_BACKEND value: "pi"/);
    withEnv({ PI_BACKEND: "bogus" });
    await expect(importServerConfig()).rejects.toThrow(
      /Invalid PI_BACKEND value: "bogus". Supported values: "upstream" \(default\), "ion"/,
    );
    // resolveAgentBackend 纯函数层面的边界：空白值回落默认，非法值抛错
    withEnv({ PI_BACKEND: undefined });
    const { resolveAgentBackend } = await importServerConfig();
    expect(resolveAgentBackend(undefined)).toBe("upstream");
    expect(resolveAgentBackend("  ")).toBe("upstream");
    expect(() => resolveAgentBackend("fork")).toThrow(/Invalid PI_BACKEND value: "fork"/);
  });

  it("piCliPath：PI_CLI_PATH 优先，默认 app 根 node_modules 上游安装产物", async () => {
    withEnv({ PI_CLI_PATH: "/custom/upstream/cli.js" });
    const mod = await importServerConfig();
    expect(mod.config.piCliPath).toBe(path.resolve("/custom/upstream/cli.js"));
    expect(mod.resolvePiCliPath({ PI_CLI_PATH: "relative/cli.js" })).toBe(
      path.resolve("relative/cli.js"),
    );
    const defaulted = mod.resolvePiCliPath({}, "/app-root");
    expect(defaulted).toBe(
      path.join(
        "/app-root",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "cli.js",
      ),
    );
  });

  it("upstream 分支的 CLI 存在性由 UpstreamRpcClient.start 校验：缺失时报清晰错误", async () => {
    // 真实安装存在时不校验默认路径；用不存在的路径证明错误信息可行动
    const { UpstreamRpcClient } =
      await import("../../../src/shared/agent/upstream-backend/upstream-rpc-client");
    const client = new UpstreamRpcClient({
      cliPath: path.join("/no-such-dir", "cli.js"),
      cwd: "/no-such-cwd",
      readyTimeoutMs: 1000,
    });
    await expect(client.start()).rejects.toThrow(
      /upstream pi CLI not found at ".*" \(set PI_CLI_PATH or install/,
    );
    // 本仓的正常安装路径应可解析且存在（bun install 后）
    const { resolvePiCliPath } = await importServerConfig();
    const expected = resolvePiCliPath({}, process.cwd());
    if (existsSync(path.join(process.cwd(), "node_modules", "@earendil-works"))) {
      expect(existsSync(expected)).toBe(true);
    }
  }, 15_000);
});
