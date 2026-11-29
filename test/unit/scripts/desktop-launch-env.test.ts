/**
 * @vitest-environment node
 *
 * 桌面主进程的启动环境（BUN_JSC_numberOfGCMarkers=1）要进 .app 的 Info.plist：经 Finder / `open`
 * 启动时 launcher 只继承自己的环境，只有 LSEnvironment 里的变量能到 bun。plist 用系统的
 * PlistBuddy 改，所以这个测试只在 macOS 上跑。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DESKTOP_LAUNCH_ENV,
  resolveTargetPlist,
  writeLaunchEnvironment,
} from "../../../scripts/release/desktop-launch-env.mjs";

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";
const hasPlistTools = existsSync(PLIST_BUDDY);

describe.skipIf(!hasPlistTools)("desktop launch env in Info.plist", () => {
  let work: string;
  let bundle: string;
  let plist: string;

  const writePlist = (xml: string) => writeFileSync(plist, xml);

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "pi-desktop-launch-env-"));
    bundle = join(work, "PiAgentChat-dev.app");
    plist = join(bundle, "Contents", "Info.plist");
    mkdirSync(join(bundle, "Contents"), { recursive: true });
    writePlist(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIdentifier</key>
  <string>piagentchat.electrobun.dev</string>
</dict>
</plist>
`);
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  const readLaunchEnv = () =>
    JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }))
      .LSEnvironment;

  it("is exactly the GC marker limit", () => {
    expect(DESKTOP_LAUNCH_ENV).toEqual({ BUN_JSC_numberOfGCMarkers: "1" });
  });

  it("adds LSEnvironment to a fresh bundle and leaves the other keys alone", () => {
    writeLaunchEnvironment(plist);
    expect(readLaunchEnv()).toEqual({ BUN_JSC_numberOfGCMarkers: "1" });
    const plistAfter = readFileSync(plist, "utf8");
    expect(plistAfter).toContain("<string>launcher</string>");
    expect(plistAfter).toContain("<string>piagentchat.electrobun.dev</string>");
  });

  it("is idempotent and replaces a stale LSEnvironment", () => {
    writeLaunchEnvironment(plist);
    writeLaunchEnvironment(plist);
    expect(readLaunchEnv()).toEqual({ BUN_JSC_numberOfGCMarkers: "1" });

    execFileSync(PLIST_BUDDY, ["-c", "Add :LSEnvironment:STALE string old", plist]);
    writeLaunchEnvironment(plist);
    expect(readLaunchEnv()).toEqual({ BUN_JSC_numberOfGCMarkers: "1" });
  });

  it("refuses a bundle without an Info.plist instead of inventing one", () => {
    rmSync(plist);
    expect(() => writeLaunchEnvironment(plist)).toThrow(/Info\.plist not found/);
    expect(existsSync(plist)).toBe(false);
  });

  it("fails loudly when the plist does not end up holding the expected values", () => {
    // A plistBuddy that does nothing: the read-back must catch it.
    const noOp = join(work, "no-op-plistbuddy.sh");
    writeFileSync(noOp, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(() => writeLaunchEnvironment(plist, DESKTOP_LAUNCH_ENV, noOp)).toThrow(
      /LSEnvironment in/,
    );
  });

  it("finds the bundle from the variables electrobun hands to build hooks", () => {
    expect(
      resolveTargetPlist({
        ELECTROBUN_BUILD_DIR: "/repo/build/dev-macos-arm64",
        ELECTROBUN_APP_NAME: "PiAgentChat-dev",
      }),
    ).toBe("/repo/build/dev-macos-arm64/PiAgentChat-dev.app/Contents/Info.plist");
    // postWrap passes the wrapper on top of the hook env: the outer shell wins.
    expect(
      resolveTargetPlist({
        ELECTROBUN_BUILD_DIR: "/repo/build/stable-macos-arm64",
        ELECTROBUN_APP_NAME: "PiAgentChat",
        ELECTROBUN_WRAPPER_BUNDLE_PATH: "/repo/build/stable-macos-arm64/wrapper/PiAgentChat.app",
      }),
    ).toBe("/repo/build/stable-macos-arm64/wrapper/PiAgentChat.app/Contents/Info.plist");
    expect(() => resolveTargetPlist({})).toThrow(/ELECTROBUN_BUILD_DIR/);
  });
});

// 跟平台无关的接线：钩子没挂上、或冒烟脚本不带变量，缓解就会静默失效。
describe("the GC marker limit is wired into the build and the smoke", () => {
  const repoRoot = join(import.meta.dirname, "..", "..", "..");

  it("electrobun runs the plist hook after the bundle and after the wrapper exist", () => {
    const config = readFileSync(join(repoRoot, "electrobun.config.ts"), "utf8");
    expect(config).toMatch(/postBuild:\s*"scripts\/release\/desktop-launch-env\.mjs"/);
    expect(config).toMatch(/postWrap:\s*"scripts\/release\/desktop-launch-env\.mjs"/);
  });

  it("a direct launch in the smoke carries the variable and checks the main process saw it", () => {
    const smoke = readFileSync(
      join(repoRoot, "scripts", "release", "smoke-desktop-bundle.mjs"),
      "utf8",
    );
    expect(smoke).toContain('BUN_JSC_numberOfGCMarkers: "1"');
    expect(smoke).toContain("Bun GC markers limited to 1");
  });
});
