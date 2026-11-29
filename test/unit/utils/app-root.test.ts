import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { getAppExtensionsDir } from "../../../src/shared/agent/agent-runtime-config";
import { getAppRoot, setAppRoot } from "../../../src/shared/lib/app-root";
import { resolvePiCliPath } from "../../../src/server-config";

// 每条用例结束后把 app 根还原成工作目录（server / 脚本的默认状态）
afterEach(() => {
  setAppRoot(process.cwd());
});

describe("app root", () => {
  it("is the working directory unless a desktop entry declared one", () => {
    setAppRoot(process.cwd());
    expect(getAppRoot()).toBe(process.cwd());
  });

  it("is resolved to an absolute path", () => {
    setAppRoot("/repo/build/x.app/");
    expect(getAppRoot()).toBe("/repo/build/x.app");
  });

  it("the upstream CLI and the bundled extensions follow the app root, not the working directory", () => {
    // 桌面包：工作目录在 .app/Contents/MacOS，运行时依赖在仓库根
    setAppRoot("/repo");
    expect(resolvePiCliPath({})).toBe(
      join("/repo", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
    );
    expect(getAppExtensionsDir()).toBe("/repo/extensions");
  });

  it("PI_CLI_PATH still wins over the app-root default", () => {
    setAppRoot("/repo");
    expect(resolvePiCliPath({ PI_CLI_PATH: "/custom/pi" })).toBe("/custom/pi");
  });

  it("callers can still pass an explicit root", () => {
    setAppRoot("/repo");
    expect(resolvePiCliPath({}, "/elsewhere")).toBe(
      join("/elsewhere", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
    );
    expect(getAppExtensionsDir("/elsewhere")).toBe("/elsewhere/extensions");
  });
});
