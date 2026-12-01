/**
 * @vitest-environment happy-dom
 *
 * 自动化面板的渲染冒烟：列表行（状态 / 周期 / 次数）、新建表单（校验 → create）、暂停 / 启用、删除要确认。
 * store 是真的（use-loop-store），RPC 走 mock 的 channel 语义（内存列表）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopConfig } from "../../../src/shared/modules/loop-scheduler";

const mockApiCall = vi.fn();

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: (ns?: string | string[]) => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.includes(":")
        ? key
        : `${Array.isArray(ns) ? ns[0] : (ns ?? "common")}:${key}${vars ? `:${JSON.stringify(vars)}` : ""}`,
  }),
}));

vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  return {
    ...actual,
    apiClient: {
      ...actual.apiClient,
      call: (...args: unknown[]) => mockApiCall(...args),
    },
  };
});

import { AutomationsPanel } from "../../../src/mainview/components/automations/AutomationsPanel";
import { useLoopStore } from "../../../src/mainview/stores/use-loop-store";

let loops: LoopConfig[];
let failToggle: string | null;

function installChannel() {
  mockApiCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method !== "loop-scheduler.callChannel") return { ok: true };
    const args = (params.args ?? {}) as Record<string, unknown>;
    switch (params.method) {
      case "list":
        // 真实形状（extensions/loop-scheduler/contract.ts）：没有 ok 字段
        return { loops, isScheduler: true };
      case "getStatus":
        // 真实形状：{ type:"status", loops } ——loops 在顶层
        return {
          type: "status",
          loops: loops.map((l, i) => ({
            id: l.id,
            isRunning: false,
            lastRun: i === 0 ? 1_700_000_000_000 : null,
            nextRun: i === 0 ? 1_700_000_600_000 : null,
            runCount: i === 0 ? 3 : 0,
            lastError: i === 1 ? "boom" : null,
          })),
        };
      case "create": {
        const loop: LoopConfig = {
          id: `loop-${loops.length + 1}`,
          name: String(args.name),
          cron: String(args.cron),
          prompt: String(args.prompt),
          deliverAs: (args.deliverAs as LoopConfig["deliverAs"]) ?? "followUp",
          enabled: true,
        };
        loops = [...loops, loop];
        return { ok: true, id: loop.id };
      }
      case "toggle":
        if (failToggle) return { ok: false, error: failToggle };
        loops = loops.map((l) => (l.id === args.id ? { ...l, enabled: Boolean(args.enabled) } : l));
        return { ok: true };
      case "remove":
        loops = loops.filter((l) => l.id !== args.id);
        return { ok: true };
      default:
        return { ok: true };
    }
  });
}

describe("AutomationsPanel", () => {
  beforeEach(() => {
    loops = [];
    failToggle = null;
    mockApiCall.mockReset();
    installChannel();
    useLoopStore.setState({ configsBySession: {}, statusBySession: {}, loadingBySession: {} });
  });
  afterEach(cleanup);

  it("lists loops with schedule, run count, next/last and the status badge", async () => {
    loops = [
      { id: "loop-1", name: "daily logs", enabled: true, cron: "0 9 * * *", prompt: "p", deliverAs: "followUp" },
      { id: "loop-2", name: "broken", enabled: true, cron: "*/5 * * * *", prompt: "p", deliverAs: "steer" },
      { id: "loop-3", name: "paused one", enabled: false, cron: "0 * * * *", prompt: "p", deliverAs: "followUp" },
    ];
    render(<AutomationsPanel carrierSessionId="s1" />);
    await waitFor(() => expect(screen.getByTestId("automation-panel-row-loop-1")).toBeTruthy());
    const row = screen.getByTestId("automation-panel-row-loop-1");
    expect(row.textContent).toContain("daily logs");
    expect(row.textContent).toContain("home:automation.cron.daily");
    expect(row.textContent).toContain("home:automation.runs");
    expect(row.getAttribute("data-state")).toBe("ok");
    expect(screen.getByTestId("automation-panel-row-loop-2").getAttribute("data-state")).toBe("fail");
    expect(screen.getByTestId("automation-panel-row-loop-3").getAttribute("data-state")).toBe("off");
  });

  it("validates the form, then creates through the store and shows the new row", async () => {
    render(<AutomationsPanel carrierSessionId="s1" />);
    await waitFor(() => expect(screen.getByTestId("automation-panel")).toBeTruthy());
    fireEvent.click(screen.getByTestId("automation-new"));
    const form = screen.getByTestId("automation-form");
    expect(form).toBeTruthy();

    fireEvent.click(screen.getByTestId("automation-form-save"));
    expect(screen.getByTestId("automation-form-error").textContent).toContain("home:automation.form.nameRequired");

    fireEvent.change(screen.getByTestId("automation-form-name"), { target: { value: "nightly check" } });
    fireEvent.click(screen.getByTestId("automation-preset-hourly"));
    fireEvent.change(screen.getByTestId("automation-form-prompt"), { target: { value: "check the logs" } });
    fireEvent.click(screen.getByTestId("automation-form-deliver-steer"));
    fireEvent.click(screen.getByTestId("automation-form-save"));

    await waitFor(() => expect(screen.getByTestId("automation-panel-row-loop-1")).toBeTruthy());
    const create = mockApiCall.mock.calls.find(
      (c) => c[0] === "loop-scheduler.callChannel" && (c[1] as { method: string }).method === "create",
    );
    expect((create![1] as { args: Record<string, unknown> }).args).toEqual({
      name: "nightly check",
      cron: "0 * * * *",
      prompt: "check the logs",
      deliverAs: "steer",
    });
    expect(screen.queryByTestId("automation-form")).toBeNull();
    expect(screen.getByTestId("automation-panel-row-loop-1").textContent).toContain("home:automation.deliver.steer");
  });

  it("toggles and deletes (with confirmation) through the store", async () => {
    loops = [{ id: "loop-1", name: "x", enabled: true, cron: "0 9 * * *", prompt: "p", deliverAs: "followUp" }];
    render(<AutomationsPanel carrierSessionId="s1" />);
    await waitFor(() => expect(screen.getByTestId("automation-panel-row-loop-1")).toBeTruthy());

    fireEvent.click(screen.getByTestId("automation-panel-toggle-loop-1"));
    await waitFor(() =>
      expect(useLoopStore.getState().configsBySession.s1?.[0].enabled).toBe(false),
    );
    expect(screen.getByTestId("automation-panel-row-loop-1").getAttribute("data-state")).toBe("off");

    fireEvent.click(screen.getByTestId("automation-panel-delete-loop-1"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "common:delete" }));
    await waitFor(() => expect(screen.queryByTestId("automation-panel-row-loop-1")).toBeNull());
    expect(loops).toEqual([]);
  });

  it("explains that a session is needed when there is none", () => {
    render(<AutomationsPanel carrierSessionId={null} />);
    expect(screen.getByTestId("automation-panel").textContent).toContain("home:automation.noSession");
    expect((screen.getByTestId("automation-new") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a rejected row action instead of failing silently", async () => {
    loops = [{ id: "loop-1", name: "x", enabled: true, cron: "0 9 * * *", prompt: "p", deliverAs: "followUp" }];
    failToggle = "Loop not found: loop-1";
    render(<AutomationsPanel carrierSessionId="s1" />);
    await waitFor(() => expect(screen.getByTestId("automation-panel-row-loop-1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("automation-panel-toggle-loop-1"));
    await waitFor(() => expect(screen.getByTestId("automation-panel-error-banner").textContent).toContain("Loop not found"));
  });
});
