#!/usr/bin/env bun
/**
 * 桌面主进程的启动环境变量写进 .app 的 Info.plist（`LSEnvironment`）。
 *
 * electrobun 的 launcher 拿自己继承到的环境去起 bun，所以经 Finder / `open` 启动时，只有
 * LSEnvironment 里的变量能到主进程。目前只放一个：
 *
 *   BUN_JSC_numberOfGCMarkers=1
 *
 * bun 的并行 GC 标记线程之间有竞态（oven-sh/bun#27312，1.3.9 ~ 1.3.14 都没修；同样的崩溃签名
 * 还有 #34476、#37231）。electrobun 1.13.1 自带 bun 1.3.9，在 12 线程的 Apple Silicon 上启动后
 * 1~8 秒内会在 JSC 的 Heap Helper Thread 或主 JS 线程（GC 阶段）段错误，26 份崩溃报告全落在这条
 * 路径上；2 核的 Intel 测试机 0/32。把标记线程降到 1 个是上面 issue 里验证过的缓解。
 *
 * 直接跑 `Contents/MacOS/bun ../Resources/main.js` 不经过 launcher，要自己带上这个变量
 * （scripts/release/smoke-desktop-bundle.mjs 已经带了）。
 *
 * electrobun.config.ts 把这个脚本同时挂成 postBuild（dev 包，以及自解压包里的完整 .app）和
 * postWrap（canary / stable 外层的自解压壳）hook。hook 字符串不分词、不能带参数，所以改哪个
 * plist 由 electrobun 给 hook 的环境变量决定：有 ELECTROBUN_WRAPPER_BUNDLE_PATH 就是外层壳。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DESKTOP_LAUNCH_ENV = { BUN_JSC_numberOfGCMarkers: "1" };

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";

/** The Info.plist electrobun wants patched for this hook run (see the env it hands to build hooks). */
export function resolveTargetPlist(env = process.env) {
  const wrapper = env.ELECTROBUN_WRAPPER_BUNDLE_PATH;
  if (wrapper) return join(wrapper, "Contents", "Info.plist");
  const { ELECTROBUN_BUILD_DIR: dir, ELECTROBUN_APP_NAME: name } = env;
  if (!dir || !name) {
    throw new Error(
      "ELECTROBUN_BUILD_DIR / ELECTROBUN_APP_NAME are not set: this script only runs as an electrobun build hook",
    );
  }
  return join(dir, `${name}.app`, "Contents", "Info.plist");
}

/** Replaces `LSEnvironment` in the Info.plist with exactly `launchEnv`. Returns what was written. */
export function writeLaunchEnvironment(
  plistPath,
  launchEnv = DESKTOP_LAUNCH_ENV,
  plistBuddy = PLIST_BUDDY,
) {
  if (!existsSync(plistPath)) throw new Error(`Info.plist not found: ${plistPath}`);
  // Delete fails when the key is absent; that is the normal case on a fresh build.
  try {
    execFileSync(plistBuddy, ["-c", "Delete :LSEnvironment", plistPath], { stdio: "pipe" });
  } catch {
    // not there yet
  }
  const commands = ["-c", "Add :LSEnvironment dict"];
  for (const [key, value] of Object.entries(launchEnv)) {
    commands.push("-c", `Add :LSEnvironment:${key} string ${value}`);
  }
  commands.push(plistPath);
  execFileSync(plistBuddy, commands, { stdio: "inherit" });
  // Read it back: a half-written plist would only show up at launch, as a silently missing env.
  const written = JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8" }),
  ).LSEnvironment;
  if (JSON.stringify(written) !== JSON.stringify(launchEnv)) {
    throw new Error(
      `LSEnvironment in ${plistPath} is ${JSON.stringify(written)}, expected ${JSON.stringify(launchEnv)}`,
    );
  }
  return written;
}

// bun: import.meta.main; node (the unit test imports this file): compare argv[1]
const isMain =
  import.meta.main ||
  (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const plist = resolveTargetPlist();
  writeLaunchEnvironment(plist);
  console.log(`desktop launch env written to ${plist}:`, DESKTOP_LAUNCH_ENV);
}
