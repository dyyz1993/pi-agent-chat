/**
 * 桥探针扩展（只用于测试）—— 证明 fd3 桥 + 兼容层在真实上游 CLI 上工作。
 *
 * 通过 createCompatApi 注册 channel "probe"：
 *  - echo      同步回显（+ servedBy: "probe"）
 *  - asyncEcho 异步回显
 *  - fail      同步抛错（fork 语义：不回包，宿主按超时结束）
 *  - dirs      返回兼容层算出的 4 个数据目录路径（供集成测试断言隔离 agent dir）
 *  - ask       fork UI 机制：fctx.ui.askUserQuestion 经桥发 UI 请求，回包即返回
 *              （session_start / agent_start 先到的捕获 ctx；没捕获到返回
 *              { error: "no-ctx" }，集成测试会先 prompt 一轮再重试）
 *  - confirm   上游原生 ctx.ui.confirm（stdout 子协议，由 app 侧原生帧接住）
 * agent_end 时向宿主 push { type: "agent-ended" }（onReceive 推送链路）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCompatApi } from "../../../../extensions/_compat/index.ts";
import type {
  AskUserQuestion,
  CompatExtensionContext,
} from "../../../../extensions/_compat/index.ts";

interface ProbeContract {
  methods: {
    echo: { params: { a?: number; [key: string]: unknown }; return: Record<string, unknown> };
    asyncEcho: { params: { a?: number; [key: string]: unknown }; return: Record<string, unknown> };
    fail: { params: Record<string, never>; return: void };
    dirs: { params: Record<string, never>; return: Record<string, string> };
    ask: { params: { timeout?: number; [key: string]: unknown }; return: Record<string, unknown> };
    confirm: { params: { title?: string; message?: string }; return: Record<string, unknown> };
    ctxStatus: { params: Record<string, never>; return: { captured: boolean } };
  };
  events: {
    "agent-ended": { type: "agent-ended" };
  };
}

const PROBE_QUESTIONS: AskUserQuestion[] = [
  {
    id: "q1",
    header: "Deploy",
    question: "Deploy to production?",
    options: [
      { label: "Yes", description: "ship it" },
      { label: "No", description: "not yet" },
    ],
    multiSelect: false,
  },
];

export default function (pi: ExtensionAPI): void {
  const api = createCompatApi(pi, undefined, "bridge-probe");
  const probe = api.createTypedChannel<ProbeContract>(api.registerChannel("probe")).server;

  // fork UI 机制需要 fork 形状 ctx（ctx.ui.askUserQuestion / ctx.respondUI）：
  // 从 session_start / agent_start 先到的分发里捕获（compat 的 on 把 ctx 包装成
  // fork 形状传入，迁移的 fork 扩展拿到的就是这个形状）。
  let fctx: CompatExtensionContext | null = null;
  const captureCtx = (_event: unknown, ctx: CompatExtensionContext): void => {
    fctx ??= ctx;
  };
  api.on("session_start", captureCtx);
  api.on("agent_start", captureCtx);

  probe.handle("echo", (params) => ({ ...params, servedBy: "probe" }));
  probe.handle("asyncEcho", async (params) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ...params, servedBy: "probe-async" };
  });
  probe.handle("fail", () => {
    throw new Error("boom");
  });
  probe.handle("dirs", () => ({
    cwdDataDir: api.cwdDataDir,
    projectDataDir: api.projectDataDir,
    sessionDataDir: api.sessionDataDir,
    globalDataDir: api.globalDataDir,
  }));
  probe.handle("ask", async (params) => {
    if (!fctx) return { error: "no-ctx" };
    const answer = await fctx.ui.askUserQuestion(PROBE_QUESTIONS, {
      title: "probe ask",
      timeout: typeof params.timeout === "number" ? params.timeout : undefined,
    });
    return { answer };
  });
  probe.handle("ctxStatus", () => ({ captured: fctx !== null }));
  probe.handle("confirm", async (params) => {
    if (!fctx) return { error: "no-ctx" };
    // 上游原生 ui 方法：走上游自己的 stdout 子协议（不进兼容层 hub）
    const confirmed = await fctx.ui.confirm(
      params.title ?? "probe confirm",
      params.message ?? "proceed?",
    );
    return { confirmed };
  });

  // 走 compat 包装的 on：注册透传到上游，同时在每次事件分发时刷新 compat 的
  // "当前 ctx"（数据目录懒 getter 的来源）。迁移后的 fork 扩展就是这个写法。
  api.on("agent_end", () => {
    probe.emit("agent-ended", { type: "agent-ended" });
  });

  // fork-only 事件名走 ForkExtras 的 on 签名（no-op + 告警一次）；探针里同时
  // 钉住类型面与运行时行为（注册不抛错、退订函数可用）。
  const offForkOnly = api.on("entries_invalidated", (event) => {
    void (event as { invalidatedEntryIds?: string[] }).invalidatedEntryIds;
  });
  offForkOnly();
}
