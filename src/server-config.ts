/**
 * Web server configuration — single source of truth.
 * Values are read from environment variables with sensible defaults.
 *
 * PI_CLI_PATH — 上游 pi CLI 入口；未设置时默认 app 根 node_modules 安装产物。
 * 扩展路径从用户目录 ~/.pi/agent/extensions/ 与 app 自带 extensions/ 自动发现。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const DOTENV_SEARCH_DEPTH = 12;
const PATH_DELIMITER = process.platform === "win32" ? ";" : ":";

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function applyDotEnvFile(path: string, env: NodeJS.ProcessEnv): void {
  const content = readFileSync(path, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, key, rawValue] = match;
    env[key] ??= unquoteEnvValue(rawValue);
  }
}

function findAncestorFile(startDir: string, fileName: string): string | null {
  let current = resolve(startDir);
  for (let i = 0; i < DOTENV_SEARCH_DEPTH; i += 1) {
    const candidate = join(current, fileName);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function defaultEnvSearchDirs(): string[] {
  const dirs = [process.cwd(), process.env.PWD ?? ""];
  try {
    dirs.push(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // import.meta.url can be unavailable in some bundled test contexts.
  }
  if (process.argv[1]) dirs.push(dirname(process.argv[1]));
  return dirs.filter(Boolean);
}

export function loadDotEnvFromAncestors(
  env: NodeJS.ProcessEnv = process.env,
  startDirs: string[] = defaultEnvSearchDirs(),
): string | null {
  for (const startDir of startDirs) {
    const dotenvPath = findAncestorFile(startDir, ".env");
    if (!dotenvPath) continue;
    applyDotEnvFile(dotenvPath, env);
    return dotenvPath;
  }
  return null;
}

loadDotEnvFromAncestors();

function compareVersionNamesDesc(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function listNvmNodeCandidates(homeDir: string): string[] {
  const versionsDir = join(homeDir, ".nvm", "versions", "node");
  try {
    return readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersionNamesDesc)
      .map((version) => join(versionsDir, version, "bin", "node"));
  } catch {
    return [];
  }
}

export function resolveNodeBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const explicit = env.PI_NODE_PATH ?? env.NODE_BINARY_PATH;
  if (explicit) return explicit;

  const candidates = [
    ...listNvmNodeCandidates(homeDir),
    join(homeDir, ".volta", "bin", "node"),
    join(homeDir, ".asdf", "shims", "node"),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ];

  return candidates.find((candidate) => existsSync(candidate)) ?? "";
}

export function ensureNodeOnPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const nodePath = resolveNodeBinaryPath(env, homeDir);
  if (!nodePath) return "";

  const nodeDir = dirname(nodePath);
  const entries = (env.PATH ?? "").split(PATH_DELIMITER).filter(Boolean);
  if (!entries.includes(nodeDir)) {
    env.PATH = [nodeDir, ...entries].join(PATH_DELIMITER);
  }
  return nodePath;
}

ensureNodeOnPath();

/**
 * 上游 pi 包身份（app node_modules 里的安装产物）。沙箱安装（sandbox-box）、
 * SSH bootstrap 默认路径都以这个包名为准；版本以 app package.json 声明为准。
 */
export const UPSTREAM_PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/**
 * pi CLI 解析规则（上游原装 @earendil-works/pi-coding-agent）：
 * `PI_CLI_PATH` 环境变量优先；否则 app 根 node_modules 下的安装产物
 * `node_modules/@earendil-works/pi-coding-agent/dist/cli.js`。
 * 不做存在性校验：真正 spawn 的 createRpcClient / UpstreamRpcClient.start
 * 分支负责报错，pi/ion 之外的配置读取不受影响。
 */
export function resolvePiCliPath(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  if (env.PI_CLI_PATH) return resolve(env.PI_CLI_PATH);
  return join(cwd, "node_modules", UPSTREAM_PI_PACKAGE_NAME, "dist", "cli.js");
}

/**
 * Agent runtime 后端：upstream（默认）| ion。大小写不敏感；
 * 其它值启动即抛错（不静默强转，避免拼错的 PI_BACKEND 偷偷落到默认后端）。
 */
export type AgentBackend = "upstream" | "ion";

export function resolveAgentBackend(raw: string | undefined): AgentBackend {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return "upstream";
  if (value === "upstream") return "upstream";
  if (value === "ion") return "ion";
  throw new Error(
    `Invalid PI_BACKEND value: "${raw}". Supported values: "upstream" (default), "ion".`,
  );
}

export const config = {
  port: parseInt(process.env.PORT ?? "3100"),
  authToken: process.env.AUTH_TOKEN ?? "",
  maxUploadSize: parseInt(process.env.MAX_UPLOAD_SIZE ?? String(50 * 1024 * 1024)),
  logDir: process.env.LOG_DIR ?? "logs",
  piCliPath: resolvePiCliPath(),
  /** 全局扩展目录，所有扩展通过软链集中管理于此 */
  piExtensionsDir: join(homedir(), ".pi", "agent", "extensions"),
  /** 本地代理注册 API 地址（如 shanbox），不配置则不启用代理 */
  proxyApiUrl: process.env.PROXY_API_URL ?? "",
  /** 代理服务的公网域名（如 shanbox.19930810.xyz:8443），用于构造公网 URL */
  proxyPublicDomain: process.env.PROXY_PUBLIC_DOMAIN ?? "",
  /** 沙箱模式：启用后 agent 在隔离沙箱中运行 */
  sandboxEnabled: process.env.SANDBOX_ENABLED === "true",
  /**
   * 预热进程池：session 启动后后台预 spawn 一个 CLI 进程，下次进会话
   * 通过快速 switchSession 秒绑（省掉 1-2s 冷启动）。默认开启。
   */
  warmProcessPoolEnabled: process.env.PI_WARM_POOL !== "off",
  /**
   * Agent runtime 后端选择：upstream（默认，上游原装 @earendil-works/pi-coding-agent
   * CLI 子进程 stdin/stdout）| ion（Rust host，Unix socket）。
   * 非法值启动时直接抛错，不静默强转。
   * 见 docs/plans/2026-09-25-ion-backend-adoption-plan.md 与 AGENTS.md "Upstream backend"。
   */
  agentBackend: resolveAgentBackend(process.env.PI_BACKEND),
  /** ion 后端：socket 不在时自动 spawn `ion serve`（ION_BIN 可覆盖二进制） */
  ionAutoSpawnHost: process.env.ION_AUTO_SPAWN !== "off",
  /** 沙盒/远程后端类型: local | sandbox-box | ssh | cloudflare */
  sandboxProvider: (process.env.SANDBOX_PROVIDER ?? "local") as
    | "local"
    | "sandbox-box"
    | "ssh"
    | "cloudflare",
  /** 沙箱基础端口（local provider） */
  sandboxBasePort: parseInt(process.env.SANDBOX_BASE_PORT ?? "3200", 10),
  /** sandbox-box SSH 连接地址 */
  sandboxBoxSshHost: process.env.SANDBOX_BOX_SSH_HOST ?? "192.168.0.29",
  /** sandbox-box SSH 端口 */
  sandboxBoxSshPort: parseInt(process.env.SANDBOX_BOX_SSH_PORT ?? "2201", 10),
  /** sandbox-box SSH 用户 */
  sandboxBoxSshUser: process.env.SANDBOX_BOX_SSH_USER ?? "root",
  /** sandbox-box SSH 密钥路径 */
  sandboxBoxSshKey: process.env.SANDBOX_BOX_SSH_KEY ?? "",
  /** sandbox-box models.json 路径 */
  sandboxBoxModelsJson: process.env.SANDBOX_BOX_MODELS_JSON ?? "",
  /** sandbox-box settings.json 路径 */
  sandboxBoxSettingsJson: process.env.SANDBOX_BOX_SETTINGS_JSON ?? "",
  /** sandbox-box 扩展路径 */
  sandboxBoxExtensionsPath: process.env.SANDBOX_BOX_EXTENSIONS_PATH ?? "",
  /** 沙箱空闲超时（秒） */
  sandboxIdleTimeout: parseInt(process.env.SANDBOX_IDLE_TIMEOUT ?? "1800", 10),
  /** 轻量 SSH runtime 连接目标，支持 ~/.ssh/config Host 或 user@host */
  remoteSshTarget: process.env.REMOTE_SSH_TARGET ?? "",
  /** 轻量 SSH runtime 端口，不填则使用 ssh config 默认值 */
  remoteSshPort: process.env.REMOTE_SSH_PORT
    ? parseInt(process.env.REMOTE_SSH_PORT, 10)
    : undefined,
  /** 轻量 SSH runtime 私钥路径，不填则使用 ssh config 默认值 */
  remoteSshKey: process.env.REMOTE_SSH_KEY ?? "",
  /** 远端真实项目目录 */
  remoteProjectPath: process.env.REMOTE_PROJECT_PATH ?? "",
  /** 远端 bridge/agent bundle 存放目录 */
  remoteAgentDir: process.env.REMOTE_AGENT_DIR ?? "~/.pi/agent/remote-runtime",
  /** 远端 pi CLI 路径，可为 pi 或具体 cli.js */
  remotePiCliPath: process.env.REMOTE_PI_CLI_PATH ?? "pi",
  /** 远端 node 路径 */
  remoteNodePath: process.env.REMOTE_NODE_PATH ?? "node",
  /** 远端启动命令使用的 shell 包装；默认使用 POSIX sh，避免要求远端安装 zsh */
  remoteShell: process.env.REMOTE_SHELL ?? "sh -lc",
  /** 远端 PI_CODING_AGENT_DIR；不填则使用远端 pi 默认值 */
  remotePiAgentDir: process.env.REMOTE_PI_AGENT_DIR ?? "",
  /** 远端 bridge 监听端口，仅监听 127.0.0.1 后通过 SSH tunnel 访问 */
  remoteBridgePort: parseInt(process.env.REMOTE_BRIDGE_PORT ?? "3101", 10),
  /** 本地 tunnel 基础端口 */
  remoteLocalBasePort: parseInt(process.env.REMOTE_LOCAL_BASE_PORT ?? "3300", 10),
  /** 远端 pi 子进程 Node 内存上限，默认偏轻量 */
  remoteChildNodeOptions: process.env.REMOTE_CHILD_NODE_OPTIONS ?? "--max-old-space-size=1536",
  /** 远端没有 pi 命令时，是否上传本地包到远端私有目录 */
  remoteBootstrapPiPackage: process.env.REMOTE_BOOTSTRAP_PI_PACKAGE !== "false",
  /** 本地 pi-coding-agent 包目录（上游包），用于 SSH runtime 私有 bootstrap */
  remoteLocalPiPackagePath:
    process.env.REMOTE_LOCAL_PI_PACKAGE_PATH ?? join("node_modules", UPSTREAM_PI_PACKAGE_NAME),
  /** 本地 pi monorepo packages 目录；提供时用于同步完整 workspace 包而不是 yalc stub */
  remoteLocalPiWorkspacePackagesPath: process.env.REMOTE_LOCAL_PI_WORKSPACE_PACKAGES_PATH ?? "",
  /** Remote child MVP：直接通过 SSH 启动远端 pi --mode rpc，而不是本地 CLI 或 sandbox bridge */
  remoteChildEnabled: process.env.REMOTE_CHILD_ENABLED === "true",
  /** Remote child 工作目录；默认复用 REMOTE_PROJECT_PATH */
  remoteChildProjectPath:
    process.env.REMOTE_CHILD_PROJECT_PATH ?? process.env.REMOTE_PROJECT_PATH ?? "",
  /** Remote child CLI 路径；可为可执行 pi，或配合 REMOTE_CHILD_NODE_PATH 指向 cli.js */
  remoteChildPiCliPath:
    process.env.REMOTE_CHILD_PI_CLI_PATH ?? process.env.REMOTE_PI_CLI_PATH ?? "pi",
  /** Remote child node 路径；设为空字符串表示直接执行 REMOTE_CHILD_PI_CLI_PATH */
  remoteChildNodePath: process.env.REMOTE_CHILD_NODE_PATH ?? process.env.REMOTE_NODE_PATH ?? "node",
  /** Remote child shell wrapper */
  remoteChildShell: process.env.REMOTE_CHILD_SHELL ?? process.env.REMOTE_SHELL ?? "sh -lc",
  /** Remote child 本地单文件二进制；设置后启动前会自动上传到远端版本目录 */
  remoteChildLocalBinaryPath: process.env.REMOTE_CHILD_LOCAL_BINARY_PATH ?? "",
  /** Remote child 本地内置 extensions 目录；不填则使用当前 pi 包的 dist/extensions */
  remoteChildLocalExtensionsDir: process.env.REMOTE_CHILD_LOCAL_EXTENSIONS_DIR ?? "",
  /** Remote child 远端 runtime 根目录 */
  remoteChildRemoteRuntimeDir:
    process.env.REMOTE_CHILD_REMOTE_RUNTIME_DIR ??
    `${process.env.REMOTE_AGENT_DIR ?? "~/.pi/agent/remote-runtime"}/child`,
  /** Remote child 远端二进制文件名 */
  remoteChildBinaryName: process.env.REMOTE_CHILD_BINARY_NAME ?? "pi",
  /** 是否自动上传本地 remote child 二进制 */
  remoteChildAutoUpload: process.env.REMOTE_CHILD_AUTO_UPLOAD !== "false",
  /**
   * Remote child 远端扩展目录（上游包 bootstrap 未发生、即 auto upload 关闭时
   * 的预配置路径，例如 REMOTE_CHILD_REMOTE_RUNTIME_DIR/<version>/extensions）。
   */
  remoteChildRemoteExtensionsDir: process.env.REMOTE_CHILD_REMOTE_EXTENSIONS_DIR ?? "",
  /** Standard SSH 启动前是否同步本地低风险资源（skills/agents/rules）到远端 managed agent dir */
  remoteResourceSyncEnabled: process.env.REMOTE_RESOURCE_SYNC !== "false",
  /** 本地资源同步源，默认使用 PI_CODING_AGENT_DIR 或 ~/.pi/agent */
  remoteResourceSyncLocalAgentDir: process.env.REMOTE_RESOURCE_SYNC_LOCAL_AGENT_DIR ?? "",
  /** 远端 managed PI_CODING_AGENT_DIR；不填则使用 REMOTE_CHILD_REMOTE_RUNTIME_DIR/agent-resources */
  remoteResourceSyncRemoteAgentDir: process.env.REMOTE_RESOURCE_SYNC_REMOTE_AGENT_DIR ?? "",
} as const;
