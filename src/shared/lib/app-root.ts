import { resolve } from "node:path";

let appRootOverride: string | null = null;

/**
 * 声明 app 的安装根目录（package.json、node_modules/、extensions/ 所在处）。
 *
 * 只有桌面入口需要调用：`.app` 的工作目录在 `Contents/MacOS` 里，而运行时依赖
 * （上游 CLI、自带的 extensions/）在仓库根。不能靠 process.chdir() 解决——electrobun
 * 的更新器按工作目录读 `../Resources/version.json`，读不到会直接抛错让 app 起不来
 * （2026-11-29 实测）。必须在加载任何 server 模块之前调用：server-config 的
 * `config.piCliPath` 是在 import 时算好的。
 */
export function setAppRoot(dir: string): void {
  appRootOverride = resolve(dir);
}

/**
 * app 根目录：桌面入口声明过就是它，否则是工作目录（server / 脚本都从仓库根启动）。
 * 按 cwd 解析运行时依赖的代码（上游 CLI 路径、自带扩展目录）都以它为基准。
 */
export function getAppRoot(): string {
  return appRootOverride ?? process.cwd();
}
