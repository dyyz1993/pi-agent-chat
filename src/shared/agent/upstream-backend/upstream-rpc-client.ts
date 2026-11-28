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
  ImageContent,
  ModelInfo,
  RpcSessionState,
  SessionStats,
  ThinkingLevel,
} from "../protocol";
import type { RpcResponse, RuntimeClientAPI } from "../runtime-client-api";
import { createLogger } from "../../lib/logger";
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
import { upstreamBridgeCapabilities, upstreamCapabilities } from "./upstream-capability";
import { APP_CONTROL_CHANNEL, UI_BRIDGE_CHANNEL, UpstreamUIChannel } from "./upstream-ui";
import type { UpstreamEvent, UpstreamFrame, UpstreamTreeResult } from "./upstream-types";
import { isResponseFrame } from "./upstream-types";

const log = createLogger("upstream-client");

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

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

export interface UpstreamRpcClientOptions {
  /** 上游 CLI 入口（dist/cli.js），由 server-config.resolvePiCliPath 解析 */
  cliPath: string;
  cwd: string;
  /** node 可执行文件；缺省 PATH 上的 node（与 fork 的 RpcClient 一致） */
  nodePath?: string;
  /** app 会话文件；存在则 --session 挂载，缺省/不存在则 --no-session */
  sessionPath?: string;
  /** 附加 CLI 参数（如 -e <extension.ts>，供后续扩展包用） */
  extraArgs?: string[];
  /** 叠加在 process.env 上的子进程环境（PI_CODING_AGENT_DIR 等由调用方透传） */
  env?: Record<string, string>;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function notImplemented(method: string): never {
  throw new Error(`upstream backend: ${method} not implemented`);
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
    if (!this.clientOptions.cliPath || !existsSync(this.clientOptions.cliPath)) {
      throw new Error(
        `upstream backend: upstream pi CLI not found at "${this.clientOptions.cliPath}" ` +
          `(set PI_CLI_PATH or install @earendil-works/pi-coding-agent)`,
      );
    }
    // 与 fork 的 RpcClient 保持一致：用 PATH 上的 node 启动 CLI（app server 本身
    // 可能跑在 bun 上，process.execPath 不一定是 node），环境原样继承不覆盖
    // NODE_OPTIONS。第 4 根管道是 fd3 桥（子进程侧 fd 3，双工）。
    const nodePath = this.clientOptions.nodePath ?? "node";
    const args = this.buildArgs();
    const child = spawn(nodePath, [this.clientOptions.cliPath, ...args], {
      cwd: this.clientOptions.cwd,
      env: {
        ...process.env,
        ...(this.clientOptions.env ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = false;
    this.exitCode = null;
    this.signalCode = null;
    this.mapper = createUpstreamEventMapper((event) => this.emit(event));
    this.bridge = this.createBridge(child);

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8000);
    });
    child.stdin?.on("error", () => {
      // stdin 关闭后的写入由对应 pending 的 promise 报错
    });
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.signalCode = signal ?? null;
      // UI 请求记账随 CLI 退出清空（stdout 来源的未决请求不会再被回答）
      this.uiChannel.reset();
      // 桥随 CLI 退出关闭：拒绝所有 pending、清空 push 处理器与注册集合
      this.bridge?.close(`CLI exited (code=${code ?? "null"} signal=${signal ?? "null"})`);
      const error = new Error(
        `upstream backend: CLI exited (code=${code ?? "null"} signal=${signal ?? "null"}) ` +
          `stderr: ${this.stderrTail.slice(-800)}`,
      );
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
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
    this.started = true;
    log.info("[upstream] CLI ready", {
      cwd: this.clientOptions.cwd,
      pid: child.pid,
      startMs: Date.now() - spawnedAt,
      args: args.join(" "),
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    if (this.stopWaiter) return this.stopWaiter;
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
    return this.stopWaiter;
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
    return (Array.isArray(data?.commands) ? data.commands : []) as unknown as SlashCommands;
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
    const bridge = new UpstreamBridge(transport, {
      onClose: () => {
        // 桥关闭：清掉桥来源的 UI 请求记账（stdout 来源的不受影响）；
        // 权限档位缓存同时失效（CLI 退出后没有真相源）。
        this.uiChannel.resetBridge();
        this.permissionModeCache = null;
      },
    });
    // 桥上的 fork 私有 UI 请求（保留 channel __ui，见 upstream-ui.ts）：
    // 与 stdout 原生帧走同一事件出口；respond 的 ack 帧在这里被忽略。
    bridge.onReceive(UI_BRIDGE_CHANNEL, (data) => {
      const uiEvent = this.uiChannel.onBridgeFrame(data);
      if (uiEvent) this.emit(uiEvent);
    });
    return bridge;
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

  // ── fork-only：显式未实现（调用即抛，缺口可见） ──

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

  async continue(): Promise<never> {
    notImplemented("continue");
  }
  async getTierModels(): Promise<never> {
    notImplemented("getTierModels");
  }
  async setTierModels(): Promise<never> {
    notImplemented("setTierModels");
  }
  async abortRetry(): Promise<never> {
    notImplemented("abortRetry");
  }
  async copyFork(): Promise<never> {
    notImplemented("copyFork");
  }
  async navigateTree(): Promise<never> {
    notImplemented("navigateTree");
  }
  async previewRollback(): Promise<never> {
    notImplemented("previewRollback");
  }
  async deleteEntries(): Promise<never> {
    notImplemented("deleteEntries");
  }
  async summarizeEntries(): Promise<never> {
    notImplemented("summarizeEntries");
  }
  async appendSystemEvent(): Promise<never> {
    notImplemented("appendSystemEvent");
  }
  async getModifiedFiles(): Promise<never> {
    notImplemented("getModifiedFiles");
  }
  getFileDiff = async (): Promise<never> => {
    notImplemented("getFileDiff");
  };
  async getBatchDiffs(): Promise<never> {
    notImplemented("getBatchDiffs");
  }
  async getFileHistory(): Promise<never> {
    notImplemented("getFileHistory");
  }
  async getSkills(): Promise<never> {
    notImplemented("getSkills");
  }
  async getExtensions(): Promise<never> {
    notImplemented("getExtensions");
  }
  async getTools(): Promise<never> {
    notImplemented("getTools");
  }
  async getAllTools(): Promise<never> {
    notImplemented("getAllTools");
  }
  async getSettings(): Promise<never> {
    notImplemented("getSettings");
  }
  async setSettings(): Promise<never> {
    notImplemented("setSettings");
  }
  async getSystemPrompt(): Promise<never> {
    notImplemented("getSystemPrompt");
  }
  async getActiveTools(): Promise<never> {
    notImplemented("getActiveTools");
  }
  async setActiveTools(): Promise<never> {
    notImplemented("setActiveTools");
  }
  async getQueue(): Promise<never> {
    notImplemented("getQueue");
  }
  async clearQueue(): Promise<never> {
    notImplemented("clearQueue");
  }
  async promoteQueuedFollowUp(): Promise<never> {
    notImplemented("promoteQueuedFollowUp");
  }
  async getFlags(): Promise<never> {
    notImplemented("getFlags");
  }
  async getFlagValues(): Promise<never> {
    notImplemented("getFlagValues");
  }
  async setFlag(): Promise<never> {
    notImplemented("setFlag");
  }
  async reload(): Promise<never> {
    notImplemented("reload");
  }
  async setCwd(): Promise<never> {
    notImplemented("setCwd");
  }
  async getAgentsFiles(): Promise<never> {
    notImplemented("getAgentsFiles");
  }
  async getAgents(): Promise<never> {
    notImplemented("getAgents");
  }
  async switchAgent(): Promise<never> {
    notImplemented("switchAgent");
  }
  async getCurrentAgent(): Promise<never> {
    notImplemented("getCurrentAgent");
  }
  async getLatestAgentChange(): Promise<never> {
    notImplemented("getLatestAgentChange");
  }
  async getAgentDetail(): Promise<never> {
    notImplemented("getAgentDetail");
  }
  async getMcpServers(): Promise<never> {
    notImplemented("getMcpServers");
  }
  async toggleMcpServer(): Promise<never> {
    notImplemented("toggleMcpServer");
  }
  async restartMcpServer(): Promise<never> {
    notImplemented("restartMcpServer");
  }
  /** 远程工具回调在本后端没有来源：登记即丢弃，返回空退订函数。 */
  onRemoteToolCall(): () => void {
    log.warn("[upstream] remote tool calls are not available on this backend");
    return () => {};
  }
  sendRemoteToolResult(): void {
    notImplemented("sendRemoteToolResult");
  }
}

/** 接缝转换：UpstreamRpcClient 结构上就是 RuntimeClientAPI，不需要强转。 */
export function asRpcClientAPI(client: UpstreamRpcClient): RuntimeClientAPI {
  return client;
}
