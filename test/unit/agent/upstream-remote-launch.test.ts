/**
 * remote-agent-child 装配的纯函数：ssh 启动命令模板（upstream-remote-launch）、
 * 远端扩展参数映射、上游包目录解析（upstream-remote-child）。全部不触网、不
 * spawn 进程；扩展参数用临时目录夹具。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildBridgeEndpointEnv,
  buildBridgeReverseForwardArgs,
  buildRemoteEnvExports,
  buildRemoteLaunchCommand,
  buildRemoteLaunchSshArgs,
  buildRemoteSshCommandArgs,
  splitRemoteShell,
} from "../../../src/shared/agent/upstream-backend/upstream-remote-launch";
import {
  buildRemoteExtensionArgs,
  getSessionIdFromSessionPath,
  resolveUpstreamPackageDir,
} from "../../../src/shared/agent/upstream-remote-child";

describe("upstream-remote-launch", () => {
  const baseOptions = {
    target: "user@remote-host",
    port: 2222,
    keyPath: "/keys/id_ed25519",
    sshArgs: ["-o", "Foo=bar"],
    remoteShell: "sh -lc",
    remoteNodePath: "node",
    remoteCliPath: "~/.pi/agent/remote-runtime/child/x/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    remoteCwd: "/srv/project",
    bridgePort: 39123,
    env: { PI_RUNTIME_KIND: "remote-agent-child", PI_CODING_AGENT_DIR: "~/.pi/agent/agent-resources" },
    args: ["--mode", "rpc", "--session-id", "abc"],
  };

  it("builds the -R reverse forward args (flag + spec, two argv elements)", () => {
    expect(buildBridgeReverseForwardArgs(39123)).toEqual([
      "-R",
      "127.0.0.1:39123:127.0.0.1:39123",
    ]);
  });

  it("builds ssh args with options before the target and -R before it", () => {
    const args = buildRemoteLaunchSshArgs(baseOptions);
    expect(args.indexOf("user@remote-host")).toBe(args.length - 1);
    expect(args.filter((arg) => arg === "-R").length).toBe(1);
    expect(args.join(" ")).toContain("-R 127.0.0.1:39123:127.0.0.1:39123");
    expect(args.join(" ")).toContain("-p 2222");
    expect(args.join(" ")).toContain("-i /keys/id_ed25519");
    expect(args.join(" ")).toContain("-o Foo=bar");
    // BatchMode 防密码提示挂死（buildSshArgs 的稳定选项）
    expect(args).toContain("BatchMode=yes");
  });

  it("escapes env values with single quotes in export prefix", () => {
    const exports = buildRemoteEnvExports({ PI_AGENT_CHAT_BRIDGE: "tcp://127.0.0.1:40000" });
    expect(exports).toBe(`export PI_AGENT_CHAT_BRIDGE='tcp://127.0.0.1:40000'; `);
    const evil = buildRemoteEnvExports({ TOKEN: "it's" });
    expect(evil).toBe(`export TOKEN='it'\\''s'; `);
  });

  it("builds the remote launch command: exports → cd → exec node cli args", () => {
    const command = buildRemoteLaunchCommand(baseOptions);
    expect(command).toContain("export PI_RUNTIME_KIND='remote-agent-child';");
    expect(command).toContain("cd '/srv/project'");
    expect(command).toContain("exec 'node'");
    expect(command).toContain("'--mode' 'rpc'");
    // 环境变量在 cd/exec 之前
    expect(command.indexOf("export PI_RUNTIME_KIND")).toBeLessThan(command.indexOf("exec 'node'"));
  });

  it("builds the full ssh argv: ssh [options] target '<one remote command>'", () => {
    const argv = buildRemoteSshCommandArgs(baseOptions);
    expect(argv[0]).toBe("ssh");
    // target 之后只有一个元素：ssh 会把多个远端参数用空格拼起来交给远端登录 shell，
    // 启动脚本自带单引号，拆开就会被截断
    expect(argv[argv.length - 2]).toBe("user@remote-host");
    expect(argv).toHaveLength(argv.indexOf("user@remote-host") + 2);
    const remoteCommand = argv[argv.length - 1];
    // shell 包装：remoteShell "sh -lc" → 'sh' '-l' '-c' '<launch>'（-c 只出现一次，由我们追加）
    expect(remoteCommand.startsWith("'sh' '-l' '-c' ")).toBe(true);
    // 内层脚本的单引号已按 POSIX 转义成 '\''，登录 shell 解析后还原成 cd '/srv/project'
    expect(remoteCommand).toContain("cd '\\''/srv/project'\\''");
    expect(remoteCommand).toContain("--session-id");
  });

  it("splits the shell wrapper and drops the combined -c", () => {
    expect(splitRemoteShell("sh -lc")).toEqual({ binary: "sh", flags: ["-l"] });
    expect(splitRemoteShell("  /bin/bash  ")).toEqual({ binary: "/bin/bash", flags: [] });
    expect(splitRemoteShell("zsh -l -f -x")).toEqual({ binary: "zsh", flags: ["-l", "-f", "-x"] });
    expect(splitRemoteShell("")).toEqual({ binary: "sh", flags: [] });
  });

  // 真实 shell 回放：远端登录 shell 拿到的是 ssh 拼出来的那一条字符串，这里用本机的
  // sh / bash / zsh 各解析一遍，证明带单引号、空格、$ 和 ~ 的值都能原样到达。
  describe("remote command survives the login shell", () => {
    let home: string;

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "pi remote 'home' "));
    });

    afterEach(() => {
      rmSync(home, { recursive: true, force: true });
    });

    const loginShells = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell));

    const replay = (
      shell: string,
      overrides: Partial<typeof baseOptions>,
    ): ReturnType<typeof spawnSync> =>
      spawnSync(
        shell,
        ["-c", buildRemoteSshCommandArgs({ ...baseOptions, ...overrides }).at(-1) as string],
        {
          env: { HOME: home, PATH: process.env.PATH },
          encoding: "utf8",
        },
      );

    it.each(loginShells)("%s: env values with quotes, spaces and $ arrive intact", (shell) => {
      const result = replay(shell, {
        remoteCwd: home,
        remoteNodePath: "/usr/bin/printenv",
        remoteCliPath: "PI_REMOTE_VALUE",
        args: [],
        env: { PI_REMOTE_VALUE: `it's "q" $HOME; rm -rf /` },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(`it's "q" $HOME; rm -rf /`);
    });

    it.each(loginShells)("%s: cd runs in a ~ path that contains a space", (shell) => {
      mkdirSync(join(home, "my project"));
      const result = replay(shell, {
        remoteCwd: "~/my project",
        remoteNodePath: "/bin/sh",
        remoteCliPath: "-c",
        args: ["pwd"],
        env: {},
      });
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(join(home, "my project"));
    });
  });

  it("builds the bridge endpoint env value", () => {
    expect(buildBridgeEndpointEnv(40000)).toBe("tcp://127.0.0.1:40000");
  });
});

describe("upstream-remote-child helpers", () => {
  let fixtureDir: string | null = null;

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "pi-remote-child-fixture-"));
  });

  afterEach(() => {
    if (fixtureDir) {
      rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = null;
    }
  });

  it("derives the session id from a session file path", () => {
    expect(getSessionIdFromSessionPath("/tmp/sessions/--x--/abc-123.jsonl")).toBe("abc-123");
    // 非 .jsonl 路径不当会话 id（远端 --session-id 必须与远端 .jsonl 文件名对应）
    expect(getSessionIdFromSessionPath("/tmp/no-extension")).toBeUndefined();
    expect(getSessionIdFromSessionPath(undefined)).toBeUndefined();
  });

  it("maps local extension entries to remote -e paths in scan order", () => {
    const localDir = join(fixtureDir ?? "", "extensions");
    mkdirSync(join(localDir, "alpha"), { recursive: true });
    writeFileSync(join(localDir, "alpha", "index.ts"), "export default () => {};\n");
    mkdirSync(join(localDir, "_compat"), { recursive: true });
    writeFileSync(join(localDir, "_compat", "bridge.ts"), "export {};\n");
    mkdirSync(join(localDir, "beta"), { recursive: true });
    writeFileSync(join(localDir, "beta", "index.ts"), "export default () => {};\n");
    // 内置扩展跟着上传（_host 是远端 __host 通道的来源）
    mkdirSync(join(localDir, "_host"), { recursive: true });
    writeFileSync(join(localDir, "_host", "index.ts"), "export default () => {};\n");

    const args = buildRemoteExtensionArgs(localDir, "/remote/runtime/extensions");
    // 与本地 spawn 一致：不传 -ne（远端 runtime 自己发现用户扩展 / 包 / 项目级扩展）
    expect(args).not.toContain("-ne");
    expect(args).not.toContain("--no-mcp");
    expect(args).toContain("-e");
    expect(args).toContain("/remote/runtime/extensions/alpha/index.ts");
    expect(args).toContain("/remote/runtime/extensions/beta/index.ts");
    expect(args).toContain("/remote/runtime/extensions/_host/index.ts");
    // `_compat` 是私有目录，不作为扩展加载
    expect(args.join(" ")).not.toContain("_compat");
  });

  it("skipMcp puts --no-mcp first (remote subagent child)", () => {
    const args = buildRemoteExtensionArgs("/nonexistent/dir", "/remote/extensions", {
      skipMcp: true,
    });
    expect(args).toEqual(["--no-mcp"]);
  });

  it("degrades to no args when the remote extensions dir is missing", () => {
    expect(buildRemoteExtensionArgs("/nonexistent/dir", "/remote/extensions")).toEqual([]);
    const localDir = join(fixtureDir ?? "", "ext2");
    mkdirSync(localDir, { recursive: true });
    expect(buildRemoteExtensionArgs(localDir, undefined)).toEqual([]);
  });

  it("resolves the upstream package dir from a dist cli path", () => {
    const packageDir = resolveUpstreamPackageDir(
      "/repo/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    );
    expect(packageDir).toBe("/repo/node_modules/@earendil-works/pi-coding-agent");
  });

  it("resolves the upstream package dir through a node_modules/.bin symlink (realpath first)", () => {
    // 集成测试的隔离 server 缺省 PI_CLI_PATH 就是 node_modules/.bin/pi（指向包内 bin/pi 的符号链接）；
    // 2026-12-01 SSH 真机验收时 bootstrap 在这里抛 "Cannot locate the upstream package dir"
    const root = mkdtempSync(join(tmpdir(), "pi-pkgdir-"));
    try {
      const packageDir = join(root, "repo", "node_modules", "@earendil-works", "pi-coding-agent");
      const binDir = join(root, "repo", "node_modules", ".bin");
      mkdirSync(join(packageDir, "bin"), { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(packageDir, "bin", "pi"), "");
      symlinkSync(join(packageDir, "bin", "pi"), join(binDir, "pi"));
      expect(resolveUpstreamPackageDir(join(binDir, "pi"))).toBe(
        join(realpathSync(root), "repo", "node_modules", "@earendil-works", "pi-coding-agent"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a cli path outside the upstream package", () => {
    expect(() => resolveUpstreamPackageDir("/usr/local/bin/pi")).toThrow(/Cannot locate/);
  });
});
