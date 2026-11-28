/**
 * @vitest-environment node
 *
 * 护栏：防止 pi fork 依赖悄悄回来。
 *
 * 背景见 docs/plans/2026-11-28-upstream-pi-rebuild.md：运行时已切换到上游原装
 * `@earendil-works/pi-coding-agent`，fork（@dyyz1993 scope 的 pi-* 0.78）已卸载，
 * `.yalc` 链接目录已删除。本测试从五个方向守住这个状态：
 *  1. package.json 的 dependencies / devDependencies / overrides / resolutions
 *     里没有 `@dyyz1993/pi-`；
 *  2. `src/**`、`test/**` 的 .ts/.tsx 里没有 fork 包的 import；
 *  3. `src/**` 里 import 上游三个包的文件只有协议模块（src/shared/agent/protocol/**）；
 *  4. 仓库里不存在 `.yalc/` 目录和 `yalc.lock`；
 *  5. CI workflow、scripts/（代码类文件）、Dockerfile、.dockerignore、packaging/ 里没有
 *     fork 包名、yalc 链接/push、已删除的 `ci-hydrate-yalc` hydration 步骤。
 *
 * 发版产物必须带上仓库根 `extensions/` 和扩展的运行时依赖——那一半的护栏在
 * `test/unit/utils/web-deps-manifest.test.ts`，产物形态的实跑冒烟是
 * `scripts/release/smoke-release-shape.mjs`。
 *
 * ESLint 侧的 no-restricted-imports（eslint.config.mjs）负责开发期拦截；
 * 本测试负责 CI 与本地全量测试的兜底。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

const FORK_PACKAGE_PREFIX = "@dyyz1993/pi-";
const UPSTREAM_PACKAGE_NAMES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
] as const;

/** 收集目录下的 .ts/.tsx 文件（跳过 node_modules/.git/dist 等生成物目录）。 */
function collectTsFiles(rootDir: string, baseDir: string = rootDir): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(baseDir)) {
    if (
      entry === "node_modules" ||
      entry === ".git" ||
      entry === "dist" ||
      entry === "build" ||
      entry === ".vite" ||
      entry === "coverage" ||
      entry.startsWith(".yalc")
    ) {
      continue;
    }
    const fullPath = path.join(baseDir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...collectTsFiles(rootDir, fullPath));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      files.push(fullPath);
    }
  }
  return files;
}

/** 静态 import / export-from / 动态 import() / 副作用 import 的来源字符串。 */
function collectImportSources(source: string): string[] {
  const sources: string[] = [];
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?[^'"();]*?from\s*["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /import\s+["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) sources.push(match[1]);
    }
  }
  return sources;
}

describe("no fork dependency guard", () => {
  it("package.json has no fork pi packages in dependencies/devDependencies/overrides/resolutions", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      overrides?: Record<string, string>;
      resolutions?: Record<string, string>;
    };

    const sections: Array<[string, Record<string, string> | undefined]> = [
      ["dependencies", pkg.dependencies],
      ["devDependencies", pkg.devDependencies],
      ["optionalDependencies", pkg.optionalDependencies],
      ["overrides", pkg.overrides],
      ["resolutions", pkg.resolutions],
    ];
    for (const [section, deps] of sections) {
      const offenders = Object.keys(deps ?? {}).filter((name) =>
        name.startsWith(FORK_PACKAGE_PREFIX),
      );
      expect(offenders, `${section} contains fork packages: ${offenders.join(", ")}`).toEqual([]);
    }
  });

  it("src/** and test/** contain no fork package imports", () => {
    const offenders: string[] = [];
    for (const base of ["src", "test"]) {
      for (const file of collectTsFiles(repoRoot, path.join(repoRoot, base))) {
        const source = readFileSync(file, "utf8");
        const forkImports = collectImportSources(source).filter((source_) =>
          source_.startsWith(FORK_PACKAGE_PREFIX),
        );
        if (forkImports.length > 0) {
          offenders.push(`${path.relative(repoRoot, file)}: ${forkImports.join(", ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("only the protocol module imports the upstream pi packages inside src/**", () => {
    const offenders: string[] = [];
    for (const file of collectTsFiles(repoRoot, path.join(repoRoot, "src"))) {
      const relativeFile = path.relative(repoRoot, file).split(path.sep).join("/");
      const inProtocol = relativeFile.startsWith("src/shared/agent/protocol/");
      const upstreamImports = collectImportSources(readFileSync(file, "utf8")).filter((source_) =>
        (UPSTREAM_PACKAGE_NAMES as readonly string[]).some(
          (name) => source_ === name || source_.startsWith(`${name}/`),
        ),
      );
      if (upstreamImports.length > 0 && !inProtocol) {
        offenders.push(`${relativeFile}: ${upstreamImports.join(", ")}`);
      }
    }
    expect(
      offenders,
      `upstream pi packages must only be imported via src/shared/agent/protocol; offenders: ${offenders.join("; ")}`,
    ).toEqual([]);
  });

  it("repo has no .yalc directory and no yalc.lock", () => {
    expect(existsSync(path.join(repoRoot, ".yalc"))).toBe(false);
    expect(existsSync(path.join(repoRoot, "yalc.lock"))).toBe(false);
  });

  it("workflows, scripts, the Dockerfile and packaging/ contain no fork package names, yalc wiring, or ci-hydrate-yalc steps", () => {
    const SCAN_EXTENSIONS = new Set([
      ".sh",
      ".mjs",
      ".cjs",
      ".js",
      ".ts",
      ".json",
      ".yml",
      ".yaml",
    ]);
    const files: string[] = [];

    // 发版打包文件。Dockerfile 原先不在这份扫描里：运行时换成上游之后它还在装
    // @dyyz1993/pi-coding-agent、还在 COPY 已经删掉的 ci-hydrate-yalc.mjs，全量测试照样绿
    for (const relative of ["Dockerfile", ".dockerignore"]) {
      const file = path.join(repoRoot, relative);
      if (existsSync(file)) files.push(file);
    }
    const packagingDir = path.join(repoRoot, "packaging");
    if (existsSync(packagingDir)) {
      for (const entry of readdirSync(packagingDir)) {
        if (SCAN_EXTENSIONS.has(path.extname(entry))) files.push(path.join(packagingDir, entry));
      }
    }

    const workflowsDir = path.join(repoRoot, ".github", "workflows");
    if (existsSync(workflowsDir)) {
      for (const entry of readdirSync(workflowsDir)) {
        if (SCAN_EXTENSIONS.has(path.extname(entry))) {
          files.push(path.join(workflowsDir, entry));
        }
      }
    }

    const scriptsDir = path.join(repoRoot, "scripts");
    if (existsSync(scriptsDir)) {
      const stack = [scriptsDir];
      while (stack.length > 0) {
        const dir = stack.pop() as string;
        for (const entry of readdirSync(dir)) {
          const full = path.join(dir, entry);
          if (statSync(full).isDirectory()) {
            stack.push(full);
          } else if (SCAN_EXTENSIONS.has(path.extname(entry))) {
            files.push(full);
          }
        }
      }
    }

    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const hits: string[] = [];
      if (source.includes(FORK_PACKAGE_PREFIX)) {
        hits.push("fork package name");
      }
      if (source.includes("ci-hydrate-yalc")) {
        hits.push("removed ci-hydrate-yalc hydration step");
      }
      if (/\.yalc\b|yalc push|yalc\.lock/.test(source)) {
        hits.push("yalc link/push wiring");
      }
      if (hits.length > 0) {
        offenders.push(`${path.relative(repoRoot, file)}: ${hits.join(", ")}`);
      }
    }
    expect(
      offenders,
      `CI workflows, scripts, the Dockerfile and packaging/ must not reference the removed fork runtime; offenders: ${offenders.join("; ")}`,
    ).toEqual([]);
  });
});
