/**
 * @vitest-environment node
 *
 * coordinator WS RPC 的核心逻辑（src/shared/agent/coordinator-rpc.ts）：转发到 channel 的方法名 / 参数、
 * 回包整理（剥 invokeId）、扩展的"失败回包"翻成抛错。连接是假的，只记录调用。
 */
import { describe, expect, it } from "vitest";

import {
  COORDINATOR_CHANNEL_NAME,
  createCoordinatorOperations,
  normalizeCoordinatorReply,
} from "../../../src/shared/agent/coordinator-rpc";

type Call = {
  sessionId: string;
  channelName: string;
  method: string;
  params: Record<string, unknown>;
};

function makeOps(replyFor: (call: Call) => unknown = () => ({})) {
  const calls: Call[] = [];
  const ops = createCoordinatorOperations(async (sessionId, channelName, method, params) => {
    const call = { sessionId, channelName, method, params };
    calls.push(call);
    const reply = replyFor(call);
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { ops, calls };
}

describe("normalizeCoordinatorReply", () => {
  it("strips the bridge invokeId and keeps everything else", () => {
    expect(
      normalizeCoordinatorReply({ invokeId: "inv-1", sessionId: "s1", status: "started" }),
    ).toEqual({
      sessionId: "s1",
      status: "started",
    });
    expect(normalizeCoordinatorReply({ tasks: [] })).toEqual({ tasks: [] });
  });

  it("passes non-objects through untouched (shape errors are reported by the callers)", () => {
    expect(normalizeCoordinatorReply(null)).toBeNull();
    expect(normalizeCoordinatorReply("x")).toBe("x");
    expect(normalizeCoordinatorReply([1])).toEqual([1]);
  });
});

describe("createCoordinatorOperations.delegate", () => {
  it("forwards to channel coordinator / session_delegate with agent winning over agentName", async () => {
    const { ops, calls } = makeOps(() => ({
      invokeId: "i",
      sessionId: "child-1",
      status: "started",
    }));
    const result = await ops.delegate({
      sessionId: "parent-1",
      task: "do the thing",
      title: "Thing",
      agentName: "reviewer",
      model: "mock/mock-1",
      replyMode: "followUp",
      projectPath: "/tmp/p",
      timeoutMs: 60_000,
    });
    expect(result).toEqual({ sessionId: "child-1", status: "started" });
    expect(calls).toEqual([
      {
        sessionId: "parent-1",
        channelName: COORDINATOR_CHANNEL_NAME,
        method: "session_delegate",
        params: {
          task: "do the thing",
          title: "Thing",
          agent: "reviewer",
          model: "mock/mock-1",
          replyMode: "followUp",
          projectPath: "/tmp/p",
          timeoutMs: 60_000,
        },
      },
    ]);
  });

  it("agent takes precedence over agentName; optional fields are undefined (dropped on the wire)", async () => {
    const { ops, calls } = makeOps(() => ({ sessionId: "child-2", status: "already_running" }));
    const result = await ops.delegate({
      sessionId: "p",
      task: "t",
      agent: "builder",
      agentName: "reviewer",
    });
    expect(result).toEqual({ sessionId: "child-2", status: "already_running" });
    expect(calls[0].params).toEqual({
      task: "t",
      title: undefined,
      agent: "builder",
      model: undefined,
      replyMode: undefined,
      projectPath: undefined,
      timeoutMs: undefined,
    });
    expect(JSON.stringify(calls[0].params)).toBe('{"task":"t","agent":"builder"}');
  });

  it("turns the extension's error reply into a thrown error instead of a result-looking object", async () => {
    const errored = makeOps(() => ({
      sessionId: "error-123",
      status: "already_running",
      error: "boom",
    }));
    await expect(errored.ops.delegate({ sessionId: "p", task: "t" })).rejects.toThrow(
      "委派失败：boom",
    );

    const noId = makeOps(() => ({ sessionId: "error-123", status: "already_running" }));
    await expect(noId.ops.delegate({ sessionId: "p", task: "t" })).rejects.toThrow(
      "没有返回会话 id",
    );

    const garbage = makeOps(() => "nope");
    await expect(garbage.ops.delegate({ sessionId: "p", task: "t" })).rejects.toThrow(
      "回包不是对象",
    );
  });

  it("propagates channel failures (extension not loaded / unavailable) untouched", async () => {
    const { ops } = makeOps(() => new Error("channel coordinator not available"));
    await expect(ops.delegate({ sessionId: "p", task: "t" })).rejects.toThrow(
      "channel coordinator not available",
    );
  });
});

describe("createCoordinatorOperations.delegateSend / delegateStatus / delegateList", () => {
  it("delegateSend forwards target + message + mode and normalizes the reply", async () => {
    const sent = makeOps(() => ({ invokeId: "i", delivered: true, targetStatus: "active" }));
    expect(
      await sent.ops.delegateSend({
        sessionId: "p",
        targetSessionId: "c",
        message: "ping",
        mode: "steer",
      }),
    ).toEqual({
      delivered: true,
      targetStatus: "active",
    });
    expect(sent.calls[0]).toMatchObject({
      channelName: "coordinator",
      method: "session_delegate_send",
    });
    expect(sent.calls[0].params).toEqual({ targetSessionId: "c", message: "ping", mode: "steer" });

    const gone = makeOps(() => ({
      delivered: false,
      targetStatus: "not_found",
      notFoundReason: "session_file_missing",
    }));
    expect(
      await gone.ops.delegateSend({ sessionId: "p", targetSessionId: "c", message: "ping" }),
    ).toEqual({
      delivered: false,
      targetStatus: "not_found",
      notFoundReason: "session_file_missing",
    });

    const weird = makeOps(() => ({
      delivered: "yes",
      targetStatus: "something",
      notFoundReason: "zzz",
    }));
    expect(
      await weird.ops.delegateSend({ sessionId: "p", targetSessionId: "c", message: "x" }),
    ).toEqual({
      delivered: false,
      targetStatus: "started",
    });
  });

  it("delegateStatus passes the delegate's id under the extension's param name (sessionId)", async () => {
    const status = makeOps(() => ({
      invokeId: "i",
      task: { sessionId: "c", status: "idle" },
      status: "idle",
      detail: { phase: "x" },
    }));
    expect(await status.ops.delegateStatus({ sessionId: "p", targetSessionId: "c" })).toEqual({
      task: { sessionId: "c", status: "idle" },
      status: "idle",
      detail: { phase: "x" },
    });
    expect(status.calls[0]).toMatchObject({ sessionId: "p", method: "session_delegate_status" });
    expect(status.calls[0].params).toEqual({ sessionId: "c" });

    const broken = makeOps(() => 42);
    await expect(
      broken.ops.delegateStatus({ sessionId: "p", targetSessionId: "c" }),
    ).rejects.toThrow("回包不是对象");
  });

  it("delegateList calls the channel with no params and always returns a tasks array", async () => {
    const listed = makeOps(() => ({ invokeId: "i", tasks: [{ sessionId: "c" }] }));
    expect(await listed.ops.delegateList({ sessionId: "p" })).toEqual({
      tasks: [{ sessionId: "c" }],
    });
    expect(listed.calls[0]).toMatchObject({
      sessionId: "p",
      method: "session_delegate_list",
      params: {},
    });

    const empty = makeOps(() => ({ tasks: "nope" }));
    expect(await empty.ops.delegateList({ sessionId: "p" })).toEqual({ tasks: [] });
  });
});
