/**
 * @vitest-environment happy-dom
 *
 * 工具一行式（第 4 期 K6）：一行 = 动词 + 图标 + 目标 + 行尾状态；点开才画详情；详情里的卡头被藏掉是 CSS 的事，
 * 这里只验证结构和文案。
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRow, ThinkingRow } from "../../../src/mainview/components/chat/turns/ToolRow";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: vi.fn() },
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }),
}));

afterEach(cleanup);

describe("ToolRow", () => {
  it("collapsed shows verb + target and hides the detail; clicking the row reveals it", () => {
    const { container, getByTestId, queryByTestId } = render(
      <ToolRow
        blockId="m1-0"
        summary={{ kind: "exec", target: "print a marker string", icon: "terminal", status: "done", durationMs: 400 }}
        detail={<div data-testid="detail">mock-tool-ran</div>}
      />,
    );
    const row = getByTestId("tool-row-m1-0");
    expect(row.getAttribute("data-status")).toBe("done");
    expect(row.textContent).toContain("toolRow.verb.exec");
    expect(row.textContent).toContain("print a marker string");
    expect(row.textContent).toContain("400ms");
    expect(queryByTestId("detail")).toBeNull();
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(getByTestId("detail").textContent).toBe("mock-tool-ran");
  });

  it("failed tools are flagged in red text, running ones spin, edits show +N −N", () => {
    const failed = render(
      <ToolRow
        blockId="m2-0"
        summary={{ kind: "read", target: "shot.png", icon: "image", status: "error" }}
        detail={null}
      />,
    );
    expect(failed.getByTestId("row-status").textContent).toBe("toolRow.status.error");
    expect(failed.getByTestId("row-status").className).toContain("text-status-error");
    failed.unmount();

    const running = render(
      <ToolRow blockId="m3-0" summary={{ kind: "edit", target: "a.ts", icon: "edit", status: "running" }} detail={null} />,
    );
    expect(running.getByTestId("row-status").textContent).toBe("toolRow.status.running");
    running.unmount();

    const edited = render(
      <ToolRow
        blockId="m4-0"
        summary={{ kind: "edit", target: "a.ts", icon: "edit", status: "done" }}
        diffStats={{ additions: 11, deletions: 7 }}
        detail={null}
      />,
    );
    expect(edited.getByTestId("tool-row-m4-0").textContent).toContain("+11");
    expect(edited.getByTestId("tool-row-m4-0").textContent).toContain("−7");
  });

  it("ThinkingRow shows the verb and a one-line preview, expanding to the full card", () => {
    const { getByTestId, queryByTestId } = render(
      <ThinkingRow thinking={"先看文件，再决定。\n第二行不显示在预览里"} blockId="m5-0" detail={<div data-testid="full">全文</div>} />,
    );
    const row = getByTestId("thinking-row-m5-0");
    expect(row.textContent).toContain("toolRow.verb.think");
    expect(row.textContent).toContain("先看文件，再决定。 第二行不显示在预览里");
    expect(queryByTestId("full")).toBeNull();
    fireEvent.click(row.querySelector("button")!);
    expect(getByTestId("full").textContent).toBe("全文");
  });
});
