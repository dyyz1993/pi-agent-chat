import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isPiAgentChatRepoRoot,
  resolveBundledNodePath,
  resolveBundledRuntimeDir,
  resolveDesktopWorkingDir,
} from "../../../src/shared/lib/desktop-working-dir";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function makeTree(): { root: string; bundleDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-desktop-root-"));
  dirs.push(root);
  // 仿照 dev 包在仓库里的位置：build/dev-macos-arm64/X.app/Contents/Resources/app/bun
  const bundleDir = join(
    root,
    "build",
    "dev-macos-arm64",
    "PiAgentChat-dev.app",
    "Contents",
    "Resources",
    "app",
    "bun",
  );
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  mkdirSync(join(root, "extensions", "bash-ext"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), {
    recursive: true,
  });
  writeFileSync(
    join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
    "",
  );
  return { root, bundleDir };
}

describe("resolveDesktopWorkingDir", () => {
  it("walks up from the bundle directory inside the .app to the repository root", () => {
    const { root, bundleDir } = makeTree();
    expect(resolveDesktopWorkingDir(bundleDir, isPiAgentChatRepoRoot)).toBe(root);
  });

  it("returns the directory itself when it already is the repository root", () => {
    const { root } = makeTree();
    expect(resolveDesktopWorkingDir(root, isPiAgentChatRepoRoot)).toBe(root);
  });

  it("returns null when no ancestor looks like the repository (a .app copied outside the repo)", () => {
    makeTree();
    const elsewhere = mkdtempSync(join(tmpdir(), "pi-desktop-outside-"));
    dirs.push(elsewhere);
    expect(resolveDesktopWorkingDir(elsewhere, isPiAgentChatRepoRoot)).toBeNull();
  });

  it("stops at the hop limit instead of walking forever", () => {
    const { bundleDir } = makeTree();
    let calls = 0;
    expect(resolveDesktopWorkingDir(bundleDir, () => (calls += 1) < 0, 3)).toBeNull();
    expect(calls).toBe(4);
  });

  it("isPiAgentChatRepoRoot needs all three markers (package.json, extensions/, the upstream CLI)", () => {
    const { root } = makeTree();
    expect(isPiAgentChatRepoRoot(root)).toBe(true);
    rmSync(join(root, "extensions"), { recursive: true });
    expect(isPiAgentChatRepoRoot(root)).toBe(false);
    mkdirSync(join(root, "extensions"), { recursive: true });
    rmSync(join(root, "node_modules"), { recursive: true });
    expect(isPiAgentChatRepoRoot(root)).toBe(false);
  });
});

describe("desktop entry (src/bun/index.ts)", () => {
  // 只检查代码：注释里提到 process.chdir() 是在解释为什么不能用，不算违规
  const source = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "src", "bun", "index.ts"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("never changes the process working directory", () => {
    // electrobun 的更新器按工作目录读 ../Resources/version.json，读不到会抛错让窗口出不来
    expect(source).not.toMatch(/process\.chdir\(/);
  });

  it("declares the app root before the desktop main flow is imported", () => {
    const declaredAt = source.indexOf("setAppRoot(appRoot)");
    const importedAt = source.indexOf('await import("./desktop-main")');
    expect(declaredAt).toBeGreaterThan(-1);
    expect(importedAt).toBeGreaterThan(declaredAt);
  });

  it("prefers the repository root and falls back to the bundled runtime", () => {
    expect(source).toContain("resolveDesktopWorkingDir(bundleDir, isPiAgentChatRepoRoot)");
    expect(source).toContain("resolveBundledRuntimeDir(bundleDir)");
    // 自包含运行时里的 node 必须在 server-config 被 import 之前通过 PI_NODE_PATH 告知
    const nodeAt = source.indexOf("process.env.PI_NODE_PATH ??= bundledNode");
    expect(nodeAt).toBeGreaterThan(-1);
    expect(source.indexOf('await import("./desktop-main")')).toBeGreaterThan(nodeAt);
  });
});

describe("desktop main (src/bun/desktop-main.ts)", () => {
  const mainSource = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "src", "bun", "desktop-main.ts"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("injects JavaScript into the webview only through the ready gate", () => {
    // dom-ready 之前 evaluateJavaScript 会让 CEF CHECK 崩溃（2026-11-29 Intel 小屏冒烟抓到）：
    // 唯一允许直接调用 executeJavascript 的地方是闸门本身
    const directCalls = mainSource.match(/executeJavascript\(/g) ?? [];
    expect(directCalls).toHaveLength(1);
    expect(mainSource).toMatch(/createWebviewJsQueue\([\s\S]{0,120}executeJavascript\(/);
    expect(mainSource).toContain("webviewJs.markReady()");
  });

  it("never writes logs into the bundle (relative log dir)", () => {
    // 公证过的包禁止改动包内容，往工作目录（Contents/MacOS）写日志会 EPERM、启动即崩
    expect(mainSource).not.toMatch(/configureLogDir\("logs"\)/);
    expect(mainSource).toContain("configureLogDir(resolveDesktopLogDir())");
  });
});

describe("bundled runtime (self-contained .app copied outside the repository)", () => {
  it("is found next to the bundle when no repository root exists, and exposes its node", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-desktop-bundle-"));
    dirs.push(root);
    const appDir = join(root, "PiAgentChat.app", "Contents", "Resources", "app");
    const bundleDir = join(appDir, "bun");
    const runtime = join(appDir, "runtime");
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(join(runtime, "extensions", "bash-ext"), { recursive: true });
    mkdirSync(join(runtime, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), {
      recursive: true,
    });
    writeFileSync(join(runtime, "package.json"), "{}");
    writeFileSync(
      join(runtime, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
      "",
    );
    mkdirSync(join(runtime, "node", "bin"), { recursive: true });
    writeFileSync(join(runtime, "node", "bin", "node"), "");

    expect(resolveDesktopWorkingDir(bundleDir, isPiAgentChatRepoRoot)).toBeNull();
    expect(resolveBundledRuntimeDir(bundleDir)).toBe(runtime);
    expect(resolveBundledNodePath(runtime)).toBe(join(runtime, "node", "bin", "node"));
  });

  it("is null for the plain dev bundle and when the node binary is missing", () => {
    const { root, bundleDir } = makeTree();
    expect(resolveBundledRuntimeDir(bundleDir)).toBeNull();
    expect(resolveBundledNodePath(root)).toBeNull();
  });
});
