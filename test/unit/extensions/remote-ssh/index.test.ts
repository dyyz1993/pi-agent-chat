/**
 * remote-ssh 扩展接线单测（测试运行时 + 内存桥，不碰真实 fd 3、不 spawn ssh）：
 *  - channel 注册与 getStatus/configure/disable 的 fork 语义；
 *  - configure(enabled) 后同名工具覆盖注册（read/write/edit/ls/find/grep）+
 *    compat provider 槽生效（bash-ext 的路由来源）；
 *  - disable 后回官方本地定义、provider 槽清空；
 *  - 自定义 grep 工具在上游工具定义形状下的远端输出格式（注入 fake runner）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import { getToolOperationsProviderForTests } from "../../../../extensions/_compat/compat";
import {
  createRemoteGrepToolDefinition,
  createLocalDefaultToolDefinitions,
} from "../../../../extensions/remote-ssh/tools";
import type { SshRunResult, SshRunner } from "../../../../extensions/remote-ssh/operations";
import remoteSshExtension from "../../../../extensions/remote-ssh/index";

function makeCtx(overrides: Partial<ExtensionContext> = {}): ExtensionContext {
  // 合并 overrides 保留调用位灵活性；扩展侧实际只读 cwd。
  return {
    cwd: "/Users/local/project",
    ...overrides,
  } as ExtensionContext;
}

function fakeGrepRunner(stdout: string): SshRunner {
  const run = vi.fn(
    async (): Promise<SshRunResult> => ({
      exitCode: 0,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(""),
    }),
  );
  const runStreaming = vi.fn(async () => ({ exitCode: 0 }));
  return { run, runStreaming };
}

describe("remote-ssh extension wiring", () => {
  let runtime: ExtensionTestRuntime | undefined;
  afterEach(() => runtime?.cleanup());

  it("registers the remote-ssh channel and answers getStatus by default", async () => {
    runtime = createExtensionTestRuntime();
    remoteSshExtension(runtime.pi);

    const status = (await runtime.host!.call("remote-ssh", "getStatus", {})) as {
      enabled: boolean;
      configured: boolean;
    };
    expect(status.enabled).toBe(false);
    expect(status.configured).toBe(false);
    // hello 通告包含 channel 名（app 侧能力表来源）
    expect(runtime.host!.channels).toContain("remote-ssh");
  });

  it("configure(persist:false) applies remote tools: same-name overrides + provider slot", async () => {
    runtime = createExtensionTestRuntime();
    remoteSshExtension(runtime.pi);

    const result = (await runtime.host!.call("remote-ssh", "configure", {
      persist: false,
      host: "xyz-mac",
      remoteCwd: "/Users/remote/project",
      localCwd: "/Users/local/project",
    })) as { ok: boolean; enabled: boolean };
    expect(result.ok).toBe(true);
    expect(result.enabled).toBe(true);

    // 同名覆盖注册：read/write/edit/ls/find/grep 全部落到 runtime.tools
    for (const name of ["read", "write", "edit", "ls", "find", "grep"]) {
      expect(runtime.tools.has(name), `tool "${name}" should be registered`).toBe(true);
    }
    // 远端 grep 的描述标记（区别于本地 ripgrep 实现）
    expect(runtime.tools.get("grep")?.description).toContain("remote host over SSH");

    // compat provider 槽生效（bash-ext 路由来源；fork 的 setToolOperationsProvider 语义）
    const provider = getToolOperationsProviderForTests();
    expect(provider).toBeTruthy();
    expect((provider as { bash?: unknown }).bash).toBeTruthy();

    // status 事件已推送
    const pushes = runtime.host!.pushes.filter(
      (frame) => frame.channel === "remote-ssh",
    );
    expect(pushes.some((frame) => (frame.data as { enabled?: boolean }).enabled === true)).toBe(true);
  });

  it("disable restores local default definitions and clears the provider slot", async () => {
    runtime = createExtensionTestRuntime();
    remoteSshExtension(runtime.pi);

    await runtime.host!.call("remote-ssh", "configure", {
      persist: false,
      host: "xyz-mac",
      remoteCwd: "/Users/remote/project",
      localCwd: "/Users/local/project",
    });
    const before = runtime.tools.get("grep")?.description ?? "";
    expect(before).toContain("remote host over SSH");

    const result = (await runtime.host!.call("remote-ssh", "disable", { persist: false })) as {
      ok: boolean;
      enabled: boolean;
    };
    expect(result.ok).toBe(true);
    expect(result.enabled).toBe(false);

    // grep 覆盖回本地官方定义（描述不再含远端标记）
    const after = runtime.tools.get("grep")?.description ?? "";
    expect(after).not.toContain("remote host over SSH");
    const provider = getToolOperationsProviderForTests();
    expect(provider).toBeUndefined();
  });

  it("session_start applies project/env config", async () => {
    runtime = createExtensionTestRuntime();
    remoteSshExtension(runtime.pi);
    process.env.PI_REMOTE_SSH_HOST = "env-host";
    process.env.PI_REMOTE_SSH_CWD = "/env/remote";
    process.env.PI_REMOTE_SSH_ENABLED = "1";
    try {
      const registration = runtime.registrations.find((entry) => entry.event === "session_start");
      expect(registration).toBeTruthy();
      await registration!.handler({ type: "session_start" }, makeCtx({ cwd: "/Users/local/project" }));
      const provider = getToolOperationsProviderForTests();
      expect(provider).toBeTruthy();
      expect(runtime.tools.has("read")).toBe(true);
    } finally {
      delete process.env.PI_REMOTE_SSH_HOST;
      delete process.env.PI_REMOTE_SSH_CWD;
      delete process.env.PI_REMOTE_SSH_ENABLED;
    }
  });
});

describe("remote grep tool output shape", () => {
  const config = {
    enabled: true,
    host: "xyz-mac",
    localCwd: "/Users/local/project",
    remoteCwd: "/Users/remote/project",
    sshArgs: [],
    shell: "/bin/bash",
  };

  it("formats remote grep output like the upstream local grep", async () => {
    const runner = fakeGrepRunner(
      [
        "/Users/remote/project/src/a.ts:3:alpha match",
        "/Users/remote/project/src/b.ts:10:beta match",
      ].join("\n") + "\n",
    );
    const tool = createRemoteGrepToolDefinition(
      "/Users/local/project",
      () => config,
      runner,
    );
    expect(tool.name).toBe("grep");
    const output = await tool.execute(
      "tool-call-1",
      { pattern: "match", path: "src", limit: 100 },
      undefined,
      undefined,
      makeCtx({ cwd: "/Users/local/project" }),
    );
    const text = output.content[0].type === "text" ? output.content[0].text : "";
    // 上游语义：搜索目录本身就是根，输出相对路径（rg 在 searchPath 内跑 ".")
    expect(text).toBe("a.ts:3: alpha match\nb.ts:10: beta match");
  });

  it("reports the match limit notice when more matches exist", async () => {
    const lines: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      lines.push(`/Users/remote/project/f${index}.ts:${index + 1}:match ${index}`);
    }
    const runner = fakeGrepRunner(lines.join("\n") + "\n");
    const tool = createRemoteGrepToolDefinition("/Users/local/project", () => config, runner);
    const output = await tool.execute(
      "tool-call-2",
      { pattern: "match", path: ".", limit: 2 },
      undefined,
      undefined,
      makeCtx({ cwd: "/Users/local/project" }),
    );
    const text = output.content[0].type === "text" ? output.content[0].text : "";
    expect(text).toContain("f0.ts:1: match 0");
    expect(text).toContain("f1.ts:2: match 1");
    expect(text).not.toContain("match 2");
    expect(text).toContain("[2 matches limit reached");
    expect(output.details?.matchLimitReached).toBe(2);
  });

  it("returns 'No matches found' on grep exit code 1", async () => {
    const runner: SshRunner = {
      run: vi.fn(async (): Promise<SshRunResult> => ({
        exitCode: 1,
        stdout: Buffer.from(""),
        stderr: Buffer.from(""),
      })),
      runStreaming: vi.fn(async () => ({ exitCode: 0 })),
    };
    const tool = createRemoteGrepToolDefinition("/Users/local/project", () => config, runner);
    const output = await tool.execute(
      "tool-call-3",
      { pattern: "nope" },
      undefined,
      undefined,
      makeCtx({ cwd: "/Users/local/project" }),
    );
    const text = output.content[0].type === "text" ? output.content[0].text : "";
    expect(text).toBe("No matches found");
  });

  it("rejects without a configured remote host", async () => {
    const tool = createRemoteGrepToolDefinition("/Users/local/project", () => undefined);
    await expect(
      tool.execute("tool-call-4", { pattern: "x" }, undefined, undefined, makeCtx({})),
    ).rejects.toThrow(/not configured/i);
  });

  it("local default definitions keep upstream names and object schemas", () => {
    const definitions = createLocalDefaultToolDefinitions("/tmp");
    for (const name of ["read", "write", "edit", "ls", "find", "grep"]) {
      const definition = definitions[name as keyof typeof definitions];
      expect(definition.name).toBe(name);
      expect(typeof definition.parameters).toBe("object");
      expect(definition.parameters).not.toBeNull();
    }
  });
});
