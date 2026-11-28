/**
 * remote-ssh 的 SSH 执行操作集 —— fork extensions/remote-ssh/operations.ts 的
 * 迁移（逐段对照 fork@fork-final-0.78.14，见各函数的语义注释）。
 *
 * 与 fork 的差异（类型层）：
 *  - BashOperations/EditOperations/FindOperations/GrepOperations/LsOperations/
 *    ReadOperations/WriteOperations 来自上游 @earendil-works/pi-coding-agent
 *    （上游的 Read/Write/Edit/Ls/Find/Grep 工具工厂按这些接口注入 operations，
 *    见 index.ts 的同名工具覆盖）；fork 私有的 FileSystemCapability/
 *    FileSystemStat/FileSystemDirent/FileSystemWalkEntry/ToolOperationsProvider
 *    上游没有，这里定义同形本地类型（字段与 fork 逐字段一致）。
 *  - 上游 BashOperations.exec 的 options 多了 timeout/env：signal 照传（bash-ext
 *    的超时经 AbortController→signal 生效）；timeout/env 有意忽略——远端命令的
 *    超时由调用方 signal 掌控，远端环境归远端 runtime。
 *  - grep 组在上游 GrepOperations（isDirectory）之外保留 fork 的 search（内部
 *    助手 + smokeTest 用），上游 grep 工具本身由 index.ts 的自定义同名工具承接。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { access as fsAccess, mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import ignore from "ignore";
import type {
  BashOperations,
  EditOperations,
  FindOperations,
  GrepOperations,
  LsOperations,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";

/** fork FileSystemStat 同形（无上游等价导出）。 */
export interface FileSystemStat {
  size: number;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** fork FileSystemDirent 同形。 */
export interface FileSystemDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** fork FileSystemWalkEntry 同形。 */
export interface FileSystemWalkEntry {
  path: string;
  size: number;
  type: "file" | "directory" | "symlink";
}

/** fork FileSystemCapability 同形（remote walk/readBatch 供上层能力使用）。 */
export interface RemoteFileSystemCapability {
  readFile(path: string): Promise<Buffer>;
  readFileText(path: string): Promise<string>;
  writeFile(path: string, content: string | Buffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FileSystemStat>;
  readdir(path: string): Promise<string[]>;
  readdirWithTypes(path: string): Promise<FileSystemDirent[]>;
  walk(
    path: string,
    options?: {
      maxDepth?: number;
      maxFiles?: number;
      maxSize?: number;
      ignore?: string[];
      signal?: AbortSignal;
    },
  ): Promise<{ entries: FileSystemWalkEntry[]; limitReached: boolean }>;
  readBatch(
    paths: string[],
    options?: { signal?: AbortSignal },
  ): Promise<Array<{ path: string; content: Buffer | null; error?: string }>>;
}

export interface RemoteGrepOperations extends GrepOperations {
  /** fork grep.search 语义：返回 rg-json 行（内部助手/smokeTest 用）。 */
  search(
    pattern: string,
    searchPath: string,
    options: { ignoreCase?: boolean; literal?: boolean },
  ): Promise<string>;
}

/** 与 fork ToolOperationsProvider 同形的操作集（上游按组消费）。 */
export interface RemoteSshOperations {
  bash: BashOperations;
  fs: RemoteFileSystemCapability;
  read: ReadOperations;
  write: WriteOperations;
  edit: EditOperations;
  ls: LsOperations;
  find: FindOperations;
  grep: RemoteGrepOperations;
}

export interface RemoteSshConfig {
  enabled: boolean;
  host: string;
  remoteCwd: string;
  localCwd?: string;
  sshArgs: string[];
  shell: string;
}

export interface RemoteSshConfigInput {
  enabled?: boolean;
  host?: string;
  remoteCwd?: string;
  localCwd?: string;
  sshArgs?: string[];
  shell?: string;
}

export interface SshRunResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface RemoteSshStatus {
  enabled: boolean;
  configured: boolean;
  host?: string;
  remoteCwd?: string;
  localCwd?: string;
  shell?: string;
  sshArgs?: string[];
}

export interface SshRunner {
  run(
    command: string,
    options?: { stdin?: string | Buffer; signal?: AbortSignal },
  ): Promise<SshRunResult>;
  runStreaming(
    command: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal },
  ): Promise<{ exitCode: number | null }>;
}

export const DEFAULT_REMOTE_SSH_CONFIG: Omit<RemoteSshConfig, "host" | "remoteCwd"> = {
  enabled: false,
  sshArgs: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"],
  shell: "/bin/bash",
};

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function mapLocalPathToRemote(
  filePath: string,
  localCwd: string,
  remoteCwd: string,
): string {
  const normalizedPath = resolve(filePath);
  const normalizedLocal = resolve(localCwd);
  const normalizedRemote = remoteCwd.replace(/\/+$/, "");
  if (normalizedPath === normalizedLocal) return normalizedRemote || "/";
  if (normalizedPath.startsWith(`${normalizedLocal}/`)) {
    return `${normalizedRemote}${normalizedPath.slice(normalizedLocal.length)}`;
  }
  return filePath;
}

export function mapRemotePathToLocal(
  filePath: string,
  localCwd: string,
  remoteCwd: string,
): string {
  const normalizedRemote = remoteCwd.replace(/\/+$/, "");
  if (filePath === normalizedRemote) return resolve(localCwd);
  if (filePath.startsWith(`${normalizedRemote}/`)) {
    return `${resolve(localCwd)}${filePath.slice(normalizedRemote.length)}`;
  }
  return filePath;
}

export function normalizeRemoteSshConfig(
  input: RemoteSshConfigInput,
  cwd: string,
): RemoteSshConfig | undefined {
  if (input.enabled === false) return undefined;
  const host = input.host?.trim();
  if (!host) return undefined;
  const remoteCwd = input.remoteCwd?.trim() || cwd;
  return {
    enabled: input.enabled ?? true,
    host,
    remoteCwd,
    localCwd: input.localCwd ?? cwd,
    sshArgs: input.sshArgs ?? DEFAULT_REMOTE_SSH_CONFIG.sshArgs,
    shell: input.shell ?? DEFAULT_REMOTE_SSH_CONFIG.shell,
  };
}

export function loadRemoteSshConfig(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): RemoteSshConfig | undefined {
  const fileConfig = loadRemoteSshConfigFile(cwd);
  const envConfig: RemoteSshConfigInput = {
    enabled: env.PI_REMOTE_SSH_ENABLED ? isEnabledValue(env.PI_REMOTE_SSH_ENABLED) : undefined,
    host: env.PI_REMOTE_SSH_HOST,
    remoteCwd: env.PI_REMOTE_SSH_CWD,
    localCwd: env.PI_REMOTE_LOCAL_CWD,
    shell: env.PI_REMOTE_SSH_SHELL,
    sshArgs: env.PI_REMOTE_SSH_ARGS ? splitArgs(env.PI_REMOTE_SSH_ARGS) : undefined,
  };
  return normalizeRemoteSshConfig({ ...fileConfig, ...definedOnly(envConfig) }, cwd);
}

export async function saveRemoteSshConfig(
  cwd: string,
  input: RemoteSshConfigInput,
): Promise<RemoteSshConfig | undefined> {
  const config = normalizeRemoteSshConfig(input, cwd);
  const dir = join(cwd, ".pi");
  await fsMkdir(dir, { recursive: true });
  const path = join(dir, "remote-ssh.json");
  const json = config
    ? {
        enabled: config.enabled,
        host: config.host,
        remoteCwd: config.remoteCwd,
        sshArgs: config.sshArgs,
        shell: config.shell,
      }
    : { enabled: false };
  await fsWriteFile(path, `${JSON.stringify(json, null, 2)}\n`, "utf-8");
  return config;
}

export function toRemoteSshStatus(config: RemoteSshConfig | undefined): RemoteSshStatus {
  return {
    enabled: config?.enabled ?? false,
    configured: Boolean(config?.host && config?.remoteCwd),
    host: config?.host,
    remoteCwd: config?.remoteCwd,
    localCwd: config?.localCwd,
    shell: config?.shell,
    sshArgs: config?.sshArgs,
  };
}

function loadRemoteSshConfigFile(cwd: string): RemoteSshConfigInput {
  const path = join(cwd, ".pi", "remote-ssh.json");
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  return isObject(raw) ? (raw as RemoteSshConfigInput) : {};
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definedOnly<T extends object>(input: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

function isEnabledValue(value: string): boolean {
  return ["1", "true", "yes", "on", "enabled"].includes(value.toLowerCase());
}

function splitArgs(value: string): string[] {
  return value
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function createSshRunner(config: RemoteSshConfig): SshRunner {
  return {
    run(command, options) {
      return runBufferedSsh(config, command, options);
    },
    runStreaming(command, options) {
      return runStreamingSsh(config, command, options);
    },
  };
}

export function createRemoteSshOperations(
  config: RemoteSshConfig,
  runner = createSshRunner(config),
): RemoteSshOperations {
  const localCwd = config.localCwd ?? process.cwd();
  const toRemotePath = (path: string) => mapLocalPathToRemote(path, localCwd, config.remoteCwd);
  const toLocalPath = (path: string) => mapRemotePathToLocal(path, localCwd, config.remoteCwd);
  const readFile = async (path: string): Promise<Buffer> => {
    const result = await runner.run(`cat -- ${shellQuote(toRemotePath(path))}`);
    assertOk(result, `Failed to read remote file: ${path}`);
    return result.stdout;
  };
  const writeFile = async (path: string, content: string): Promise<void> => {
    const remotePath = toRemotePath(path);
    const result = await runner.run(`cat > ${shellQuote(remotePath)}`, { stdin: content });
    assertOk(result, `Failed to write remote file: ${path}`);
  };
  const writeWorkspaceFile = async (path: string, content: string | Buffer): Promise<void> => {
    const remotePath = toRemotePath(path);
    const result = await runner.run(
      `mkdir -p -- ${shellQuote(dirname(remotePath))} && cat > ${shellQuote(remotePath)}`,
      {
        stdin: content,
      },
    );
    assertOk(result, `Failed to write remote file: ${path}`);
  };
  const mkdir = async (path: string): Promise<void> => {
    const result = await runner.run(`mkdir -p -- ${shellQuote(toRemotePath(path))}`);
    assertOk(result, `Failed to create remote directory: ${path}`);
  };
  const access = async (path: string, mode = "-r"): Promise<void> => {
    const result = await runner.run(`test ${mode} ${shellQuote(toRemotePath(path))}`);
    assertOk(result, `Remote path is not accessible: ${path}`);
  };

  const read: ReadOperations = {
    readFile,
    access: (path) => access(path, "-r"),
  };
  const write: WriteOperations = { writeFile, mkdir };
  const edit: EditOperations = {
    readFile,
    writeFile,
    access: (path) => access(path, "-r -w"),
  };
  const bash: BashOperations = {
    exec: async (command, cwd, { onData, signal }) => {
      const remoteCwd = toRemotePath(cwd);
      const remoteCommand = `cd -- ${shellQuote(remoteCwd)} && ${config.shell} -lc ${shellQuote(command)}`;
      return runner.runStreaming(remoteCommand, { onData, signal });
    },
  };
  const ls: LsOperations = {
    exists: async (path) => {
      const result = await runner.run(`test -e ${shellQuote(toRemotePath(path))}`);
      return result.exitCode === 0;
    },
    stat: async (path) => {
      const result = await runner.run(`test -d ${shellQuote(toRemotePath(path))}`);
      return { isDirectory: () => result.exitCode === 0 };
    },
    readdir: async (path) => {
      const result = await runner.run(
        `find ${shellQuote(toRemotePath(path))} -maxdepth 1 -mindepth 1 -exec basename {} \\; | sort`,
      );
      assertOk(result, `Failed to list remote directory: ${path}`);
      return result.stdout.toString("utf-8").split("\n").filter(Boolean);
    },
  };
  const stat = async (path: string): Promise<FileSystemStat> => {
    const command = [
      `p=${shellQuote(toRemotePath(path))};`,
      `if [ -L "$p" ]; then type=symlink; elif [ -d "$p" ]; then type=directory; elif [ -f "$p" ]; then type=file; else exit 1; fi;`,
      `size=0; if [ -f "$p" ]; then size=$(wc -c < "$p" | tr -d ' '); fi;`,
      `mtime=0; if command -v stat >/dev/null 2>&1; then mtime=$(stat -f %m "$p" 2>/dev/null || stat -c %Y "$p" 2>/dev/null || echo 0); fi;`,
      `printf '%s\\t%s\\t%s000\\n' "$type" "$size" "$mtime"`,
    ].join(" ");
    const result = await runner.run(command);
    assertOk(result, `Failed to stat remote path: ${path}`);
    const [type = "other", sizeText = "0", mtimeText = "0"] = result.stdout
      .toString("utf-8")
      .trim()
      .split("\t");
    const size = Number(sizeText);
    const mtimeMs = Number(mtimeText);
    return statFromType(
      type,
      Number.isFinite(size) ? size : 0,
      Number.isFinite(mtimeMs) ? mtimeMs : 0,
    );
  };
  const readdirWithTypes = async (path: string): Promise<FileSystemDirent[]> => {
    const command =
      `find ${shellQuote(toRemotePath(path))} -maxdepth 1 -mindepth 1 -exec sh -c ` +
      shellQuote(
        `for p do if [ -L "$p" ]; then type=symlink; elif [ -d "$p" ]; then type=directory; elif [ -f "$p" ]; then type=file; else type=other; fi; printf "%s\\t%s\\n" "$type" "$(basename "$p")"; done`,
      ) +
      " sh {} + | sort -k2";
    const result = await runner.run(command);
    assertOk(result, `Failed to list remote directory with types: ${path}`);
    return result.stdout
      .toString("utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [type = "other", name = ""] = line.split("\t");
        return direntFromType(name, type);
      });
  };
  const fs: RemoteFileSystemCapability = {
    readFile,
    async readFileText(path) {
      return (await readFile(path)).toString("utf-8");
    },
    writeFile: writeWorkspaceFile,
    mkdir,
    async delete(path) {
      const result = await runner.run(`rm -rf -- ${shellQuote(toRemotePath(path))}`);
      assertOk(result, `Failed to delete remote path: ${path}`);
    },
    exists: async (path) => Boolean(await ls.exists(path)),
    stat,
    readdir: async (path) => [...(await ls.readdir(path))],
    readdirWithTypes,
    async walk(path, options) {
      options?.signal?.throwIfAborted();
      const remoteRoot = toRemotePath(path);
      const requestedDepth = options?.maxDepth ?? 16;
      const maxDepth = Number.isFinite(requestedDepth) ? Math.max(1, requestedDepth) : 64;
      const script = [
        "root=$1;",
        "emit_path() {",
        "p=$1;",
        'if [ -L "$p" ]; then type=symlink; elif [ -d "$p" ]; then type=directory; elif [ -f "$p" ]; then type=file; else return; fi;',
        'size=0; if [ -f "$p" ]; then size=$(wc -c < "$p" | tr -d \'[:space:]\'); fi;',
        'printf \'%s\\0%s\\0%s\\0\' "$type" "$size" "$p";',
        "};",
        'if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
        'while IFS= read -r -d \'\' rel; do emit_path "$root/$rel"; done < <(git -C "$root" ls-files -co --exclude-standard -z);',
        "else",
        `while IFS= read -r -d '' p; do emit_path "$p"; done < <(find "$root" -mindepth 1 -maxdepth ${maxDepth} \\( -name .git -o -name node_modules -o -name .pi -o -name dist -o -name build \\) -prune -o -print0);`,
        "fi",
      ].join(" ");
      const command = `${shellQuote(config.shell)} -c ${shellQuote(script)} -- ${shellQuote(remoteRoot)}`;
      const result = await runner.run(command, { signal: options?.signal });
      options?.signal?.throwIfAborted();
      assertOk(result, `Failed to walk remote path: ${path}`);
      const ignored = ignore().add(options?.ignore ?? []);
      const maxFiles = options?.maxFiles ?? Infinity;
      const maxSize = options?.maxSize ?? Infinity;
      const entries: FileSystemWalkEntry[] = [];
      let fileCount = 0;
      let totalSize = 0;
      let limitReached = false;
      const fields = result.stdout.toString("utf-8").split("\0");
      for (let index = 0; index + 2 < fields.length; index += 3) {
        options?.signal?.throwIfAborted();
        const type = fields[index];
        const sizeText = fields[index + 1];
        const remotePath = fields[index + 2];
        if (!remotePath) continue;
        const localPath = toLocalPath(remotePath);
        const relPath = relative(resolve(path), resolve(localPath));
        const isDirectory = type === "directory";
        if (
          !relPath ||
          relPath.startsWith("..") ||
          ignored.ignores(isDirectory ? `${relPath}/` : relPath)
        )
          continue;
        const size = Number(sizeText);
        const entryType = type === "directory" || type === "symlink" ? type : "file";
        const entrySize = Number.isFinite(size) ? size : 0;
        if (entryType === "file") {
          if (fileCount >= maxFiles || totalSize + entrySize > maxSize) {
            limitReached = true;
            break;
          }
          fileCount += 1;
          totalSize += entrySize;
        }
        entries.push({ path: localPath, size: entrySize, type: entryType });
      }
      return { entries, limitReached };
    },
    async readBatch(paths, options) {
      if (paths.length === 0) return [];
      options?.signal?.throwIfAborted();
      const remotePaths = paths.map(toRemotePath);
      const stdin = Buffer.from(`${remotePaths.join("\0")}\0`);
      const script = [
        "while IFS= read -r -d '' p; do",
        "LC_ALL=C printf '%016x' \"${#p}\"; printf '%s' \"$p\";",
        'if [ -f "$p" ]; then size=$(wc -c < "$p" | tr -d \'[:space:]\'); LC_ALL=C printf \'%016x\' "$size"; cat -- "$p";',
        "else printf 'ffffffffffffffff'; fi;",
        "done",
      ].join(" ");
      const command = `${shellQuote(config.shell)} -c ${shellQuote(script)}`;
      const result = await runner.run(command, { stdin, signal: options?.signal });
      options?.signal?.throwIfAborted();
      assertOk(result, "Failed to read remote files");
      return parseReadBatchFrames(result.stdout, paths, remotePaths);
    },
  };
  const find: FindOperations = {
    exists: ls.exists,
    glob: async (pattern, cwd, options) => {
      const remoteCwd = toRemotePath(cwd);
      const ignoreArgs = options.ignore
        .flatMap((item) => ["!", "-path", shellQuote(`*/${item}`)])
        .join(" ");
      const limit = Math.max(1, options.limit);
      const command = [
        `cd -- ${shellQuote(remoteCwd)}`,
        "&&",
        "find .",
        "-type f",
        "-name",
        shellQuote(pattern || "*"),
        ignoreArgs,
        "| sed 's#^./##'",
        "| sort",
        `| head -n ${limit}`,
      ]
        .filter(Boolean)
        .join(" ");
      const result = await runner.run(command);
      assertOk(result, `Failed to find remote files in: ${cwd}`);
      return result.stdout.toString("utf-8").split("\n").filter(Boolean);
    },
  };
  const grep: RemoteGrepOperations = {
    isDirectory: async (path) => (await ls.stat(path)).isDirectory(),
    search: async (pattern, searchPath, options) => {
      const flags = "-RInH";
      const literal = options.literal ? "F" : "E";
      const ignoreCase = options.ignoreCase ? "i" : "";
      const command = `grep -${literal}${ignoreCase} ${flags} -- ${shellQuote(pattern)} ${shellQuote(toRemotePath(searchPath))}`;
      const result = await runner.run(command);
      if (result.exitCode === 1) return "";
      assertOk(result, `Failed to grep remote path: ${searchPath}`);
      return result.stdout
        .toString("utf-8")
        .split("\n")
        .map((line) => grepLineToRgJson(line, toLocalPath))
        .filter(Boolean)
        .join("\n");
    },
  };

  return { bash, fs, read, write, edit, ls, find, grep };
}

function direntFromType(name: string, type: string): FileSystemDirent {
  return {
    name,
    isFile: () => type === "file",
    isDirectory: () => type === "directory",
    isSymbolicLink: () => type === "symlink",
  };
}

function statFromType(type: string, size: number, mtimeMs: number): FileSystemStat {
  return {
    size,
    mtimeMs,
    isFile: () => type === "file",
    isDirectory: () => type === "directory",
    isSymbolicLink: () => type === "symlink",
  };
}

function parseReadBatchFrames(
  buffer: Buffer,
  localPaths: readonly string[],
  remotePaths: readonly string[],
): Array<{ path: string; content: Buffer | null; error?: string }> {
  const localByRemote = new Map(remotePaths.map((path, index) => [path, localPaths[index]!]));
  const parsed = new Map<string, { content: Buffer | null; error?: string }>();
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 16 > buffer.length) throw new Error("Invalid remote readBatch path header");
    const pathLength = Number.parseInt(buffer.subarray(offset, offset + 16).toString("ascii"), 16);
    offset += 16;
    if (!Number.isFinite(pathLength) || offset + pathLength + 16 > buffer.length) {
      throw new Error("Invalid remote readBatch path frame");
    }
    const remotePath = buffer.subarray(offset, offset + pathLength).toString("utf-8");
    offset += pathLength;
    const sizeHeader = buffer.subarray(offset, offset + 16).toString("ascii");
    offset += 16;
    if (sizeHeader === "ffffffffffffffff") {
      parsed.set(remotePath, { content: null, error: `Remote file not found: ${remotePath}` });
      continue;
    }
    const contentLength = Number.parseInt(sizeHeader, 16);
    if (!Number.isFinite(contentLength) || offset + contentLength > buffer.length) {
      throw new Error("Invalid remote readBatch content frame");
    }
    parsed.set(remotePath, { content: buffer.subarray(offset, offset + contentLength) });
    offset += contentLength;
  }

  return remotePaths.map((remotePath, index) => ({
    path: localByRemote.get(remotePath) ?? localPaths[index]!,
    ...(parsed.get(remotePath) ?? {
      content: null,
      error: `Remote file missing from batch response: ${remotePath}`,
    }),
  }));
}

function grepLineToRgJson(line: string, toLocalPath: (path: string) => string): string | undefined {
  if (!line.trim()) return undefined;
  const first = line.indexOf(":");
  if (first <= 0) return undefined;
  const second = line.indexOf(":", first + 1);
  if (second <= first) return undefined;
  const path = line.slice(0, first);
  const lineNumber = Number(line.slice(first + 1, second));
  if (!Number.isFinite(lineNumber)) return undefined;
  const text = line.slice(second + 1);
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: toLocalPath(path) },
      line_number: lineNumber,
      lines: { text: `${text}\n` },
    },
  });
}

async function runBufferedSsh(
  config: RemoteSshConfig,
  command: string,
  options?: { stdin?: string | Buffer; signal?: AbortSignal },
): Promise<SshRunResult> {
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  const result = await runSshProcess(config, command, {
    stdin: options?.stdin,
    signal: options?.signal,
    onStdout: (data) => chunks.push(data),
    onStderr: (data) => errChunks.push(data),
  });
  return {
    exitCode: result.exitCode,
    stdout: Buffer.concat(chunks),
    stderr: Buffer.concat(errChunks),
  };
}

async function runStreamingSsh(
  config: RemoteSshConfig,
  command: string,
  options: { onData: (data: Buffer) => void; signal?: AbortSignal },
): Promise<{ exitCode: number | null }> {
  return runSshProcess(config, command, {
    signal: options.signal,
    onStdout: options.onData,
    onStderr: options.onData,
  });
}

function runSshProcess(
  config: RemoteSshConfig,
  command: string,
  options: {
    stdin?: string | Buffer;
    signal?: AbortSignal;
    onStdout: (data: Buffer) => void;
    onStderr: (data: Buffer) => void;
  },
): Promise<{ exitCode: number | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawnSsh(config, command);
    const onAbort = () => {
      child.kill("SIGTERM");
    };
    child.stdout.on("data", options.onStdout);
    child.stderr.on("data", options.onStderr);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode });
    });
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

function spawnSsh(config: RemoteSshConfig, command: string): ChildProcessWithoutNullStreams {
  return spawn("ssh", [...config.sshArgs, config.host, "--", command], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function assertOk(result: SshRunResult, message: string): void {
  if (result.exitCode === 0) return;
  const details = formatRemoteError(result);
  throw new Error([message, details].filter(Boolean).join("\n"));
}

function formatRemoteError(result: SshRunResult): string {
  const stderr = result.stderr.toString("utf-8").trim();
  const stdout = result.stdout.toString("utf-8").trim();
  return stderr || stdout;
}

export async function assertLocalCwdExists(cwd: string): Promise<void> {
  await fsAccess(cwd, constants.F_OK);
}
