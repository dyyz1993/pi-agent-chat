#!/usr/bin/env node
/**
 * 发版产物的运行时依赖清单（单一来源）：packaging/web-deps.package.json
 *
 * 发版包（release.yml 的 pi-chat-web.tar.gz、Dockerfile 的镜像）不带 app 仓库的
 * node_modules，只带一个最小的 node_modules，内容就是这份清单。app 的服务端 bundle
 * 把绝大多数依赖打了进去，运行时还需要从 node_modules 里拿的只有三类：
 *  1. 服务端 bundle 的 external（build-server.sh / release.yml 的 --external）；
 *  2. 上游 CLI 本体 @earendil-works/pi-coding-agent（app 用 `node <cli>` 起 it）；
 *  3. 仓库根 extensions/** 在运行时 import 的 npm 包——扩展是 TS 源码，由 CLI 经 jiti
 *     现场加载，从 <app 根>/extensions/** 向上解析到 <app 根>/node_modules。
 * 这份清单原先手写在 release.yml 和 Dockerfile 的 heredoc 里，两处各一份，重构时
 * 漏了扩展依赖（yaml 等），产物里扩展会加载失败。现在由 app 的 package.json 派生，
 * 版本号与 app 完全一致。
 *
 * 用法：
 *   node scripts/release/web-deps.mjs           # 校验：与仓库里的清单不一致则退出码 1
 *   node scripts/release/web-deps.mjs --write   # 重新生成清单
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MANIFEST_PATH = path.join(repoRoot, "packaging", "web-deps.package.json");

/** app 用 `node <cli>` 起的上游 CLI；服务端自己也从它加载 ModelRuntime / ModelRegistry（版本跟 app 的精确 pin） */
export const CLI_PACKAGE = "@earendil-works/pi-coding-agent";

/**
 * 服务端 bundle 不打包、运行时从 node_modules 取的包。build-server.sh 和 release.yml 的
 * --external 列表必须与它一致（test/unit/utils/web-deps-manifest.test.ts 会核对）。
 * 上游 CLI 包必须留在 external 里：服务端在进程内用它列模型，把它整个内联进 ESM bundle
 * 会把它的 CJS 依赖也带进来，在 node 下一启动就抛
 * "Dynamic require of "child_process" is not supported"。
 */
export const SERVER_BUNDLE_EXTERNALS = [
  "@modelcontextprotocol/sdk",
  "@dyyz1993/rpc-core",
  "ws",
  CLI_PACKAGE,
];

const NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** 去掉注释：只留会在运行时真正执行的 import 语句 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");
}

const IMPORT_PATTERNS = [
  /(?:import|export)\s+(?:type\s+)?[^'"();]*?from\s*["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  /import\s+["']([^"']+)["']/g,
  /require\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function packageOf(specifier) {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("node:")) return undefined;
  if (NODE_BUILTINS.has(specifier)) return undefined;
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}

function isRuntimeExtensionSource(file) {
  const relative = path.relative(path.join(repoRoot, "extensions"), file).split(path.sep).join("/");
  if (/\.(test|spec)\.tsx?$/.test(relative)) return false;
  // _compat/testing 只被测试加载（它 import vitest）
  return !relative.startsWith("_compat/testing/");
}

function isRuntimeAppSource(file) {
  const relative = path.relative(path.join(repoRoot, "src"), file).split(path.sep).join("/");
  return (
    !/\.(test|spec)\.tsx?$/.test(relative) &&
    !relative.includes("/__tests__/") &&
    !relative.includes("/test/")
  );
}

/** 收集一组源码文件在运行时 import 的 npm 包（不含 node 内置模块与相对路径） */
function collectRuntimeImports(files) {
  const packages = new Set();
  for (const file of files) {
    const source = stripComments(readFileSync(file, "utf8"));
    for (const pattern of IMPORT_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        const name = packageOf(match[1]);
        if (name) packages.add(name);
      }
    }
  }
  return [...packages].sort();
}

/** 仓库根 extensions/** 在运行时 import 的 npm 包 */
export function collectExtensionRuntimeImports() {
  return collectRuntimeImports(
    walk(path.join(repoRoot, "extensions")).filter(isRuntimeExtensionSource),
  );
}

/** app 的 src/** 在运行时 import、且服务端 bundle 不打包（--external）的包 */
export function collectServerExternalsNeeded() {
  const appImports = new Set(
    collectRuntimeImports(walk(path.join(repoRoot, "src")).filter(isRuntimeAppSource)),
  );
  return SERVER_BUNDLE_EXTERNALS.filter((name) => appImports.has(name)).sort();
}

/**
 * 由 app 的 package.json 派生发版运行时依赖清单。
 * 抛错的情况：运行时需要的包不在 app 的 dependencies 里（产物里不会有它）。
 */
export function buildWebDepsManifest() {
  const app = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const dependencies = app.dependencies ?? {};
  const devDependencies = app.devDependencies ?? {};
  const reasons = new Map();
  for (const name of collectServerExternalsNeeded()) reasons.set(name, "服务端 bundle 的 external");
  reasons.set(CLI_PACKAGE, "app 用 node 起的上游 CLI");
  for (const name of collectExtensionRuntimeImports()) reasons.set(name, "扩展在运行时 import");

  const missing = [...reasons.keys()].filter((name) => !(name in dependencies)).sort();
  if (missing.length > 0) {
    throw new Error(
      [
        "这些运行时需要的包不在 app 的 dependencies 里，发版产物会缺依赖：",
        ...missing.map(
          (name) =>
            `  - ${name}（${reasons.get(name)}${name in devDependencies ? "；现在只在 devDependencies 里" : ""}）`,
        ),
      ].join("\n"),
    );
  }

  const entries = [...reasons.keys()].sort().map((name) => [name, dependencies[name]]);
  return {
    name: "pi-chat-web-deps",
    private: true,
    description:
      "发版产物（pi-chat-web.tar.gz / Docker 镜像）自带的最小 node_modules。由 scripts/release/web-deps.mjs 从 app 的 package.json 派生，不要手改。",
    dependencies: Object.fromEntries(entries),
  };
}

function normalize(manifest) {
  // 生成时带的说明字段不参与比较，只比依赖
  return JSON.stringify(manifest.dependencies);
}

function isCheck(args) {
  return !args.includes("--write");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = buildWebDepsManifest();
  if (!isCheck(process.argv.slice(2))) {
    mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
    writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `wrote ${path.relative(repoRoot, MANIFEST_PATH)} (${Object.keys(manifest.dependencies).length} packages)`,
    );
    process.exit(0);
  }
  let current;
  try {
    current = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  } catch {
    console.error(
      `${path.relative(repoRoot, MANIFEST_PATH)} 不存在或不是合法 JSON —— 跑 node scripts/release/web-deps.mjs --write`,
    );
    process.exit(1);
  }
  if (normalize(current) !== normalize(manifest)) {
    console.error(
      [
        `${path.relative(repoRoot, MANIFEST_PATH)} 与 app 的 package.json / 扩展的运行时 import 不一致。`,
        "应为：",
        JSON.stringify(manifest.dependencies, null, 2),
        "修复：node scripts/release/web-deps.mjs --write",
      ].join("\n"),
    );
    process.exit(1);
  }
  console.log(
    `${path.relative(repoRoot, MANIFEST_PATH)} is up to date (${Object.keys(manifest.dependencies).length} packages)`,
  );
}
