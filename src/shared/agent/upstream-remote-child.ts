/**
 * remote-agent-child（上游后端）：远端常驻 agent 运行时的客户端装配。
 *
 * fork 时代这段逻辑在 agent-runtime-client.createRpcClient 里经 fork RpcClient 的
 * remoteSsh 传输承载；上游后端由这里集中：远端 bootstrap（上游包 + 扩展目录，
 * 见 src/sandbox/upstream-remote-bootstrap.ts）→ Remote Resource Sync（skills/
 * agents/rules 低风险资源照旧生效）→ UpstreamRpcClient 的 remoteSsh 启动（ssh
 * 启动命令模板 + -R 桥转发）→ 远端会话镜像到本地（remote-session-mirror）。
 *
 * 与 fork 时代的差异（如实降级，不静默伪造）：
 *  - model-proxy 不再启动：PI_MODEL_PROXY_* 是 fork 核心私有协议，上游 CLI 不认。
 *    远端 runtime 的模型认证归远端 <PI_AGENT_DIR>/auth.json（用户验收步骤）。
 *  - 远端只加载 app 自带扩展目录（fork 语义保持）；bootstrap 未发生且未显式
 *    配置远端扩展目录时以 `-ne` 启动（无扩展 → 无 channel，缺口可见 + warn）。
 *
 * 上传/同步属写远端操作，只在 remote-agent-child 会话启动时发生；SSH target 来自
 * 显式配置（REMOTE_SSH_TARGET 或 remote project 记录），绝不在测试中触达真实主机。
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";

import { config } from "../../server-config";
import { createLogger } from "../lib/logger";
import {
  applyExecutionSandboxEnv,
  readProjectExecutionSandbox,
} from "../lib/execution-sandbox-config";
import {
  BUILTIN_INTERNAL_EXTENSION_NAMES,
  getAppExtensionsDir,
  scanExtensionDir,
} from "./agent-runtime-config";
import { attachRemoteSessionMirror, getRemoteChildSessionDir } from "./remote-session-mirror";
import {
  getRemoteProjectTrustArgs,
  resolveRemoteResourceSyncPlan,
  toRemoteResourceSyncOptions,
} from "./remote-resource-sync-policy";
import type { ActiveRuntimeSelection } from "./remote-runtime-selection";
import type { RuntimeClientAPI } from "./runtime-client-api";
import { syncRemoteAgentResources } from "../../sandbox/remote-resource-sync";
import {
  bootstrapUpstreamRemoteChild,
  type UpstreamRemoteBootstrapResult,
} from "../../sandbox/upstream-remote-bootstrap";
import { asRpcClientAPI, UpstreamRpcClient } from "./upstream-backend";
import { buildRemoteAgentChildRuntimeEnv } from "./runtime-resource-env";

const log = createLogger("agent");
const perfLog = createLogger("session-perf");

type RemoteChildRuntime = Extract<ActiveRuntimeSelection, { kind: "remote-agent-child" }>;

export interface UpstreamRemoteChildOptions {
  /** 本地项目路径（app 侧索引/镜像归属；远端 cwd 由 runtime.remoteCwd 给出）。 */
  cwd: string;
  /** 本地会话文件路径（镜像目标；远端会话 id 取它的 basename）。 */
  sessionPath: string | undefined;
  /** 子代理进程跳过 lsp 扩展与 MCP 连接（fork 语义保持）。 */
  excludeLsp: boolean;
  runtime: RemoteChildRuntime;
}

export interface CreatedUpstreamRemoteChildClient {
  client: RuntimeClientAPI;
  pid?: number;
  bootstrap?: UpstreamRemoteBootstrapResult;
}

export function getSessionIdFromSessionPath(sessionPath: string | undefined): string | undefined {
  if (!sessionPath) return undefined;
  const fileName = basename(sessionPath);
  return fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : undefined;
}

/**
 * 远端 -e 参数：扫描本地扩展目录，把每个入口映射到远端布局的相对路径。
 * 与本地 spawn 一致：不传 `-ne`（远端 runtime 自己发现它的用户扩展 / 包 / 项目级扩展），
 * 子代理带 `--no-mcp`。本地目录不存在时只有子代理 flag（可见降级）。
 */
export function buildRemoteExtensionArgs(
  localExtensionsDir: string,
  remoteExtensionsDir: string | undefined,
  options: { skipMcp?: boolean } = {},
): string[] {
  const head = options.skipMcp ? ["--no-mcp"] : [];
  if (!remoteExtensionsDir || !existsSync(localExtensionsDir)) {
    return head;
  }
  const localPaths: string[] = [];
  // 与本地发现同一份放行名单：`_host`（fork-only RPC 的 __host 通道）和 `_multi-compaction`
  // 是内置扩展，必须跟着上传——漏了 `_host`，远端会话的 getExtensions / getTools / getSkills
  // 等全部报"_host extension is not loaded"（2026-11-29 真实主机实测）。
  scanExtensionDir(localExtensionsDir, localPaths, {
    allowPrivateEntries: BUILTIN_INTERNAL_EXTENSION_NAMES,
  });
  return [
    ...head,
    ...localPaths.flatMap((localPath) => {
      const relativePath = relative(localExtensionsDir, localPath);
      return ["-e", `${remoteExtensionsDir}/${relativePath.split(sep).join("/")}`];
    }),
  ];
}

export async function createUpstreamRemoteChildClient(
  options: UpstreamRemoteChildOptions,
): Promise<CreatedUpstreamRemoteChildClient> {
  const { runtime, cwd, sessionPath, excludeLsp } = options;
  const startedAt = performance.now();

  // 1) Remote Resource Sync（skills/agents/rules → 远端 managed agent root）。
  //    可选步骤：失败只降级（远端资源缺失），不阻塞会话启动。
  const syncPlan = resolveRemoteResourceSyncPlan({ runtime, cwd });
  const remoteResourceSync = syncPlan
    ? await syncRemoteAgentResources(toRemoteResourceSyncOptions(syncPlan, runtime)).catch(
        (err: unknown) => {
          log.warn("[remote-child] optional remote resource sync failed; continuing", {
            cwd,
            err: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        },
      )
    : undefined;
  const remotePiAgentDir = remoteResourceSync?.remoteAgentDir ?? runtime.remotePiAgentDir;

  // 2) 远端 bootstrap：上游包 + 扩展目录（auto-upload 关闭时用预配置的远端路径）。
  const localExtensionsDir = config.remoteChildLocalExtensionsDir || getAppExtensionsDir();
  let bootstrap: UpstreamRemoteBootstrapResult | undefined;
  if (config.remoteChildAutoUpload) {
    bootstrap = await bootstrapUpstreamRemoteChild({
      target: runtime.target,
      port: runtime.port,
      keyPath: runtime.keyPath,
      remoteShell: runtime.shell,
      remoteRuntimeDir: config.remoteChildRemoteRuntimeDir,
      localUpstreamPackageDir: resolveUpstreamPackageDir(config.piCliPath),
      localExtensionsDir,
      remoteNodePath: config.remoteChildNodePath,
    });
  } else if (!config.remoteChildRemoteExtensionsDir) {
    throw new Error(
      "remote-agent-child without auto upload requires REMOTE_CHILD_REMOTE_EXTENSIONS_DIR " +
        "(remote path of the app extensions dir); refusing to start a bare CLI with no extensions",
    );
  }
  const remoteCliPath = bootstrap?.remoteCliPath ?? config.remoteChildPiCliPath;
  const remoteExtensionsDir = bootstrap?.remoteExtensionsDir ?? config.remoteChildRemoteExtensionsDir;

  // 3) 会话归属：远端 sessionDir + 会话 id（取自本地 session 文件名）。
  const remoteSessionId = getSessionIdFromSessionPath(sessionPath);
  // 上游 --session-dir 契约：扁平会话目录（见 remote-session-mirror.getRemoteChildSessionDir）
  const remoteSessionDir = remotePiAgentDir
    ? getRemoteChildSessionDir({ remotePiAgentDir })
    : undefined;

  // 4) 启动（UpstreamRpcClient 的 remoteSsh 模式：ssh 启动命令 + -R 桥转发）。
  // ssh 进程本身跑在本机：继承当前 env（远端 env 由 remoteSsh.env 经 launch
  // 脚本注入，二者不混）。
  const sshEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    applyExecutionSandboxEnv(process.env, readProjectExecutionSandbox(cwd).mode),
  )) {
    if (typeof value === "string") sshEnv[key] = value;
  }
  const client = new UpstreamRpcClient({
    cliPath: config.piCliPath,
    cwd,
    sessionId: remoteSessionId,
    sessionDir: remoteSessionDir,
    extraArgs: [
      ...buildRemoteExtensionArgs(localExtensionsDir, remoteExtensionsDir, {
        skipMcp: excludeLsp,
      }),
      ...getRemoteProjectTrustArgs({ runtime, cwd }),
    ],
    env: sshEnv,
    remoteSsh: {
      target: runtime.target,
      port: runtime.port,
      keyPath: runtime.keyPath,
      sshArgs: runtime.sshArgs,
      remoteShell: runtime.shell,
      remoteNodePath: bootstrap ? "node" : config.remoteChildNodePath,
      remoteCliPath,
      remoteCwd: runtime.remoteCwd,
      env: buildRemoteAgentChildRuntimeEnv({
        remotePiAgentDir,
        nodeOptions: config.remoteChildNodeOptions,
      }),
    },
  });
  try {
    await client.start();
  } catch (startErr: unknown) {
    perfLog.error("[remote-child] client.start failed", {
      cwd,
      target: runtime.target,
      remoteCwd: runtime.remoteCwd,
      err: startErr instanceof Error ? startErr.message : String(startErr),
      elapsedMs: Math.round(performance.now() - startedAt),
    });
    await client.stop().catch(() => {});
    throw startErr;
  }

  // 5) 远端会话镜像到本地 session 文件（app 侧索引/JSONL fallback 读镜像）。
  attachRemoteSessionMirror({
    client,
    runtime,
    sessionId: remoteSessionId,
    localProjectPath: cwd,
    localSessionPath: sessionPath,
  });

  perfLog.info("[remote-child] started", {
    cwd,
    target: runtime.target,
    remoteCwd: runtime.remoteCwd,
    remoteCliPath,
    uploaded: bootstrap?.uploaded ?? false,
    elapsedMs: Math.round(performance.now() - startedAt),
    pid: client.getProcessSnapshot().pid,
  });
  return { client: asRpcClientAPI(client), pid: client.getProcessSnapshot().pid, bootstrap };
}

/** 由本地 CLI 路径（…/node_modules/@earendil-works/pi-coding-agent/dist/cli.js）解析包目录。 */
export function resolveUpstreamPackageDir(cliPath: string): string {
  // PI_CLI_PATH 可以是 node_modules/.bin/pi 这类符号链接（集成测试的隔离 server 缺省就是它）：
  // 先解析真实路径再找包目录，找不到文件（或不是链接）就照旧按路径字符串找
  let normalized = resolve(cliPath);
  try {
    normalized = realpathSync(normalized);
  } catch {
    /* keep the unresolved path */
  }
  const marker = `${sep}node_modules${sep}@earendil-works${sep}pi-coding-agent`;
  const index = normalized.indexOf(marker);
  if (index === -1) {
    throw new Error(
      `Cannot locate the upstream package dir from PI_CLI_PATH "${cliPath}" ` +
        `(expected .../node_modules/@earendil-works/pi-coding-agent/...)`,
    );
  }
  return normalized.slice(0, index + marker.length);
}
