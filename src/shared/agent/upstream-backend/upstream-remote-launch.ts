/**
 * remote-agent-child 的远程启动命令模板（上游后端）。
 *
 * fork 时代由 fork RpcClient 的 remoteSsh 传输在包内部拼装 `ssh` 命令；上游后端
 * 的远程启动在这里集中：`ssh [options] <target> '<remoteShell> -c <launch>'`（最后是**一个**
 * 参数，见 buildRemoteSshCommandArgs），
 * launch 是一段远端 shell 脚本：export 环境变量（PI_CODING_AGENT_DIR、
 * PI_RUNTIME_KIND、PI_AGENT_CHAT_BRIDGE 等）→ cd 远端项目目录 → exec node CLI。
 * 桥帧不走 ssh stdio（plain ssh 只有 3 根），而是经
 * `-R 127.0.0.1:<bridgePort>:127.0.0.1:<bridgePort>` 反向转发连回 app 侧的
 * TCP 桥监听（见 upstream-bridge-listener.ts）。
 *
 * 全部是纯函数，单测钉住拼装形状；spawn 与进程编排由 UpstreamRpcClient 负责。
 */

import { buildSshArgs, shQuote, shRemotePath } from "../../../sandbox/ssh-args";

/** 调用方提供的远端启动要素（app 侧远程项目 / env 选择的结果）。 */
export interface UpstreamRemoteSshOptions {
  /** SSH 目标（user@host）。 */
  target: string;
  port?: number;
  keyPath?: string;
  /** 附加 ssh 参数（remote project 记录里的自定义参数）。 */
  sshArgs?: string[];
  /** 远端启动 shell（如 "sh -lc" / "/bin/bash"）。 */
  remoteShell: string;
  /** 远端 node 可执行文件。 */
  remoteNodePath: string;
  /** 远端 CLI 入口（bootstrap 后的 dist/cli.js 绝对路径）。 */
  remoteCliPath: string;
  /** 远端项目工作目录。 */
  remoteCwd: string;
  /** 远端进程环境（PI_CODING_AGENT_DIR / PI_RUNTIME_KIND / NODE_OPTIONS 等）。 */
  env: Record<string, string>;
}

export interface UpstreamRemoteLaunchOptions extends UpstreamRemoteSshOptions {
  /** app 侧桥监听端口（-R 反向转发 + PI_AGENT_CHAT_BRIDGE 用同一个端口）。 */
  bridgePort: number;
  /** CLI 参数（--mode rpc -ne -e ... --session ...）。 */
  args: string[];
}

/**
 * ssh -R 反向转发参数（两个 argv 元素：flag + 规格），远端回环端口 → 本机桥监听
 * 端口（同一个端口号）。fork 的 model-proxy sshArgs 同形（"-R", "<spec>"）。
 */
export function buildBridgeReverseForwardArgs(bridgePort: number): string[] {
  return ["-R", `127.0.0.1:${bridgePort}:127.0.0.1:${bridgePort}`];
}

/** 远程启动专用的 ssh 选项：-R 转发 + 现有 buildSshArgs 的稳定选项。 */
export function buildRemoteLaunchSshArgs(options: {
  target: string;
  port?: number;
  keyPath?: string;
  sshArgs?: string[];
  bridgePort: number;
}): string[] {
  const base = buildSshArgs({
    target: options.target,
    port: options.port,
    keyPath: options.keyPath,
    extra: options.sshArgs,
  });
  // buildSshArgs 把 target 放在最后；-R 属于 target 之前的选项。
  const withoutTarget = base.slice(0, -1);
  if (base[base.length - 1] !== options.target) {
    throw new Error("buildSshArgs contract changed: target must be the last argument");
  }
  return [...withoutTarget, ...buildBridgeReverseForwardArgs(options.bridgePort), options.target];
}

/** 环境变量 export 前缀（`export K='v';`），值经单引号转义。 */
export function buildRemoteEnvExports(env: Record<string, string>): string {
  return (
    Object.entries(env)
      .filter(([key]) => key.length > 0)
      .map(([key, value]) => `export ${key}=${shQuote(value)};`)
      .join(" ") + " "
  );
}

/** 远端 shell 命令：export 环境 → cd 远端项目 → exec node CLI（exec 让信号直达 node）。
 *  三个路径允许写 `~/…`（shRemotePath 在远端用 $HOME 展开；其余按字面单引号）。 */
export function buildRemoteLaunchCommand(options: UpstreamRemoteLaunchOptions): string {
  return [
    buildRemoteEnvExports(options.env),
    `cd ${shRemotePath(options.remoteCwd)} &&`,
    "exec",
    shRemotePath(options.remoteNodePath),
    shRemotePath(options.remoteCliPath),
    ...options.args.map((arg) => shQuote(arg)),
  ].join(" ");
}

/**
 * 完整 ssh argv：`ssh [options] <target> '<一条远端命令>'`。
 *
 * 远端命令必须是**一个** argv 元素：ssh 会把多个远端参数用空格拼成一条字符串，交给远端
 * 用户的登录 shell 解析。启动脚本本身带单引号（export / cd / exec 的值都经过 shQuote），
 * 拆成多个元素再被拼接，登录 shell 会从中间把它截断——2026-11-29 真实主机实测：
 * `export A='x'; cd '…' && exec 'node' …` 的后半句被 zsh 直接执行，报
 * `zsh:1: command not found: node`（假 ssh 的集成测试模拟不出这一层）。
 * 所以这里先按 POSIX 规则把"shell 包装 + -c + 启动脚本"整体转义成一个字符串。
 *
 * shell 包装（`remoteShell`，如 "sh -lc"）：组合短选项拆成单个字母，其中的 `c` 去掉
 * （`-c` 由这里统一追加）——`sh -lc -c '<cmd>'` 会让 sh 把 `-c` 当成要执行的命令。
 */
export function buildRemoteSshCommandArgs(options: UpstreamRemoteLaunchOptions): string[] {
  const remoteCommand = buildRemoteShellCommand(options);
  return [
    "ssh",
    ...buildRemoteLaunchSshArgs({
      target: options.target,
      port: options.port,
      keyPath: options.keyPath,
      sshArgs: options.sshArgs,
      bridgePort: options.bridgePort,
    }),
    remoteCommand,
  ];
}

/** 解析 shell 包装："sh -lc" → { binary: "sh", flags: ["-l"] }。 */
export function splitRemoteShell(remoteShell: string): { binary: string; flags: string[] } {
  const parts = remoteShell.trim().split(/\s+/).filter(Boolean);
  const flags: string[] = [];
  for (const part of parts.slice(1)) {
    if (/^-[A-Za-z]+$/.test(part)) {
      for (const letter of part.slice(1)) {
        if (letter !== "c") flags.push(`-${letter}`);
      }
    } else {
      flags.push(part);
    }
  }
  return { binary: parts[0] || "sh", flags };
}

/** 给远端登录 shell 执行的一条命令：`'sh' '-l' '-c' '<launch>'`（每一段都按 POSIX 转义）。 */
export function buildRemoteShellCommand(options: UpstreamRemoteLaunchOptions): string {
  const { binary, flags } = splitRemoteShell(options.remoteShell);
  return [
    ...[binary, ...flags, "-c"].map(shQuote),
    shQuote(buildRemoteLaunchCommand(options)),
  ].join(" ");
}

/** 扩展侧桥传输环境变量（extensions/_compat/bridge.ts 的 BRIDGE_ENDPOINT_ENV）。 */
export function buildBridgeEndpointEnv(bridgePort: number): string {
  return `tcp://127.0.0.1:${bridgePort}`;
}
