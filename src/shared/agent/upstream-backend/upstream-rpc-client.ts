/**
 * UpstreamRpcClient —— RuntimeClientAPI 接缝后面的上游原装 pi 后端
 * （@earendil-works/pi-coding-agent，零产品插件）。与 ion-backend 同构：
 * app 侧只做传输适配 + 声明式映射 + 能力开关，不做业务 shim。
 *
 * 传输（上游 docs/rpc.md，1.6.1 实测）：
 *  - spawn `node <cli> --mode rpc [-e <extension.ts>]... [--session <path>|--no-session]`；
 *  - 严格按 `\n` 切帧（上游明确要求：readline 会按 U+2028/U+2029 误切）；
 *  - 响应按请求 id 关联；上游没有 fork 的 `ready` 事件，start 用 get_state
 *    做就绪探测；
 *  - 事件帧没有 {type:"event"} 包装，type 就是事件名，经 event-map 归一化。
 *
 * fd3 桥（fork channel 兼容）：
 *  - spawn 多开第 4 根 stdio 管道（子进程侧 fd 3，双工）；扩展侧由
 *    extensions/_compat/bridge.ts 对接（协议见 extensions/_compat/README.md）；
 *  - `child.stdio[3]` 存在才启用桥；没有第 4 根管道时 channel 维持"不可用"桩；
 *  - 扩展经 hello 帧通告已注册 channel；`channel(name)` 的 call/invoke 以
 *    `channel <name> not available` 拒绝未注册的 channel；
 *  - 保留 channel：`__ui`（fork UI 机制）与 `__app`（权限扩展的 fork-only
 *    控制 RPC：get/set_permission_mode），都不进能力表；
 *  - CLI 退出时桥 close：拒绝所有 pending、清空 push 处理器与注册集合。
 *
 * 未实现的方法统一抛 `upstream backend: <method> not implemented`
 * （fork-only 命令：tier/树导航/快照 diff/extension 面板等，
 * 缺口显式暴露，不静默返回假数据）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type {
  AppAgentEvent,
  Channel,
  CompactionResult,
  ExtensionUIRequestEvent,
  ImageContent,
  ModelInfo,
  RpcSessionState,
  SessionStats,
  ThinkingLevel,
} from "../protocol";
import type {
  ResourceFile,
  RpcResponse,
  RuntimeClientAPI,
  SystemEventType,
  RpcExtension,
} from "../runtime-client-api";
import { createLogger } from "../../lib/logger";
import { RESUME_CHANNEL_NAME, RESUME_METHODS } from "../../constants/channel-methods";
import {
  defaultTreeDependencies,
  descendantsOf,
  mergeRecorded,
  reapRecorded,
  shouldReapCliSession,
} from "./cli-session";
import { HOST_BOOTSTRAP_COMMAND, HOST_CONTROL_CHANNEL, PI_AGENT_CHAT_EXTENSIONS_DIR_ENV } from "./bridge-channels";
import { getAppExtensionsDir } from "../agent-runtime-config";
import {
  flattenUpstreamTree,
  mapAroundFromEntries,
  mapFullMessagesFromEntries,
  mapMessagesFromGetMessages,
  mapNavPageFromEntries,
  mapUpstreamContextUsage,
  mapUpstreamLastAssistantText,
  mapUpstreamModels,
  mapUpstreamSetModel,
  mapUpstreamState,
} from "./upstream-commands";
import { createUpstreamEventMapper, type UpstreamEventMapper } from "./upstream-event-map";
import { UpstreamBridge, type BridgeTransport } from "./upstream-bridge";
import { startTcpBridgeListener, type TcpBridgeListener } from "./upstream-bridge-listener";
import {
  buildBridgeEndpointEnv,
  buildRemoteSshCommandArgs,
  type UpstreamRemoteSshOptions,
} from "./upstream-remote-launch";
import { upstreamBridgeCapabilities, upstreamCapabilities } from "./upstream-capability";
import { APP_CONTROL_CHANNEL, UI_BRIDGE_CHANNEL, UpstreamUIChannel } from "./upstream-ui";
import type { UpstreamEvent, UpstreamFrame, UpstreamTreeResult } from "./upstream-types";
import { isResponseFrame } from "./upstream-types";

const log = createLogger("upstream-client");

// CLI 就绪（get_state 应答）的等待上限。冷启动要把全部扩展的 TS 经 jiti 编译并跑一遍
// 工厂：本机负载低时 1–5 s、负载约 150 时 9 s；而开发机同时是 CI 机，实测负载更高时
// 第一个扩展注册就花了 53 s，60 s 会把一次 merely 慢的启动误判成失败（预热池的
// prefork 同样受影响）。只在"真的起不来"时多等一分钟，正常路径不增加任何延迟。
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 本地 CLI 子进程里 `_compat` 所在的目录（app 自带扩展目录）。用户自己的扩展不在仓库里，
 * 没有别的办法 import 到 `_compat`——用这个环境变量指路：
 *   `await import(path.join(process.env.PI_AGENT_CHAT_EXTENSIONS_DIR!, "_compat", "index.ts"))`
 * 目录不存在（桌面包没带扩展）就不设，用户扩展按"没有面板能力"降级。
 */
function localCompatEnv(): Record<string, string> {
  const dir = getAppExtensionsDir();
  if (!existsSync(dir)) return {};
  return { [PI_AGENT_CHAT_EXTENSIONS_DIR_ENV]: dir };
}

/**
 * 接缝上有、但包入口没有单独导出的返回类型，直接从 RuntimeClientAPI 上取，
 * 这样适配器的返回值和 fork 客户端保持同型，漏字段编译期就会报。
 */
type ResultOf<K extends keyof RuntimeClientAPI> = RuntimeClientAPI[K] extends (
  ...args: never[]
) => infer R
  ? R
  : never;
type BashResult = Awaited<ResultOf<"bash">>;
type ModelCycleResult = Awaited<ResultOf<"cycleModel">>;
type FullMessagesResult = Awaited<ResultOf<"getFullMessages">>;
type AgentMessages = Awaited<ResultOf<"getMessages">>;
type SlashCommands = Awaited<ResultOf<"getCommands">>;
type RawCommand = Parameters<RuntimeClientAPI["rawSend"]>[0];
type QueueState = Awaited<ResultOf<"getQueue">>;
type RollbackPreview = Awaited<ResultOf<"previewRollback">>;
type ModifiedFiles = Awaited<ResultOf<"getModifiedFiles">>;
type FileDiff = Awaited<ResultOf<"getFileDiff">>;
type BatchDiffs = Awaited<ResultOf<"getBatchDiffs">>;
type FileHistory = Awaited<ResultOf<"getFileHistory">>;
type SettingsResult = Awaited<ResultOf<"getSettings">>;
type SystemPromptResult = Awaited<ResultOf<"getSystemPrompt">>;
type ModifiedFilesOptions = Parameters<RuntimeClientAPI["getModifiedFiles"]>[0];
type SettingsPatch = Parameters<RuntimeClientAPI["setSettings"]>[0];
type SettingsScope = Parameters<RuntimeClientAPI["getSettings"]>[0];
type NavigateOptions = Parameters<RuntimeClientAPI["navigateTree"]>[1];

export interface UpstreamRpcClientOptions {
  /** 上游 CLI 入口（dist/cli.js），由 server-config.resolvePiCliPath 解析 */
  cliPath: string;
  cwd: string;
  /** node 可执行文件；缺省 PATH 上的 node（与 fork 的 RpcClient 一致） */
  nodePath?: string;
  /** app 会话文件；存在则 --session 挂载，缺省/不存在则 --no-session */
  sessionPath?: string;
  /**
   * remote-agent-child：远端会话目录 + 会话 id（--session-dir/--session-id）。
   * 设置后优先于 sessionPath（远端会话文件的路径由远端 runtime 决定）。
   */
  sessionDir?: string;
  sessionId?: string;
  /** 附加 CLI 参数（如 -e <extension.ts>，供后续扩展包用） */
  extraArgs?: string[];
  /** 叠加在 process.env 上的子进程环境（PI_CODING_AGENT_DIR 等由调用方透传） */
  env?: Record<string, string>;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * remote-agent-child：CLI 不在本机，经 `ssh <target> <remoteShell> -c <launch>`
   * 在远端启动（参数拼装见 upstream-remote-launch.ts）。设置后 cliPath/cwd/nodePath
   * 的本地检查被跳过（remoteCliPath/remoteCwd 由本选项给出），桥改走本机 TCP 监听
   * + `ssh -R` 反向转发（见 upstream-bridge-listener.ts）。
   */
  remoteSsh?: UpstreamRemoteSshOptions & {
    /**
     * -R 反向转发端口（远端侧监听 + PI_AGENT_CHAT_BRIDGE 用同一端口号）；缺省
     * 与本机桥监听端口一致。指定 bridgeLocalPort 时两者可以不同。
     */
    bridgePort?: number;
    /**
     * 本机桥监听端口；缺省随机。测试模拟 `ssh -R`（fake ssh 在同一台机上绑定
     * 转发端口再回连本机监听）或防火墙受限环境用。
     */
    bridgeLocalPort?: number;
  };
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function notImplemented(method: string): never {
  throw new Error(`upstream backend: ${method} not implemented`);
}

/** `__host` 通道 reply 的形状（extensions/_host/index.ts 的 onReceive 出站）。 */
interface HostReply {
  ok?: unknown;
  data?: unknown;
  error?: unknown;
  ctxMissing?: unknown;
}

/** 逐字段转换 batch diff 结果（BatchDiffResult 是无索引签名的接口，不放大断言）。 */
function toFileDiffRecord(value: unknown): FileDiff | null {
  if (value === null || value === undefined || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return {
    path: String(record.path ?? ""),
    oldContent: typeof record.oldContent === "string" ? record.oldContent : null,
    newContent: typeof record.newContent === "string" ? record.newContent : null,
    unifiedDiff: String(record.unifiedDiff ?? ""),
  };
}

function toBatchDiffs(value: unknown): BatchDiffs {
  const record =
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const filesRaw = Array.isArray(record.files) ? record.files : [];
  const files = filesRaw.map((file) => {
    const fileRecord =
      file !== null && typeof file === "object" ? (file as Record<string, unknown>) : {};
    const status = fileRecord.status;
    const normalizedStatus: BatchDiffs["files"][number]["status"] =
      status === "added" || status === "deleted" ? status : "modified";
    return {
      path: String(fileRecord.path ?? ""),
      status: normalizedStatus,
      diff: toFileDiffRecord(fileRecord.diff),
    };
  });
  const summaryRecord =
    record.summary !== null && typeof record.summary === "object"
      ? (record.summary as Record<string, unknown>)
      : {};
  const numberOr = (value: unknown): number => (typeof value === "number" ? value : 0);
  return {
    files,
    summary: {
      totalFiles: numberOr(summaryRecord.totalFiles),
      added: numberOr(summaryRecord.added),
      modified: numberOr(summaryRecord.modified),
      deleted: numberOr(summaryRecord.deleted),
    },
  };
}

/** 日志用：argv 预览（截断，避免失控日志）。 */
function argsLogPreview(argv: string[]): string {
  return argv.join(" ").slice(0, 600);
}

function steerPayload(
  messageOrOptions: string | { text?: string; images?: ImageContent[] },
  images?: ImageContent[],
): { message: string; images?: ImageContent[] } {
  // fork 的 steer({text, promote, immediate}) 中 promote/immediate 是 fork
  // 队列操作语义，上游只有 message/images（上游文档 steer）。
  if (typeof messageOrOptions === "string") {
    return images?.length ? { message: messageOrOptions, images } : { message: messageOrOptions };
  }
  const text = messageOrOptions.text ?? "";
  return messageOrOptions.images?.length
    ? { message: text, images: messageOrOptions.images }
    : { message: text };
}

export class UpstreamRpcClient implements RuntimeClientAPI {
  private child: ChildProcess | null = null;
  private pending = new Map<string, PendingRequest>();
  private eventListeners = new Set<(event: AppAgentEvent) => void>();
  private mapper: UpstreamEventMapper | null = null;
  private bridge: UpstreamBridge | null = null;
  /** remote-agent-child 的本机桥监听（TCP + ssh -R）；本地 runtime 恒 null。 */
  private bridgeListener: TcpBridgeListener | null = null;
  /**
   * extension UI 子协议 glue（stdout 原生帧 + 桥 `__ui` 保留 channel，见
   * upstream-ui.ts）。构造时用闭包接线，child/bridge 在 start 后才有值。
   */
  private readonly uiChannel: UpstreamUIChannel;
  private buffer = "";
  private stdoutTail = "";
  private stderrTail = "";
  private nonJsonTail: string[] = [];
  private seq = 0;
  private exited = false;
  private exitCode: number | null = null;
  private signalCode: NodeJS.Signals | null = null;
  private started = false;
  private readonly options: Required<
    Pick<UpstreamRpcClientOptions, "readyTimeoutMs" | "requestTimeoutMs">
  >;
  private stopWaiter: Promise<void> | null = null;
  /**
   * 权限档位缓存（fork get_state.permissionMode 的替代来源）：权限扩展是档位的
   * 真相源（进程内存），app 经 `__app` 控制通道查询；setPermissionMode 成功后
   * 用返回值刷新缓存。桥关闭时清空（CLI 退出后无真相源）。
   */
  private permissionModeCache: string | null = null;
  /**
   * 队列状态缓存（fork get_queue 的替代来源）：上游没有 get_queue 命令，但会随
   * 队列变化发 `queue_update` 事件（steering/followUp 与 fork 同形）。从进程
   * 启动开始跟踪；CLI 退出随桥关闭清空。
   */
  private queueState: QueueState = { steering: [], followUp: [] };
  private queueTrackerOff: (() => void) | null = null;
  /**
   * 孤儿清理的记录（cli-session.ts）：CLI 存活期间拍到的它的后代进程 `{ pid → 启动时间 }`。
   * CLI 异常退出后按它清理；每次 start 清空。远程 CLI 不记录（本机枚举不到它的进程）。
   */
  private readonly cliTree = new Map<number, string>();
  private cliTreeTrackerOff: (() => void) | null = null;
  private treeSnapshotTimers: ReturnType<typeof setTimeout>[] = [];
  private treeSnapshotInterval: ReturnType<typeof setInterval> | null = null;
  /** 工具开始触发的快照批至少间隔这么久，连续的短工具调用不至于每条都拍。 */
  private treeSnapshotNotBefore = 0;
  /** 这次退出是不是 app 自己 stop() 发起的——是的话不清理（后台进程照旧保留）。 */
  private stopRequested = false;

  constructor(options: UpstreamRpcClientOptions) {
    this.options = {
      readyTimeoutMs: options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    };
    this.clientOptions = options;
    this.uiChannel = new UpstreamUIChannel({
      writeToStdin: (jsonLine) => this.writeStdinLine(jsonLine),
      bridgeCallRespond: (params) => {
        // 桥不存在/已关闭时静默（fork respondUI 的 no-UI 行为）；call 的 ack
        // 由扩展侧回，超时/拒绝与 fork 一样不重试、不影响调用方。
        this.bridge?.call(UI_BRIDGE_CHANNEL, "respond", params).catch(() => {});
      },
    });
  }

  private clientOptions: UpstreamRpcClientOptions;

  /** fork RpcClient.writeLine 的容错版：stdin 不可写时返回 false（静默）。 */
  private writeStdinLine(jsonLine: string): boolean {
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${jsonLine}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private buildArgs(): string[] {
    const args = ["--mode", "rpc", ...(this.clientOptions.extraArgs ?? [])];
    if (this.clientOptions.sessionId) {
      // remote-agent-child：远端会话文件由远端 runtime 在 sessionDir 下管理
      if (this.clientOptions.sessionDir) {
        args.push("--session-dir", this.clientOptions.sessionDir);
      }
      args.push("--session-id", this.clientOptions.sessionId);
      return args;
    }
    if (this.clientOptions.sessionPath && existsSync(this.clientOptions.sessionPath)) {
      args.push("--session", this.clientOptions.sessionPath);
    } else {
      // 预热进程池等无会话 spawn：--no-session 避免上游往默认 session 目录
      // 写一次性会话文件；switch_session 可在预热进程上挂载真实会话。
      args.push("--no-session");
    }
    return args;
  }

  async start(): Promise<void> {
    if (this.started) return;
    const remote = this.clientOptions.remoteSsh;
    let spawnArgv: string[];
    let bridgeListener: TcpBridgeListener | null = null;
    if (remote) {
      // 远程：先起本机桥监听（随机或指定回环端口），ssh 命令带 -R 反向转发；
      // 远端 CLI 的扩展侧桥按 PI_AGENT_CHAT_BRIDGE 连回这个端口。
      bridgeListener = await startTcpBridgeListener(remote.bridgeLocalPort ?? 0);
      this.bridgeListener = bridgeListener;
      const bridgePort = remote.bridgePort ?? bridgeListener.port;
      spawnArgv = buildRemoteSshCommandArgs({
        ...remote,
        bridgePort,
        args: this.buildArgs(),
        env: {
          ...remote.env,
          PI_AGENT_CHAT_BRIDGE: buildBridgeEndpointEnv(bridgePort),
        },
      });
    } else {
      if (!this.clientOptions.cliPath || !existsSync(this.clientOptions.cliPath)) {
        throw new Error(
          `upstream backend: upstream pi CLI not found at "${this.clientOptions.cliPath}" ` +
            `(set PI_CLI_PATH or install @earendil-works/pi-coding-agent)`,
        );
      }
      // cwd 不存在时不能交给 spawn：bun 的 spawn 在这种情况下抛的是"抓不住"的异常——
      // 不进调用方的 try/catch、请求永远不回包（2026-11-30 实测；web server 有 uncaughtException
      // 兜底只是那个请求挂死，桌面主进程则直接退出）。会话目录被删后重开 app 就会走到这里，
      // 所以先按普通错误拒绝。
      if (!existsSync(this.clientOptions.cwd)) {
        throw new Error(
          `upstream backend: project directory does not exist: "${this.clientOptions.cwd}"`,
        );
      }
      // 与 fork 的 RpcClient 保持一致：用 PATH 上的 node 启动 CLI（app server 本身
      // 可能跑在 bun 上，process.execPath 不一定是 node），环境原样继承不覆盖
      // NODE_OPTIONS。第 4 根管道是 fd3 桥（子进程侧 fd 3，双工）。
      const nodePath = this.clientOptions.nodePath ?? "node";
      spawnArgv = [nodePath, this.clientOptions.cliPath, ...this.buildArgs()];
    }
    this.stopRequested = false;
    const child = spawn(spawnArgv[0], spawnArgv.slice(1), {
      cwd: this.clientOptions.cwd,
      env: {
        ...process.env,
        ...(this.clientOptions.env ?? {}),
        // 本地 CLI：把 app 自带扩展目录告诉子进程，用户自己的扩展（~/.pi/agent/extensions、项目 .pi/extensions）
        // 才能 import 到 `_compat`（声明插件 UI 面板等）。远程子进程的 _compat 是 bootstrap 传过去的另一份，不设。
        ...(remote ? {} : localCompatEnv()),
      },
      stdio: remote ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = false;
    this.exitCode = null;
    this.signalCode = null;
    this.mapper = createUpstreamEventMapper((event) => this.emit(event));
    // 远程（remote-agent-child）没有 fd 3：桥稍后经 TCP 反向转发接入（attachRemoteBridge）
    this.bridge = remote ? null : this.createBridge(child);
    this.queueState = { steering: [], followUp: [] };
    // 队列状态跟踪（fork get_queue 的替代来源，见 queueState 注释）
    this.queueTrackerOff?.();
    this.cliTree.clear();
    this.clearTreeSnapshotTimers();
    this.treeSnapshotNotBefore = 0;
    this.cliTreeTrackerOff?.();
    this.cliTreeTrackerOff = null;
    if (!remote) {
      // 孤儿清理的记录（cli-session.ts）：只在本地 CLI 上做，远程的进程枚举不到
      this.cliTreeTrackerOff = this.onEvent((event) => {
        if (event.type === "tool_execution_start") this.scheduleTreeSnapshots();
        else if (event.type === "agent_start") this.startPeriodicTreeSnapshots();
        else if (event.type === "agent_end") this.stopPeriodicTreeSnapshots();
      });
      // 启动后也拍一张：MCP / LSP 服务这类不是工具起的子进程
      this.scheduleTreeSnapshots(1500);
    }
    this.queueTrackerOff = this.onEvent((event) => {
      if (
        event.type === "queue_update" &&
        Array.isArray(event.steering) &&
        Array.isArray(event.followUp)
      ) {
        this.queueState = {
          steering: [...event.steering],
          followUp: [...event.followUp],
        };
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8000);
    });
    child.stdin?.on("error", () => {
      // stdin 关闭后的写入由对应 pending 的 promise 报错
    });
    // Node 下 spawn 失败（可执行文件 / cwd 不存在）是异步的 'error' 事件：没有监听器就是
    // 未捕获异常。记下来、关桥、让在飞的请求失败，而不是把宿主进程带走。
    child.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.stderrTail = `${this.stderrTail}[spawn error] ${message}\n`.slice(-8000);
      this.bridge?.close(`CLI failed to start (${message})`);
      const error = new Error(`upstream backend: CLI failed to start: ${message}`);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    });
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.signalCode = signal ?? null;
      // UI 请求记账随 CLI 退出清空（stdout 来源的未决请求不会再被回答）
      this.uiChannel.reset();
      // 桥随 CLI 退出关闭：拒绝所有 pending、清空 push 处理器与注册集合
      this.bridge?.close(`CLI exited (code=${code ?? "null"} signal=${signal ?? "null"})`);
      // 远程桥监听随 ssh 进程退出关闭（幂等；stop 已关过则 no-op）
      void bridgeListener?.close();
      const error = new Error(
        `upstream backend: CLI exited (code=${code ?? "null"} signal=${signal ?? "null"}) ` +
          `stderr: ${this.stderrTail.slice(-800)}`,
      );
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      this.cliTreeTrackerOff?.();
      this.cliTreeTrackerOff = null;
      this.clearTreeSnapshotTimers();
      void this.reapProcessesLeftByCrashedCli(code, signal ?? null);
    });

    const spawnedAt = Date.now();
    try {
      // 上游没有 ready 事件：get_state 成功即视为协议就绪
      await this.request("get_state", {}, this.options.readyTimeoutMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.stop().catch(() => {});
      throw new Error(
        `upstream backend: CLI did not become ready within ${this.options.readyTimeoutMs}ms ` +
          `(${message}); stderr tail: ${this.stderrTail.slice(-800)}`,
      );
    }
    if (remote && bridgeListener) {
      // get_state 就绪意味着扩展工厂已执行（extensions 在 RPC 循环前加载），
      // 桥连接应已连入；等不到就保持桥 null（channel 调用按 not available 拒绝）。
      this.bridge = await this.attachRemoteBridge(bridgeListener);
    }
    this.started = true;
    log.info("[upstream] CLI ready", {
      cwd: this.clientOptions.cwd,
      pid: child.pid,
      startMs: Date.now() - spawnedAt,
      mode: remote ? "remote-agent-child" : "local",
      args: argsLogPreview(spawnArgv),
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      // 远程桥监听可能在 ssh 进程退出前就被关（幂等；这里兜底）
      await this.bridgeListener?.close().catch(() => {});
      this.bridgeListener = null;
      return;
    }
    if (this.stopWaiter) return this.stopWaiter;
    this.stopRequested = true;
    this.stopWaiter = new Promise<void>((resolve) => {
      const finish = () => {
        this.child = null;
        this.stopWaiter = null;
        this.started = false;
        resolve();
      };
      child.once("exit", finish);
      try {
        child.stdin?.end();
      } catch {
        // 已经关闭
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // 进程已退出
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // 进程已退出
          }
        }, 2000).unref?.();
      }, 5000);
      killTimer.unref?.();
      // 上游 orderly shutdown 应在数秒内完成；这里的 timeout 只是兜底
      setTimeout(finish, 8000).unref?.();
    });
    await this.stopWaiter;
    // ssh 进程结束后关掉本机桥监听（socket destroy + server close，幂等）
    await this.bridgeListener?.close().catch(() => {});
    this.bridgeListener = null;
  }

  /**
   * 工具开跑后的几个时间点各拍一张进程树快照（cli-session.ts）：命令进程在事件之后才起，
   * 所以不能只拍一张。工具开始触发的批 1 秒内至多一批（连续的短工具调用合并掉）。
   */
  private scheduleTreeSnapshots(extraDelayMs?: number): void {
    if (extraDelayMs === undefined) {
      const now = Date.now();
      if (now < this.treeSnapshotNotBefore) return;
      this.treeSnapshotNotBefore = now + 1000;
    }
    const delays = extraDelayMs === undefined ? [50, 400, 1500] : [extraDelayMs];
    for (const delay of delays) {
      const timer = setTimeout(() => {
        this.treeSnapshotTimers = this.treeSnapshotTimers.filter((t) => t !== timer);
        void this.snapshotCliTree();
      }, delay);
      timer.unref?.();
      this.treeSnapshotTimers.push(timer);
    }
  }

  /** 一轮运行期间低频补拍：后台进程、运行中途才起的服务进程不是工具开始那一刻起的。 */
  private startPeriodicTreeSnapshots(): void {
    this.stopPeriodicTreeSnapshots();
    const timer = setInterval(() => void this.snapshotCliTree(), 5000);
    timer.unref?.();
    this.treeSnapshotInterval = timer;
  }

  private stopPeriodicTreeSnapshots(): void {
    if (this.treeSnapshotInterval) clearInterval(this.treeSnapshotInterval);
    this.treeSnapshotInterval = null;
  }

  private clearTreeSnapshotTimers(): void {
    this.stopPeriodicTreeSnapshots();
    for (const timer of this.treeSnapshotTimers) clearTimeout(timer);
    this.treeSnapshotTimers = [];
  }

  /** 记下 CLI 此刻的全部后代进程；CLI 已退出、平台不支持或读取失败都静默跳过。 */
  private async snapshotCliTree(): Promise<void> {
    const pid = this.child?.pid;
    if (!pid || this.exited) return;
    const deps = defaultTreeDependencies();
    if (!deps) return;
    try {
      mergeRecorded(this.cliTree, descendantsOf(pid, await deps.tree()));
    } catch (err) {
      log.debug("CLI process tree snapshot failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * CLI 异常死亡（被信号杀死 / 非零退出，且不是 app 自己 stop() 的）：上游给每条命令
   * 单独开会话，这些命令在 CLI 死后继续跑；按存活期间拍到的进程树记录清掉它们
   * （cli-session.ts）。不阻塞退出处理；清不掉只记日志。
   */
  private async reapProcessesLeftByCrashedCli(
    code: number | null,
    signal: string | null,
  ): Promise<void> {
    const recorded = this.cliTree;
    const facts = {
      stopRequested: this.stopRequested,
      exitCode: code,
      signalCode: signal,
      remote: Boolean(this.clientOptions.remoteSsh),
    };
    if (recorded.size === 0 || !shouldReapCliSession(facts)) {
      recorded.clear();
      return;
    }
    const deps = defaultTreeDependencies();
    if (!deps) {
      log.debug("CLI exited abnormally; this platform has no way to reap its processes", {
        code,
        signal,
        recorded: recorded.size,
      });
      recorded.clear();
      return;
    }
    try {
      const result = await reapRecorded(recorded, deps.reap);
      if (result.killed > 0 || result.reused > 0) {
        log.info("Reaped processes left behind by a crashed CLI", {
          code,
          signal,
          recorded: result.recorded,
          killed: result.killed,
          reused: result.reused,
          gone: result.gone,
          failed: result.failed,
        });
      }
    } catch (err) {
      log.warn("Failed to reap processes left behind by a crashed CLI", {
        code,
        signal,
        recorded: recorded.size,
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      recorded.clear();
    }
  }

  onEvent(listener: (event: AppAgentEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  getStderr(): string {
    return this.stderrTail;
  }

  getStdout(): string {
    return this.stdoutTail;
  }

  getProcessSnapshot(): {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  } {
    return { pid: this.child?.pid, exitCode: this.exitCode, signalCode: this.signalCode };
  }

  /** 等扩展侧桥把 `__host` 注册上来（冷起进程里 `_host` 还在加载时 channel 是异步长出来的）。 */
  async waitForHostChannel(timeoutMs = 15_000): Promise<boolean> {
    if (!this.bridge || this.bridge.isClosed()) return false;
    return this.bridge.waitForChannel(HOST_CONTROL_CHANNEL, timeoutMs);
  }

  /** 测试/诊断用：查看被 event-map 丢弃或未知记账的事件。 */
  takeMapperDiagnostics(): { dropped: string[]; unknown: string[] } {
    return {
      dropped: this.mapper?.takeDroppedEvents() ?? [],
      unknown: this.mapper?.takeUnknownEventTypes() ?? [],
    };
  }

  // ── 传输 ──

  private onStdout(chunk: Buffer): void {
    this.stdoutTail = (this.stdoutTail + chunk.toString("utf8")).slice(-8000);
    this.buffer += chunk.toString("utf8");
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length > 0) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let frame: UpstreamFrame;
    try {
      frame = JSON.parse(line) as UpstreamFrame;
    } catch {
      this.nonJsonTail = [...this.nonJsonTail.slice(-9), line.slice(0, 200)];
      log.debug("[upstream] non-JSON stdout line dropped", { line: line.slice(0, 120) });
      return;
    }
    if (isResponseFrame(frame)) {
      this.onResponse(frame);
      return;
    }
    const event = frame as UpstreamEvent;
    if (typeof event.type !== "string") return;
    // extension UI 子协议（stdout 原生帧）：记账 + 原样作为 app 事件发出，
    // 不进 event-map（否则会被当未知类型记账，见 upstream-ui.ts）。
    if (event.type === "extension_ui_request") {
      const uiEvent = this.uiChannel.onStdoutRequest(event);
      if (uiEvent) this.emit(uiEvent);
      return;
    }
    if (event.type === "extension_ui_resolved") {
      const uiEvent = this.uiChannel.onStdoutResolved(event);
      if (uiEvent) this.emit(uiEvent);
      return;
    }
    this.mapper?.(event);
  }

  private onResponse(frame: {
    id?: string;
    command: string;
    success: boolean;
    data?: unknown;
    error?: string;
  }): void {
    if (frame.id === undefined) {
      // parse 错误等无 id 响应：无可关联请求，记账即可
      if (frame.success === false) {
        log.debug("[upstream] response without id", { command: frame.command, error: frame.error });
      }
      return;
    }
    const entry = this.pending.get(String(frame.id));
    if (!entry) return;
    this.pending.delete(String(frame.id));
    clearTimeout(entry.timer);
    if (frame.success === true) entry.resolve(frame.data);
    else entry.reject(new Error(frame.error ?? `${frame.command} failed`));
  }

  private emit(event: AppAgentEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (err) {
        log.warn("event listener error", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ── `__app` 控制通道（权限扩展的 fork-only 控制 RPC）──

  /**
   * 权限扩展已加载且桥可用（`__app` 经 hello 注册）时调用其控制方法；返回
   * 扩展的 reply data。扩展未加载时抛 notImplemented（fork-only 缺口的显式
   * 行为，与任务约束一致：不可用时保持现在的显式 not implemented）。
   */
  private async callAppControl(
    method: "get_permission_mode" | "set_permission_mode",
    params: Record<string, unknown> = {},
  ): Promise<{ ok?: unknown; mode?: unknown; error?: unknown }> {
    const bridge = this.bridge;
    if (!bridge || !bridge.hasChannel(APP_CONTROL_CHANNEL)) {
      notImplemented(`setPermissionMode/${method} (the permissions extension is not loaded)`);
    }
    const reply = await bridge.call(APP_CONTROL_CHANNEL, method, params);
    if (typeof reply !== "object" || reply === null) {
      return {};
    }
    return reply as { ok?: unknown; mode?: unknown; error?: unknown };
  }

  /**
   * getState 的 permissionMode 来源：优先缓存（setPermissionMode 成功后刷新），
   * 缓存为空且 `__app` 已注册时查询一次。查询失败（超时/扩展异常）返回 null，
   * 状态里保持省略（app 消费方当可选值）；不缓存失败，下次 getState 重试。
   */
  private async queryPermissionMode(): Promise<string | null> {
    if (this.permissionModeCache !== null) return this.permissionModeCache;
    const bridge = this.bridge;
    if (!bridge || !bridge.hasChannel(APP_CONTROL_CHANNEL)) return null;
    try {
      const reply = await this.callAppControl("get_permission_mode");
      if (reply.ok === true && typeof reply.mode === "string") {
        this.permissionModeCache = reply.mode;
        return reply.mode;
      }
    } catch (err) {
      log.debug("[upstream] get_permission_mode failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }

  // ── `__host` 控制通道（extensions/_host 的 fork-only RPC 面）──

  /** `__host` 扩展已加载且桥可用时调用其控制方法；否则抛显式 not implemented。 */
  private async tryCallHost(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<HostReply> {
    const bridge = this.bridge;
    if (!bridge || !bridge.hasChannel(HOST_CONTROL_CHANNEL)) {
      notImplemented(`${method} (the _host extension is not loaded)`);
    }
    const reply = await bridge.call(HOST_CONTROL_CHANNEL, method, params, timeoutMs);
    if (typeof reply !== "object" || reply === null) {
      return { ok: false, error: `unexpected reply shape from __host ${method}` };
    }
    return reply as HostReply;
  }

  /**
   * 命令上下文引导：`__host` 的 navigate_tree / reload 需要
   * ExtensionCommandContext（只在 registerCommand 处理器参数上）。上游 prompt
   * 对命中扩展命令的 "/" 输入立即执行命令并落定 disposition "handled"，不触发
   * 模型回合。
   */
  private async bootstrapHostCommandContext(): Promise<void> {
    await this.request("prompt", { message: `/${HOST_BOOTSTRAP_COMMAND}` }, 60_000);
  }

  /**
   * 调用 `__host` 控制方法并解包 reply。失败语义与上游 RPC 一致：
   * `{ok:false, error}` → throw Error(error)（fork rpc-mode 的
   * error(id, command, message) 在客户端同样转成 throw）；`ctxMissing` 标记
   * （扩展还没拿到命令上下文）先引导一次再重试。data 按 fork RPC 的原样返回
   * （可能为 null，例如 get_file_diff 无 diff 时）。
   */
  private async callHostData(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    let reply = await this.tryCallHost(method, params, timeoutMs);
    if (reply.ctxMissing === true) {
      await this.bootstrapHostCommandContext();
      reply = await this.tryCallHost(method, params, timeoutMs);
    }
    if (reply.ok !== true) {
      throw new Error(
        `upstream backend: __host ${method} failed: ${String(reply.error ?? "unexpected reply shape")}`,
      );
    }
    return reply.data;
  }

  /** callHostData 的对象形状版（void 成功 / 遗留调用方）。 */
  private async callHost(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const data = await this.callHostData(method, params, timeoutMs);
    return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  }

  /**
   * getExtensions 的 -e 清单（app 实际 spawn 传入的扩展入口）：从 extraArgs
   * 的 `-e <path>` 对里取。这是合成数据的一部分：扩展名/路径是事实（进程真的
   * 加载了它们），但 fork 的每扩展注册面（tools/commands/events/channels）
   * 上游无法按扩展归属。
   */
  private spawnExtensionPaths(): string[] {
    const args = this.clientOptions.extraArgs ?? [];
    const paths: string[] = [];
    for (let index = 0; index < args.length; index++) {
      if (args[index] === "-e" && index + 1 < args.length) {
        paths.push(args[index + 1] as string);
      }
    }
    return paths;
  }

  private nextId(): string {
    this.seq += 1;
    return `upstream-${this.seq}`;
  }

  private async request<T = unknown>(
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const child = this.child;
    if (!child || this.exited) throw new Error("upstream backend: CLI is not running");
    const id = `${this.nextId()}:${type}`;
    const payload = { id, type, ...params };
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`upstream backend: ${type} timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      this.pending.set(id, {
        resolve: (data) => resolve(data as T),
        reject,
        timer,
      });
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  // ── 消息/中断 ──

  async prompt(message: string, images?: ImageContent[]): Promise<void> {
    // 上游响应 data.disposition（"started"/"queued"/"handled"）描述受理结果，
    // 对 app 语义无害，丢弃；完成等待由事件流（agent_end/agent_settled）负责。
    await this.request("prompt", {
      message,
      ...(images?.length ? { images } : {}),
    });
  }

  async steer(
    messageOrOptions: string | { text?: string; images?: ImageContent[] },
    images?: ImageContent[],
  ): Promise<void> {
    const payload = steerPayload(messageOrOptions, images);
    await this.request("steer", payload);
  }

  async followUp(message: string, images?: ImageContent[]): Promise<void> {
    await this.request("follow_up", {
      message,
      ...(images?.length ? { images } : {}),
    });
  }

  async abort(): Promise<void> {
    // 上游 abort 会等会话空闲才回包；给更宽的超时，app 侧另有 1.5s 本地兜底
    await this.request("abort", {}, 60_000);
  }

  async sendMessage(message: string): Promise<void> {
    await this.prompt(message);
  }

  async bash(command: string): Promise<BashResult> {
    // 上游 bash 响应 {output, exitCode, cancelled, truncated}，与 fork 的
    // BashResult 同形，原样透传。
    const result = await this.request<Record<string, unknown>>("bash", { command }, 120_000);
    return result as unknown as BashResult;
  }

  async abortBash(): Promise<void> {
    await this.request("abort_bash", {});
  }

  // ── 状态/模型/thinking ──

  async getState(): Promise<RpcSessionState> {
    // 上游没有 permissionMode：mapUpstreamState 有意省略该字段（上游 CLI 不产
    // 出它）；权限扩展（extensions/permissions）经 `__app` 控制通道提供 fork
    // 语义的档位，这里合并进结果。扩展未加载（`__app` 未注册）时保持省略——
    // app 消费方把 permissionMode 当可选值。
    const state = mapUpstreamState(
      await this.request<Record<string, unknown>>("get_state"),
    ) as unknown as RpcSessionState;
    const permissionMode = await this.queryPermissionMode();
    if (permissionMode !== null) {
      return { ...state, permissionMode };
    }
    return state;
  }

  async getAvailableModels(): Promise<ModelInfo[]> {
    return mapUpstreamModels(await this.request("get_available_models"));
  }

  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    return mapUpstreamSetModel(
      await this.request("set_model", { provider, modelId }),
      provider,
      modelId,
    );
  }

  async cycleModel(): Promise<ModelCycleResult | null> {
    // 上游返回 {model, thinkingLevel, isScoped}，model 是完整 Model 对象
    // （fork 的 ModelCycleResult 同型），原样透传。
    const data = await this.request<Record<string, unknown> | null>("cycle_model");
    if (!data || typeof data !== "object") return null;
    return data as unknown as ModelCycleResult;
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    await this.request("set_thinking_level", { level });
  }

  async cycleThinkingLevel(): Promise<{ level: ThinkingLevel } | null> {
    const data = await this.request<{ level?: string } | null>("cycle_thinking_level");
    if (!data || typeof data.level !== "string") return null;
    return { level: data.level as ThinkingLevel };
  }

  async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.request("set_steering_mode", { mode });
  }

  async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.request("set_follow_up_mode", { mode });
  }

  async setSessionName(name: string): Promise<void> {
    await this.request("set_session_name", { name });
  }

  async getSessionStats(): Promise<SessionStats> {
    // 上游 data 是 fork SessionStats 的子集形状（contextUsage 无
    // breakdown/providerRequest；多 toolCalls/toolResults/totalMessages）——
    // 原样透传，消费方按缺省处理。
    return ((await this.request<Record<string, unknown>>("get_session_stats")) ??
      {}) as unknown as SessionStats;
  }

  async getContextUsage(): Promise<{
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  }> {
    return mapUpstreamContextUsage(await this.request("get_session_stats"));
  }

  // ── 会话生命周期 ──

  async newSession(parentSession?: string): Promise<{ cancelled: boolean }> {
    const data = await this.request<{ cancelled?: boolean }>("new_session", {
      ...(parentSession ? { parentSession } : {}),
    });
    return { cancelled: data?.cancelled === true };
  }

  async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
    const data = await this.request<{ cancelled?: boolean }>("switch_session", { sessionPath });
    return { cancelled: data?.cancelled === true };
  }

  async clone(): Promise<{ cancelled: boolean }> {
    const data = await this.request<{ cancelled?: boolean }>("clone");
    return { cancelled: data?.cancelled === true };
  }

  async fork(entryId: string): Promise<{ text: string; cancelled: boolean }> {
    // fork 客户端的 position 选项上游没有，丢弃
    const data = await this.request<{ text?: string; cancelled?: boolean }>("fork", { entryId });
    return { text: String(data?.text ?? ""), cancelled: data?.cancelled === true };
  }

  async getForkMessages(): Promise<Array<{ entryId: string; text: string }>> {
    const data = await this.request<{ messages?: Array<{ entryId: string; text: string }> }>(
      "get_fork_messages",
    );
    return Array.isArray(data?.messages) ? data.messages : [];
  }

  async getLastAssistantText(): Promise<string | null> {
    return mapUpstreamLastAssistantText(await this.request("get_last_assistant_text"));
  }

  async exportHtml(outputPath?: string): Promise<{ path: string }> {
    const data = await this.request<{ path?: string }>("export_html", {
      ...(outputPath ? { outputPath } : {}),
    });
    return { path: String(data?.path ?? "") };
  }

  async compact(customInstructions?: string, timeoutMs?: number): Promise<CompactionResult> {
    const data = await this.request<Record<string, unknown>>(
      "compact",
      {
        ...(customInstructions ? { customInstructions } : {}),
      },
      timeoutMs ?? 300_000,
    );
    return (data ?? {}) as unknown as CompactionResult;
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    await this.request("set_auto_compaction", { enabled });
  }

  async setAutoRetry(enabled: boolean): Promise<void> {
    await this.request("set_auto_retry", { enabled });
  }

  // ── 历史读取（get_entries + get_tree → fork 响应形状） ──

  private async fetchTreeWithLeaf(): Promise<{
    entries: ReturnType<typeof flattenUpstreamTree>["entries"];
    leafId: string | null;
  }> {
    const data = await this.request<UpstreamTreeResult>("get_tree");
    return flattenUpstreamTree(data);
  }

  async getTree(): Promise<{ entries: ReturnType<typeof flattenUpstreamTree>["entries"] }> {
    const tree = await this.fetchTreeWithLeaf();
    return { entries: tree.entries };
  }

  async getTreeWithLeaf(): Promise<{
    entries: ReturnType<typeof flattenUpstreamTree>["entries"];
    leafId: string | null;
  }> {
    return this.fetchTreeWithLeaf();
  }

  async getFullMessages(options?: {
    afterEntryId?: string;
    beforeEntryId?: string;
    limit?: number;
  }): Promise<FullMessagesResult> {
    const entriesData =
      await this.request<Parameters<typeof mapFullMessagesFromEntries>[0]>("get_entries");
    const tree = await this.fetchTreeWithLeaf();
    return mapFullMessagesFromEntries(entriesData, tree, options) as FullMessagesResult;
  }

  async getMessageNavPage(options?: {
    limit?: number;
    afterEntryId?: string;
    beforeEntryId?: string;
    fromStart?: boolean;
  }): Promise<Record<string, unknown>> {
    const entriesData =
      await this.request<Parameters<typeof mapNavPageFromEntries>[0]>("get_entries");
    return mapNavPageFromEntries(entriesData, options);
  }

  async getFullMessagesAround(options: {
    targetEntryId: string;
    before?: number;
    after?: number;
  }): Promise<Record<string, unknown>> {
    const entriesData =
      await this.request<Parameters<typeof mapAroundFromEntries>[0]>("get_entries");
    return mapAroundFromEntries(entriesData, options);
  }

  async getMessages(): Promise<AgentMessages> {
    return mapMessagesFromGetMessages(
      await this.request("get_messages"),
    ) as unknown as AgentMessages;
  }

  async getCommands(): Promise<SlashCommands> {
    const data = await this.request<{ commands?: Array<Record<string, unknown>> }>("get_commands");
    const commands = Array.isArray(data?.commands) ? data.commands : [];
    // `__host_bootstrap` 是 _host 扩展的内部引导命令（app 用来让它拿到命令上下文），
    // 不是给用户用的：不进斜杠命令列表。
    return commands.filter(
      (command) => command.name !== HOST_BOOTSTRAP_COMMAND,
    ) as unknown as SlashCommands;
  }

  // ── 原始协议出口 / 测试辅助 ──

  /** 原始命令出口：调用方自己负责命令名和参数形状，拿到完整的 RpcResponse。 */
  async rawSend(command: RawCommand): Promise<RpcResponse> {
    const {
      id: _ignored,
      type,
      ...params
    } = command as { id?: unknown; type: string } & Record<string, unknown>;
    try {
      const data = await this.request(type, params);
      return { command: type, success: true, data } as RpcResponse;
    } catch (err) {
      return {
        command: type,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      } as RpcResponse;
    }
  }

  /** 等到会话空闲：不在流式、不在压缩、没有排队消息。 */
  async waitForIdle(timeout = 30_000): Promise<void> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const state = await this.request<Record<string, unknown>>("get_state");
      if (
        state.isStreaming !== true &&
        state.isCompacting !== true &&
        (state.pendingMessageCount ?? 0) === 0
      ) {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`upstream backend: session not idle within ${timeout}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** 收集一段时间内的事件（测试辅助）。 */
  async collectEvents(timeout = 1000): Promise<AppAgentEvent[]> {
    const collected: AppAgentEvent[] = [];
    const off = this.onEvent((event) => collected.push(event));
    await new Promise((resolve) => setTimeout(resolve, timeout));
    off();
    return collected;
  }

  /**
   * 发送一条消息并等到本轮结束（agent_end，与 fork 的测试辅助同语义；上游随后的
   * agent_settled 不在 fork 的 AgentEvent 类型里，这里不等它），返回期间收到的事件。
   */
  async promptAndWait(
    message: string,
    images?: ImageContent[],
    timeout = 120_000,
  ): Promise<AppAgentEvent[]> {
    const collected: AppAgentEvent[] = [];
    const off = this.onEvent((event) => collected.push(event));
    let settle: { resolve: () => void; reject: (err: Error) => void } | undefined;
    const done = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const offSettled = this.onEvent((event) => {
      if (event.type === "agent_end") settle?.resolve();
    });
    const timer = setTimeout(
      () =>
        settle?.reject(new Error(`upstream backend: promptAndWait timed out after ${timeout}ms`)),
      timeout,
    );
    try {
      await this.prompt(message, images);
      await done;
      return collected;
    } finally {
      clearTimeout(timer);
      off();
      offSettled();
    }
  }

  // ── 壳模式：fd3 桥 channel + 能力表 ──

  /**
   * 桥接线（本地 fd3 与远程 TCP 共用）：`__ui` 保留 channel 的 fork 私有 UI 请求
   * 与 stdout 原生帧走同一事件出口；桥关闭时清 UI 记账与权限档位缓存。
   */
  private attachBridgeTransport(transport: BridgeTransport): UpstreamBridge {
    const bridge = new UpstreamBridge(transport, {
      onClose: () => {
        // 桥关闭：清掉桥来源的 UI 请求记账（stdout 来源的不受影响）；
        // 权限档位缓存与队列缓存同时失效（CLI 退出后没有真相源）。
        this.uiChannel.resetBridge();
        this.permissionModeCache = null;
        this.queueState = { steering: [], followUp: [] };
      },
    });
    bridge.onReceive(UI_BRIDGE_CHANNEL, (data) => {
      const uiEvent = this.uiChannel.onBridgeFrame(data);
      if (uiEvent) this.emit(uiEvent);
    });
    return bridge;
  }

  /**
   * remote-agent-child：等远端扩展的桥连接连入本机监听（`ssh -R` 反向转发），
   * 以它为传输建桥。get_state 就绪后扩展工厂已执行（hello 已发出），连接通常
   * 已在；等不到（有界超时）保持 null——channel 调用按 not available 拒绝，
   * 缺口可见。
   */
  private async attachRemoteBridge(listener: TcpBridgeListener): Promise<UpstreamBridge | null> {
    let transport = listener.transport;
    if (!transport) {
      try {
        transport = await listener.waitForConnection(Math.min(this.options.readyTimeoutMs, 15_000));
      } catch (err) {
        log.warn("[upstream] bridge tcp connection did not arrive; channels unavailable", {
          err: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    }
    return this.attachBridgeTransport(transport);
  }

  /**
   * child.stdio[3] 存在才启用桥；没有第 4 根管道（或类型上拿不到可写端）时
   * bridge 为 null，channel 维持"不可用"。
   */
  private createBridge(child: ChildProcess): UpstreamBridge | null {
    const pipe = child.stdio?.[3] ?? null;
    if (!pipe || !("write" in pipe) || typeof pipe.write !== "function") return null;
    const transport: BridgeTransport = {
      write: (chunk: string) => pipe.write(chunk),
      on: (event: string, listener: (...args: unknown[]) => void) => pipe.on(event, listener),
    };
    return this.attachBridgeTransport(transport);
  }

  async getChannelCapabilities(): Promise<Record<string, unknown>> {
    const bridge = this.bridge;
    if (!bridge) return upstreamCapabilities() as unknown as Record<string, unknown>;
    // 进程存活期间从桥的 hello 集合取（页面刷新重建客户端后仍是同一进程、同一桥）
    return upstreamBridgeCapabilities(bridge.getRegisteredChannels()) as unknown as Record<
      string,
      unknown
    >;
  }

  channel(name: string): Pick<Channel, "name" | "send" | "onReceive" | "invoke" | "call"> {
    const bridge = this.bridge;
    if (!bridge) {
      return {
        name,
        send: () => {},
        onReceive: () => () => {},
        invoke: () => Promise.reject(new Error(`upstream backend: channel ${name} not available`)),
        call: (method: string) =>
          Promise.reject(
            new Error(`upstream backend: channel ${name}.${method} not available (no fd3 bridge)`),
          ),
      };
    }
    return {
      name,
      send: (data: unknown) => bridge.send(name, data),
      onReceive: (handler: (data: unknown) => void) => bridge.onReceive(name, handler),
      invoke: (data: unknown, timeoutMs?: number) => bridge.invoke(name, data, timeoutMs),
      call: (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
        bridge.call(name, method, params, timeoutMs),
    };
  }

  /**
   * extension UI 子协议（stdout 原生 + 桥 `__ui`）的回答出口，见 upstream-ui.ts。
   * CLI 不在 / stdin 不可写 / 桥不可用时静默返回（fork respondUI 行为）。
   */
  respondUI(requestId: string, response: Record<string, unknown>): void {
    this.uiChannel.respondUI(requestId, response);
  }

  /**
   * 桥来源（fork 机制：askUserQuestion / 权限确认）还没解决的交互式请求。上游
   * `get_state` 的 pendingUIRequests 里没有它们，getState 组装时合并进去。
   */
  getPendingBridgeUiRequests(): ExtensionUIRequestEvent[] {
    return this.uiChannel.pendingBridgeRequests();
  }

  // ── fork-only 命令的上游还原（`__host` 控制通道 / 上游命令 / app 侧合成）──
  //
  // 明确保持 not implemented（fork 有、上游 1.6.1 做不到，不伪造假成功）：
  //  - setCwd：fork runtimeHost.setCwd 重挂 workspace；上游 cwd 来自 spawn 且
  //    固定（ctx.cwd 是 runner 的只读值，扩展 API 无重挂入口）。
  //  - deleteEntries / summarizeEntries：fork 写 deletion / segment_summary 会话
  //    条目（SessionManager.appendDeletion / appendSegmentSummary）并重建上下文；
  //    上游 SessionManager 没有这两种条目类型，直接补写 JSONL 对运行中的进程
  //    不可见（get_entries 走内存树），UI reload 会与运行时状态互相矛盾。
  //  - promoteQueuedFollowUp / clearQueue(item)：fork 按 index+text 精确操作单个
  //    队列项；上游队列在 AgentSession 私有字段里，RPC 只有全清（clear_queue），
  //    扩展 API 看不到队列。
  //  - toggleMcpServer / restartMcpServer：fork 的 McpManager 在 CLI 内存里重连/
  //    断开 mcp.json 服务器；上游 mcp.json 连接归内置 MCP 扩展管，扩展 API 没有
  //    重连入口（registerMcpServer 只覆盖扩展自己注册的服务器）。
  //  - getTierModels / setTierModels：档位映射已收口为 app 层存储（会话覆盖配置），
  //    不归运行时。
  //  - sendRemoteToolResult：远程工具回调协议在本后端没有来源。

  /** fork get_settings（scope 级原始设置文件内容）→ `__host get_settings`。 */
  async getSettings(scope?: SettingsScope): Promise<SettingsResult> {
    const data = await this.callHost("get_settings", { scope });
    return data as SettingsResult;
  }

  /** fork set_settings（深合并写入对应 scope 的设置文件）→ `__host set_settings`。 */
  async setSettings(settings: SettingsPatch, scope?: SettingsScope): Promise<void> {
    await this.callHost("set_settings", { settings, scope });
  }

  /**
   * fork reload（重载扩展/技能/prompts）→ `__host reload`（需要命令上下文，
   * callHost 会按需引导）。reload 后扩展工厂重跑，`__host`/`__app`/`__ui` 通道
   * 重新 hello（同名替换），fd3 桥不断；命令上下文槽随新模块重置，这里重新
   * 引导一次，后续 navigateTree 等不用再付一次引导往返。
   */
  async reload(): Promise<void> {
    await this.callHost("reload");
    this.permissionModeCache = null;
    if (this.bridge?.hasChannel(HOST_CONTROL_CHANNEL)) {
      await this.bootstrapHostCommandContext().catch((err: unknown) => {
        log.debug("[upstream] __host re-bootstrap after reload failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /** fork get_skills → `__host get_skills`（loadSkills：用户 + 项目默认目录）。 */
  async getSkills(): Promise<Awaited<ResultOf<"getSkills">>> {
    const data = await this.callHost("get_skills");
    return (Array.isArray(data.skills) ? data.skills : []) as Awaited<ResultOf<"getSkills">>;
  }

  /**
   * fork get_extensions → 以 spawn 的 `-e` 清单为准（fork 列的就是加载的扩展入口）。
   * `__host get_extensions` 按 sourceInfo.path 分组的工具/命令在
   * mergeExtensionList 里按"同目录归同一扩展"并回去；上游内置扩展的实现文件
   * （node_modules 下）不列为扩展。每扩展的注册面里只有 toolNames / commandNames
   * 有事实来源，channelNames 只有 `__host` 自己的条目如实填写。
   */
  async getExtensions(): Promise<Awaited<ResultOf<"getExtensions">>> {
    const data = await this.callHost("get_extensions");
    const reported = Array.isArray(data.extensions)
      ? (data.extensions as Array<Record<string, unknown>>)
      : [];
    return mergeExtensionList(this.spawnExtensionPaths(), reported);
  }

  /** fork get_tools（扩展注册的工具）→ `__host get_tools`。 */
  async getTools(): Promise<Awaited<ResultOf<"getTools">>> {
    const data = await this.callHost("get_tools");
    return (Array.isArray(data.tools) ? data.tools : []) as Awaited<ResultOf<"getTools">>;
  }

  /** fork get_all_tools（全部工具含 builtin）→ `__host get_all_tools`。 */
  async getAllTools(): Promise<Awaited<ResultOf<"getAllTools">>> {
    const data = await this.callHost("get_all_tools");
    return (Array.isArray(data.tools) ? data.tools : []) as Awaited<ResultOf<"getAllTools">>;
  }

  /** fork get_active_tools → `__host get_active_tools`。 */
  async getActiveTools(): Promise<Awaited<ResultOf<"getActiveTools">>> {
    const data = await this.callHost("get_active_tools");
    return (Array.isArray(data.toolNames) ? data.toolNames : []) as Awaited<
      ResultOf<"getActiveTools">
    >;
  }

  /** fork set_active_tools → `__host set_active_tools`。 */
  async setActiveTools(toolNames: string[]): Promise<void> {
    await this.callHost("set_active_tools", { toolNames });
  }

  /** fork get_flags → `__host get_flags`（本扩展没有注册 flag，恒为空表）。 */
  async getFlags(): Promise<Awaited<ResultOf<"getFlags">>> {
    const data = await this.callHost("get_flags");
    return (Array.isArray(data.flags) ? data.flags : []) as Awaited<ResultOf<"getFlags">>;
  }

  /** fork get_flag_values → `__host get_flag_values`（setFlag 写过的运行时值）。 */
  async getFlagValues(): Promise<Awaited<ResultOf<"getFlagValues">>> {
    const data = await this.callHost("get_flag_values");
    return (typeof data.values === "object" && data.values !== null ? data.values : {}) as Awaited<
      ResultOf<"getFlagValues">
    >;
  }

  /** fork set_flag（运行时值 + extension_toggled 系统事件）→ `__host set_flag`。 */
  async setFlag(name: string, value: boolean | string): Promise<void> {
    await this.callHost("set_flag", { name, value });
  }

  /** fork get_mcp_servers → `__host get_mcp_servers`（工具 + 配置合成，见扩展侧）。 */
  async getMcpServers(): Promise<Awaited<ResultOf<"getMcpServers">>> {
    const data = await this.callHost("get_mcp_servers");
    return (Array.isArray(data.servers) ? data.servers : []) as Awaited<ResultOf<"getMcpServers">>;
  }

  /**
   * fork get_queue 的替代来源：上游没有 get_queue 命令，但每次队列变化都发
   * `queue_update` 事件（steering/followUp 与 fork 同形），适配器从事件维护
   * 状态（见 start() 的跟踪器）。初始化为空队列——上游进程内队列只可能非空
   * 在事件之后。
   */
  async getQueue(): Promise<QueueState> {
    return { steering: [...this.queueState.steering], followUp: [...this.queueState.followUp] };
  }

  /** fork clear_queue（无 item，全清并返回清掉的项）→ 上游 clear_queue 命令。 */
  async clearQueue(item?: Parameters<RuntimeClientAPI["clearQueue"]>[0]): Promise<QueueState> {
    if (item) {
      notImplemented("clearQueue(item) (upstream queue ops are all-or-nothing)");
    }
    const data = await this.request<Record<string, unknown>>("clear_queue");
    const steering = Array.isArray(data?.steering) ? (data.steering as string[]) : [];
    const followUp = Array.isArray(data?.followUp) ? (data.followUp as string[]) : [];
    this.queueState = { steering: [], followUp: [] };
    return { steering, followUp };
  }

  /** fork abort_retry → 上游 abort_retry 命令（同语义同形状：无数据成功）。 */
  async abortRetry(): Promise<void> {
    await this.request("abort_retry");
  }

  /**
   * fork navigate_tree（对话回滚 + 文件回滚一个动作，skipFiles 只回滚对话）
   * → `__host navigate_tree`。扩展侧照搬 fork 的新叶子计算、user-message
   * 保护和 editorText 提取；上游 ctx.navigateTree 只管树 + 摘要，文件恢复由
   * file-snapshot 扩展的 session_tree 处理器承担（skipFiles 经
   * _compat/host-navigation 的全进程标志抑制）。
   */
  async navigateTree(
    targetId: string,
    options?: NavigateOptions,
  ): Promise<Awaited<ResultOf<"navigateTree">>> {
    const data = await this.callHost("navigate_tree", {
      targetId,
      ...(options?.summarize !== undefined ? { summarize: options.summarize } : {}),
      ...(options?.customInstructions !== undefined
        ? { customInstructions: options.customInstructions }
        : {}),
      ...(options?.replaceInstructions !== undefined
        ? { replaceInstructions: options.replaceInstructions }
        : {}),
      ...(options?.label !== undefined ? { label: options.label } : {}),
      ...(options?.skipFiles !== undefined ? { skipFiles: options.skipFiles } : {}),
    });
    return {
      cancelled: data.cancelled === true,
      ...(typeof data.editorText === "string" ? { editorText: data.editorText } : {}),
      newLeafId: typeof data.newLeafId === "string" ? data.newLeafId : null,
      ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    };
  }

  /** fork rollback_preview（restoreFiles preview:true）→ `__host rollback_preview`。 */
  async previewRollback(targetId: string): Promise<RollbackPreview> {
    const data = await this.callHost("rollback_preview", { targetId });
    return {
      restored: asStringArray(data.restored),
      deleted: asStringArray(data.deleted),
      skipped: asStringArray(data.skipped),
      dirty: asStringArray(data.dirty),
      forceRestored: asStringArray(data.forceRestored),
    };
  }

  /** fork get_modified_files → `__host get_modified_files`（fork 三分支语义）。 */
  async getModifiedFiles(options?: ModifiedFilesOptions): Promise<ModifiedFiles> {
    const data = await this.callHost("get_modified_files", {
      ...(options?.fromEntryId !== undefined ? { fromEntryId: options.fromEntryId } : {}),
      ...(options?.toEntryId !== undefined ? { toEntryId: options.toEntryId } : {}),
      ...(options?.toTurnIndex !== undefined ? { toTurnIndex: options.toTurnIndex } : {}),
      ...(options?.fromTurnIndex !== undefined ? { fromTurnIndex: options.fromTurnIndex } : {}),
      ...(options?.toUserMsgEntryId !== undefined
        ? { toUserMsgEntryId: options.toUserMsgEntryId }
        : {}),
    });
    return {
      files: (Array.isArray(data.files) ? data.files : []) as ModifiedFiles["files"],
      resolvedFromEntryId:
        typeof data.resolvedFromEntryId === "string" ? data.resolvedFromEntryId : null,
      ...(data.targetTreeHash !== undefined
        ? { targetTreeHash: typeof data.targetTreeHash === "string" ? data.targetTreeHash : null }
        : {}),
    };
  }

  /** fork get_file_diff → `__host get_file_diff`（diff 或 null，fork 同形）。 */
  getFileDiff = async (options: {
    filePath: string;
    fromHash?: string;
    toHash?: string;
  }): Promise<FileDiff> => {
    const data = await this.callHostData("get_file_diff", {
      filePath: options.filePath,
      ...(options.fromHash !== undefined ? { fromHash: options.fromHash } : {}),
      ...(options.toHash !== undefined ? { toHash: options.toHash } : {}),
    });
    if (data === null || data === undefined || typeof data !== "object") return null;
    const record = data as Record<string, unknown>;
    return {
      path: String(record.path ?? ""),
      oldContent: typeof record.oldContent === "string" ? record.oldContent : null,
      newContent: typeof record.newContent === "string" ? record.newContent : null,
      unifiedDiff: String(record.unifiedDiff ?? ""),
    };
  };

  /** fork get_batch_diffs → `__host get_batch_diffs`（batch 结果本体，fork 同形）。 */
  async getBatchDiffs(options?: { fromEntryId?: string; toEntryId?: string }): Promise<BatchDiffs> {
    const data = await this.callHostData("get_batch_diffs", {
      ...(options?.fromEntryId !== undefined ? { fromEntryId: options.fromEntryId } : {}),
      ...(options?.toEntryId !== undefined ? { toEntryId: options.toEntryId } : {}),
    });
    return toBatchDiffs(data);
  }

  /** fork get_file_history → `__host get_file_history`。 */
  async getFileHistory(options: { filePath: string }): Promise<FileHistory> {
    const data = await this.callHost("get_file_history", { filePath: options.filePath });
    return {
      history: (Array.isArray(data.history) ? data.history : []) as FileHistory["history"],
    };
  }

  /**
   * fork append_system_event → `__host append_system_event`。落盘形态差异见
   * extensions/_host/index.ts 的 appendSystemEventEntry 注释（上游没有
   * system_event 条目类型，落 custom 条目；customType "system_event" 的投影
   * 形状与 fork 一致）。
   */
  async appendSystemEvent(options: {
    eventType: SystemEventType;
    eventLabel: string;
    data?: Record<string, unknown>;
    display?: boolean;
  }): Promise<Awaited<ResultOf<"appendSystemEvent">>> {
    const data = await this.callHost("append_system_event", {
      eventType: options.eventType,
      eventLabel: options.eventLabel,
      ...(options.data !== undefined ? { data: options.data } : {}),
      ...(options.display !== undefined ? { display: options.display } : {}),
    });
    return { entryId: typeof data.entryId === "string" ? data.entryId : "" };
  }

  /** fork get_system_prompt → `__host get_system_prompt`（appendSystemPrompt 恒 []）。 */
  async getSystemPrompt(): Promise<SystemPromptResult> {
    const data = await this.callHost("get_system_prompt");
    return {
      systemPrompt: typeof data.systemPrompt === "string" ? data.systemPrompt : "",
      appendSystemPrompt: Array.isArray(data.appendSystemPrompt)
        ? (data.appendSystemPrompt as string[])
        : [],
    };
  }

  /** fork get_agents → `__host get_agents`（builtins + 用户/项目 .md 发现）。 */
  async getAgents(): Promise<Awaited<ResultOf<"getAgents">>> {
    const data = await this.callHost("get_agents");
    return (Array.isArray(data.agents) ? data.agents : []) as Awaited<ResultOf<"getAgents">>;
  }

  /** fork get_agent_detail → `__host get_agent_detail`（找不到按 fork 抛错）。 */
  async getAgentDetail(agentName: string): Promise<Awaited<ResultOf<"getAgentDetail">>> {
    const data = await this.callHost("get_agent_detail", { agentName });
    return data.agent as Awaited<ResultOf<"getAgentDetail">>;
  }

  /**
   * fork get_current_agent → `__host get_current_agent`（进程内存态，默认
   * "build"；switch_agent 未在上游提供，fork 同场景（不切换）同值）。
   */
  async getCurrentAgent(): Promise<Awaited<ResultOf<"getCurrentAgent">>> {
    const data = await this.callHost("get_current_agent");
    return { agentName: typeof data.agentName === "string" ? data.agentName : "build" };
  }

  /**
   * fork switch_agent → `__host set_session_agent`：会话级选智能体。记进会话文件
   * （agent_selected 条目），之后每轮开始前（before_agent_start）把系统提示换成该智能体的、
   * 按 `tools` 收窄激活工具；名字缺省 / "build" = 回默认。tier / thinkingLevel 不在此处设置
   * （走各自的 RPC），所以结果里不带。
   */
  async switchAgent(agentName: string): Promise<Awaited<ResultOf<"switchAgent">>> {
    // 冷起的进程里 `_host` 可能还没 hello（CI 慢机实测：agent.start 刚回就切智能体，channel 还没
    // 注册上来）；这里等它一下再调，别的 __host 调用都是界面稍后才发、不受影响。
    if (this.bridge && !this.bridge.isClosed()) {
      await this.bridge.waitForChannel(HOST_CONTROL_CHANNEL, 10_000);
    }
    const data = await this.callHost("set_session_agent", { name: agentName });
    return {
      agentName: typeof data.agentName === "string" ? data.agentName : "build",
      tools: Array.isArray(data.tools)
        ? data.tools.filter((t): t is string => typeof t === "string")
        : [],
    };
  }

  /** fork get_latest_agent_change → `__host get_latest_agent_change`（无则 null）。 */
  async getLatestAgentChange(): Promise<Awaited<ResultOf<"getLatestAgentChange">>> {
    const data = await this.callHostData("get_latest_agent_change");
    if (data === null || data === undefined || typeof data !== "object") return null;
    const record = data as Record<string, unknown>;
    return {
      agentName: String(record.agentName ?? ""),
      ...(record.agentConfig !== undefined ? { agentConfig: record.agentConfig } : {}),
      timestamp: String(record.timestamp ?? ""),
    };
  }

  /** fork get_agents_files（AGENTS.md/CLAUDE.md 上下文文件）→ `__host get_agents_files`。 */
  async getAgentsFiles(): Promise<Awaited<ResultOf<"getAgentsFiles">>> {
    const data = await this.callHost("get_agents_files");
    return (Array.isArray(data.agentsFiles) ? data.agentsFiles : []) as Awaited<
      ResultOf<"getAgentsFiles">
    >;
  }

  /** 界面「资源」面板读文件内容 → `__host read_resource_file`（范围在运行时把关，拒绝时原样抛错）。 */
  async readResourceFile(path: string): Promise<ResourceFile> {
    const data = await this.callHost("read_resource_file", { path });
    return {
      path: typeof data.path === "string" ? data.path : path,
      content: typeof data.content === "string" ? data.content : "",
      size: typeof data.size === "number" ? data.size : 0,
    };
  }

  /** fork copy_fork（分支复制到新会话文件，不切换）→ `__host copy_fork`。 */
  async copyFork(
    entryId: string,
    options?: {
      compact?: boolean;
    },
  ): Promise<Awaited<ResultOf<"copyFork">>> {
    const data = await this.callHost("copy_fork", {
      entryId,
      ...(options?.compact !== undefined ? { compact: options.compact } : {}),
    });
    return {
      ...(typeof data.newSessionFile === "string" ? { newSessionFile: data.newSessionFile } : {}),
      ...(typeof data.newSessionId === "string" ? { newSessionId: data.newSessionId } : {}),
    };
  }

  /**
   * fork RPC `set_permission_mode` 的替代通道：权限扩展的 `__app` 控制方法
   * （extensions/permissions）。权限扩展未加载（`__app` 未注册 / 无桥）时保持
   * fork-only 的显式 not implemented 行为——缺口可见，不静默降级。
   */
  async setPermissionMode(mode: string): Promise<{ mode: string }> {
    const reply = await this.callAppControl("set_permission_mode", { mode });
    if (reply.ok !== true || typeof reply.mode !== "string") {
      throw new Error(
        `upstream backend: setPermissionMode failed: ${String(reply.error ?? "unexpected reply shape")}`,
      );
    }
    this.permissionModeCache = reply.mode;
    return { mode: reply.mode };
  }

  /**
   * fork agent.continue()（从停止处续跑）→ run-resume 扩展的 `resume.continue`：
   * 在当前分支上写一条续跑标记，并由上游拉起一轮（`sendMessage(triggerTurn)`）。
   * 2026-11-30 起可用。扩展被禁用 / 没有桥时与其它 channel 一样以
   * "channel resume not available" 拒绝；没拉起（在跑、没有可续跑的中断）也拒绝。
   */
  async continue(): Promise<void> {
    const reply = (await this.channel(RESUME_CHANNEL_NAME).call(RESUME_METHODS.CONTINUE, {})) as {
      started?: unknown;
      reason?: unknown;
    };
    if (reply?.started !== true) {
      throw new Error(
        `upstream backend: continue did not start (${String(reply?.reason ?? "unexpected reply shape")})`,
      );
    }
  }

  // ── 明确保持 not implemented 的 fork-only 命令（原因见本节顶部注释）──

  async getTierModels(): Promise<never> {
    notImplemented("getTierModels (tier mapping is app-layer state; not a runtime concern)");
  }
  async setTierModels(): Promise<never> {
    notImplemented("setTierModels (tier mapping is app-layer state; not a runtime concern)");
  }
  async deleteEntries(): Promise<never> {
    notImplemented(
      "deleteEntries (upstream SessionManager has no deletion entry type; a raw JSONL write is invisible to the running process)",
    );
  }
  async summarizeEntries(): Promise<never> {
    notImplemented(
      "summarizeEntries (upstream SessionManager has no segment_summary entry type; a raw JSONL write is invisible to the running process)",
    );
  }
  async promoteQueuedFollowUp(): Promise<never> {
    notImplemented(
      "promoteQueuedFollowUp (upstream queues are AgentSession-private; RPC only clears all)",
    );
  }
  async setCwd(): Promise<never> {
    notImplemented("setCwd (upstream cwd is fixed at spawn; no workspace re-mount API)");
  }
  async toggleMcpServer(): Promise<never> {
    notImplemented(
      "toggleMcpServer (upstream mcp.json connections belong to the built-in MCP extension; no reconnect API)",
    );
  }
  async restartMcpServer(): Promise<never> {
    notImplemented(
      "restartMcpServer (upstream mcp.json connections belong to the built-in MCP extension; no reconnect API)",
    );
  }

  /**
   * 远程工具回调在本后端没有来源：登记即丢弃，返回空退订函数。
   */
  onRemoteToolCall(): () => void {
    log.warn("[upstream] remote tool calls are not available on this backend");
    return () => {};
  }
  sendRemoteToolResult(): void {
    notImplemented("sendRemoteToolResult");
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** `__host get_extensions` 条目 → fork 形状的 RpcExtension（逐字段，不放大断言）。 */
function toRpcExtension(record: Record<string, unknown>): RpcExtension {
  return {
    path: String(record.path ?? ""),
    resolvedPath: String(record.resolvedPath ?? record.path ?? ""),
    sourceInfo:
      typeof record.sourceInfo === "object" && record.sourceInfo !== null
        ? (record.sourceInfo as RpcExtension["sourceInfo"])
        : {},
    toolNames: asStringArray(record.toolNames),
    commandNames: asStringArray(record.commandNames),
    channelNames: asStringArray(record.channelNames),
    eventNames: asStringArray(record.eventNames),
    permissionProviderNames: asStringArray(record.permissionProviderNames),
  };
}

function directoryOf(filePath: string): string {
  return filePath.slice(0, filePath.lastIndexOf("/") + 1);
}

/**
 * 把 `__host get_extensions` 的分组（一个 sourceInfo.path 一组：工具/命令在哪个
 * 模块里注册）并回"加载了哪些扩展"。fork 的 get_extensions 列的是加载的扩展入口
 * 本身，所以这里以 spawn 的 `-e` 清单为准、保持 spawn 顺序：
 *  - 分组路径等于某个入口，或与某个入口同目录 → 并进该扩展；
 *  - 落在 node_modules 下的是上游内置扩展的实现文件（fork 从不把它们当扩展列出）→ 丢弃；
 *  - `builtin:<name>`（上游内置扩展：mcp / codemode / tool-search / llama.cpp）是运行时本身，
 *    和内置工具一样不列为插件——它们由上游默认加载、由用户 settings 里的 `-builtin:<name>`
 *    关闭，插件开关对它们不生效 → 丢弃；
 *  - 其余（经 settings 等其它途径加载的扩展）原样跟在后面。
 * 每扩展只有 toolNames / commandNames 有事实来源；sourceInfo 取分组报上来的那个，
 * 没有就合成一个 `source: "app"` 的；channelNames 只有 `__host` 自己的条目如实保留。
 */
export function mergeExtensionList(
  spawnPaths: string[],
  reported: Array<Record<string, unknown>>,
): RpcExtension[] {
  const isUpstreamBuiltin = (extensionPath: string) => extensionPath.startsWith("builtin:");
  const fileSpawnPaths = spawnPaths.filter((spawnPath) => !isUpstreamBuiltin(spawnPath));
  const entryByDirectory = new Map(
    fileSpawnPaths.map((spawnPath) => [directoryOf(spawnPath), spawnPath]),
  );
  const tools = new Map<string, string[]>();
  const commands = new Map<string, string[]>();
  const sourceInfos = new Map<string, RpcExtension["sourceInfo"]>();
  const channels = new Map<string, string[]>();
  const others: RpcExtension[] = [];
  const append = (map: Map<string, string[]>, key: string, values: string[]) => {
    if (values.length === 0) return;
    map.set(key, [...(map.get(key) ?? []), ...values]);
  };
  for (const record of reported) {
    const sourcePath = String(record.path ?? "");
    if (!sourcePath || isUpstreamBuiltin(sourcePath)) continue;
    const spawnPath = fileSpawnPaths.includes(sourcePath)
      ? sourcePath
      : entryByDirectory.get(directoryOf(sourcePath));
    if (spawnPath === undefined) {
      if (!sourcePath.includes("/node_modules/")) others.push(toRpcExtension(record));
      continue;
    }
    append(tools, spawnPath, asStringArray(record.toolNames));
    append(commands, spawnPath, asStringArray(record.commandNames));
    append(channels, spawnPath, asStringArray(record.channelNames));
    if (
      !sourceInfos.has(spawnPath) &&
      typeof record.sourceInfo === "object" &&
      record.sourceInfo !== null
    ) {
      sourceInfos.set(spawnPath, record.sourceInfo as RpcExtension["sourceInfo"]);
    }
  }
  const loaded = fileSpawnPaths.map((spawnPath) => ({
    path: spawnPath,
    resolvedPath: spawnPath,
    // 合成 sourceInfo：上游没有"这个入口文件被当作扩展加载"的 sourceInfo 事实
    sourceInfo: sourceInfos.get(spawnPath) ?? {
      path: spawnPath,
      source: "app" as const,
      scope: "user" as const,
      origin: "file" as const,
    },
    toolNames: tools.get(spawnPath) ?? [],
    commandNames: commands.get(spawnPath) ?? [],
    channelNames: channels.get(spawnPath) ?? [],
    eventNames: [],
    permissionProviderNames: [],
  }));
  return [...loaded, ...others];
}

/** 接缝转换：UpstreamRpcClient 结构上就是 RuntimeClientAPI，不需要强转。 */
export function asRpcClientAPI(client: UpstreamRpcClient): RuntimeClientAPI {
  return client;
}
