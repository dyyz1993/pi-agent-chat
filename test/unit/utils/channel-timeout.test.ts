/**
 * @vitest-environment node
 *
 * Tests for Channel call timeout optimization.
 * Validates:
 * 1. change-review channel timeout is <= 5s (was 15s)
 * 2. callChannel wait loop is <= 1.6s total (was 3s)
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const SRC_ROOT = join(__dirname, "../../../src");

describe("Channel timeout configuration", () => {
  it("change-review CHANNEL_TIMEOUT_MS should be <= 5s (was 15s)", () => {
    const source = readFileSync(join(SRC_ROOT, "shared/handlers/change-review.ts"), "utf-8");
    const match = source.match(/CHANNEL_TIMEOUT_MS\s*=\s*([\d_]+)/);
    expect(match).not.toBeNull();
    const timeoutMs = parseInt(match![1].replace(/_/g, ""), 10);
    expect(timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("callChannel wait loop should be <= 1.6s total (was 3s)", () => {
    const source = readFileSync(join(SRC_ROOT, "shared/agent/process-manager.ts"), "utf-8");

    // Find the wait loop near callChannel
    const callChannelMatch = source.match(
      /async callChannel[\s\S]*?for\s*\(\s*let\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*(\d+)\s*;\s*\w+\+\+\s*\)[\s\S]*?setTimeout\s*\(\s*\w+\s*,\s*(\d+)\s*\)/,
    );

    expect(callChannelMatch).not.toBeNull();
    const iterations = parseInt(callChannelMatch![1], 10);
    const intervalMs = parseInt(callChannelMatch![2], 10);
    const totalWaitMs = iterations * intervalMs;

    expect(totalWaitMs).toBeLessThanOrEqual(1600);
  });

  it("subagent RPC clients should only exclude LSP extensions", () => {
    // 名单收口在 agent-runtime-config（唯一实现）；process-manager 引用它。子代理不连 MCP
    // 的机制是官方 `--no-mcp`（上游不认 fork 时代的 PI_SKIP_MCP 环境变量）
    const configSource = readFileSync(
      join(SRC_ROOT, "shared/agent/agent-runtime-config.ts"),
      "utf-8",
    );
    expect(configSource).toContain("EXCLUDED_EXTENSION_NAMES");
    expect(configSource).toContain('new Set(["lsp"])');
    expect(configSource).not.toContain("SUBAGENT_REQUIRED_EXTENSIONS");

    const pmSource = readFileSync(join(SRC_ROOT, "shared/agent/process-manager.ts"), "utf-8");
    expect(pmSource).toContain("filterExtensionPathsByExcludedNames");
    expect(pmSource).toContain("skipMcp: excludeLsp");
    // app 从不传 -ne：那是上游"关闭扩展发现 + 内置扩展"的开关
    expect(pmSource).not.toContain('"-ne"');
    expect(pmSource).not.toContain("PI_SKIP_MCP");
    expect(pmSource).not.toContain("SUBAGENT_REQUIRED_EXTENSIONS");
  });
});
