/**
 * @vitest-environment node
 *
 * app 级上游 E2E 纳入 vitest：`scripts/pi-contract/e2e-app-upstream.mjs` 自带编排
 * （隔离端口 + 假模型 + 隔离 HOME / PI_APP_CONFIG_DIR / PI_CODING_AGENT_DIR /
 * LOG_DIR，起 `bun src/server.ts`，走完 session.create → agent.start → agent.send →
 * 面板类 RPC → 回滚 → 新一轮 → agent.stop）。脚本自己逐项断言，退出码非 0 即失败。
 *
 * 为什么要包一层：这个脚本原先只能手工跑，`bun run test` 全绿并不覆盖它。
 * 2026-11-28 `__host get_extensions` 的过滤读错了字段，23 个自带扩展的工具全被
 * 滤掉——全量测试照样绿，只有这个脚本是红的，而那次提交没有重跑它。
 *
 * 跑的是 `--warm-pool` 变体：它是缺省变体的超集（同样的检查 + 预热池收养验证）。
 * 上游包不可达时整文件跳过（AGENTS.md "CI vs 本地环境差异"规则）；完全离线，
 * 假模型走本地回环，不消耗 token。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const SCRIPT = path.join(repoRoot, "scripts/pi-contract/e2e-app-upstream.mjs");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

/** 机器负载高时冷启动能到几十秒，脚本内各类等待上限相加远超默认的 180 s */
const E2E_TIMEOUT_MS = 420_000;

function tail(text: string, lines = 40): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

describe.skipIf(!UPSTREAM_AVAILABLE)("app-level upstream e2e (warm-pool variant)", () => {
  it(
    "passes every check of scripts/pi-contract/e2e-app-upstream.mjs --warm-pool",
    async () => {
      // 脚本自己给 app server 铺隔离环境；这里只去掉会改变被测对象的变量
      const env = { ...process.env };
      delete env.PI_BACKEND;
      delete env.PI_CLI_PATH;
      const run = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [SCRIPT, "--warm-pool"],
          { cwd: repoRoot, env, maxBuffer: 32 * 1024 * 1024 },
          (error, stdout, stderr) => {
            resolve({
              code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
              stdout,
              stderr,
            });
          },
        );
      });
      const { code, stdout, stderr } = await run;

      // 通过时也把摘要行带出来，方便在全量日志里看到耗时
      const lines = stdout.split("\n");
      const isCheckLine = (line: string) => /^\s+(ok|FAIL)\s/.test(line);
      const summary = lines
        .filter((line) => line.startsWith("timing:") || line.startsWith("e2e-app-upstream:"))
        .join("\n");
      console.log(`[e2e-app-upstream]\n${summary}`);
      // 失败时先列出没过的检查项本身，再给脚本输出尾部
      const failedChecks = lines.filter((line) => /^\s+FAIL\s/.test(line)).join("\n");
      expect(
        code,
        [
          `e2e-app-upstream exited with ${code}`,
          failedChecks || "(no FAIL line in the script output — see the tail)",
          "",
          tail(lines.filter((line) => !isCheckLine(line)).join("\n"), 15),
          tail(stderr, 20),
        ].join("\n"),
      ).toBe(0);
    },
    E2E_TIMEOUT_MS,
  );
});
