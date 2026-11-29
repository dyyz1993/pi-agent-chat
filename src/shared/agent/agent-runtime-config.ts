import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import * as path from "path";

import { config } from "../../server-config";
import { getAppRoot } from "../lib/app-root";
import { createLogger } from "../lib/logger";

const log = createLogger("agent");

export const TIER_KEYS = ["fast", "pro", "max"] as const;
export type TierKey = (typeof TIER_KEYS)[number];

const TIER_KEY_SET = new Set<string>(TIER_KEYS);

export function isTierKey(value: string): value is TierKey {
  return TIER_KEY_SET.has(value);
}

/**
 * 按扩展目录名写死排除的名单（fork 时代遗留，下一步迁移插件时逐一核对）：
 *  - "lsp"：LSP 扩展拖慢子代理 ready —— 子代理进程（forceNewProcess）跳过它，
 *    同时以 PI_SKIP_MCP=1 跳过 MCP 连接（见 process-manager 的 childEnv）。
 * 保留"按名排除"这个通用能力；具体名单集中在这张表，不散落。
 */
export const EXCLUDED_EXTENSION_NAMES = new Set(["lsp"]);

/**
 * app 自带目录里下划线开头的内部目录默认不当扩展加载（`_compat` 是扩展共享的
 * 兼容层模块，不是扩展）。按名字放行的内置扩展只有两个：
 *  - `_multi-compaction`：压缩策略扩展，fork 时代的 app 就是显式加载它的
 *    （master 的 BUILTIN_INTERNAL_EXTENSION_NAMES），行为保持不变；
 *  - `_host`：宿主面扩展，fork-only RPC 经它的 `__host` 控制通道重新提供；
 *    上游后端的所有 spawn（主进程池 / 子代理 / runtime client）都要加载它。
 */
export const BUILTIN_INTERNAL_EXTENSION_NAMES: ReadonlySet<string> = new Set([
  "_multi-compaction",
  "_host",
]);

interface ScanExtensionDirOptions {
  allowPrivateEntries?: ReadonlySet<string>;
}

function getAgentSettingsPath(): string {
  // 保留原语义：空白字符串（trim 后为空）也要回落默认目录
  const trimmedAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() ?? "";
  if (trimmedAgentDir !== "") {
    return path.join(trimmedAgentDir, "settings.json");
  }
  return path.join(homedir(), ".pi", "agent", "settings.json");
}

function pathKeys(value: string): string[] {
  const keys = new Set([path.normalize(value)]);
  if (path.isAbsolute(value) && existsSync(value)) {
    try {
      keys.add(path.normalize(realpathSync(value)));
    } catch {
      // Best-effort normalization only; the raw path key is still useful.
    }
  }
  return [...keys];
}

function readDisabledExtensionEntries(): string[] {
  const settingsPath = getAgentSettingsPath();
  if (!existsSync(settingsPath)) return [];
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { extensions?: unknown };
    return Array.isArray(settings.extensions)
      ? settings.extensions.filter(
          (entry): entry is string => typeof entry === "string" && entry.startsWith("-"),
        )
      : [];
  } catch (err: unknown) {
    log.warn("Failed to read disabled extension settings", {
      settingsPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function filterDisabledExtensionPaths(
  extensionPaths: string[],
  disabledExtensionEntries: string[] = readDisabledExtensionEntries(),
): string[] {
  if (disabledExtensionEntries.length === 0) return extensionPaths;

  const disabledPathKeys = new Set<string>();
  for (const entry of disabledExtensionEntries) {
    const target = entry.slice(1).trim();
    if (!target || target.startsWith("!") || target.startsWith("+")) continue;
    for (const key of pathKeys(target)) {
      disabledPathKeys.add(key);
    }
  }

  if (disabledPathKeys.size === 0) return extensionPaths;
  return extensionPaths.filter((extensionPath) => {
    const keys = pathKeys(extensionPath);
    return !keys.some((key) => disabledPathKeys.has(key));
  });
}

/**
 * Scan an extensions directory and collect each loadable extension entry.
 *
 * Layout: each subdirectory with an index.ts/js, or each .ts/.js file,
 * is treated as an extension. Symlinks are resolved.
 */
export function scanExtensionDir(
  dir: string,
  extensionPaths: string[],
  options: ScanExtensionDirOptions = {},
): void {
  if (!existsSync(dir)) return;

  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const isPrivateEntry = entry.name.startsWith("_");
      if (
        entry.name.startsWith(".") ||
        (isPrivateEntry && !options.allowPrivateEntries?.has(entry.name)) ||
        entry.name === "node_modules" ||
        entry.name === "__tests__"
      )
        continue;

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stats = statSync(path.join(dir, entry.name));
          isDir = stats.isDirectory();
          isFile = stats.isFile();
        } catch (error) {
          log.debug("scanExtensions: skipping symlink target", {
            name: entry.name,
            error: String(error),
          });
          continue;
        }
      }

      const fullPath = path.join(dir, entry.name);
      if (isDir) {
        const indexTs = path.join(fullPath, "index.ts");
        const indexJs = path.join(fullPath, "index.js");
        if (existsSync(indexTs)) {
          extensionPaths.push(indexTs);
        } else if (existsSync(indexJs)) {
          extensionPaths.push(indexJs);
        }
      } else if (isFile && (entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) {
        extensionPaths.push(fullPath);
      }
    }
  } catch (err: unknown) {
    log.warn("Failed to scan extensions directory", {
      dir,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * app 自带的扩展目录：<app 根>/extensions（扩展包化后由仓内提供）。
 * app 根由 getAppRoot() 决定（桌面包的工作目录不在仓库根，见 app-root.ts）。
 * 现在通常还不存在：存在才扫描，不存在静默跳过。
 */
export function getAppExtensionsDir(appRoot: string = getAppRoot()): string {
  return path.join(appRoot, "extensions");
}

/** 从扩展入口路径提取目录名（…/extensions/<name>/index.ts 的 <name>；文件型扩展返回 ""）。 */
export function extensionEntryName(extensionPath: string): string {
  const match = extensionPath.match(/\/extensions\/([^/]+)\//);
  return match?.[1] ?? "";
}

/** 按扩展目录名排除（通用能力；名单见 EXCLUDED_EXTENSION_NAMES）。 */
export function filterExtensionPathsByExcludedNames(
  extensionPaths: string[],
  excludedNames: ReadonlySet<string> = EXCLUDED_EXTENSION_NAMES,
): string[] {
  if (excludedNames.size === 0) return extensionPaths;
  return extensionPaths.filter((extensionPath) => {
    const extName = extensionEntryName(extensionPath);
    return !extName || !excludedNames.has(extName);
  });
}

export interface DiscoverExtensionPathsOptions {
  includeUser?: boolean;
}

/**
 * 扩展发现（全仓唯一实现；process-manager / agent-runtime-client 都引用这里）：
 *  (a) 用户扩展目录 config.piExtensionsDir（~/.pi/agent/extensions，存在才扫）；
 *  (b) app 自带扩展目录 <app 根>/extensions（存在才扫）。
 * 返回扩展入口路径列表；CLI 参数由各后端渲染（上游是 -ne -e <path>，
 * 见 upstreamExtensionArgs）。settings.json 里 `-path` 禁用项仍然生效。
 */
export function discoverExtensionPaths(
  options?: DiscoverExtensionPathsOptions,
): string[] {
  const extensionPaths: string[] = [];
  const includeUser = options?.includeUser ?? true;

  const userExtDir = config.piExtensionsDir;
  if (includeUser && existsSync(userExtDir)) {
    scanExtensionDir(userExtDir, extensionPaths);
  } else if (includeUser) {
    log.warn("Global extensions directory not found", { extDir: userExtDir });
  }

  const appExtDir = getAppExtensionsDir();
  if (existsSync(appExtDir)) {
    scanExtensionDir(appExtDir, extensionPaths, {
      allowPrivateEntries: BUILTIN_INTERNAL_EXTENSION_NAMES,
    });
  }

  const filteredExtensionPaths = filterDisabledExtensionPaths(extensionPaths);

  log.info("Discovered extensions", {
    userDir: userExtDir,
    appDir: appExtDir,
    count: filteredExtensionPaths.length,
    filteredCount: extensionPaths.length - filteredExtensionPaths.length,
  });
  for (const p of filteredExtensionPaths) {
    log.info("  -> extension:", { path: p });
  }
  return filteredExtensionPaths;
}

/**
 * `-ne` 关掉的两类东西要显式加回来的部分：上游的内置扩展。上游的 MCP 连接器是内置扩展
 * （dist/extensions/mcp），app 一直用 `-ne` + 显式 `-e`，所以重构后 mcp.json 里的 server
 * 一个都没连（2026-11-29 实测：37 个工具里没有 mcp__*；加上 builtin:mcp 后 38 个）。
 * 三个一起是上游给"不加载内置扩展的会话"的配方（docs/mcp.md "Use MCP from the SDK"）：
 *  - mcp：连接 server、注册 /mcp；
 *  - codemode / tool-search：MCP 工具的两种间接曝光（默认 exposure 是 codemode，
 *    deferred 走 tool_search）。
 * builtin:llama.cpp（本地模型）不在其中。
 */
export const UPSTREAM_BUILTIN_EXTENSIONS: readonly string[] = [
  "builtin:mcp",
  "builtin:codemode",
  "builtin:tool-search",
];

export interface UpstreamExtensionArgsOptions {
  /** 是否带上内置 MCP 三件套；默认 true。子代理进程传 false（避免多进程抢同一个 stdio server）。 */
  includeMcp?: boolean;
}

/**
 * 上游 CLI 的扩展参数：`-ne` 关闭默认发现/内置扩展，`-e <path>` 显式挂载
 * （上游明确 "explicit -e paths still work"，与 fork 的
 * `--no-extensions --extension <path>` 语义一致）。内置 MCP 三件套按
 * `builtin:<name>` 显式点名（见 UPSTREAM_BUILTIN_EXTENSIONS）。
 */
export function upstreamExtensionArgs(
  extensionPaths: string[],
  options: UpstreamExtensionArgsOptions = {},
): string[] {
  const builtinArgs =
    options.includeMcp === false ? [] : UPSTREAM_BUILTIN_EXTENSIONS.flatMap((p) => ["-e", p]);
  return ["-ne", ...builtinArgs, ...extensionPaths.flatMap((p) => ["-e", p])];
}

/** discoverExtensionPaths + 上游参数渲染（缓存由调用方负责）。 */
export function discoverUpstreamExtensionArgs(
  options?: DiscoverExtensionPathsOptions & UpstreamExtensionArgsOptions,
): string[] {
  return upstreamExtensionArgs(discoverExtensionPaths(options), options);
}

export function parseTierModel(
  tier: TierKey,
  modelName: string | undefined,
): {
  provider: string;
  modelId: string;
} {
  if (!modelName) {
    throw new Error(`Tier "${tier}" is not configured`);
  }

  const [provider, ...modelParts] = modelName.split("/");
  const modelId = modelParts.join("/");
  if (!provider || !modelId) {
    throw new Error(`Invalid tier model mapping: ${tier} -> ${modelName}`);
  }

  return { provider, modelId };
}
