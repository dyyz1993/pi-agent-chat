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
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import setupAmbientStateSentinel, { sentinelParentDir } from "../../helpers/ambient-state-sentinel";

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

/**
 * 命中"拼真实 ~/.pi 路径 + 有写操作"规则、但其实只往一次性目录里写的文件，连同理由
 * 登记在这里。
 */
const WRITES_ONLY_TO_TEMP_DIRS: ReadonlyMap<string, string> = new Map([
  [
    // 给持久化路径 linter 喂的源码字符串里出现 join(homedir(), ".pi", "agent", …)，
    // 文件自己的写操作都落在 mkdtemp 目录
    "test/unit/tools/persistence-path-lint.test.ts",
    "夹具源码字符串，写操作只落在临时目录",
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

  it("no test builds a real ~/.pi path for writing without isolating the env", () => {
    // 行为哨兵（ambient-state-sentinel）只看得见写进"环境里的 agent / app 配置目录"
    // 的文件；直接按 homedir() 拼出来的真实 ~/.pi/... 它看不见。2026-11-28 一口气
    // 翻出三个：project-config.test.ts 用测试数据覆盖真实的 ~/.pi/chat/config.json、
    // process-manager-send-recovery / delegate-operations 把会话存根写进真实的
    // ~/.pi/agent/sessions。静态补这一刀：文件里既拼 join(homedir(), ".pi", …)
    // 又有写操作，就必须同时有隔离痕迹。
    const realHomePiPath = /join\(\s*homedir\(\)\s*,\s*["']\.pi["']/;
    const writes =
      /\b(writeFileSync|writeFile|appendFileSync|mkdirSync|mkdir|rmSync|rm|unlinkSync|symlinkSync|symlink|copyFileSync|cpSync|createWriteStream)\(/;
    const isolates =
      /stubEnv\(|installIsolation\(|vi\.mock\(\s*["']os["']|process\.env\.(PI_CODING_AGENT_DIR|PI_APP_CONFIG_DIR|PI_CHAT_HOME|PI_HOME|HOME)\b|\bHOME\s*:/;
    const offenders: string[] = [];
    for (const file of files) {
      if (WRITES_ONLY_TO_TEMP_DIRS.has(relative(file))) continue;
      const source = readFileSync(file, "utf8");
      if (!realHomePiPath.test(source) || !writes.test(source)) continue;
      if (!isolates.test(source)) offenders.push(relative(file));
    }
    // 要往 ~/.pi 下写，先把 PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR 指到一次性目录
    // （vi.stubEnv，或 test/helpers/extensions/isolated-runtime-env.ts），路径用
    // getProjectSessionDir / getSessionsRoot 这类跟随环境变量的 helper 取。
    expect(offenders).toEqual([]);
  });

  it("the writes-only-to-temp-dirs allowlist only names files that still match the real-home rule", () => {
    const realHomePiPath = /join\(\s*homedir\(\)\s*,\s*["']\.pi["']/;
    const byPath = new Map(files.map((file) => [relative(file), file]));
    for (const [rel, reason] of WRITES_ONLY_TO_TEMP_DIRS) {
      expect(reason.length).toBeGreaterThan(0);
      const file = byPath.get(rel);
      expect(file, `${rel} is in the allowlist but does not exist`).toBeDefined();
      expect(
        realHomePiPath.test(readFileSync(file!, "utf8")),
        `${rel} is in the allowlist but no longer builds a real ~/.pi path: remove it`,
      ).toBe(true);
    }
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

describe("ambient state sentinel (vitest globalSetup)", () => {
  // 哨兵本身也要有护栏：它第一次写出来的时候，泄漏只换来一行 "error during close"，
  // 退出码还是 0——CI 上是绿的。这里验证接线、隔离方向，以及"泄漏 = 非零退出码"。
  it("is wired into every config that starts real runtimes", () => {
    for (const config of ["vitest.config.ts", "vitest.config.integration.ts"]) {
      const source = readFileSync(path.join(repoRoot, config), "utf8");
      expect(source, config).toMatch(
        /globalSetup:\s*\[[^\]]*test\/helpers\/ambient-state-sentinel\.ts/,
      );
    }
  });

  function withSentinel(run: (agentDir: string) => void): {
    exitCode: number | string | undefined;
    errors: string[];
  } {
    const previous = {
      agent: process.env.PI_CODING_AGENT_DIR,
      app: process.env.PI_APP_CONFIG_DIR,
      exitCode: process.exitCode,
    };
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    let exitCode: number | string | undefined;
    try {
      const teardown = setupAmbientStateSentinel({} as never);
      const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
      run(agentDir);
      teardown();
      exitCode = process.exitCode;
      // 哨兵目录自己要清掉
      expect(existsSync(path.dirname(agentDir))).toBe(false);
    } finally {
      spy.mockRestore();
      for (const [key, value] of Object.entries({
        PI_CODING_AGENT_DIR: previous.agent,
        PI_APP_CONFIG_DIR: previous.app,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.exitCode = previous.exitCode;
    }
    return { exitCode, errors };
  }

  it("points the ambient agent dir and app-config dir at one throwaway dir", () => {
    const appConfigDirBefore = process.env.PI_APP_CONFIG_DIR;
    const seen: string[] = [];
    withSentinel((agentDir) => {
      seen.push(agentDir, process.env.PI_APP_CONFIG_DIR ?? "");
      expect(agentDir.startsWith(path.join(sentinelParentDir(), "pi-test-ambient-"))).toBe(true);
      expect(existsSync(agentDir)).toBe(true);
      expect(path.dirname(process.env.PI_APP_CONFIG_DIR ?? "")).toBe(path.dirname(agentDir));
    });
    expect(seen).toHaveLength(2);
    if (appConfigDirBefore !== undefined)
      expect(process.env.PI_APP_CONFIG_DIR).toBe(appConfigDirBefore);
  });

  it("never puts the sentinel under /tmp", () => {
    // /tmp 在网关 path guard 里是"随便读写"的白名单根：哨兵落在那里，只看"能不能写
    // agent 目录"的测试会假红。Linux 的 os.tmpdir() 就是 /tmp（CI 是 ubuntu）。
    expect(["/tmp", "/private/tmp"]).not.toContain(sentinelParentDir());
    expect(sentinelParentDir().startsWith("/tmp/")).toBe(false);
  });

  it("leaves the exit code alone when nothing leaked", () => {
    process.exitCode = undefined;
    const result = withSentinel(() => {});
    expect(result.exitCode).toBeUndefined();
    expect(result.errors).toEqual([]);
  });

  it("fails the run and names the leaked files when a test wrote into the ambient dirs", () => {
    process.exitCode = undefined;
    const result = withSentinel((agentDir) => {
      mkdirSync(path.join(agentDir, "sessions", "x"), { recursive: true });
      writeFileSync(path.join(agentDir, "sessions", "x", "leaked.jsonl"), "{}");
    });
    expect(result.exitCode).toBe(1);
    expect(result.errors.join("\n")).toContain("agent/sessions/x/leaked.jsonl");
  });
});
