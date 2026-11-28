import { resolve } from "path";
import { performance } from "perf_hooks";

import type { RuntimeClientAPI } from "./runtime-client-api";

import { SandboxManager } from "../../sandbox/sandbox-manager";
import { SandboxBoxProvider } from "../../sandbox/providers/sandbox-box";
import { RemoteSshProvider } from "../../sandbox/providers/ssh";
import { SandboxRpcClient } from "../../sandbox/sandbox-rpc-client";
import type { ISandboxProvider } from "../../sandbox/types";
import { config } from "../../server-config";
import { createLogger } from "../lib/logger";
import { discoverUpstreamExtensionArgs } from "./agent-runtime-config";

const log = createLogger("agent");
const perfLog = createLogger("session-perf");

/**
 * 扩展参数 lazy 化：discoverUpstreamExtensionArgs() 会扫文件系统，不能在模块
 * 加载时执行（历史上顶层 const 曾让 8 个测试套件在 import 阶段就崩）。
 */
let _extensionArgs: string[] | undefined;
let _builtinExtensionArgs: string[] | undefined;

function getExtensionArgs(includeUser: boolean): string[] {
  if (includeUser) {
    _extensionArgs ??= discoverUpstreamExtensionArgs({ includeUser: true });
    return _extensionArgs;
  }
  _builtinExtensionArgs ??= discoverUpstreamExtensionArgs({ includeUser: false });
  return _builtinExtensionArgs;
}

type RpcClientInstance = RuntimeClientAPI;



let globalSandboxManager: SandboxManager | null = null;

export function buildRpcClientArgs(options: {
  extensionArgs: string[];
  sessionId?: string;
  sessionDir?: string;
  sessionPath: string | undefined;
  sessionExists: boolean;
}): string[] {
  const args = [...options.extensionArgs];
  if (options.sessionDir) {
    args.push("--session-dir", options.sessionDir);
  }
  if (options.sessionId) {
    args.push("--session-id", options.sessionId);
    return args;
  }
  if (options.sessionPath && options.sessionExists) {
    args.push("--session", options.sessionPath);
  }
  return args;
}

export function getSessionIdFromSessionPath(sessionPath: string | undefined): string | undefined {
  if (!sessionPath) return undefined;
  const fileName = sessionPath.split(/[\\/]/).pop();
  if (!fileName) return undefined;
  return fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : fileName;
}

export function initSandboxManager(projectsRoot: string): SandboxManager {
  let provider: ISandboxProvider;
  const providerType = config.sandboxProvider ?? "local";

  if (providerType === "sandbox-box") {
    provider = new SandboxBoxProvider({
      sshHost: config.sandboxBoxSshHost ?? "192.168.0.29",
      sshPort: config.sandboxBoxSshPort ?? 2201,
      sshUser: config.sandboxBoxSshUser ?? "root",
      sshKeyPath: config.sandboxBoxSshKey ?? "~/.ssh/id_rsa",
      sandboxPort: 3200,
      bridgePort: 3101,
      baseLocalPort: config.sandboxBasePort,
      piCliPath: config.piCliPath,
      projectSourcePath: projectsRoot,
      modelsJsonPath: config.sandboxBoxModelsJson,
      settingsJsonPath: config.sandboxBoxSettingsJson,
      extensionsPath: config.sandboxBoxExtensionsPath,
    });
  } else if (providerType === "ssh") {
    provider = new RemoteSshProvider({
      target: config.remoteSshTarget,
      port: config.remoteSshPort,
      keyPath: config.remoteSshKey || undefined,
      localBasePort: config.remoteLocalBasePort,
      remoteBridgePort: config.remoteBridgePort,
      remoteProjectPath: config.remoteProjectPath,
      remoteAgentDir: config.remoteAgentDir,
      remotePiCliPath: config.remotePiCliPath,
      remoteNodePath: config.remoteNodePath,
      remoteShell: config.remoteShell,
      remotePiAgentDir: config.remotePiAgentDir || undefined,
      childNodeOptions: config.remoteChildNodeOptions,
      bootstrapPiPackage: config.remoteBootstrapPiPackage,
      localPiPackagePath: resolve(config.remoteLocalPiPackagePath),
      localWorkspacePackagesPath: config.remoteLocalPiWorkspacePackagesPath
        ? resolve(config.remoteLocalPiWorkspacePackagesPath)
        : undefined,
    });
  } else {
    throw new Error(
      `Unknown sandbox provider: ${providerType}. Supported providers: "sandbox-box", "ssh".`,
    );
  }

  globalSandboxManager = new SandboxManager(provider, {
    idleTimeoutMs: (config.sandboxIdleTimeout ?? 1800) * 1000,
    gcIntervalMs: 60_000,
    providerConfig: {
      idleTimeout: `${config.sandboxIdleTimeout ?? 1800}s`,
      enableInternet: true,
    },
  });

  if (providerType === "sandbox-box" && provider instanceof SandboxBoxProvider) {
    provider.cleanupStaleSandboxes([]).catch((err: unknown) => {
      log.warn("startup sandbox cleanup failed (non-fatal)", { error: String(err) });
    });
  }

  return globalSandboxManager;
}

export function getSandboxEndpoint(userId: string): string | null {
  if (!globalSandboxManager) return null;
  return globalSandboxManager.getEndpoint(userId) ?? null;
}

export function getSandboxManager(): SandboxManager | null {
  return globalSandboxManager;
}

export async function createRpcClient(
  cliPath: string,
  cwd: string,
  sessionPath: string | undefined,
  userId?: string,
): Promise<{ client: RpcClientInstance; timings: { dynamicImport: number; construct: number } }> {
  const t0 = performance.now();

  // 沙箱模式：SandboxRpcClient 转发到沙箱容器（语义不变）。
  if (config.sandboxEnabled && globalSandboxManager && userId) {
    const sandbox = await globalSandboxManager.getOrCreate(userId);
    const client = new SandboxRpcClient(sandbox.endpoint) as unknown as RpcClientInstance;
    const t1 = performance.now();
    const timings = { dynamicImport: Math.round(t1 - t0), construct: 0 };
    perfLog.info("[createRpcClient] sandbox mode", { userId, endpoint: sandbox.endpoint });
    return { client, timings };
  }

  // fork spawn 分支已删除；本地 runtime 走上游原装 pi（UpstreamRpcClient）。
  // 本函数当前没有生产调用方（仅其纯函数辅助被测试使用），保持最小 upstream 实现。
  const upstreamModule = await import("./upstream-backend");
  const upstreamClient = new upstreamModule.UpstreamRpcClient({
    cliPath,
    cwd,
    sessionPath,
    extraArgs: getExtensionArgs(true),
  });
  const t1 = performance.now();
  perfLog.info("[createRpcClient] upstream start", {
    sessionId: sessionPath?.split("/").pop(),
    cwd,
  });
  try {
    await upstreamClient.start();
  } catch (startErr) {
    const startMs = Math.round(performance.now() - t1);
    perfLog.error("[createRpcClient] upstream client.start() FAILED", {
      startMs,
      err: startErr instanceof Error ? startErr.message.split("\n")[0] : String(startErr),
    });
    throw startErr;
  }
  const t2 = performance.now();

  const timings = {
    dynamicImport: Math.round(t1 - t0),
    construct: Math.round(t2 - t1),
    start: Math.round(t2 - t1),
  };
  perfLog.info("[createRpcClient] done", timings);

  return {
    client: upstreamModule.asRpcClientAPI(upstreamClient) as unknown as RpcClientInstance,
    timings,
  };
}
