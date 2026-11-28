/**
 * `__host get_extensions` 扩展侧分组（synthesizeExtensions）的单测。
 *
 * 形状照上游 1.6.1 的真实取值构造，而不是"想当然"的取值：
 *  - `sourceInfo.source` 说的是"资源怎么被加载的"：app 用 `-e` 拉起的扩展是
 *    `"cli"`（resource-loader.js: metadataByPath.set(path, { source: "cli",
 *    scope: "temporary" })），自动发现是 `"auto"`，settings 里写的是 `"local"`；
 *    上游 applyExtensionSourceInfo 把扩展的 sourceInfo 原样贴到它注册的每个
 *    工具和命令上——所以扩展自己的工具，`sourceInfo.source` 是 `"cli"` 而不是
 *    `"extension"`（按后者过滤会把所有自带扩展的工具一起滤掉）。
 *  - 斜杠命令的判别字段是条目自己的 `source`（SlashCommandSource：
 *    extension / prompt / skill），技能的 `sourceInfo.path` 是它自己的 SKILL.md。
 */
import { describe, expect, it } from "vitest";

import {
  synthesizeExtensions,
  type InventoryCommand,
  type InventoryTool,
} from "../../../../extensions/_host/extension-inventory";

const EXT = "/app/extensions";
const AGENT_DIR = "/Users/someone/.pi/agent";

/** app 用 -e 拉起的扩展：它的 sourceInfo 被原样贴到它注册的每个工具/命令上 */
const spawned = (entry: string) => ({
  path: `${EXT}/${entry}`,
  source: "cli",
  scope: "temporary",
  origin: "top-level",
});

const tool = (name: string, sourceInfo: unknown): InventoryTool => ({ name, sourceInfo });
const command = (name: string, source: string, sourceInfo: unknown): InventoryCommand => ({
  name,
  source,
  sourceInfo,
});

const SELF = `${EXT}/_host/index.ts`;
/** selfEntryPath 传 null 表示拿不到本扩展入口 */
const input = (
  tools: InventoryTool[],
  commands: InventoryCommand[],
  selfEntryPath?: string | null,
) => ({
  tools,
  commands,
  selfEntryPath: selfEntryPath === null ? undefined : (selfEntryPath ?? SELF),
  hostChannel: "__host",
  bootstrapCommand: "__host_bootstrap",
});

const byPath = (entries: Array<Record<string, unknown>>, path: string) =>
  entries.find((entry) => entry.path === path);

describe("synthesizeExtensions", () => {
  it("groups the tools and commands of the -e spawned extensions", () => {
    const entries = synthesizeExtensions(
      input(
        [
          tool("bash", spawned("bash-ext/index.ts")),
          // 工具定义在扩展的另一个文件里注册：仍是同一个扩展
          tool("remote_grep", spawned("remote-ssh/tools.ts")),
        ],
        [command("remote-ssh-status", "extension", spawned("remote-ssh/index.ts"))],
      ),
    );

    expect(byPath(entries, `${EXT}/bash-ext/index.ts`)).toMatchObject({
      toolNames: ["bash"],
      commandNames: [],
      channelNames: [],
    });
    expect(byPath(entries, `${EXT}/remote-ssh/tools.ts`)).toMatchObject({
      toolNames: ["remote_grep"],
      commandNames: [],
    });
    expect(byPath(entries, `${EXT}/remote-ssh/index.ts`)).toMatchObject({
      toolNames: [],
      commandNames: ["remote-ssh-status"],
    });
    // 报上来的 sourceInfo 原样透传（app 侧按它显示来源）
    expect(byPath(entries, `${EXT}/bash-ext/index.ts`)).toMatchObject({
      sourceInfo: spawned("bash-ext/index.ts"),
    });
  });

  it("keeps tools of extensions loaded without -e (auto-discovered, settings entry)", () => {
    const auto = {
      path: `${AGENT_DIR}/extensions/auto-ext/index.ts`,
      source: "auto",
      scope: "user",
      origin: "top-level",
    };
    const local = {
      path: `${AGENT_DIR}/extensions/local-ext/index.ts`,
      source: "local",
      scope: "user",
      origin: "top-level",
    };
    const entries = synthesizeExtensions(
      input([tool("auto_tool", auto), tool("local_tool", local)], []),
    );

    expect(byPath(entries, auto.path)).toMatchObject({
      toolNames: ["auto_tool"],
      sourceInfo: auto,
    });
    expect(byPath(entries, local.path)).toMatchObject({
      toolNames: ["local_tool"],
      sourceInfo: local,
    });
  });

  it("never lists skills, prompt templates, builtin / sdk / mcp tools as extensions", () => {
    const skillPath = `${AGENT_DIR}/skills/pdf/SKILL.md`;
    const promptPath = `${AGENT_DIR}/prompts/review.md`;
    const entries = synthesizeExtensions(
      input(
        [
          tool("read", {
            path: "builtin:read",
            source: "builtin",
            scope: "user",
            origin: "top-level",
          }),
          tool("sdk_tool", {
            path: "<sdk:sdk_tool>",
            source: "sdk",
            scope: "user",
            origin: "top-level",
          }),
          tool("mcp__github__search", spawned("coordinator/index.ts")),
          tool("delegate", spawned("coordinator/index.ts")),
        ],
        [
          command("skill:pdf", "skill", { path: skillPath, source: "local", scope: "user" }),
          command("review", "prompt", { path: promptPath, source: "local", scope: "user" }),
          command("coordinator-status", "extension", spawned("coordinator/index.ts")),
        ],
      ),
    );

    expect(entries.map((entry) => entry.path)).toEqual([`${EXT}/coordinator/index.ts`, SELF]);
    expect(byPath(entries, `${EXT}/coordinator/index.ts`)).toMatchObject({
      toolNames: ["delegate"],
      commandNames: ["coordinator-status"],
    });
  });

  it("marks only its own entry with the control channel and hides the bootstrap command", () => {
    const entries = synthesizeExtensions(
      input([], [command("__host_bootstrap", "extension", spawned("_host/index.ts"))]),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      path: SELF,
      resolvedPath: SELF,
      sourceInfo: spawned("_host/index.ts"),
      toolNames: [],
      commandNames: [],
      channelNames: ["__host"],
      eventNames: [],
      permissionProviderNames: [],
    });
  });

  it("synthesizes its own entry when no registration points at it", () => {
    const entries = synthesizeExtensions(input([tool("bash", spawned("bash-ext/index.ts"))], []));

    expect(byPath(entries, SELF)).toEqual({
      path: SELF,
      resolvedPath: SELF,
      sourceInfo: { path: SELF, source: "extension", scope: "project", origin: "file" },
      toolNames: [],
      commandNames: [],
      channelNames: ["__host"],
      eventNames: [],
      permissionProviderNames: [],
    });
    expect(byPath(entries, `${EXT}/bash-ext/index.ts`)).toMatchObject({ channelNames: [] });
  });

  it("folds its own tools into its entry without a synthesized duplicate", () => {
    const entries = synthesizeExtensions(
      input(
        [tool("host_tool", spawned("_host/index.ts"))],
        [command("__host_bootstrap", "extension", spawned("_host/index.ts"))],
      ),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      path: SELF,
      resolvedPath: SELF,
      sourceInfo: spawned("_host/index.ts"),
      toolNames: ["host_tool"],
      commandNames: [],
      channelNames: ["__host"],
      eventNames: [],
      permissionProviderNames: [],
    });
  });

  it("claims no channel and synthesizes nothing without a self path", () => {
    const entries = synthesizeExtensions(
      input([tool("bash", spawned("bash-ext/index.ts"))], [], null),
    );

    expect(entries).toHaveLength(1);
    expect(byPath(entries, `${EXT}/bash-ext/index.ts`)).toMatchObject({
      toolNames: ["bash"],
      channelNames: [],
    });
  });
});
