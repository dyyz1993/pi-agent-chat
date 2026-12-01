/**
 * @vitest-environment happy-dom
 *
 * 一问一答的轮容器模式：轮里的助手卡用 `chrome="body"`——不画自己的卡头（标签 / 折叠 / 时间），头在 TurnHeader 上
 * （一个轮一个 π）；批量模式开着时选择框还得在，不然这条消息选不中。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageCard } from "../../../src/mainview/components/chat/MessageCard";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useTurnStore } from "../../../src/mainview/stores/use-turn-store";
import { useChatNavStore } from "../../../src/mainview/stores/use-chat-nav-store";
import { TurnHeader } from "../../../src/mainview/components/chat/turns/TurnHeader";
import type { ChatMessage } from "../../../src/mainview/types";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: vi.fn() },
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }),
}));

afterEach(() => {
  cleanup();
  useSessionStore.setState({ activeSessionId: null });
  useTurnStore.setState({
    selectedMessageIdsBySession: {},
    collapsedMessageIdsBySession: {},
    isMultiSelectModeBySession: {},
    selectedNavIdBySession: {},
    navAnchorBySession: {},
  });
  useChatNavStore.setState({ batchModeBySession: {} });
});

function assistantMessage(): ChatMessage {
  return {
    id: "msg-final",
    role: "assistant",
    content: [{ type: "text", text: "the final answer" }],
    timestamp: Date.UTC(2026, 11, 1, 13, 30),
    model: "mock-1",
  } as ChatMessage;
}

describe("MessageCard chrome", () => {
  it("full (default) draws the card header: select box, label, time", () => {
    const { container } = render(<MessageCard message={assistantMessage()} />);
    const card = container.querySelector('[data-msg-card-id="msg-final"]')!;
    expect(card.getAttribute("data-chrome")).toBe("full");
    expect(card.querySelector("input[type=checkbox]")).not.toBeNull();
    expect(card.textContent).toContain("the final answer");
  });

  it("body draws no header but keeps the content and the card id", () => {
    const { container } = render(<MessageCard message={assistantMessage()} chrome="body" />);
    const card = container.querySelector('[data-msg-card-id="msg-final"]')!;
    expect(card.getAttribute("data-chrome")).toBe("body");
    expect(card.querySelector("input[type=checkbox]")).toBeNull();
    expect(container.textContent).toContain("the final answer");
  });

  it("body still shows the select box once batch mode is on for the session", () => {
    useSessionStore.setState({ activeSessionId: "sess-1" });
    useChatNavStore.setState({ batchModeBySession: { "sess-1": true } });
    const { container } = render(<MessageCard message={assistantMessage()} chrome="body" />);
    expect(container.querySelector("input[type=checkbox]")).not.toBeNull();
  });
});

describe("TurnHeader", () => {
  it("always shows the π avatar and the time; status chip and process toggle only when there are any", () => {
    const done = render(
      <TurnHeader
        status={{ kind: "done" }}
        stepCount={0}
        toolCount={0}
        processExpanded={false}
        onToggleProcess={() => {}}
        timestamp={Date.UTC(2026, 11, 1, 13, 30)}
        model="mock-1"
      />,
    );
    expect(done.getByTestId("turn-avatar").textContent).toBe("π");
    expect(done.queryByTestId("turn-process-toggle")).toBeNull();
    expect(done.getByTestId("turn-header").textContent).toContain("mock-1");
    done.unmount();

    const running = render(
      <TurnHeader
        status={{ kind: "waiting", choice: true }}
        stepCount={2}
        toolCount={1}
        processExpanded={false}
        onToggleProcess={() => {}}
      />,
    );
    expect(running.getByTestId("turn-status-waiting").textContent).toContain("turn.status.waitingChoice");
    expect(running.getByTestId("turn-process-toggle").textContent).toContain("turn.process");
    expect(running.queryByTestId("turn-avatar")).not.toBeNull();
  });
});
