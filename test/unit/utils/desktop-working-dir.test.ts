import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isPiAgentChatRepoRoot,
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
    const declaredAt = source.indexOf("setAppRoot(repoRoot)");
    const importedAt = source.indexOf('await import("./desktop-main")');
    expect(declaredAt).toBeGreaterThan(-1);
    expect(importedAt).toBeGreaterThan(declaredAt);
  });
});
