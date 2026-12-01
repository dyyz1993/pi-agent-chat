/**
 * use-loop-store：新建任务后写进 settings.json 的列表必须**包含**新任务。
 * 2026-12-02 实测：扩展自己的 persistLoops 是空操作，store 的 create 拿创建前的旧列表去落盘，紧接着 agent.reload
 * 让扩展按 settings 重建 → 新任务当场消失（界面上一新建就没）。这里用假的 apiClient 复刻 channel 的内存语义。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopConfig } from "../../../src/shared/modules/loop-scheduler";

const state = vi.hoisted(() => ({
  loops: [] as LoopConfig[],
  persisted: null as unknown,
  calls: [] as string[],
  failCreate: null as string | null,
  removeNotFound: false,
  reloadGate: null as Promise<void> | null,
  reloadCalls: 0,
}));

vi.mock("../../../src/mainview/lib/api-client", () => ({
  apiClient: {
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push(method);
      if (method === "loop-scheduler.callChannel") {
        const m = params.method as string;
        const args = (params.args ?? {}) as Record<string, unknown>;
        if (m === "list") return { loops: state.loops, isScheduler: true }; // 真实形状：没有 ok
        if (m === "getStatus") return { type: "status", loops: [] }; // 真实形状：loops 在顶层
        if (m === "becomeScheduler") return { ok: true };
        if (m === "create") {
          if (state.failCreate) return { ok: false, error: state.failCreate };
          const loop: LoopConfig = {
            id: `loop-${state.loops.length + 1}`,
            name: String(args.name),
            cron: String(args.cron),
            prompt: String(args.prompt),
            deliverAs: (args.deliverAs as LoopConfig["deliverAs"]) ?? "followUp",
            enabled: true,
          };
          state.loops = [...state.loops, loop];
          return { ok: true, id: loop.id };
        }
        if (m === "remove") {
          // 真扩展：jobs 里没有就回 ok:false "Loop not found"（reload 重建期间会这样）
          if (state.removeNotFound || !state.loops.some((l) => l.id === args.id)) {
            return { ok: false, error: `Loop not found: ${String(args.id)}` };
          }
          state.loops = state.loops.filter((l) => l.id !== args.id);
          return { ok: true };
        }
        if (m === "toggle") {
          state.loops = state.loops.map((l) =>
            l.id === args.id ? { ...l, enabled: Boolean(args.enabled) } : l,
          );
          return { ok: true };
        }
        return { ok: true };
      }
      if (method === "agent.getSettings") return { theme: "dark" };
      if (method === "agent.setSettings") {
        state.persisted = params.settings;
        return { ok: true };
      }
      if (method === "agent.reload") {
        // 和真扩展一样：reload 后内存按 settings.json 重建；reload 本身可以被人 gate 住（模拟慢 reload）
        state.reloadCalls += 1;
        if (state.reloadGate) await state.reloadGate;
        const loops = (state.persisted as { loopScheduler?: { loops?: LoopConfig[] } })?.loopScheduler?.loops;
        if (loops) state.loops = loops;
        return { deferred: false };
      }
      return { ok: true };
    }),
  },
}));

import { useLoopStore } from "../../../src/mainview/stores/use-loop-store";

describe("useLoopStore.create", () => {
  beforeEach(() => {
    state.loops = [];
    state.persisted = null;
    state.calls = [];
    state.failCreate = null;
    state.removeNotFound = false;
    state.reloadGate = null;
    state.reloadCalls = 0;
    useLoopStore.setState({ configsBySession: {}, statusBySession: {}, loadingBySession: {} });
  });

  it("load() fills the list from the real response shapes (list has no ok; getStatus has loops on top)", async () => {
    // 2026-12-02 实测：老代码 `if (!result.ok) throw` 让 load() 永远在抛——界面上的自动化列表永远空
    state.loops = [{ id: "loop-1", name: "existing", enabled: true, cron: "0 9 * * *", prompt: "p", deliverAs: "followUp" }];
    await useLoopStore.getState().load("s1");
    expect(useLoopStore.getState().configsBySession.s1?.map((l) => l.name)).toEqual(["existing"]);
    expect(useLoopStore.getState().statusBySession.s1).toEqual([]);
    expect(useLoopStore.getState().loadingBySession.s1).toBe(false);
  });

  it("persists the list WITH the new loop, so it survives the reload that follows", async () => {
    await useLoopStore.getState().load("s1");
    await useLoopStore.getState().create("s1", {
      name: "daily logs",
      cron: "0 9 * * *",
      prompt: "check logs",
      deliverAs: "followUp",
    });

    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops).toHaveLength(1);
    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops[0].name).toBe(
      "daily logs",
    );
    // reload 之后（内存按 settings 重建）store 里仍然是 1 个
    expect(useLoopStore.getState().configsBySession.s1).toHaveLength(1);
    expect(state.loops).toHaveLength(1);
  });

  it("propagates the extension's rejection and writes nothing", async () => {
    await useLoopStore.getState().load("s1");
    state.failCreate = "无效的 cron 表达式: nope";

    await expect(
      useLoopStore.getState().create("s1", { name: "x", cron: "nope", prompt: "p" }),
    ).rejects.toThrow("无效的 cron 表达式");

    expect(state.persisted).toBeNull();
    expect(useLoopStore.getState().configsBySession.s1).toEqual([]);
  });

  it("remove / toggle keep persisting the updated list", async () => {
    await useLoopStore.getState().load("s1");
    await useLoopStore.getState().create("s1", { name: "a", cron: "0 9 * * *", prompt: "p" });
    const id = state.loops[0].id;
    await useLoopStore.getState().toggle("s1", id, false);
    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops[0].enabled).toBe(
      false,
    );
    await useLoopStore.getState().remove("s1", id);
    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops).toEqual([]);
    expect(useLoopStore.getState().configsBySession.s1).toEqual([]);
  });

  it("remove keeps persisting when the extension says 'Loop not found' (reload race)", async () => {
    await useLoopStore.getState().load("s1");
    await useLoopStore.getState().create("s1", { name: "a", cron: "0 9 * * *", prompt: "p" });
    state.removeNotFound = true; // 上一个操作的 reload 正在重建 jobs
    await useLoopStore.getState().remove("s1", state.loops[0].id);
    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops).toEqual([]);
    expect(useLoopStore.getState().configsBySession.s1).toEqual([]);
  });

  it("serializes operations per session: the next one waits for the previous reload", async () => {
    await useLoopStore.getState().load("s1");
    await useLoopStore.getState().create("s1", { name: "a", cron: "0 9 * * *", prompt: "p" });
    const id = state.loops[0].id;

    const reloadsBefore = state.reloadCalls; // create 已经 reload 过一次
    let release!: () => void;
    state.reloadGate = new Promise<void>((r) => {
      release = r;
    });
    const updatePromise = useLoopStore.getState().update("s1", id, { name: "b" });
    const removePromise = useLoopStore.getState().remove("s1", id);
    // update 已乐观改名；remove 整个排在 update 后面（连乐观更新一起等），所以此刻任务还在
    await new Promise((r) => setTimeout(r, 0));
    expect(useLoopStore.getState().configsBySession.s1?.map((l) => l.name)).toEqual(["b"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(state.reloadCalls).toBe(reloadsBefore + 1); // update 的 reload 已经发出（被 gate 住）
    expect(state.loops.map((l) => l.name)).toEqual(["a"]); // 还没重建

    release();
    await Promise.all([updatePromise, removePromise]);
    // remove 真正执行时 update 的 reload 已完成 → jobs 里有它 → 正常删除（没有撞上 not found）
    expect(state.removeNotFound).toBe(false);
    expect((state.persisted as { loopScheduler: { loops: LoopConfig[] } }).loopScheduler.loops).toEqual([]);
    expect(useLoopStore.getState().configsBySession.s1).toEqual([]);
    expect(state.reloadCalls).toBe(reloadsBefore + 2);
  });
});
