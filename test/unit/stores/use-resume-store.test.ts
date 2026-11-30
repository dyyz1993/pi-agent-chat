import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../../src/mainview/lib/api-client", () => ({
  apiClient: { call: vi.fn() },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { useResumeStore } from "../../../src/mainview/stores/use-resume-store";
import { apiClient } from "../../../src/mainview/lib/api-client";

const mockedCall = apiClient.call as ReturnType<typeof vi.fn>;

/** 手工控制 resolve 时机（配合在飞请求 / 回包次序的用例）。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const INTERRUPTED_STATUS = {
  supported: true,
  canContinue: true,
  interrupted: { kind: "aborted" as const, toolCalls: [], autoResumes: 0 },
};

const IDLE_STATUS = {
  supported: true,
  canContinue: false,
  interrupted: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockedCall.mockReset();
  // 只清 store 状态；模块级的代际/在飞表用「每个用例独立的 sessionId」隔离。
  useResumeStore.setState({ statusBySession: {} });
});

describe("useResumeStore", () => {
  it("refresh 成功时把 ResumeStatus 写进对应会话", async () => {
    mockedCall.mockResolvedValueOnce(INTERRUPTED_STATUS);
    await useResumeStore.getState().refresh("sess-ok");
    expect(mockedCall).toHaveBeenCalledWith("agent.getResumeStatus", { sessionId: "sess-ok" });
    expect(useResumeStore.getState().statusBySession["sess-ok"]).toEqual(INTERRUPTED_STATUS);
  });

  it("refresh 失败时安静地置为 supported:false（不发通知、不抛错）", async () => {
    mockedCall.mockRejectedValueOnce(new Error("Method not found: agent.getResumeStatus"));
    await useResumeStore.getState().refresh("sess-fail");
    expect(useResumeStore.getState().statusBySession["sess-fail"]).toEqual({
      supported: false,
      canContinue: false,
      interrupted: null,
    });
  });

  it("同一会话并发 refresh 至多一个在飞请求，过期回包不覆盖新状态", async () => {
    const first = deferred<{ supported: boolean; canContinue: boolean }>();
    const second = deferred<{ supported: boolean; canContinue: boolean }>();
    mockedCall
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const p1 = useResumeStore.getState().refresh("sess-race");
    const p2 = useResumeStore.getState().refresh("sess-race");

    // 第一个回包（已经过期）落库前被丢掉。
    first.resolve({ supported: true, canContinue: true });
    await p1;
    expect(useResumeStore.getState().statusBySession["sess-race"]).toBeUndefined();

    // 第二个回包是最新请求的结果，正常写入。
    second.resolve({ supported: true, canContinue: false });
    await p2;
    expect(useResumeStore.getState().statusBySession["sess-race"]).toEqual({
      supported: true,
      canContinue: false,
    });
    expect(mockedCall).toHaveBeenCalledTimes(2);
    // 回包全部落定后在飞表已清空：新的 refresh 能立即发起第三次请求。
    await useResumeStore.getState().refresh("sess-race");
    expect(mockedCall).toHaveBeenCalledTimes(3);
  });

  it("maybeAutoResume 每次会话打开至多发一次，新打开代际后可再发", () => {
    mockedCall.mockResolvedValue({ started: false });
    const store = useResumeStore.getState();
    store.markSessionOpened("sess-auto");
    store.maybeAutoResume("sess-auto");
    store.maybeAutoResume("sess-auto");
    expect(mockedCall).toHaveBeenCalledTimes(1);
    expect(mockedCall).toHaveBeenCalledWith("agent.autoResume", { sessionId: "sess-auto" });

    // 新的 agent.start 完成 → 打开代际重置，允许再发一次。
    store.markSessionOpened("sess-auto");
    store.maybeAutoResume("sess-auto");
    expect(mockedCall).toHaveBeenCalledTimes(2);
  });

  it("没有打开记录的会话不发 autoResume", () => {
    useResumeStore.getState().maybeAutoResume("sess-never-opened");
    expect(mockedCall).not.toHaveBeenCalled();
  });

  it("autoResume RPC 失败不影响「至多一次」记账", () => {
    mockedCall.mockRejectedValue(new Error("Method not found: agent.autoResume"));
    const store = useResumeStore.getState();
    store.markSessionOpened("sess-auto-fail");
    store.maybeAutoResume("sess-auto-fail");
    // 失败后同代际内不再重试。
    store.maybeAutoResume("sess-auto-fail");
    expect(mockedCall).toHaveBeenCalledTimes(1);
  });

  it("continueRun 乐观清掉 canContinue；started:false 时回查真实状态", async () => {
    useResumeStore.setState({
      statusBySession: { "sess-cont": INTERRUPTED_STATUS },
    });
    mockedCall.mockResolvedValueOnce({ started: false, reason: "busy" });
    mockedCall.mockResolvedValueOnce(IDLE_STATUS); // refresh 回查

    const pending = useResumeStore.getState().continueRun("sess-cont");
    // 乐观清零发生在 RPC 返回之前。
    expect(useResumeStore.getState().statusBySession["sess-cont"]?.canContinue).toBe(false);
    const result = await pending;

    expect(result).toEqual({ started: false, reason: "busy" });
    expect(mockedCall).toHaveBeenCalledWith("agent.continue", { sessionId: "sess-cont" });
    expect(mockedCall).toHaveBeenCalledWith("agent.getResumeStatus", { sessionId: "sess-cont" });
    expect(useResumeStore.getState().statusBySession["sess-cont"]).toEqual(IDLE_STATUS);
  });

  it("continueRun 成功续跑时不再回查", async () => {
    useResumeStore.setState({
      statusBySession: { "sess-cont-ok": INTERRUPTED_STATUS },
    });
    mockedCall.mockResolvedValueOnce({ started: true });

    const result = await useResumeStore.getState().continueRun("sess-cont-ok");
    expect(result).toEqual({ started: true });
    expect(mockedCall).toHaveBeenCalledTimes(1);
    expect(useResumeStore.getState().statusBySession["sess-cont-ok"]?.canContinue).toBe(false);
  });

  it("continueRun RPC 失败（如 Method not found）时安静降级并回查", async () => {
    useResumeStore.setState({
      statusBySession: { "sess-cont-err": INTERRUPTED_STATUS },
    });
    mockedCall
      .mockRejectedValueOnce(new Error("Method not found: agent.continue"))
      .mockResolvedValueOnce({ supported: false, canContinue: false, interrupted: null });

    const result = await useResumeStore.getState().continueRun("sess-cont-err");
    expect(result).toEqual({ started: false });
    expect(useResumeStore.getState().statusBySession["sess-cont-err"]).toEqual({
      supported: false,
      canContinue: false,
      interrupted: null,
    });
  });
});
