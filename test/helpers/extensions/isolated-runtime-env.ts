/**
 * 真实 CLI / app server 测试的隔离环境（硬性要求，见 AGENTS.md「真实运行时测试的隔离」）。
 *
 * fork 的 hooks 扩展会读并执行用户真实的 `~/.claude` hooks，规则 / LSP / 记忆类扩展
 * 也读 HOME 下的配置；node 在 HOME 未设置时会退回到系统用户目录（真实的家目录）。
 * 所以任何起上游 CLI 或 `src/server.ts` 的测试，都必须把 HOME 和 PI_CODING_AGENT_DIR
 * 指到一次性目录。`test/regression/agent/isolated-runtime-in-tests.test.ts` 会扫描
 * 所有起真实运行时的测试文件，缺 HOME 就红。
 */
import { mkdirSync } from "node:fs";
import path from "node:path";

export interface IsolatedRuntimeDirs {
  home: string;
  agentDir: string;
  appConfigDir: string;
}

/** 在 `root` 下建好隔离用的 home / agent / app-config 目录。 */
export function makeIsolatedRuntimeDirs(root: string): IsolatedRuntimeDirs {
  const dirs = {
    home: path.join(root, "home"),
    agentDir: path.join(root, "agent"),
    appConfigDir: path.join(root, "app-config"),
  };
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}

/**
 * 起上游 CLI 的环境：只有隔离目录 + 调用方给的额外变量（刻意不继承 process.env，
 * 用户 shell 里的 PI_* / HOME 不会漏进去）。
 */
export function isolatedCliEnv(
  root: string,
  agentDir: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return { HOME: home, PI_CODING_AGENT_DIR: agentDir, ...extra };
}

/**
 * 起 app server（`bun src/server.ts`）的隔离覆盖项：展开在 `process.env` 之后，
 * HOME / PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR 一律指到一次性目录。
 */
export function isolatedServerEnvOverrides(root: string): Record<string, string> {
  const dirs = makeIsolatedRuntimeDirs(root);
  return {
    HOME: dirs.home,
    PI_CODING_AGENT_DIR: dirs.agentDir,
    PI_APP_CONFIG_DIR: dirs.appConfigDir,
  };
}
