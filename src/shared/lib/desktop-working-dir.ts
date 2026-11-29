import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 桌面主进程的 app 根目录（package.json、node_modules/、extensions/ 所在处）在哪。
 *
 * electrobun 打出来的 .app 用 `open` 启动时，进程工作目录是 `.app/Contents/MacOS`；那里
 * 既没有 `node_modules/`（上游 CLI 的缺省路径按它解析）也没有 `extensions/`（app 自带
 * 扩展也按它解析），会话根本起不来。fork 时代没暴露，是因为 `.env` 里有一条指向 fork 的
 * 绝对 `PI_CLI_PATH`，扩展又在 fork 包里。
 *
 * dev 包在仓库的 `build/` 下面，所以从 bundle 所在目录往上找仓库根即可。找到后由入口
 * setAppRoot() 声明给按 cwd 解析的那两处（见 app-root.ts）；工作目录本身不能改——
 * electrobun 的更新器按它读 `../Resources/version.json`。找不到仓库根（.app 被拷到仓库外
 * 分发）就看包里有没有自包含运行时（resolveBundledRuntimeDir，scripts/build-desktop.sh
 * 打进去的）；都没有才返回 null，由调用方保持原样并打日志。
 */
export function resolveDesktopWorkingDir(
  bundleDir: string,
  isRepoRoot: (dir: string) => boolean,
  maxHops = 12,
): string | null {
  let current = dirname(bundleDir) === bundleDir ? bundleDir : bundleDir.replace(/[\\/]+$/, "");
  for (let hops = 0; hops <= maxHops; hops += 1) {
    if (isRepoRoot(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** 仓库根的判据：有 package.json、extensions/、以及装好的上游 CLI */
export function isPiAgentChatRepoRoot(dir: string): boolean {
  return (
    existsSync(join(dir, "package.json")) &&
    existsSync(join(dir, "extensions")) &&
    existsSync(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"))
  );
}

/**
 * 打进 .app 的自包含运行时：`Contents/Resources/app/runtime/`（scripts/build-desktop.sh 用
 * electrobun.config.ts 的拷贝规则放进去：web-deps 清单装出来的 node_modules/ + extensions/ +
 * node/bin/node + package.json）。.app 被拷到仓库外时它就是 app 根；布局刻意满足
 * isPiAgentChatRepoRoot 的三条判据。日常 dev 包不带它，返回 null。
 */
export function resolveBundledRuntimeDir(
  bundleDir: string,
  isRuntimeRoot: (dir: string) => boolean = isPiAgentChatRepoRoot,
): string | null {
  const candidate = join(dirname(bundleDir), "runtime");
  return isRuntimeRoot(candidate) ? candidate : null;
}

/** 自包含运行时里的 node 可执行文件（<app 根>/node/bin/node）；没有就返回 null。 */
export function resolveBundledNodePath(appRoot: string): string | null {
  const candidate = join(appRoot, "node", "bin", "node");
  return existsSync(candidate) ? candidate : null;
}
