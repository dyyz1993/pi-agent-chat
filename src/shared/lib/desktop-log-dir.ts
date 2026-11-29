import { join, resolve } from "node:path";

import { PI_APP_CONFIG_DIR } from "./app-paths";

/**
 * 桌面主进程的日志目录。
 *
 * 不能是相对工作目录的路径：.app 的工作目录是 `Contents/MacOS`，也就是包的内部。没签名的
 * dev 包往里写 `logs/` 能写进去（每次重建包都会被清掉，还破坏了签名封印）；**公证过的包
 * 系统直接禁止改动包内容**，`mkdir logs` 报 EPERM，主进程启动即崩（2026-11-29 实测：
 * 首个公证通过的 Apple Silicon 包冒烟 5/10 失败，根因就在这里）。
 *
 * 所以固定写到 app 配置目录下的 `logs/`（`~/.pi/chat/logs`，测试和隔离环境里跟着
 * `PI_APP_CONFIG_DIR` 走），`LOG_DIR` 给了就用它（相对值按工作目录解析成绝对路径）。
 */
export function resolveDesktopLogDir(
  env: NodeJS.ProcessEnv = process.env,
  appConfigDir: string = PI_APP_CONFIG_DIR,
): string {
  const configured = env.LOG_DIR?.trim();
  return configured ? resolve(configured) : join(appConfigDir, "logs");
}
