/**
 * 上游原装 pi 的 remote-agent-child bootstrap（remote-ssh 传输的远端安装）。
 *
 * fork 时代上传的是单文件编译二进制；上游 CLI 是 npm 包（dist + 依赖闭包），
 * 这里把「上游包 + 依赖闭包 + 本仓 extensions/」打成 tarball 经 scp 上传、
 * 在 `<remoteRuntimeDir>/children/<sha16>/` 解包，并校验远端 node 版本
 * （upstream engines: node >= 22.19.0）。远端布局刻意镜像本机 node_modules：
 *
 *   <versionDir>/node_modules/@earendil-works/pi-coding-agent/   ← 整包（含自带 node_modules）
 *   <versionDir>/node_modules/<dep>...                           ← 依赖闭包（提升层）
 *   <versionDir>/extensions/                                     ← app 扩展目录
 *
 * 远端 CLI 入口 = <versionDir>/node_modules/@earendil-works/pi-coding-agent/dist/cli.js，
 * dist 内的裸 import 按 node 常规解析向上查 <versionDir>/node_modules —— 与本机
 * 完全一致，扩展的 jiti alias（typebox 等）也按同一规则解析。
 *
 * 与 fork bootstrap 的差异：不做二进制平台探测/命名（上游包是纯 JS，node 版本
 * 是唯一平台约束）；版本目录以内容 sha（版本 + 扩展树）为键，已就位则跳过上传。
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { getAppRoot } from "../shared/lib/app-root";
import { buildScpArgs, buildSshArgs, shQuote, shRemotePath } from "./ssh-args";

/** upstream engines（package.json）要求的最低 node 版本。 */
export const UPSTREAM_MIN_NODE_VERSION = "22.19.0";

const exec = (cmd: string, args: string[], timeout = 300_000): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${err.message}\nstderr: ${stderr}`));
        return;
      }
      resolve(stdout);
    });
  });

export interface UpstreamRemoteBootstrapOptions {
  target: string;
  port?: number;
  keyPath?: string;
  remoteShell: string;
  /** 远端 runtime 根（如 ~/.pi/agent/remote-runtime）。 */
  remoteRuntimeDir: string;
  /** 本机上游包目录（node_modules/@earendil-works/pi-coding-agent）。 */
  localUpstreamPackageDir: string;
  /** 本机扩展目录（<repo>/extensions）。 */
  localExtensionsDir: string;
  /** 远端 node 路径（版本校验用）。 */
  remoteNodePath: string;
  /** 测试注入的命令执行；缺省真的 execFile。 */
  exec?: BootstrapExec;
}

export interface UpstreamRemoteBootstrapResult {
  remoteVersionDir: string;
  remoteCliPath: string;
  remoteExtensionsDir: string;
  sha256: string;
  uploaded: boolean;
}

/** 解析 `22.19.0` / `v22.13.1` 形状并比较是否 >= 最低版本（纯函数）。 */
export function nodeVersionSatisfies(versionOutput: string, minimum: string): boolean {
  const normalize = (value: string): number[] | null => {
    const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const actual = normalize(versionOutput);
  const required = normalize(minimum);
  if (!actual || !required) return false;
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== required[index]) return actual[index] > required[index];
  }
  return true;
}

interface PackageJsonLike {
  version?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readPackageJson(packageDir: string): PackageJsonLike {
  return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")) as PackageJsonLike;
}

/** 上游包目录 → 其所在 node_modules 树的根（…/node_modules 的上一级）。 */
export function upstreamNodeModulesRoot(upstreamPackageDir: string): string {
  return upstreamPackageDir.replace(/(\/node_modules\/@earendil-works\/pi-coding-agent)$/, "");
}

/** app 根下"发版产物运行时依赖"清单（与 web 发版包同源）：上游 CLI + 扩展在运行时 import 的 npm 包。 */
export function runtimeDepsManifestPath(appRoot: string = getAppRoot()): string {
  return join(appRoot, "packaging", "web-deps.package.json");
}

/**
 * 清单里的根包名。扩展是 TS 源码、经 jiti 由 CLI 加载，它们 import 的 npm 包
 * （typebox / strip-ansi / ignore / minimatch / yaml / diff / sandbox-runtime…）
 * 不在上游包自己的依赖闭包里——只带上游闭包，远端会在加载第一个扩展时就
 * `Cannot find module 'strip-ansi'`（2026-11-29 真实主机实测）。清单缺失时返回空表。
 */
export function readRuntimeDepsManifestNames(
  manifestPath: string = runtimeDepsManifestPath(),
): string[] {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
    };
    return Object.keys(parsed.dependencies ?? {}).filter(
      (name) => name !== "@earendil-works/pi-coding-agent",
    );
  } catch {
    return [];
  }
}

/**
 * 从 app 的 node_modules 解析依赖闭包（BFS dependencies + optionalDependencies；重复与
 * 自引用去重）。起点是上游包本身，外加 extraRoots（清单里的扩展运行时依赖，按名字在
 * 同一棵 node_modules 下找）。找不到的依赖静默跳过——缺失会在远端启动时以明确的
 * module-not-found 暴露，不在这里猜测。
 */
export function resolveUpstreamDependencyClosure(
  upstreamPackageDir: string,
  options: { maxPackages?: number; extraRoots?: string[] } = {},
): string[] {
  const maxPackages = options.maxPackages ?? 400;
  const root = upstreamNodeModulesRoot(upstreamPackageDir);
  const visited = new Set<string>([upstreamPackageDir]);
  const queue: string[] = [];
  const result: string[] = [];
  for (const name of options.extraRoots ?? []) {
    const candidate = join(root, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      visited.add(candidate);
      result.push(candidate);
      queue.push(candidate);
    }
  }
  queue.unshift(upstreamPackageDir);
  while (queue.length > 0 && result.length < maxPackages) {
    const current = queue.shift();
    if (!current) break;
    let manifest: PackageJsonLike;
    try {
      manifest = readPackageJson(current);
    } catch {
      continue;
    }
    const names = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ];
    for (const name of names) {
      const candidate = join(root, "node_modules", name);
      if (visited.has(candidate) || !existsSync(join(candidate, "package.json"))) continue;
      visited.add(candidate);
      result.push(candidate);
      queue.push(candidate);
    }
  }
  return result;
}

/** 内容 sha：上游版本 + dist 目录树（size 级）+ 扩展树 + 运行时依赖清单。快速且足以作废旧版本目录。 */
export function sha256UpstreamRemoteArtifact(options: {
  localUpstreamPackageDir: string;
  localExtensionsDir: string;
  runtimeDepsManifestPath?: string;
}): string {
  const hash = createHash("sha256");
  const manifest = readPackageJson(options.localUpstreamPackageDir);
  hash.update(`version:${String(manifest.version ?? "unknown")};`);
  hash.update("dist:");
  hashDirectoryTree(hash, join(options.localUpstreamPackageDir, "dist"));
  hash.update("extensions:");
  hashDirectoryTree(hash, options.localExtensionsDir);
  hash.update("runtime-deps:");
  if (options.runtimeDepsManifestPath && existsSync(options.runtimeDepsManifestPath)) {
    hash.update(readFileSync(options.runtimeDepsManifestPath));
  }
  return hash.digest("hex");
}

function hashDirectoryTree(
  hash: ReturnType<typeof createHash>,
  dir: string,
  prefix = "",
): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "__tests__") continue;
    const fullPath = join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      hashDirectoryTree(hash, fullPath, rel);
    } else if (stat.isFile()) {
      hash.update(`file:${rel}:${stat.size};`);
    }
  }
}

export function buildUpstreamRemotePaths(options: {
  remoteRuntimeDir: string;
  sha256: string;
}): { remoteVersionDir: string; remoteCliPath: string; remoteExtensionsDir: string; remoteHashPath: string; remoteUploadPath: string } {
  const remoteVersionDir = `${options.remoteRuntimeDir}/children/upstream-${options.sha256.slice(0, 16)}`;
  const remoteCliPath = `${remoteVersionDir}/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`;
  return {
    remoteVersionDir,
    remoteCliPath,
    remoteExtensionsDir: `${remoteVersionDir}/extensions`,
    remoteHashPath: `${remoteVersionDir}/.content-sha256`,
    remoteUploadPath: `${remoteVersionDir}/upload.tgz.uploading`,
  };
}

export function buildUpstreamRemoteReadyCommand(options: {
  remoteCliPath: string;
  remoteExtensionsDir: string;
  remoteHashPath: string;
  sha256: string;
}): string {
  return [
    `test -f ${shRemotePath(options.remoteCliPath)}`,
    `test -d ${shRemotePath(options.remoteExtensionsDir)}`,
    `test "$(cat ${shRemotePath(options.remoteHashPath)} 2>/dev/null || true)" = ${shQuote(options.sha256)}`,
  ].join(" && ");
}

/** 远端 node 版本校验命令（`<nodePath> --version`；stdout 形如 v22.13.1）。 */
export function buildRemoteNodeVersionCommand(remoteNodePath: string): string {
  return `${remoteNodePath} --version`;
}

/** 跑一条命令（测试注入假实现；缺省真的 execFile）。 */
export type BootstrapExec = (cmd: string, args: string[], timeout?: number) => Promise<string>;

export async function checkRemoteNodeVersion(options: {
  target: string;
  port?: number;
  keyPath?: string;
  remoteShell: string;
  remoteNodePath: string;
  exec?: BootstrapExec;
}): Promise<string> {
  const output = await (options.exec ?? exec)(
    "ssh",
    [
      ...buildSshArgs({ target: options.target, port: options.port, keyPath: options.keyPath }),
      `${options.remoteShell} ${shQuote(buildRemoteNodeVersionCommand(options.remoteNodePath))}`,
    ],
    15_000,
  );
  const version = output.trim().split(/\r?\n/).pop() ?? "";
  if (!nodeVersionSatisfies(version, UPSTREAM_MIN_NODE_VERSION)) {
    throw new Error(
      `Remote node is too old for the upstream pi CLI: found "${version || "(no output)"}", ` +
        `required >= ${UPSTREAM_MIN_NODE_VERSION} (remote node path: ${options.remoteNodePath}).`,
    );
  }
  return version;
}

/**
 * 打包上传：staging（上游包 + 依赖闭包 + extensions）→ tar → scp → 远端解包
 * → 写 sha。已就位（ready command 全过）则跳过上传。
 *
 * 同一台机器、同一份内容（sha）同一时刻只传一次：并发的 `agent.start`（恢复流程给远程项目 tab 建的空会话 +
 * 首页新会话）等同一个 promise。否则两个 scp 往同一个 `upload.tgz.uploading` 里写，远端 `tar` 解到半个包
 * （2026-12-01 xyz-mac 真机验收抓到 "Damaged tar archive" → 那个会话起不来、界面显示 Remote connection lost）。
 */
const inflightBootstraps = new Map<string, Promise<UpstreamRemoteBootstrapResult>>();

export async function bootstrapUpstreamRemoteChild(
  options: UpstreamRemoteBootstrapOptions,
): Promise<UpstreamRemoteBootstrapResult> {
  const { paths, sha256, isReady, ready } = await prepareUpstreamRemoteChild(options);
  if (isReady) return ready;
  const key = `${options.target}:${paths.remoteVersionDir}`;
  const inflight = inflightBootstraps.get(key);
  if (inflight) return inflight;
  const upload = uploadUpstreamRemoteChild(options, paths, sha256).finally(() => {
    inflightBootstraps.delete(key);
  });
  inflightBootstraps.set(key, upload);
  return upload;
}

/** 可测：当前在传的 bootstrap 数（并发去重后应为 0 或 1）。 */
export function inflightBootstrapCount(): number {
  return inflightBootstraps.size;
}

async function prepareUpstreamRemoteChild(options: UpstreamRemoteBootstrapOptions): Promise<{
  paths: ReturnType<typeof buildUpstreamRemotePaths>;
  sha256: string;
  isReady: boolean;
  ready: UpstreamRemoteBootstrapResult;
}> {
  if (!options.target) throw new Error("Remote child bootstrap requires an SSH target.");
  for (const [label, path] of [
    ["local upstream package", options.localUpstreamPackageDir],
    ["local extensions dir", options.localExtensionsDir],
  ] as const) {
    if (!path || !existsSync(path)) {
      throw new Error(`Upstream remote bootstrap requires the ${label}: ${path || "(empty)"}`);
    }
  }

  await checkRemoteNodeVersion({
    target: options.target,
    port: options.port,
    keyPath: options.keyPath,
    remoteShell: options.remoteShell,
    remoteNodePath: options.remoteNodePath,
    exec: options.exec,
  });

  const runtimeDepsManifest = runtimeDepsManifestPath();
  const sha256 = sha256UpstreamRemoteArtifact({
    localUpstreamPackageDir: options.localUpstreamPackageDir,
    localExtensionsDir: options.localExtensionsDir,
    runtimeDepsManifestPath: runtimeDepsManifest,
  });
  const paths = buildUpstreamRemotePaths({
    remoteRuntimeDir: options.remoteRuntimeDir,
    sha256,
  });
  const sshBase = { target: options.target, port: options.port, keyPath: options.keyPath };
  const readyCommand = `${options.remoteShell} ${shQuote(
    buildUpstreamRemoteReadyCommand({
      remoteCliPath: paths.remoteCliPath,
      remoteExtensionsDir: paths.remoteExtensionsDir,
      remoteHashPath: paths.remoteHashPath,
      sha256,
    }),
  )}`;
  const isReady = await (options.exec ?? exec)("ssh", [...buildSshArgs(sshBase), readyCommand])
    .then(() => true)
    .catch(() => false);
  return { paths, sha256, isReady, ready: { ...paths, sha256, uploaded: false } };
}

async function uploadUpstreamRemoteChild(
  options: UpstreamRemoteBootstrapOptions,
  paths: ReturnType<typeof buildUpstreamRemotePaths>,
  sha256: string,
): Promise<UpstreamRemoteBootstrapResult> {
  const run = options.exec ?? exec;
  const sshBase = { target: options.target, port: options.port, keyPath: options.keyPath };
  // staging 布局与远端 children/<dir> 完全一致：upstream-pi 包进 node_modules 层
  const staging = mkdtempSync(join(tmpdir(), "pi-upstream-remote-child-"));
  const tarball = `${staging}.tgz`;
  try {
    const stagingNodeModules = join(staging, "node_modules");
    const stagingPackageDir = join(
      stagingNodeModules,
      "@earendil-works",
      "pi-coding-agent",
    );
    copyDirRecursive(options.localUpstreamPackageDir, stagingPackageDir);
    const localNodeModulesRoot = join(
      upstreamNodeModulesRoot(options.localUpstreamPackageDir),
      "node_modules",
    );
    for (const depDir of resolveUpstreamDependencyClosure(options.localUpstreamPackageDir, {
      extraRoots: readRuntimeDepsManifestNames(runtimeDepsManifestPath()),
    })) {
      const rel = relative(localNodeModulesRoot, depDir);
      if (!rel || rel.startsWith("..")) continue;
      copyDirRecursive(depDir, join(stagingNodeModules, rel));
    }
    copyDirRecursive(options.localExtensionsDir, join(staging, "extensions"));

    await run("tar", ["-czf", tarball, "-C", staging, "."]);
    await run("ssh", [
      ...buildSshArgs(sshBase),
      `${options.remoteShell} ${shQuote(`mkdir -p ${shRemotePath(paths.remoteVersionDir)}`)}`,
    ]);
    await run(
      "scp",
      buildScpArgs({ ...sshBase, localPath: tarball, remotePath: paths.remoteUploadPath }),
    );
    await run("ssh", [
      ...buildSshArgs(sshBase),
      `${options.remoteShell} ${shQuote(
        [
          `tar xzf ${shRemotePath(paths.remoteUploadPath)} -C ${shRemotePath(paths.remoteVersionDir)}`,
          `rm -f ${shRemotePath(paths.remoteUploadPath)}`,
          `printf %s ${shQuote(sha256)} > ${shRemotePath(paths.remoteHashPath)}`,
          `test -f ${shRemotePath(paths.remoteCliPath)}`,
        ].join(" && "),
      )}`,
    ]);
    return { ...paths, sha256, uploaded: true };
  } finally {
    // tarball 有 30 MB，以前只删了 staging 目录、把它留在了 /tmp（每次上传留一个）
    rmSync(staging, { recursive: true, force: true });
    rmSync(tarball, { force: true });
  }
}

/** 复制目录（跟随内容、跳过软链；含上游包自带的嵌套 node_modules）。纯 fs 实现。 */
function copyDirRecursive(source: string, destination: string): void {
  const stat = statSync(source);
  if (!stat.isDirectory()) return;
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      writeFileSync(destinationPath, readFileSync(sourcePath));
    }
  }
}
