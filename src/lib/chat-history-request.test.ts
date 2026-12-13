import { afterEach, describe, expect, it } from "vitest";
import { pendingChatHistoryTarget, requestChatHistory, settleChatHistoryTarget, subscribeChatHistoryRequest } from "./chat-history-request";

describe("chat history requests", () => {
  afterEach(() => {
    const target = pendingChatHistoryTarget();
    if (target) settleChatHistoryTarget(target);
  });

  it("keeps a pending jump target when Find in chat asks for the whole history", () => {
    const seen: (string | null)[] = [];
    const off = subscribeChatHistoryRequest((id) => seen.push(id));
    requestChatHistory("old-message");
    // 一覧がまだ無いうちに聊天の中の検索を開いた：全部の頼みは届けるが、待っている発言の頼みは消さない。
    requestChatHistory();
    expect(seen).toEqual(["old-message", null]);
    expect(pendingChatHistoryTarget()).toBe("old-message");
    settleChatHistoryTarget("old-message");
    expect(pendingChatHistoryTarget()).toBeNull();
    off();
  });
});
