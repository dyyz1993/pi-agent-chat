/**
 * @vitest-environment node
 *
 * 护栏：任何起真实运行时（上游 CLI、app server）的测试或脚本都必须隔离 HOME。
 *
 * 背景（2026-11-28 踩过两次）：fork 的 hooks 扩展会读并执行用户真实的 ~/.claude
 * hooks，规则 / LSP / 记忆类扩展读 HOME 下的配置；而 node 在 HOME 未设置时会退回
 * 到系统用户目录。一条没隔离的测试在仓库里存在了很久（memory/e2e.test.ts 起真实
 * app server）：每跑一次全量，就在用户真实的 ~/.pi/agent/sessions 里留一个空会话、
 * 重写一次真实的 ~/.pi/chat/config.json。
 *
 * 规则：文件里只要出现"起真实运行时"的特征（new UpstreamRpcClient(、spawn bun
 * src/server.ts、spawn 时带 --mode rpc），就必须同时出现隔离证据（HOME: 键、
 * isolatedCliEnv( 或 isolatedServerEnvOverrides(）。只做静态扫描，不起任何进程。
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const SPAWN_MARKERS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "new UpstreamRpcClient(", pattern: /new UpstreamRpcClient\(/ },
  {
    label: "spawn bun src/server.ts",
    pattern: /spawn\(\s*["']bun["']\s*,\s*\[[^\]]*src\/server\.ts/,
  },
  { label: "spawn with --mode rpc", pattern: /["']--mode["']\s*,\s*["']rpc["']/ },
];

const ISOLATION_MARKERS: ReadonlyArray<RegExp> = [
  /\bHOME\s*:/, // env 对象里的 HOME 键
  /\bisolatedCliEnv\(/,
  /\bisolatedServerEnvOverrides\(/,
];

/**
 * 命中"起真实运行时"特征、但其实从不启动进程的文件，连同理由登记在这里。
 * 名单外的文件一律按真实启动处理。
 */
const NEVER_STARTS_A_PROCESS: ReadonlyMap<string, string> = new Map([
  [
    // 纯函数测试（ssh 命令模板/路径映射），夹具里的 "--mode rpc" 字符串只是数据
    "test/unit/agent/upstream-remote-launch.test.ts",
    "纯函数拼装测试，不 spawn 任何进程",
  ],
  [
    "test/unit/utils/upstream-backend-config.test.ts",
    "用不存在的 CLI 路径构造客户端，断言 start() 在 spawn 之前就拒绝",
  ],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(full);
  }
  return out;
}

function relative(file: string): string {
  return path.relative(repoRoot, file);
}

describe("tests and scripts that start the real runtime isolate HOME", () => {
  const files = [...walk(path.join(repoRoot, "test")), ...walk(path.join(repoRoot, "scripts"))];

  it("found the runtime-spawning files it is meant to police", () => {
    const spawning = files.filter((file) =>
      SPAWN_MARKERS.some(({ pattern }) => pattern.test(readFileSync(file, "utf8"))),
    );
    expect(spawning.length).toBeGreaterThan(5);
    expect(spawning.map(relative)).toContain("scripts/pi-contract/e2e-app-upstream.mjs");
  });

  it("every runtime-spawning file carries an isolation marker", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith("isolated-runtime-in-tests.test.ts")) continue;
      if (NEVER_STARTS_A_PROCESS.has(relative(file))) continue;
      const source = readFileSync(file, "utf8");
      const spawns = SPAWN_MARKERS.filter(({ pattern }) => pattern.test(source)).map(
        ({ label }) => label,
      );
      if (spawns.length === 0) continue;
      if (!ISOLATION_MARKERS.some((pattern) => pattern.test(source))) {
        offenders.push(`${relative(file)} (starts: ${spawns.join(", ")})`);
      }
    }
    // 新增/修改起真实运行时的测试时，用 test/helpers/extensions/isolated-runtime-env.ts
    // 构造环境（isolatedCliEnv / isolatedServerEnvOverrides），不要手拼 env。
    expect(offenders).toEqual([]);
  });

  it("the never-spawns allowlist only names files that still match a spawn marker", () => {
    const byPath = new Map(files.map((file) => [relative(file), file]));
    for (const [rel] of NEVER_STARTS_A_PROCESS) {
      const file = byPath.get(rel);
      expect(file, `${rel} is in the allowlist but does not exist`).toBeDefined();
      const source = readFileSync(file!, "utf8");
      expect(
        SPAWN_MARKERS.some(({ pattern }) => pattern.test(source)),
        `${rel} is in the allowlist but no longer matches a spawn marker: remove it`,
      ).toBe(true);
    }
  });

  it("every fixture path a test or script names is tracked by git", () => {
    // A fixture that .gitignore happens to match (the `*.cjs` rule once swallowed
    // the fake ssh shim) exists only on the machine that wrote it: the suite is
    // green there and fails everywhere else. Any `test/.../fixtures/<file>` literal
    // in a test or script must therefore be a tracked file.
    const fileLiteral = /["'`](test\/[\w./-]*\/fixtures\/[\w./-]+\.\w+)["'`]/g;
    const tracked = new Set(
      execFileSync("git", ["ls-files", "test"], { cwd: repoRoot, encoding: "utf8" })
        .split("\n")
        .filter(Boolean),
    );
    const untracked: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(fileLiteral)) {
        if (!tracked.has(match[1])) untracked.push(`${relative(file)} -> ${match[1]}`);
      }
    }
    expect(untracked).toEqual([]);
  });
});
