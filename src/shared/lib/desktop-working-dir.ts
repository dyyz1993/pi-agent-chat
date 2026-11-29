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
 * electrobun 的更新器按它读 `../Resources/version.json`。找不到（比如把 .app 拷到仓库
 * 外面分发）就返回 null，由调用方保持原样并打日志——那种形态需要把 extensions/ 和
 * 运行时依赖打进包里，不是这个函数能解决的。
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
