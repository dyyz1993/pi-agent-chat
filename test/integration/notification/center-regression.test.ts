import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("notification center placement", () => {
  it("keeps app notifications behind the bell instead of rendering inline toasts", () => {
    // 第 4 期 K3（照原型 v7）：聊天区顶上的工具条没了，铃铛挪到会话头（SessionHeader）；
    // 要守住的是"通知只走 NotificationCenter、不走内联 toast"，所以两份源码一起看
    const sessionHeader = readFileSync(
      join(root, "src/mainview/components/session-first/SessionHeader.tsx"),
      "utf8",
    );
    const chatPanel = readFileSync(
      join(root, "src/mainview/components/chat/ChatPanel.tsx"),
      "utf8",
    );

    expect(sessionHeader).toContain("<NotificationCenter />");
    for (const source of [sessionHeader, chatPanel]) {
      expect(source).not.toContain("InlineErrorToast");
      expect(source).not.toContain("ToastViewport");
    }
  });
});
