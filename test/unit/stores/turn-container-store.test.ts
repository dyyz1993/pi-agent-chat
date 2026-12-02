import { beforeEach, describe, expect, it } from "vitest";
import { PROCESS_PAGE_SIZE, useTurnContainerStore } from "../../../src/mainview/stores/use-turn-container-store";

describe("useTurnContainerStore · process paging", () => {
  beforeEach(() => {
    useTurnContainerStore.setState({ stepLimitByKey: {}, expandedProcessBySession: {} });
  });

  it("a turn shows PROCESS_PAGE_SIZE steps first and one more page per moreSteps(), independently per session", () => {
    expect(PROCESS_PAGE_SIZE).toBe(10);
    expect(useTurnContainerStore.getState().stepLimit("s1", "t1")).toBe(10);
    useTurnContainerStore.getState().moreSteps("s1", "t1");
    useTurnContainerStore.getState().moreSteps("s1", "t1");
    expect(useTurnContainerStore.getState().stepLimit("s1", "t1")).toBe(30);
    // 别的轮 / 别的会话不受影响
    expect(useTurnContainerStore.getState().stepLimit("s1", "t2")).toBe(10);
    expect(useTurnContainerStore.getState().stepLimit("s2", "t1")).toBe(10);
  });
});
