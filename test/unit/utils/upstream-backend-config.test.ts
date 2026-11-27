/**
 * @vitest-environment node
 *
 * server-config 的 agentBackend 选择 + upstream CLI 路径解析。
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
  it("缺省仍是 pi", async () => {
    withEnv({ PI_BACKEND: undefined });
    const { config } = await importServerConfig();
    expect(config.agentBackend).toBe("pi");
  });

  it("PI_BACKEND=upstream 选中 upstream（大小写不敏感）；ion 不受影响", async () => {
    withEnv({ PI_BACKEND: "upstream" });
    expect((await importServerConfig()).config.agentBackend).toBe("upstream");
    withEnv({ PI_BACKEND: "ION" });
    expect((await importServerConfig()).config.agentBackend).toBe("ion");
    withEnv({ PI_BACKEND: "UpStream" });
    expect((await importServerConfig()).config.agentBackend).toBe("upstream");
  });

  it("upstreamPiCliPath：UPSTREAM_PI_CLI_PATH 优先，默认 app 根 node_modules 安装产物", async () => {
    withEnv({ UPSTREAM_PI_CLI_PATH: "/custom/upstream/cli.js", PI_BACKEND: "upstream" });
    const mod = await importServerConfig();
    expect(mod.config.upstreamPiCliPath).toBe(path.resolve("/custom/upstream/cli.js"));
    expect(mod.resolveUpstreamPiCliPath({ UPSTREAM_PI_CLI_PATH: "relative/cli.js" })).toBe(
      path.resolve("relative/cli.js"),
    );
    const defaulted = mod.resolveUpstreamPiCliPath({}, "/app-root");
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
      /upstream pi CLI not found at ".*" \(set UPSTREAM_PI_CLI_PATH or install/,
    );
    // 本仓的正常安装路径应可解析且存在（bun install 后）
    const { resolveUpstreamPiCliPath } = await importServerConfig();
    const expected = resolveUpstreamPiCliPath({}, process.cwd());
    if (existsSync(path.join(process.cwd(), "node_modules", "@earendil-works"))) {
      expect(existsSync(expected)).toBe(true);
    }
  }, 15_000);
});
