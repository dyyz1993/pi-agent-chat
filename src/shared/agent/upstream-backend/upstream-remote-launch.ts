/**
 * remote-agent-child 的远程启动命令模板（上游后端）。
 *
 * fork 时代由 fork RpcClient 的 remoteSsh 传输在包内部拼装 `ssh` 命令；上游后端
 * 的远程启动在这里集中：`ssh [options] <target> <remoteShell> -c '<launch>'`，
 * launch 是一段远端 shell 脚本：export 环境变量（PI_CODING_AGENT_DIR、
 * PI_RUNTIME_KIND、PI_AGENT_CHAT_BRIDGE 等）→ cd 远端项目目录 → exec node CLI。
 * 桥帧不走 ssh stdio（plain ssh 只有 3 根），而是经
 * `-R 127.0.0.1:<bridgePort>:127.0.0.1:<bridgePort>` 反向转发连回 app 侧的
 * TCP 桥监听（见 upstream-bridge-listener.ts）。
 *
 * 全部是纯函数，单测钉住拼装形状；spawn 与进程编排由 UpstreamRpcClient 负责。
 */

import { buildSshArgs, shQuote } from "../../../sandbox/providers/ssh";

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

/** 远端 shell 命令：export 环境 → cd 远端项目 → exec node CLI（exec 让信号直达 node）。 */
export function buildRemoteLaunchCommand(options: UpstreamRemoteLaunchOptions): string {
  return [
    buildRemoteEnvExports(options.env),
    `cd ${shQuote(options.remoteCwd)} &&`,
    "exec",
    shQuote(options.remoteNodePath),
    shQuote(options.remoteCliPath),
    ...options.args.map((arg) => shQuote(arg)),
  ].join(" ");
}

/** 完整 ssh argv：`ssh [options] <target> <remoteShell> -c '<launch command>'`。 */
export function buildRemoteSshCommandArgs(options: UpstreamRemoteLaunchOptions): string[] {
  const remoteShellParts = options.remoteShell.trim().split(/\s+/).filter(Boolean);
  const shellBinary = remoteShellParts[0] || "sh";
  const shellFlags = remoteShellParts.slice(1);
  return [
    "ssh",
    ...buildRemoteLaunchSshArgs({
      target: options.target,
      port: options.port,
      keyPath: options.keyPath,
      sshArgs: options.sshArgs,
      bridgePort: options.bridgePort,
    }),
    shellBinary,
    ...shellFlags,
    "-c",
    buildRemoteLaunchCommand(options),
  ];
}

/** 扩展侧桥传输环境变量（extensions/_compat/bridge.ts 的 BRIDGE_ENDPOINT_ENV）。 */
export function buildBridgeEndpointEnv(bridgePort: number): string {
  return `tcp://127.0.0.1:${bridgePort}`;
}
