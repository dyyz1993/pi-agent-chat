/**
 * electrobun 主进程入口。只做一件事：在加载任何 server 模块之前把 app 根目录声明好，
 * 然后把真正的桌面主流程（desktop-main.ts）动态 import 进来。
 *
 * app 根的来源，按优先级：
 *  1. 仓库根（dev 包在仓库的 build/ 下面，从 bundle 所在目录往上找）；
 *  2. 包里的自包含运行时 Contents/Resources/app/runtime/（scripts/build-desktop.sh 打进去的
 *     node + 上游 CLI 依赖闭包 + extensions/；.app 拷到仓库外分发时靠它）。
 *
 * 为什么必须拆成两个文件：server-config、扩展发现这些模块在 import 时就按工作目录
 * 解析路径（上游 CLI 的缺省路径、app 自带的 extensions/），而静态 import 会先于本模块的
 * 顶层代码执行——在同一个文件里来不及。同理，自包含运行时里的 node 要在这里就通过
 * PI_NODE_PATH 告诉 server-config（它在 import 时把 node 的目录放进 PATH，CLI 子进程
 * 用的就是 PATH 上的 `node`）。
 *
 * `.app` 用 `open` 启动时工作目录是 `.app/Contents/MacOS`，那里没有 node_modules/ 和
 * extensions/，会话起不来（2026-11-29 实测）。这里不能改用 process.chdir()：electrobun
 * 的更新器按工作目录读 `../Resources/version.json`，读不到会抛错让窗口都出不来。
 * 详见 shared/lib/app-root.ts 与 desktop-working-dir.ts。
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { setAppRoot } from "../shared/lib/app-root";
import {
  isPiAgentChatRepoRoot,
  resolveBundledNodePath,
  resolveBundledRuntimeDir,
  resolveDesktopWorkingDir,
} from "../shared/lib/desktop-working-dir";

const bundleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolveDesktopWorkingDir(bundleDir, isPiAgentChatRepoRoot);
const bundledRuntime = repoRoot === null ? resolveBundledRuntimeDir(bundleDir) : null;
const appRoot = repoRoot ?? bundledRuntime;
if (appRoot) {
  setAppRoot(appRoot);
  const bundledNode = bundledRuntime === null ? null : resolveBundledNodePath(bundledRuntime);
  if (bundledNode) {
    process.env.PI_NODE_PATH ??= bundledNode;
  }
  console.warn(
    `[desktop] app root -> ${appRoot}${bundledRuntime ? " (bundled runtime)" : ""}` +
      (bundledNode ? `; node -> ${bundledNode}` : ""),
  );
} else {
  console.warn(
    `[desktop] could not locate the app root from ${bundleDir}; using the working directory ${process.cwd()}. ` +
      "Sessions need node_modules/@earendil-works/pi-coding-agent and extensions/ next to the app root " +
      "(or a self-contained runtime from scripts/build-desktop.sh inside the bundle).",
  );
}

await import("./desktop-main");
