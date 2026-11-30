/**
 * @vitest-environment happy-dom
 *
 * 「已继续」胶囊在界面上的最后一跳：`role: "custom"` + `run_resume` 块的消息要渲染成
 * RunResumeCard。MessageCard 自己有一份"custom 块是否全部隐藏"的清单——漏了 run_resume
 * 的话整条消息被当成全隐藏直接 return null（2026-11-30 验收实测：数据到了前端，胶囊不显示）。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageCard } from "../../../src/mainview/components/chat/MessageCard";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useTurnStore } from "../../../src/mainview/stores/use-turn-store";
import type { ChatMessage } from "../../../src/mainview/types";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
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
});

function runResumeMessage(data: Record<string, unknown>): ChatMessage {
  return {
    id: "msg-run-resume",
    role: "custom",
    content: [{ type: "custom", customType: "run_resume", data }],
    timestamp: Date.now(),
  } as ChatMessage;
}

describe("MessageCard — run_resume rendering", () => {
  it("renders the Resumed pill for a manual continue after a user stop", () => {
    useSessionStore.setState({ activeSessionId: "sess-1" });

    const { container } = render(
      <MessageCard
        message={runResumeMessage({ trigger: "manual", kind: "aborted", toolCalls: [] })}
      />,
    );

    expect(container.textContent).toContain("resume.titleManual");
    expect(container.textContent).toContain("resume.reasonAborted");
    expect(container.querySelector('[data-msg-card-id="msg-run-resume"]')).not.toBeNull();
  });

  it("renders the automatic variant with the crash reason", () => {
    useSessionStore.setState({ activeSessionId: "sess-1" });

    const { container } = render(
      <MessageCard message={runResumeMessage({ trigger: "auto", kind: "crash", toolCalls: [] })} />,
    );

    expect(container.textContent).toContain("resume.titleAuto");
    expect(container.textContent).toContain("resume.reasonCrash");
  });
});
