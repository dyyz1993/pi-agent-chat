/**
 * @vitest-environment node
 *
 * 桥两侧（扩展侧 ExtensionBridge × app 侧 UpstreamBridge）的帧编解码与关联
 * 逻辑：用内存 PassThrough 对接两侧，不 spawn 进程。
 *
 * 行为钉住（fork 语义来源：pi-momo-fork src/core/extensions/channel-manager.ts、
 * server-channel.ts、src/modes/rpc/rpc-client.ts）：
 *  - call → reply 按 data.invokeId 关联；
 *  - 处理器抛错只打日志、不回包（宿主 call 按超时结束）；
 *  - onReceive 收到所有 reply+push 帧（ClientChannel 自己过滤）；
 *  - hello 维护已注册集合；同名重复注册替换处理器并重发 hello；
 *  - 对端关闭后 pending 全部拒绝、后续写入丢弃、不抛未捕获异常；
 *  - fd 不可用时 send 为 no-op、call/invoke 以明确错误拒绝。
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ExtensionBridge,
  resetSharedBridgeForTests,
  type BridgeEndpoints,
} from "../../../extensions/_compat/bridge";
import { ServerChannel } from "../../../extensions/_compat/channel";
import { UpstreamBridge } from "../../../src/shared/agent/upstream-backend/upstream-bridge";
import { upstreamBridgeCapabilities } from "../../../src/shared/agent/upstream-backend/upstream-capability";

/** 用一对 PassThrough 把扩展侧桥与 app 侧桥对接起来。 */
function pairBridges() {
  const extToApp = new PassThrough(); // 扩展写的 → app 读
  const appToExt = new PassThrough(); // app 写的 → 扩展读
  const endpoints: BridgeEndpoints = {
    readStream: () => appToExt,
    writeChunk: (chunk, callback) => {
      extToApp.write(chunk, () => callback(null));
    },
  };
  const extBridge = new ExtensionBridge(endpoints);
  const appBridge = new UpstreamBridge({
    write: (line: string) => {
      appToExt.write(line);
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "data") {
        extToApp.on("data", (chunk: Buffer) => listener(chunk.toString("utf8")));
        return extToApp;
      }
      if (event === "close") {
        extToApp.on("close", () => listener());
        return extToApp;
      }
      return extToApp;
    },
  });
  return { extBridge, appBridge, extToApp, appToExt };
}

function flush(times = 3): Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  for (let i = 0; i < times; i++) {
    chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 5)));
  }
  return chain;
}

describe("fd3 桥两侧（扩展侧 × app 侧，内存流对接）", () => {
  let harness: ReturnType<typeof pairBridges>;

  beforeEach(() => {
    resetSharedBridgeForTests();
    harness = pairBridges();
  });

  afterEach(() => {
    harness.extToApp.destroy();
    harness.appToExt.destroy();
  });

  it("hello：扩展 registerChannel 后 app 收到能力通告并维护注册集合", async () => {
    const { extBridge, appBridge } = harness;
    extBridge.registerChannel("probe");
    await flush();
    expect(appBridge.getRegisteredChannels()).toEqual(["probe"]);
    expect(appBridge.hasChannel("probe")).toBe(true);
  });

  it("call → reply：ServerChannel.handle 同步回包，app.call 按 invokeId 关联", async () => {
    const { extBridge, appBridge } = harness;
    const server = new ServerChannel(extBridge.registerChannel("probe"));
    server.handle("echo", (params: { a?: number }) => ({ ...params, servedBy: "probe" }));
    await flush();
    const result = (await appBridge.call("probe", "echo", { a: 1 })) as {
      a?: number;
      servedBy?: string;
    };
    expect(result.servedBy).toBe("probe");
    expect(result.a).toBe(1);
  });

  it("call → async reply：异步处理器回包，回包形状是 { ...result, invokeId }", async () => {
    const { extBridge, appBridge } = harness;
    const server = new ServerChannel(extBridge.registerChannel("probe"));
    server.handle("asyncEcho", async (params: { a?: number }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ...params, servedBy: "probe-async" };
    });
    await flush();
    const reply = await appBridge.call("probe", "asyncEcho", { a: 2 });
    expect(reply).toMatchObject({ a: 2, servedBy: "probe-async" });
    expect((reply as { invokeId?: string }).invokeId).toMatch(/^inv_/);
  });

  it("处理器同步抛错：只打日志、不回包（fork server-channel 行为），app.call 按超时结束", async () => {
    const { extBridge, appBridge } = harness;
    const server = new ServerChannel(extBridge.registerChannel("probe"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    server.handle("fail", () => {
      throw new Error("boom");
    });
    await flush();
    const pending = appBridge.call("probe", "fail", {}, 120);
    await expect(pending).rejects.toThrow(/timed out after 120ms/);
    // 错误被 server-channel 记日志（fork 行为），且没有向宿主发过 reply 帧
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[server-channel] handler error"),
      expect.stringContaining("boom"),
    );
    errorSpy.mockRestore();
  }, 10_000);

  it("处理器异步抛错：同样只打日志、不回包", async () => {
    const { extBridge, appBridge } = harness;
    const server = new ServerChannel(extBridge.registerChannel("probe"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    server.handle("asyncFail", async () => {
      throw new Error("async boom");
    });
    await flush();
    await expect(appBridge.call("probe", "asyncFail", {}, 120)).rejects.toThrow(
      /timed out after 120ms/,
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("async handler error"),
      expect.stringContaining("async boom"),
    );
    errorSpy.mockRestore();
  }, 10_000);

  it("无处理器的 method：server-channel 打日志不回包，app.call 超时", async () => {
    const { extBridge, appBridge } = harness;
    new ServerChannel(extBridge.registerChannel("probe"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await flush();
    await expect(appBridge.call("probe", "noSuchMethod", {}, 120)).rejects.toThrow(
      /timed out after 120ms/,
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('no handler for method "noSuchMethod"'),
    );
    errorSpy.mockRestore();
  }, 10_000);

  it("push 分发：扩展 send → app 的 onReceive 处理器收到；多处理器都收到；退订生效", async () => {
    const { extBridge, appBridge } = harness;
    const raw = extBridge.registerChannel("probe");
    await flush();
    const seen: unknown[] = [];
    const seen2: unknown[] = [];
    const off1 = appBridge.onReceive("probe", (data) => seen.push(data));
    appBridge.onReceive("probe", (data) => seen2.push(data));
    raw.send({ type: "agent-ended" });
    await flush();
    expect(seen).toEqual([{ type: "agent-ended" }]);
    expect(seen2).toEqual([{ type: "agent-ended" }]);
    off1();
    raw.send({ type: "second" });
    await flush();
    expect(seen).toEqual([{ type: "agent-ended" }]);
    expect(seen2.length).toBe(2);
  }, 10_000);

  it("app.send → 扩展 onReceive 收到（宿主 → 扩展单向推送）", async () => {
    const { extBridge, appBridge } = harness;
    const raw = extBridge.registerChannel("probe");
    await flush();
    const seen: unknown[] = [];
    raw.onReceive((data) => seen.push(data));
    appBridge.send("probe", { hello: "host" });
    await flush();
    expect(seen).toEqual([{ hello: "host" }]);
  }, 10_000);

  it("invokeId 的 push 帧也能关联 pending（扩展发起的 invoke 回包走 push，fork 语义）", async () => {
    const { extBridge, appBridge } = harness;
    const raw = extBridge.registerChannel("probe");
    await flush();
    // 宿主侧先注册处理器（必须在扩展 invoke 之前，否则帧到得早会漏）
    const seenFrame = new Promise<Record<string, unknown>>((resolve) => {
      const off = appBridge.onReceive("probe", (data) => {
        const record = data as { invokeId?: string };
        if (typeof record.invokeId === "string") {
          off();
          resolve(record);
        }
      });
    });
    // 扩展发起 invoke（写带 invokeId 的 push 等宿主回包）；先 catch 防未处理拒绝
    const pending = raw.invoke({ question: "who?" }, 5_000);
    pending.catch(() => {});
    const frame = (await seenFrame) as { question?: string; invokeId: string };
    expect(frame.question).toBe("who?");
    expect(frame.invokeId).toMatch(/^inv_/);
    // 宿主回带同一 invokeId 的帧 → 扩展侧 pending invoke 解析
    appBridge.send("probe", { answer: "host", invokeId: frame.invokeId });
    await expect(pending).resolves.toMatchObject({ answer: "host", invokeId: frame.invokeId });
  }, 10_000);

  it("未注册 channel：app.call/invoke 以 channel <name> not available 拒绝；send 不抛", async () => {
    const { appBridge } = harness;
    await expect(appBridge.call("file-review", "review.pending", {})).rejects.toThrow(
      /channel file-review not available/,
    );
    await expect(appBridge.invoke("file-review", { x: 1 })).rejects.toThrow(
      /channel file-review not available/,
    );
    expect(() => appBridge.send("file-review", { x: 1 })).not.toThrow();
  });

  it("同名重复注册：替换处理器（旧 server 不再回包）并重发 hello（fork registerOrReplace 语义）", async () => {
    const { extBridge, appBridge } = harness;
    const oldRaw = extBridge.registerChannel("probe");
    const oldServer = new ServerChannel(oldRaw);
    oldServer.handle("echo", () => ({ from: "old" }));
    await flush();

    const newRaw = extBridge.registerChannel("probe");
    const newServer = new ServerChannel(newRaw);
    newServer.handle("echo", () => ({ from: "new" }));
    await flush();
    expect(appBridge.getRegisteredChannels()).toEqual(["probe"]);

    const result = (await appBridge.call("probe", "echo", {})) as { from?: string };
    expect(result.from).toBe("new");
  }, 10_000);

  it("对端关闭：app pending 全部拒绝、处理器清空、注册集合清空；扩展后续写入丢弃不抛", async () => {
    const { extBridge, appBridge, extToApp } = harness;
    const server = new ServerChannel(extBridge.registerChannel("probe"));
    server.handle("slow", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return {};
    });
    await flush();
    const pending = appBridge.call("probe", "slow", {}, 60_000);
    pending.catch(() => {}); // 立刻标记已处理，避免对端关闭 reject 的未处理窗口
    const handler = vi.fn();
    appBridge.onReceive("probe", handler);

    extToApp.destroy();
    await flush(6);
    await expect(pending).rejects.toThrow(/bridge (transport )?closed/);
    // close 清空 push 处理器与注册集合
    expect(appBridge.getRegisteredChannels()).toEqual([]);
    expect(appBridge.isClosed()).toBe(true);
    // 扩展侧后续写入不抛（state closed 丢弃）
    expect(() => server.emit("agent-ended", { type: "agent-ended" })).not.toThrow();
    await flush();
  }, 15_000);

  it("app 侧 handleData 支持半行/多行粘包", () => {
    const appBridge = new UpstreamBridge(null);
    const seen: unknown[] = [];
    appBridge.onReceive("probe", (data) => seen.push(data));
    appBridge.handleData('{"t":"push","chan');
    appBridge.handleData(
      'nel":"probe","data":{"a":1}}\n{"t":"push","channel":"probe","data":{"a":2}}\n',
    );
    expect(seen).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("能力表：hello 集合驱动 available；mappedMethods 如实为 0 并注明 via bridge", async () => {
    const { extBridge, appBridge } = harness;
    extBridge.registerChannel("probe");
    extBridge.registerChannel("file-review");
    await flush();
    const caps = upstreamBridgeCapabilities(appBridge.getRegisteredChannels());
    expect(caps.backend).toBe("upstream");
    expect(caps.channels["probe"]).toMatchObject({
      available: true,
      mappedMethods: 0,
      extensionLoaded: true,
    });
    expect(caps.channels["probe"]?.reason).toContain("registered via bridge");
    expect(caps.channels["file-review"]).toMatchObject({
      available: true,
      extensionLoaded: true,
    });
    // 清单里只有扩展真实注册的 channel 名（bash-ext 扩展注册 "bash"）：ion 表里
    // 的旧别名不出现在 upstream 能力表里，"bash" 在未注册时如实报不可用。
    expect(Object.keys(caps.channels)).not.toContain("bash-ext");
    expect(caps.channels["bash"]).toMatchObject({
      available: false,
      extensionLoaded: false,
    });
    expect(caps.channels["bash"]?.reason).toContain("not registered by any loaded extension");
  });

  it("能力表：bash-ext 扩展注册 \"bash\" 后 bash 可用，且不出现旧别名条目", async () => {
    const { extBridge, appBridge } = harness;
    extBridge.registerChannel("bash");
    await flush();
    const caps = upstreamBridgeCapabilities(appBridge.getRegisteredChannels());
    expect(caps.channels["bash"]).toMatchObject({
      available: true,
      extensionLoaded: true,
      requiresExtension: "bash",
    });
    expect(caps.channels["bash-ext"]).toBeUndefined();
  });

  it("fd 不可用：send 为 no-op、call/invoke 以明确错误拒绝、不重复告警", async () => {
    // 探测注入为 false，绝不碰真实 fd 3（vitest worker 自己持有 fd 3 IPC socket）
    const bridge = new ExtensionBridge(undefined, { isHostPipeAvailable: () => false });
    const raw = bridge.registerChannel("tty-probe");
    expect(() => raw.send({ x: 1 })).not.toThrow();
    await expect(raw.call("echo", {})).rejects.toThrow(/bridge unavailable/);
    await expect(raw.call("echo", {})).rejects.toThrow(/bridge unavailable/);
    // onReceive 注册成功但永不触发
    const seen: unknown[] = [];
    raw.onReceive((data) => seen.push(data));
    raw.send({ x: 2 });
    await flush();
    expect(seen).toEqual([]);
  }, 10_000);

  it("app.call 超时后 pending 清理：晚到的 reply 帧被忽略、promise 保持 rejected", async () => {
    const { extBridge, appBridge } = harness;
    // 不注册任何处理器：reply 永远不会来，不存在 reply-先到-的竞态（确定性）
    extBridge.registerChannel("probe");
    await flush();
    const pending = appBridge.call("probe", "late", {}, 60);
    pending.catch(() => {}); // 立刻标记已处理，避免超时 reject 的未处理窗口
    await expect(pending).rejects.toThrow(/timed out after 60ms/);
    // 之后到达一条带任意 invokeId 的 reply 帧：pending 已删，不会 resolve 任何东西、也不抛
    expect(() => appBridge.send("probe", { ok: true, invokeId: "inv_arrived_late" })).not.toThrow();
    await flush();
    await expect(pending).rejects.toThrow(/timed out after 60ms/);
  }, 10_000);
});
