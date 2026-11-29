/**
 * SSH / scp 命令行参数构造（纯函数，无 node 依赖，renderer 也可引用）。
 *
 * Standard SSH 的 remote-agent-child bootstrap、Remote Resource Sync、远端会话镜像
 * 和 ssh-command 启动模板共用这一组；fork 时代的沙箱 provider（sandbox-box /
 * RemoteSshProvider / sandbox-agent 桥）已移除，这里不再有 ISandboxProvider 实现。
 */

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shDoubleQuoteBody(value: string): string {
  return value.replace(/["\\`$]/g, (char) => `\\${char}`);
}

export function shRemotePath(value: string): string {
  if (value.startsWith("~/")) {
    return `"${"${HOME}"}/${shDoubleQuoteBody(value.slice(2))}"`;
  }
  return shQuote(value);
}

export function buildSshArgs(options: {
  target: string;
  port?: number;
  keyPath?: string;
  extra?: string[];
}): string[] {
  const args: string[] = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
  ];
  if (options.keyPath) args.push("-i", options.keyPath);
  if (options.port) args.push("-p", String(options.port));
  args.push(...(options.extra ?? []), options.target);
  return args;
}

export function buildScpArgs(options: {
  target: string;
  port?: number;
  keyPath?: string;
  localPath: string;
  remotePath: string;
}): string[] {
  const args: string[] = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
  if (options.keyPath) args.push("-i", options.keyPath);
  if (options.port) args.push("-P", String(options.port));
  args.push(options.localPath, `${options.target}:${options.remotePath}`);
  return args;
}
