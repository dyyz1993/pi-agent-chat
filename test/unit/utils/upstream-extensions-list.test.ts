/**
 * @vitest-environment node
 *
 * agent.getExtensions 在上游后端的列表合并（mergeExtensionList）。
 *
 * `__host get_extensions` 按"工具/命令在哪个模块里注册"分组——一个
 * sourceInfo.path 一组；在真实环境里上游内置扩展的实现文件也会各成一组（实测
 * 25 个加载的扩展被列成 145 条）。fork 的 get_extensions 列的是"加载了哪些扩展
 * 入口"，状态面板按它显示插件开关：列表必须以 spawn 的 -e 清单为准。
 */
import { describe, expect, it } from "vitest";

import { mergeExtensionList } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";

const EXT = "/app/extensions";
const spawnPaths = [
  `${EXT}/bash-ext/index.ts`,
  `${EXT}/_host/index.ts`,
  `${EXT}/remote-ssh/index.ts`,
];

describe("mergeExtensionList", () => {
  it("lists exactly the spawned entries, in spawn order", () => {
    const merged = mergeExtensionList(spawnPaths, []);
    expect(merged.map((entry) => entry.path)).toEqual(spawnPaths);
    expect(merged[0]).toMatchObject({
      resolvedPath: spawnPaths[0],
      toolNames: [],
      commandNames: [],
      channelNames: [],
      eventNames: [],
      permissionProviderNames: [],
    });
    expect(merged[0]?.sourceInfo).toEqual({
      path: spawnPaths[0],
      source: "app",
      scope: "user",
      origin: "file",
    });
  });

  it("folds registration groups back into the extension whose directory they live in", () => {
    const merged = mergeExtensionList(spawnPaths, [
      {
        path: `${EXT}/bash-ext/index.ts`,
        sourceInfo: {
          path: `${EXT}/bash-ext/index.ts`,
          source: "extension",
          scope: "user",
          origin: "file",
        },
        toolNames: ["bash"],
        commandNames: [],
        channelNames: [],
      },
      {
        // 工具定义在扩展的另一个文件里注册
        path: `${EXT}/remote-ssh/tools.ts`,
        toolNames: ["read", "grep"],
        commandNames: ["remote-ssh-status"],
      },
      {
        path: `${EXT}/_host/index.ts`,
        toolNames: [],
        commandNames: [],
        channelNames: ["__host"],
      },
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ toolNames: ["bash"] });
    // sourceInfo 取分组报上来的那个，不合成
    expect(merged[0]?.sourceInfo.source).toBe("extension");
    expect(merged[1]).toMatchObject({ channelNames: ["__host"] });
    expect(merged[2]).toMatchObject({
      toolNames: ["read", "grep"],
      commandNames: ["remote-ssh-status"],
    });
  });

  it("drops groups that are upstream built-in implementation files", () => {
    const merged = mergeExtensionList(spawnPaths, [
      {
        path: "/app/node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/index.js",
        toolNames: ["mcp"],
      },
      {
        path: "/app/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js",
        toolNames: ["x"],
      },
    ]);
    expect(merged.map((entry) => entry.path)).toEqual(spawnPaths);
  });

  it("drops upstream built-in extensions (builtin:<name>) from both the spawn list and the reported groups", () => {
    // 上游默认加载的内置扩展按 `builtin:<name>` 上报（mcp / codemode / tool-search / llama.cpp）；
    // 它们是运行时的一部分，不是插件：插件开关对它们不生效，列出来只会给用户一个按不动的眼睛图标
    const merged = mergeExtensionList(
      ["builtin:mcp", "builtin:codemode", ...spawnPaths, "builtin:tool-search"],
      [
        { path: "builtin:mcp", toolNames: [], commandNames: ["mcp"] },
        { path: "builtin:codemode", toolNames: ["codemode"], commandNames: [] },
        { path: "builtin:tool-search", toolNames: ["tool_search"], commandNames: [] },
      ],
    );
    expect(merged.map((entry) => entry.path)).toEqual(spawnPaths);
    expect(merged.flatMap((entry) => entry.toolNames)).not.toContain("tool_search");
  });

  it("keeps extensions loaded by other means after the spawned ones", () => {
    const merged = mergeExtensionList(spawnPaths, [
      { path: "/Users/u/.pi/agent/extensions/notes.ts", toolNames: ["notes"] },
    ]);
    expect(merged).toHaveLength(4);
    expect(merged[3]).toMatchObject({
      path: "/Users/u/.pi/agent/extensions/notes.ts",
      toolNames: ["notes"],
    });
  });

  it("ignores entries without a path and non-string names", () => {
    const merged = mergeExtensionList(spawnPaths, [
      { path: "", toolNames: ["x"] },
      { path: `${EXT}/bash-ext/index.ts`, toolNames: ["bash", 7, null] },
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]?.toolNames).toEqual(["bash"]);
  });
});
