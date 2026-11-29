/**
 * @vitest-environment node
 */
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

vi.mock("../../../src/server-config", () => ({
  config: {
    piCliPath: "/fake/node_modules/.bin/pi",
    piExtensionsDir: "/fake/extensions",
  },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  BUILTIN_INTERNAL_EXTENSION_NAMES,
  EXCLUDED_EXTENSION_NAMES,
  discoverExtensionPaths,
  extensionEntryName,
  filterDisabledExtensionPaths,
  filterExtensionPathsByExcludedNames,
  parseTierModel,
  scanExtensionDir,
  upstreamExtensionArgs,
} from "../../../src/shared/agent/agent-runtime-config";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = path.join(os.tmpdir(), `pi-agent-runtime-config-${Date.now()}-${tempDirs.length}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function touch(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, "", "utf-8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("agent runtime config", () => {
  it("scans loadable extension files and folders while skipping private entries", () => {
    const root = makeTempDir();
    touch(path.join(root, "single.ts"));
    touch(path.join(root, "plain.js"));
    touch(path.join(root, "module-a", "index.ts"));
    touch(path.join(root, "module-b", "index.js"));
    touch(path.join(root, "module-c", "other.ts"));
    touch(path.join(root, ".hidden.ts"));
    touch(path.join(root, "_disabled.ts"));
    touch(path.join(root, "_auto-memory", "index.ts"));
    touch(path.join(root, "_single.ts"));
    touch(path.join(root, "_disabled", "index.ts"));
    touch(path.join(root, "__tests__", "index.ts"));
    touch(path.join(root, "node_modules", "dep.ts"));
    touch(path.join(root, "notes.md"));

    const found: string[] = [];
    scanExtensionDir(root, found);

    expect(found.sort()).toEqual(
      [
        path.join(root, "module-a", "index.ts"),
        path.join(root, "module-b", "index.js"),
        path.join(root, "plain.js"),
        path.join(root, "single.ts"),
      ].sort(),
    );
  });

  it("resolves symlinked extension folders", () => {
    const root = makeTempDir();
    const target = makeTempDir();
    touch(path.join(target, "index.ts"));
    symlinkSync(target, path.join(root, "linked-extension"), "dir");

    const found: string[] = [];
    scanExtensionDir(root, found);

    expect(found).toEqual([path.join(root, "linked-extension", "index.ts")]);
  });

  it("allows selected built-in private extension entries", () => {
    const root = makeTempDir();
    touch(path.join(root, "_auto-memory", "index.ts"));
    touch(path.join(root, "_multi-compaction", "index.ts"));
    touch(path.join(root, "learning", "index.ts"));

    const found: string[] = [];
    scanExtensionDir(root, found, { allowPrivateEntries: new Set(["_multi-compaction"]) });

    expect(found.sort()).toEqual(
      [
        path.join(root, "_multi-compaction", "index.ts"),
        path.join(root, "learning", "index.ts"),
      ].sort(),
    );
  });

  it("app discovery only covers the bundled directory: the two private extensions, never _compat", () => {
    // fork 时代的 app 显式加载内置压缩扩展（master 的 BUILTIN_INTERNAL_EXTENSION_NAMES）；
    // _host 是宿主面扩展（fork-only RPC 的 __host 通道）；_compat 是扩展共享的兼容层，
    // 不是扩展。对仓库真实的 extensions/ 目录做发现。
    // 用户自己的扩展目录不在这里扫：由上游 CLI 自己发现（app 不传 -ne）。
    const paths = discoverExtensionPaths();
    const names = paths.map(extensionEntryName);
    expect(names).toContain("_multi-compaction");
    expect(names).toContain("_host");
    expect(names).not.toContain("_compat");
    // 其余下划线目录一律不加载
    expect(names.filter((name) => name.startsWith("_")).sort()).toEqual([
      "_host",
      "_multi-compaction",
    ]);
    expect([...BUILTIN_INTERNAL_EXTENSION_NAMES].sort()).toEqual(["_host", "_multi-compaction"]);
    expect(paths.every((p) => p.startsWith(path.join(repoRoot, "extensions") + path.sep))).toBe(
      true,
    );
  });

  it("filters CLI-discovered extension paths using disabled settings entries", () => {
    const root = makeTempDir();
    const enabledPath = path.join(root, "learning", "index.ts");
    const disabledPath = path.join(root, "_multi-compaction", "index.ts");
    touch(enabledPath);
    touch(disabledPath);

    expect(filterDisabledExtensionPaths([enabledPath, disabledPath], [`-${disabledPath}`])).toEqual(
      [enabledPath],
    );
  });

  it("filters disabled extension paths through symlink realpaths", () => {
    const root = makeTempDir();
    const target = makeTempDir();
    const targetIndex = path.join(target, "index.ts");
    touch(targetIndex);
    const linkDir = path.join(root, "_multi-compaction");
    symlinkSync(target, linkDir, "dir");
    const linkedIndex = path.join(linkDir, "index.ts");

    expect(filterDisabledExtensionPaths([linkedIndex], [`-${targetIndex}`])).toEqual([]);
  });

  it("renders upstream CLI extension args without -ne: explicit -e entries only", () => {
    // -ne 会把上游的扩展发现和内置扩展一起关掉（MCP 连接器、pi install 的包、项目级扩展、
    // 用户新丢的扩展全没了）；app 只显式挂载自带扩展，其余交给上游发现
    expect(upstreamExtensionArgs([])).toEqual([]);
    expect(upstreamExtensionArgs(["/ext/a/index.ts", "/ext/b/index.ts"])).toEqual([
      "-e",
      "/ext/a/index.ts",
      "-e",
      "/ext/b/index.ts",
    ]);
    expect(upstreamExtensionArgs(["/ext/a/index.ts"])).not.toContain("-ne");
  });

  it("skipMcp adds the official --no-mcp flag for subagent processes", () => {
    expect(upstreamExtensionArgs(["/ext/a/index.ts"], { skipMcp: true })).toEqual([
      "--no-mcp",
      "-e",
      "/ext/a/index.ts",
    ]);
    expect(upstreamExtensionArgs([], { skipMcp: true })).toEqual(["--no-mcp"]);
  });

  it("extracts extension directory names and excludes the subagent-blocked list", () => {
    expect(extensionEntryName("/root/.pi/agent/extensions/lsp/index.ts")).toBe("lsp");
    expect(extensionEntryName("/app/extensions/memory/index.js")).toBe("memory");
    expect(extensionEntryName("/app/extensions/single-file.ts")).toBe("");

    const paths = [
      "/root/.pi/agent/extensions/lsp/index.ts",
      "/root/.pi/agent/extensions/memory/index.ts",
    ];
    expect(filterExtensionPathsByExcludedNames(paths)).toEqual([
      "/root/.pi/agent/extensions/memory/index.ts",
    ]);
    // 名单内容本身是 fork 时代遗留的契约：lsp 被排除
    expect(EXCLUDED_EXTENSION_NAMES.has("lsp")).toBe(true);
  });

  it("parses provider and nested model ids from tier mappings", () => {
    expect(parseTierModel("pro", "openai/gpt-4.1")).toEqual({
      provider: "openai",
      modelId: "gpt-4.1",
    });
    expect(parseTierModel("max", "anthropic/claude/opus")).toEqual({
      provider: "anthropic",
      modelId: "claude/opus",
    });
  });

  it("rejects missing and malformed tier mappings", () => {
    expect(() => parseTierModel("fast", undefined)).toThrow('Tier "fast" is not configured');
    expect(() => parseTierModel("pro", "missing-provider-separator")).toThrow(
      "Invalid tier model mapping: pro -> missing-provider-separator",
    );
  });
});
