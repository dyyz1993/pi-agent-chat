/**
 * remote-ssh 扩展 —— fork extensions/remote-ssh/index.ts 的迁移（上游化）。
 *
 * fork 语义保持：
 *  - channel `remote-ssh`：getStatus / configure / disable / testConnection /
 *    smokeTest（与 app 侧 REMOTE_SSH_METHODS 一致），事件 status；
 *  - session_start 加载项目/环境配置（.pi/remote-ssh.json × PI_REMOTE_SSH_*），
 *    applyConfig 注入/移除工具操作；session_shutdown 清理；
 *  - registerChannel 不可用（非 RPC 模式）时静默降级，扩展仍随 session_start
 *    生效。
 *
 * 上游化差异（工具覆盖，见 tools.ts）：
 *  - enabled：上游内置 read/write/edit/ls/find 的同名覆盖（官方工厂注入 remote
 *    operations）+ 自定义同名 grep + compat 槽 setToolOperationsProvider（bash-ext
 *    按 provider.bash 路由）；
 *  - disabled：同名注册回官方本地定义（行为与内置一致）+ 清 provider 槽。
 *  状态变化才重注册，避免无谓的 refreshTools 抖动。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createCompatApi, type CompatApi } from "../_compat/compat.ts";
import { createTypedChannel } from "../_compat/channel.ts";
import {
  createRemoteSshOperations,
  createSshRunner,
  loadRemoteSshConfig,
  normalizeRemoteSshConfig,
  saveRemoteSshConfig,
  toRemoteSshStatus,
  type RemoteSshConfig,
  type RemoteSshOperations,
} from "./operations.ts";
import {
  createLocalDefaultToolDefinitions,
  createRemoteBackedToolDefinitions,
  type RemoteBackedToolDefinitions,
} from "./tools.ts";
import {
  REMOTE_SSH_CHANNEL_NAME,
  type RemoteSshChannelContract,
  type RemoteSshSmokeResult,
} from "./contract.ts";

export { createRemoteSshOperations, loadRemoteSshConfig };
export type {
  RemoteSshConfig,
  RemoteSshConfigInput,
  SshRunner,
  SshRunResult,
} from "./operations.ts";
export { REMOTE_SSH_CHANNEL_NAME };
export type { RemoteSshChannelContract, RemoteSshTestResult } from "./contract.ts";

export default function remoteSshExtension(pi: ExtensionAPI): void {
  const api: CompatApi = createCompatApi(pi, undefined, "remote-ssh");

  let cwd = "";
  let activeConfig: RemoteSshConfig | undefined;
  let activeProvider: RemoteSshOperations | undefined;
  /** 当前注册态：undefined = 未覆盖（内置工具生效）；false = 本地默认定义；true = 远端定义。 */
  let appliedToolOverride: boolean | undefined;

  const applyConfig = (config: RemoteSshConfig | undefined): void => {
    activeConfig = config;
    if (!config?.enabled) {
      if (appliedToolOverride !== undefined) {
        applyToolOverride(api, cwd, undefined, undefined, false);
        appliedToolOverride = undefined;
      }
      if (activeProvider && api.getToolOperationsProvider() === activeProvider) {
        api.setToolOperationsProvider(undefined);
      }
      activeProvider = undefined;
      return;
    }
    activeProvider = createRemoteSshOperations(config);
    api.setToolOperationsProvider(activeProvider);
    applyToolOverride(api, cwd, activeProvider, activeConfig, true);
    appliedToolOverride = true;
  };

  const getStatus = () => toRemoteSshStatus(activeConfig);
  const emitStatus = () => channel?.emit("status", getStatus());

  let channel:
    | ReturnType<typeof createTypedChannel<RemoteSshChannelContract>>["server"]
    | undefined;
  try {
    const raw = api.registerChannel(REMOTE_SSH_CHANNEL_NAME);
    channel = createTypedChannel<RemoteSshChannelContract>(raw).server;
    channel.handle("getStatus", () => getStatus());
    channel.handle("configure", async (params) => {
      try {
        const config =
          (params.persist ?? true)
            ? await saveRemoteSshConfig(cwd || process.cwd(), {
                ...params,
                enabled: params.enabled ?? true,
              })
            : normalizeRemoteSshConfig(
                { ...params, enabled: params.enabled ?? true },
                cwd || process.cwd(),
              );
        applyConfig(config);
        emitStatus();
        return { ...getStatus(), ok: true };
      } catch (error) {
        return {
          ...getStatus(),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
    channel.handle("disable", async (params) => {
      try {
        if (params.persist ?? true) {
          await saveRemoteSshConfig(cwd || process.cwd(), { enabled: false });
        }
        applyConfig(undefined);
        emitStatus();
        return { ...getStatus(), ok: true };
      } catch (error) {
        return {
          ...getStatus(),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
    channel.handle("testConnection", async (params) => {
      const config = normalizeRemoteSshConfig(
        { ...activeConfig, ...params, enabled: true },
        cwd || process.cwd(),
      );
      if (!config) {
        return {
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          error: "Remote SSH is not configured.",
          status: getStatus(),
        };
      }
      const command =
        params.command ??
        `printf 'host=%s\\nuser=%s\\npwd=%s\\n' "$(hostname)" "$(whoami)" "$(pwd)"; cd ${JSON.stringify(config.remoteCwd)} && pwd`;
      try {
        const result = await createSshRunner(config).run(command);
        return {
          ok: result.exitCode === 0,
          exitCode: result.exitCode,
          stdout: result.stdout.toString("utf-8"),
          stderr: result.stderr.toString("utf-8"),
          status: toRemoteSshStatus(config),
        };
      } catch (error) {
        return {
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          error: error instanceof Error ? error.message : String(error),
          status: toRemoteSshStatus(config),
        };
      }
    });
    channel.handle("smokeTest", async (params) =>
      runSmokeTest(cwd || process.cwd(), activeConfig, params),
    );
  } catch {
    // registerChannel is only available in RPC mode. The extension still works in
    // interactive mode by loading project/env config on session_start.
  }

  api.on("session_start", (_event, ctx) => {
    cwd = ctx.cwd;
    applyConfig(loadRemoteSshConfig(ctx.cwd));
    emitStatus();
  });

  api.on("session_shutdown", () => {
    if (appliedToolOverride !== undefined) {
      applyToolOverride(api, cwd, undefined, undefined, false);
      appliedToolOverride = undefined;
    }
    if (activeProvider && api.getToolOperationsProvider() === activeProvider) {
      api.setToolOperationsProvider(undefined);
    }
    activeProvider = undefined;
    activeConfig = undefined;
  });
}

/**
 * 工具覆盖的应用点：enabled → 远端 operations 定义；disabled → 官方本地定义。
 * disable 后仍注册本地定义（而非不注册）是因为上游 registerTool 无注销——同名
 * 替换是唯一的回退路径。
 */
function applyToolOverride(
  api: CompatApi,
  cwd: string,
  provider: RemoteSshOperations | undefined,
  config: RemoteSshConfig | undefined,
  enabled: boolean,
): void {
  const definitions: RemoteBackedToolDefinitions = enabled
    ? createRemoteBackedToolDefinitions(
        cwd || process.cwd(),
        () => (provider?.read ? provider : undefined),
        () => config,
      )
    : createLocalDefaultToolDefinitions(cwd || process.cwd());
  api.registerTool(definitions.read);
  api.registerTool(definitions.write);
  api.registerTool(definitions.edit);
  api.registerTool(definitions.ls);
  api.registerTool(definitions.find);
  api.registerTool(definitions.grep);
}

async function runSmokeTest(
  cwd: string,
  config: RemoteSshConfig | undefined,
  params: { subdir?: string; text?: string },
): Promise<RemoteSshSmokeResult> {
  const steps: RemoteSshSmokeResult["steps"] = [];
  const record = (name: string, ok: boolean, detail?: string) => {
    steps.push({ name, ok, detail });
  };
  if (!config?.enabled) {
    return {
      ok: false,
      steps,
      error: "Remote SSH is not configured.",
      status: toRemoteSshStatus(config),
    };
  }
  try {
    const ops = createRemoteSshOperations(config);
    const subdir = params.subdir ?? ".pi-remote-ssh-smoke";
    const text = params.text ?? `remote-ssh-smoke ${Date.now()}`;
    const localDir = `${cwd.replace(/\/+$/, "")}/${subdir}`;
    const localFile = `${localDir}/marker.txt`;

    await ops.write?.mkdir(localDir);
    record("write.mkdir", true, localDir);
    await ops.write?.writeFile(localFile, `${text}\n`);
    record("write.writeFile", true, localFile);

    const readBuffer = await ops.read?.readFile(localFile);
    const readText = readBuffer?.toString("utf-8") ?? "";
    record("read.readFile", readText === `${text}\n`, readText.trim());

    const entries = await ops.ls?.readdir(localDir);
    record("ls.readdir", Boolean(entries?.includes("marker.txt")), entries?.join(", "));

    const found = await ops.find?.glob("marker.txt", cwd, { ignore: [], limit: 20 });
    record(
      "find.glob",
      Boolean(found?.some((item) => item.endsWith("marker.txt"))),
      found?.join(", "),
    );

    const grepNeedle = text.split(/\r?\n/)[0] || "remote-ssh-smoke";
    const grepOutput = await ops.grep?.search?.(grepNeedle, localDir, { literal: true });
    record("grep.search", Boolean(grepOutput?.includes(grepNeedle)), grepOutput?.split("\n")[0]);

    const bashChunks: string[] = [];
    const bashResult = await ops.bash?.exec(`pwd && cat ${subdir}/marker.txt`, cwd, {
      onData: (data) => bashChunks.push(data.toString("utf-8")),
    });
    record(
      "bash.exec",
      bashResult?.exitCode === 0 && bashChunks.join("").includes(text),
      bashChunks.join("").trim(),
    );

    return { ok: steps.every((step) => step.ok), steps, status: toRemoteSshStatus(config) };
  } catch (error) {
    return {
      ok: false,
      steps,
      error: error instanceof Error ? error.message : String(error),
      status: toRemoteSshStatus(config),
    };
  }
}
