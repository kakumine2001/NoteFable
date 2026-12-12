import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTitle } from "@/app/api/chat/wire";
import { draftMessagesKey, getMessagesKey, isDraftMessagesKey, NEW_SESSION_MESSAGES_KEY } from "./helpers";
import { acceptedDraftSession, appendChatTarget, DraftKeys, placeholderChatTitle, updateDraftChatUrl } from "./new-chat-draft";

describe("new chat draft keys", () => {
  it("keeps the same key while the draft is unused", () => {
    const keys = new DraftKeys();
    expect(keys.current).toBe(NEW_SESSION_MESSAGES_KEY);
    expect(keys.renew(() => false)).toBe(false);
    expect(keys.current).toBe(NEW_SESSION_MESSAGES_KEY);
  });

  it("hands out a fresh key when the current draft still waits for its first send", () => {
    const keys = new DraftKeys();
    const pending = new Set([NEW_SESSION_MESSAGES_KEY]);
    expect(keys.renew((key) => pending.has(key))).toBe(true);
    expect(keys.current).toBe(draftMessagesKey(1));
    expect(keys.current).not.toBe(NEW_SESSION_MESSAGES_KEY);
    pending.add(keys.current);
    expect(keys.renew((key) => pending.has(key))).toBe(true);
    expect(new Set([NEW_SESSION_MESSAGES_KEY, draftMessagesKey(1), keys.current]).size).toBe(3);
  });

  it("recognizes every draft key and never a chat id", () => {
    expect(isDraftMessagesKey(NEW_SESSION_MESSAGES_KEY)).toBe(true);
    expect(isDraftMessagesKey(draftMessagesKey(0))).toBe(true);
    expect(isDraftMessagesKey(draftMessagesKey(3))).toBe(true);
    expect(isDraftMessagesKey("cm1sessionid")).toBe(false);
    expect(getMessagesKey(null, draftMessagesKey(2))).toBe(draftMessagesKey(2));
    expect(getMessagesKey("cm1sessionid", draftMessagesKey(2))).toBe("cm1sessionid");
  });
});

describe("chat request target", () => {
  it("sends only the chat id for an existing chat, even when a project is known", () => {
    const body = new FormData();
    appendChatTarget(body, { sessionId: "s1", projectId: "p1" });
    expect(body.get("sessionId")).toBe("s1");
    expect(body.has("projectId")).toBe(false);
  });

  it("sends the project, and no chat id, for the first send of a project draft", () => {
    const body = new FormData();
    appendChatTarget(body, { sessionId: null, projectId: "p1" });
    expect(body.has("sessionId")).toBe(false);
    expect(body.get("projectId")).toBe("p1");
  });

  it("sends neither for a plain new chat", () => {
    const body = new FormData();
    appendChatTarget(body, { sessionId: null, projectId: null });
    expect([...body.keys()]).toEqual([]);
  });
});

describe("accepted draft row", () => {
  it("uses the same title rule as the server", () => {
    for (const message of ["Hello", "  many   spaces\nand lines  ", "x".repeat(60), "", "> quoted line\n\nThe question"]) {
      expect(placeholderChatTitle(message)).toBe(makeTitle(message));
    }
  });

  it("is an unpinned, most recent row in the draft's project", () => {
    const now = new Date("2026-12-12T00:00:00.000Z");
    expect(acceptedDraftSession("s1", "Hello", "p1", now)).toEqual({
      id: "s1", title: "Hello", icon: null, pinned: false, position: 0, projectId: "p1",
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    expect(acceptedDraftSession("s2", "Hi", null, now).projectId).toBeNull();
  });
});

// 画面の組み立て全体を描くテストの仕組みはこのリポジトリに無いので、送信の要所が下書きの流れを通ることを本文で確かめる。
describe("workspace page new chat path", () => {
  const page = readFileSync(path.join(process.cwd(), "src/app/[locale]/app/page.tsx"), "utf8");

  it("never creates an empty chat: New chat and the first send make no POST /api/sessions", () => {
    expect(page).not.toMatch(/fetch\(\s*["'`]\/api\/sessions["'`]\s*,\s*\{\s*method:\s*["']POST/);
    expect(page).not.toContain("createEmptySession");
  });

  it("sends the draft's project with the first chat and image request", () => {
    const targets = page.match(/appendChatTarget\((\w+), \{ sessionId: requestSessionId, projectId: newChatProjectId \}\)/g) ?? [];
    expect(targets).toHaveLength(2);
    expect(page).not.toContain('if (requestSessionId) body.append("sessionId", requestSessionId);');
    expect(page).not.toContain('if (requestSessionId) imageBody.append("sessionId", requestSessionId);');
  });

  it("adopts the chat id from the server and restores a refused first send", () => {
    expect(page).toContain("onSessionKey: adoptSessionKey");
    expect(page).toContain("adoptSessionKey(event.sessionId)");
    expect(page).toContain("if (isDraftMessagesKey(requestSessionKey)) void loadSessions();");
    expect(page).toContain("if (shouldRestoreSend(error)) {");
  });
});

describe("links for accepted drafts", () => {
  it("updates the foreground chat and removes the id when leaving without losing other parameters", () => {
    const created = new Set(["one", "two"]);
    const url = new URL("https://example.test/app?lang=en");
    expect(updateDraftChatUrl(url, "one", created)).toBe(true);
    expect(url.searchParams.get("chat")).toBe("one");
    expect(updateDraftChatUrl(url, "two", created)).toBe(true);
    expect(url.searchParams.get("chat")).toBe("two");
    expect(updateDraftChatUrl(url, null, created)).toBe(true);
    expect(url.search).toBe("?lang=en");
  });

  it("leaves incoming chat links and note navigation to their owners", () => {
    for (const search of ["?chat=other&message=here", "?view=pages&page=abc"]) {
      const url = new URL("https://example.test/app" + search);
      expect(updateDraftChatUrl(url, "first", new Set(["first"]))).toBe(false);
      expect(url.search).toBe(search);
    }
  });
});
