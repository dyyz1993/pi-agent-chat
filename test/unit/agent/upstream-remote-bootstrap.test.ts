/**
 * 上游远端 bootstrap 的纯逻辑：node 版本门槛、依赖闭包解析、远端路径/就绪命令、
 * 内容 sha 稳定性。不触网（ssh/scp 分支不在单测覆盖范围，见集成测试）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  UPSTREAM_MIN_NODE_VERSION,
  buildRemoteNodeVersionCommand,
  buildUpstreamRemotePaths,
  buildUpstreamRemoteReadyCommand,
  nodeVersionSatisfies,
  readRuntimeDepsManifestNames,
  resolveUpstreamDependencyClosure,
  sha256UpstreamRemoteArtifact,
  upstreamNodeModulesRoot,
} from "../../../src/sandbox/upstream-remote-bootstrap";

function makeFakePackageTree(root: string): string {
  const nodeModules = join(root, "node_modules");
  const pkgDir = join(nodeModules, "@earendil-works", "pi-coding-agent");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.6.1",
      dependencies: { typebox: "1.0.0", "some-dep": "1.0.0" },
    }),
  );
  writeFileSync(join(pkgDir, "dist", "cli.js"), "#!/usr/bin/env node\n");
  // 依赖闭包：typebox（带自己的依赖）+ 缺失的包（跳过）
  mkdirSync(join(nodeModules, "typebox"), { recursive: true });
  writeFileSync(
    join(nodeModules, "typebox", "package.json"),
    JSON.stringify({ name: "typebox", version: "1.0.0", dependencies: { "transitive-dep": "*" } }),
  );
  mkdirSync(join(nodeModules, "some-dep"), { recursive: true });
  writeFileSync(
    join(nodeModules, "some-dep", "package.json"),
    JSON.stringify({ name: "some-dep", version: "1.0.0" }),
  );
  mkdirSync(join(nodeModules, "transitive-dep"), { recursive: true });
  writeFileSync(
    join(nodeModules, "transitive-dep", "package.json"),
    JSON.stringify({ name: "transitive-dep", version: "0.1.0" }),
  );
  return pkgDir;
}

describe("nodeVersionSatisfies", () => {
  it("accepts versions at or above the upstream minimum", () => {
    expect(nodeVersionSatisfies("v22.19.0", UPSTREAM_MIN_NODE_VERSION)).toBe(true);
    expect(nodeVersionSatisfies("v23.1.2", UPSTREAM_MIN_NODE_VERSION)).toBe(true);
    expect(nodeVersionSatisfies("22.19.0", UPSTREAM_MIN_NODE_VERSION)).toBe(true);
  });

  it("rejects older or malformed versions", () => {
    expect(nodeVersionSatisfies("v22.18.0", UPSTREAM_MIN_NODE_VERSION)).toBe(false);
    expect(nodeVersionSatisfies("v20.19.0", UPSTREAM_MIN_NODE_VERSION)).toBe(false);
    expect(nodeVersionSatisfies("", UPSTREAM_MIN_NODE_VERSION)).toBe(false);
    expect(nodeVersionSatisfies("not-a-version", UPSTREAM_MIN_NODE_VERSION)).toBe(false);
  });

  it("builds the remote node version command", () => {
    expect(buildRemoteNodeVersionCommand("node")).toBe("node --version");
    expect(buildRemoteNodeVersionCommand("~/.nvm/versions/node/v22/bin/node")).toBe(
      "~/.nvm/versions/node/v22/bin/node --version",
    );
  });
});

describe("upstreamNodeModulesRoot / resolveUpstreamDependencyClosure", () => {
  let root: string | null = null;
  let pkgDir = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-upstream-closure-"));
    pkgDir = makeFakePackageTree(root);
  });

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = null;
    }
  });

  it("computes the node_modules tree root from the package dir", () => {
    expect(upstreamNodeModulesRoot(pkgDir)).toBe(root);
  });

  it("resolves direct and transitive deps, skipping missing ones", () => {
    const closure = resolveUpstreamDependencyClosure(pkgDir);
    const names = closure.map((dir) => dir.split("/").pop());
    expect(names).toContain("typebox");
    expect(names).toContain("some-dep");
    expect(names).toContain("transitive-dep");
    expect(closure.every((dir) => dir.startsWith(join(root ?? "", "node_modules")))).toBe(true);
  });

  it("does not loop on circular deps", () => {
    // a → b → a
    const nm = join(root ?? "", "node_modules");
    mkdirSync(join(nm, "pkg-a"), { recursive: true });
    writeFileSync(
      join(nm, "pkg-a", "package.json"),
      JSON.stringify({ name: "pkg-a", dependencies: { "pkg-b": "*" } }),
    );
    mkdirSync(join(nm, "pkg-b"), { recursive: true });
    writeFileSync(
      join(nm, "pkg-b", "package.json"),
      JSON.stringify({ name: "pkg-b", dependencies: { "pkg-a": "*" } }),
    );
    mkdirSync(join(nm, "loop-entry"), { recursive: true });
    writeFileSync(
      join(nm, "loop-entry", "package.json"),
      JSON.stringify({ name: "loop-entry", dependencies: { "pkg-a": "*" } }),
    );
    const closure = resolveUpstreamDependencyClosure(pkgDir);
    expect(closure.length).toBeLessThan(400);
  });

  it("extraRoots add the extensions' runtime deps and their transitive deps, once", () => {
    // 扩展 import 的包不在上游包自己的依赖里（真实主机实测：bash-ext → strip-ansi）
    const nm = join(root ?? "", "node_modules");
    mkdirSync(join(nm, "strip-ansi"), { recursive: true });
    writeFileSync(
      join(nm, "strip-ansi", "package.json"),
      JSON.stringify({ name: "strip-ansi", version: "7.1.0", dependencies: { "ansi-regex": "*" } }),
    );
    mkdirSync(join(nm, "ansi-regex"), { recursive: true });
    writeFileSync(
      join(nm, "ansi-regex", "package.json"),
      JSON.stringify({ name: "ansi-regex", version: "6.1.0" }),
    );

    const nameOf = (dir: string) => basename(dir);
    const withoutRoots = resolveUpstreamDependencyClosure(pkgDir).map(nameOf);
    expect(withoutRoots).not.toContain("strip-ansi");

    const withRoots = resolveUpstreamDependencyClosure(pkgDir, {
      extraRoots: ["strip-ansi", "typebox", "not-installed"],
    }).map(nameOf);
    expect(withRoots).toContain("strip-ansi");
    expect(withRoots).toContain("ansi-regex");
    // 已经在上游闭包里的（typebox）不重复
    expect(withRoots.filter((name) => name === "typebox")).toHaveLength(1);
    // 没装的根静默跳过
    expect(withRoots).not.toContain("not-installed");
  });

  it("reads the runtime deps manifest and skips the upstream package itself", () => {
    const manifestPath = join(root ?? "", "web-deps.package.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        dependencies: {
          "@earendil-works/pi-coding-agent": "1.6.1",
          typebox: "1.0.0",
          "strip-ansi": "7.1.0",
        },
      }),
    );
    expect(readRuntimeDepsManifestNames(manifestPath)).toEqual(["typebox", "strip-ansi"]);
    expect(readRuntimeDepsManifestNames(join(root ?? "", "missing.json"))).toEqual([]);
  });
});

describe("remote paths / ready command / content sha", () => {
  let root: string | null = null;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-upstream-paths-"));
  });

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = null;
    }
  });

  it("builds versioned remote paths mirroring the local node_modules layout", () => {
    const paths = buildUpstreamRemotePaths({ remoteRuntimeDir: "~/.pi/remote", sha256: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890" });
    expect(paths.remoteVersionDir).toBe("~/.pi/remote/children/upstream-abcdef1234567890");
    expect(paths.remoteCliPath).toBe(
      "~/.pi/remote/children/upstream-abcdef1234567890/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    );
    expect(paths.remoteExtensionsDir).toBe("~/.pi/remote/children/upstream-abcdef1234567890/extensions");
  });

  it("ready command checks cli, extensions dir and content sha", () => {
    const paths = buildUpstreamRemotePaths({ remoteRuntimeDir: "/r", sha256: "sha16sha16" });
    const ready = buildUpstreamRemoteReadyCommand({
      remoteCliPath: paths.remoteCliPath,
      remoteExtensionsDir: paths.remoteExtensionsDir,
      remoteHashPath: paths.remoteHashPath,
      sha256: "sha16sha16",
    });
    expect(ready).toContain("test -f");
    expect(ready).toContain("test -d");
    expect(ready).toContain("cat");
    expect(ready).toContain("sha16sha16");
  });

  it("content sha changes with the version and with extension content", () => {
    const pkgDir = makeFakePackageTree(root ?? "");
    const extensionsDir = join(root ?? "", "extensions");
    mkdirSync(join(extensionsDir, "demo"), { recursive: true });
    writeFileSync(join(extensionsDir, "demo", "index.ts"), "export default () => {};\n");

    const sha1 = sha256UpstreamRemoteArtifact({
      localUpstreamPackageDir: pkgDir,
      localExtensionsDir: extensionsDir,
    });
    const sha2 = sha256UpstreamRemoteArtifact({
      localUpstreamPackageDir: pkgDir,
      localExtensionsDir: extensionsDir,
    });
    expect(sha1).toBe(sha2); // 稳定

    writeFileSync(join(extensionsDir, "demo", "index.ts"), "export default () => 1;\n");
    const sha3 = sha256UpstreamRemoteArtifact({
      localUpstreamPackageDir: pkgDir,
      localExtensionsDir: extensionsDir,
    });
    expect(sha3).not.toBe(sha1); // 扩展变化 → 新版本目录
  });

  it("content sha changes with the runtime deps manifest", () => {
    const pkgDir = makeFakePackageTree(root ?? "");
    const extensionsDir = join(root ?? "", "extensions");
    mkdirSync(extensionsDir, { recursive: true });
    const manifestPath = join(root ?? "", "web-deps.package.json");
    writeFileSync(manifestPath, JSON.stringify({ dependencies: { typebox: "1.0.0" } }));
    const base = { localUpstreamPackageDir: pkgDir, localExtensionsDir: extensionsDir };
    const withManifest = sha256UpstreamRemoteArtifact({
      ...base,
      runtimeDepsManifestPath: manifestPath,
    });
    expect(withManifest).not.toBe(sha256UpstreamRemoteArtifact(base));
    writeFileSync(manifestPath, JSON.stringify({ dependencies: { typebox: "1.0.1" } }));
    expect(
      sha256UpstreamRemoteArtifact({ ...base, runtimeDepsManifestPath: manifestPath }),
    ).not.toBe(withManifest);
  });
});
