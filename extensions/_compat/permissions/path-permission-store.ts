/**
 * PathPermissionStore —— 项目维度路径放行/拒绝记录（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/path-permission-store.ts —— 逻辑逐行搬运；改动：
 *   - `../utils/paths.ts` 的 canonicalizePath（realtime，失败回原值）与
 *     resolvePath（posix resolve）在本目录以等价小实现替代（fork 的
 *     resolvePath 带 normalize 选项，这里只需 cwd 归一的缺省行为）；
 *   - `./storage.ts` 的 encodeProjectPath 改用 `../storage`（与 fork 逐字节
 *     兼容的实现，见 _compat/storage.ts）；
 *   - 格式按本仓 prettier 重排。
 *
 * 现状说明：fork 里这个类也没有任何调用方（remember 决策实际走 PermissionStore
 * → 项目 settings 的 permissions.rules）。搬它是为了与 fork 的 API 面/文件格式
 * 保持一致——app 侧 `src/shared/lib/pi-agent-paths.ts` 仍登记了
 * `<agentDir>/projects/<projectKey>/path-permissions.json` 这个路径。
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePathPosix } from "node:path";
import { matchPathGlob } from "./path-patterns";
import { encodeProjectPath } from "../storage";

export type PathPermissionDecision = "allow" | "deny";

export interface PathPermissionEntry {
  pattern: string;
  scope: "read" | "write";
  decision: PathPermissionDecision;
}

type StoreData = Record<string, PathPermissionEntry[]>;

export { matchPathGlob };

export class PathPermissionStore {
  private agentDir: string;
  private legacyFilePath: string;
  private legacyCache: StoreData = {};
  private legacyLoaded = false;
  private projectCache = new Map<string, PathPermissionEntry[]>();

  constructor(agentDir: string) {
    this.agentDir = agentDir;
    if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });
    this.legacyFilePath = join(agentDir, "path-permissions.json");
  }

  private normalizeCwd(cwd: string): string {
    return canonicalizePath(resolvePath(cwd));
  }

  private projectFilePath(cwd: string): string {
    return join(
      this.agentDir,
      "projects",
      encodeProjectPath(this.normalizeCwd(cwd)),
      "path-permissions.json",
    );
  }

  private loadProject(cwd: string): PathPermissionEntry[] {
    const key = this.normalizeCwd(cwd);
    const cached = this.projectCache.get(key);
    if (cached) return cached;
    const filePath = this.projectFilePath(key);
    if (!existsSync(filePath)) {
      this.projectCache.set(key, []);
      return [];
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      const entries = Array.isArray(parsed) ? parsed : [];
      this.projectCache.set(key, entries);
      return entries;
    } catch {
      this.projectCache.set(key, []);
      return [];
    }
  }

  private loadLegacy(): StoreData {
    if (this.legacyLoaded) return this.legacyCache;
    this.legacyLoaded = true;
    if (!existsSync(this.legacyFilePath)) {
      this.legacyCache = {};
      return this.legacyCache;
    }
    try {
      this.legacyCache = JSON.parse(readFileSync(this.legacyFilePath, "utf-8"));
    } catch {
      this.legacyCache = {};
    }
    return this.legacyCache;
  }

  private flushProject(cwd: string, entries: PathPermissionEntry[]): void {
    const key = this.normalizeCwd(cwd);
    const filePath = this.projectFilePath(key);
    mkdirSync(dirname(filePath), { recursive: true });
    this.projectCache.set(key, entries);
    writeFileSync(filePath, JSON.stringify(entries, null, 2));
  }

  check(
    cwd: string,
    filePath: string,
    scope: "read" | "write",
  ): PathPermissionDecision | undefined {
    for (const entry of [
      ...this.loadProject(cwd),
      ...(this.loadLegacy()[this.normalizeCwd(cwd)] ?? []),
    ]) {
      if (entry.scope !== scope) continue;
      if (matchPathGlob(filePath, entry.pattern)) {
        return entry.decision;
      }
    }
    return undefined;
  }

  allow(cwd: string, pattern: string, scope: "read" | "write"): void {
    const entries = this.loadProject(cwd).filter(
      (e) => !(e.pattern === pattern && e.scope === scope),
    );
    entries.push({ pattern, scope, decision: "allow" });
    this.flushProject(cwd, entries);
  }

  deny(cwd: string, pattern: string, scope: "read" | "write"): void {
    const entries = this.loadProject(cwd).filter(
      (e) => !(e.pattern === pattern && e.scope === scope),
    );
    entries.push({ pattern, scope, decision: "deny" });
    this.flushProject(cwd, entries);
  }

  remove(cwd: string, pattern: string, scope: "read" | "write"): void {
    const entries = this.loadProject(cwd).filter(
      (e) => !(e.pattern === pattern && e.scope === scope),
    );
    this.flushProject(cwd, entries);
  }
}

/** fork utils/paths.canonicalizePath：realpath，失败回原值。 */
function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** fork utils/paths.resolvePath 的缺省行为：相对路径按 baseDir 解析为绝对路径。 */
function resolvePath(input: string, baseDir: string = process.cwd()): string {
  return resolvePathPosix(baseDir, input);
}
