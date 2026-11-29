#!/usr/bin/env node
/**
 * 从 electrobun 的"自解压包"里取出完整的 .app。
 *
 * canary / stable 渠道下 electrobun 把完整 .app 打进 Contents/Resources/<hash>.tar.zst，包里只剩
 * 一个 launcher（首次启动才解压）。签名、公证、冒烟都要针对完整的 .app，所以构建脚本和
 * "Intel 版在 Intel 机器上打、拷回本机签名"的流程都会先做这一步。
 *
 *   用法：node scripts/release/unpack-desktop-bundle.mjs <wrapper.app> <out-dir>
 *   输出：<out-dir>/<name>.app，路径打印到 stdout
 *
 * 解压用 node 自带的 zstd（zlib.createZstdDecompress，node >= 22.15），不依赖 electrobun 的
 * zig-zstd（npm 包只带宿主机架构那一份）或系统 zstd。
 */
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { execFileSync } from "node:child_process";

const [wrapperArg, outDirArg] = process.argv.slice(2);
if (!wrapperArg || !outDirArg) {
  console.error("usage: node scripts/release/unpack-desktop-bundle.mjs <wrapper.app> <out-dir>");
  process.exit(2);
}
if (typeof createZstdDecompress !== "function") {
  console.error(`node ${process.version} has no zlib zstd support (need >= 22.15)`);
  process.exit(1);
}
const wrapper = resolve(wrapperArg);
const outDir = resolve(outDirArg);
const resources = join(wrapper, "Contents", "Resources");
const payload = existsSync(resources)
  ? readdirSync(resources).find((name) => name.endsWith(".tar.zst"))
  : undefined;
if (!payload) {
  console.error(`no *.tar.zst payload under ${resources} (is this a canary/stable wrapper app?)`);
  process.exit(1);
}
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const tarPath = join(outDir, ".payload.tar");
const started = Date.now();
await pipeline(
  createReadStream(join(resources, payload)),
  createZstdDecompress(),
  createWriteStream(tarPath),
);
execFileSync("tar", ["-xf", tarPath, "-C", outDir], { stdio: "inherit" });
rmSync(tarPath, { force: true });
const app = readdirSync(outDir).find(
  (name) => name.endsWith(".app") && statSync(join(outDir, name)).isDirectory(),
);
if (!app) {
  console.error(`the payload did not contain an .app (extracted to ${outDir})`);
  process.exit(1);
}
// electrobun 只写 CFBundleVersion；Finder / 系统信息显示的"版本"读的是 CFBundleShortVersionString。
// 完整包从自解压包里取出后（也就是签名之前）补上，两个版本号保持一致。
const infoPlist = join(outDir, app, "Contents", "Info.plist");
const plutil = (...args) => execFileSync("plutil", args, { encoding: "utf8" }).trim();
const buildVersion = plutil("-extract", "CFBundleVersion", "raw", "-o", "-", infoPlist);
const hasShortVersion = (() => {
  try {
    return plutil("-extract", "CFBundleShortVersionString", "raw", "-o", "-", infoPlist) !== "";
  } catch {
    return false;
  }
})();
if (buildVersion && !hasShortVersion) {
  execFileSync("plutil", [
    "-replace",
    "CFBundleShortVersionString",
    "-string",
    buildVersion,
    infoPlist,
  ]);
}
console.log(join(outDir, app));
console.error(
  `unpacked ${payload} -> ${join(outDir, app)} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
);
