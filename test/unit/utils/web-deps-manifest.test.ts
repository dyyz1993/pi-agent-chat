/**
 * @vitest-environment node
 *
 * 发版打包的护栏。
 *
 * 背景（2026-11-28，把 fork 运行时换成上游 npm 包之后）：产品功能全部搬进了仓库根
 * `extensions/`（TS 源码，CLI 经 jiti 现场加载），运行时依赖也从 fork 换成了上游包，
 * 但发版打包没有跟着改——release.yml / Dockerfile 既没把 `extensions/` 打进产物，
 * 最小 node_modules 清单里也没有扩展 import 的包（yaml 等）；服务端 bundle 还把上游 CLI
 * 整个内联了进去，在 node 下启动即抛 `Dynamic require of "child_process" is not supported`。
 * 这些在 `bun run dev:web` 和全量测试里全都看不出来（它们直接跑源码），所以在这里按
 * 产物形态逐条钉住。产物形态的实跑冒烟是 `scripts/release/smoke-release-shape.mjs`。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  CLI_PACKAGE,
  SERVER_BUNDLE_EXTERNALS,
  buildWebDepsManifest,
  collectExtensionRuntimeImports,
  collectServerExternalsNeeded,
} from "../../../scripts/release/web-deps.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), "utf8");

const committedManifest = () =>
  JSON.parse(read("packaging/web-deps.package.json")) as {
    dependencies: Record<string, string>;
  };
const appPackage = () =>
  JSON.parse(read("package.json")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

describe("release runtime dependency manifest", () => {
  it("packaging/web-deps.package.json is exactly what scripts/release/web-deps.mjs derives", () => {
    // 改了 package.json 或给扩展加了新的 npm import，就跑 node scripts/release/web-deps.mjs --write
    expect(committedManifest().dependencies).toEqual(buildWebDepsManifest().dependencies);
  });

  it("pins the upstream CLI at the app's exact version", () => {
    const expected = appPackage().dependencies?.[CLI_PACKAGE];
    expect(expected).toMatch(/^\d+\.\d+\.\d+$/);
    expect(committedManifest().dependencies[CLI_PACKAGE]).toBe(expected);
  });

  it("ships every npm package the bundled extensions import at runtime", () => {
    const manifest = committedManifest().dependencies;
    const missing = collectExtensionRuntimeImports().filter((name) => !(name in manifest));
    // 扩展从 <app 根>/extensions/** 向上解析到 <app 根>/node_modules：少一个，那个扩展在产物里就加载失败
    expect(missing).toEqual([]);
  });

  it("ships the server bundle's externals that app code imports", () => {
    const manifest = committedManifest().dependencies;
    const missing = collectServerExternalsNeeded().filter((name) => !(name in manifest));
    expect(missing).toEqual([]);
  });

  it("keeps the upstream CLI out of the server bundle (externals stay in sync)", () => {
    // 服务端在进程内用上游包列模型。把它内联进 ESM bundle 会连它的 CJS 依赖一起带进来，
    // node 下启动即抛 Dynamic require
    expect(SERVER_BUNDLE_EXTERNALS).toContain(CLI_PACKAGE);
    for (const file of ["scripts/build-server.sh", ".github/workflows/release.yml"]) {
      for (const name of SERVER_BUNDLE_EXTERNALS) {
        expect(read(file), `${file} must pass --external:${name}`).toContain(`--external:${name}`);
      }
    }
  });
});

describe("release artifacts carry the extensions directory", () => {
  it("release.yml stages extensions/ and installs the manifest", () => {
    const workflow = read(".github/workflows/release.yml");
    expect(workflow).toContain('cp -R extensions "$STAGE/extensions"');
    expect(workflow).toContain("packaging/web-deps.package.json");
    expect(workflow).toContain("node scripts/release/web-deps.mjs");
  });

  it("the Dockerfile copies extensions/ and installs the manifest", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("COPY --from=build /app/extensions ./extensions");
    expect(dockerfile).toContain("COPY packaging/web-deps.package.json package.json");
    // 镜像里的 CLI 路径指向上游包
    expect(dockerfile).toContain(
      "PI_CLI_PATH=/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    );
  });

  it("install-web.sh drops the previous extensions/ on upgrade", () => {
    // 升级时只清 server.js / dist / node_modules，旧版本的扩展文件会留到新版本里
    const script = read("scripts/install-web.sh");
    const cleanupLine = script
      .split("\n")
      .find((line) => line.startsWith('rm -rf "$INSTALL_DIR/server.js"'));
    expect(cleanupLine).toBeDefined();
    expect(cleanupLine).toContain('"$INSTALL_DIR/extensions"');
  });

  it("the docker build context does not exclude extensions/ or packaging/", () => {
    const ignored = read(".dockerignore").split("\n");
    expect(ignored).not.toContain("extensions");
    expect(ignored).not.toContain("packaging");
  });
});
