/**
 * vitest globalSetup：全量测试的"环境状态哨兵"。
 *
 * 背景（2026-11-28 实测）：`src/server-config.ts` 在模块加载时就把仓库的 `.env` 读进
 * `process.env`（不覆盖已有值）。任何测试文件只要（间接）import 了它，同一个 vitest
 * worker 里后面所有测试文件的 `process.env` 都带着 `.env` 的值——worktree 里包括
 * `PI_CODING_AGENT_DIR=<那个 worktree 的 agent 目录>`。接着凡是把 `process.env` 原样
 * 传给子进程、又没自己隔离的测试，就把会话、file-store 对象写进了那个 agent 目录
 * （`session/ready.test.ts` 一次全量写 3380 个文件；主仓里没有这个变量时写的是用户
 * 真实的 `~/.pi/agent`）。静态扫描（isolated-runtime-in-tests）只看得到测试文件自己的
 * spawn 语句，看不到这种"环境继承 + helper 起进程"的路径。
 *
 * 做法：跑测试之前先把 `PI_CODING_AGENT_DIR` / `PI_APP_CONFIG_DIR` 指到一次性目录
 * （`.env` 的 `??=` 语义压不过它），全部跑完之后检查这个目录——里面只要多出一个
 * 文件，就说明有测试没隔离自己，直接让这一轮失败并列出泄漏的路径。
 *
 * 不动 HOME：哨兵目录放在系统临时目录下（macOS 是 /var/folders/…，不是 /tmp），
 * 因为 /tmp 在网关 path guard 和若干逻辑里是"随便读写"的白名单根——哨兵落在这里，
 * 两个只看"能不能写 agent 目录"的测试会假红。Linux 的 os.tmpdir() 就是 /tmp（CI 是
 * ubuntu），所以那里改用 HOME 下的缓存目录。
 */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";

const MAX_REPORTED = 50;

/** 哨兵目录的父目录：系统临时目录，除非它就是 /tmp（白名单根） */
export function sentinelParentDir(): string {
  let tmp = tmpdir();
  try {
    tmp = realpathSync(tmp);
  } catch {
    // 用原值
  }
  if (tmp === "/tmp" || tmp === "/private/tmp") {
    const cache = path.join(homedir(), ".cache");
    mkdirSync(cache, { recursive: true });
    return cache;
  }
  return tmp;
}

function listFiles(root: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) listFiles(full, out);
    else out.push(full);
    if (out.length >= MAX_REPORTED) return out;
  }
  return out;
}

export default function setupAmbientStateSentinel(_project: TestProject): () => void {
  const root = mkdtempSync(path.join(sentinelParentDir(), "pi-test-ambient-"));
  const agentDir = path.join(root, "agent");
  const appConfigDir = path.join(root, "app-config");
  for (const dir of [agentDir, appConfigDir]) mkdirSync(dir, { mode: 0o700 });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_APP_CONFIG_DIR = appConfigDir;

  return () => {
    let leaked: string[];
    try {
      leaked = listFiles(root).map((file) => path.relative(root, file));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    if (leaked.length === 0) return;
    // vitest 对 global teardown 抛出的错只打一行 "error during close"，退出码照旧是 0；
    // 必须自己把退出码置成 1，否则 CI 上是绿的。
    process.exitCode = 1;
    console.error(
      [
        "",
        "AMBIENT STATE LEAK: 测试把状态写进了环境里的 agent 目录 / app 配置目录",
        "（见 test/helpers/ambient-state-sentinel.ts）。有测试起了真实运行时却没有隔离自己：",
        "起 CLI / app server 必须用 test/helpers/extensions/isolated-runtime-env.ts",
        "（isolatedCliEnv / isolatedServerEnvOverrides）或 test/helpers/integration-server.ts。",
        `泄漏的文件（相对哨兵目录，最多列 ${MAX_REPORTED} 个）：`,
        ...leaked.map((file) => `  ${file}`),
        "",
      ].join("\n"),
    );
  };
}
