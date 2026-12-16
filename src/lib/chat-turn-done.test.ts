import { describe, expect, it } from "vitest";
import type { Message } from "@/types/chat";
import { applyAnswerModel, canReconcileTurnLocally, chatStreamDone, parseChatStreamDone, patchSessionsWithDone, reconcileTurnIds, SessionDonePatches, upsertChatRowWithDone, type ChatStreamDone } from "./chat-turn-done";

const base: ChatStreamDone = {
  sessionId: "s1",
  userMessageId: "cuser000000000000000000",
  assistantMessageId: "cansw000000000000000000",
  active: true,
  versions: false,
  attachments: false,
  proposals: 0,
};

describe("chatStreamDone", () => {
  it("serializes dates and drops empty values", () => {
    expect(chatStreamDone({ ...base, thinkingMs: undefined, updatedAt: new Date("2026-12-09T01:02:03.000Z"), title: undefined, icon: undefined }))
      .toEqual({ ...base, updatedAt: "2026-12-09T01:02:03.000Z" });
    expect(chatStreamDone({ ...base, thinkingMs: 0, updatedAt: null, title: "Trip", icon: "🧳" }))
      .toEqual({ ...base, thinkingMs: 0, title: "Trip", icon: "🧳" });
  });
});

describe("parseChatStreamDone", () => {
  it("round-trips the server event", () => {
    const sent = chatStreamDone({
      ...base, parentId: "root", thinkingMs: 900, model: "gpt-6-luna", reasoningEffort: "MEDIUM",
      updatedAt: new Date("2026-12-09T00:00:00.000Z"), title: "Trip", icon: "🧳",
    });
    expect(parseChatStreamDone(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
  });

  it("rejects events without the IDs and treats missing flags as needing a reload", () => {
    expect(parseChatStreamDone(null)).toBeNull();
    expect(parseChatStreamDone({ sessionId: "s1", userMessageId: "u" })).toBeNull();
    const parsed = parseChatStreamDone({ sessionId: "s1", userMessageId: "u", assistantMessageId: "a" });
    expect(parsed).toMatchObject({ active: true, versions: true, attachments: true, proposals: 1 });
    expect(canReconcileTurnLocally(parsed!, { uploads: false })).toBe(false);
  });
});

describe("canReconcileTurnLocally", () => {
  it("only skips the reload for a plain turn", () => {
    expect(canReconcileTurnLocally(base, { uploads: false })).toBe(true);
    expect(canReconcileTurnLocally(base, { uploads: true })).toBe(false);
    expect(canReconcileTurnLocally({ ...base, attachments: true }, { uploads: false })).toBe(false);
    expect(canReconcileTurnLocally({ ...base, versions: true }, { uploads: false })).toBe(false);
    expect(canReconcileTurnLocally({ ...base, proposals: 2 }, { uploads: false })).toBe(false);
    expect(canReconcileTurnLocally({ ...base, active: false }, { uploads: false })).toBe(false);
  });
});

describe("reconcileTurnIds", () => {
  const earlier: Message = { id: "cearlier0000000000000000", role: "ASSISTANT", content: "before" };
  const user: Message = { id: "local-user", role: "USER", content: "Hi", pages: [{ id: "p1", title: "Page", icon: null }] };
  const answer: Message = { id: "local-answer", role: "ASSISTANT", content: "Hello", thinkingMs: 1500 };

  const after = { ...base, parentId: earlier.id };

  it("can still display the confirmed answer model when the local parent differs", () => {
    const messages = [user, answer];
    const done = { ...after, model: "real-model", reasoningEffort: "HIGH" };
    expect(reconcileTurnIds(messages, { userId: user.id, assistantId: answer.id }, done)).toBeNull();
    expect(applyAnswerModel(messages, answer.id, done)).toEqual([user, { ...answer, model: "real-model", reasoningEffort: "HIGH" }]);
    expect(applyAnswerModel(messages, answer.id, { ...done, active: false })).toBe(messages);
  });

  it("swaps in the saved IDs but keeps the render keys and everything else", () => {
    const next = reconcileTurnIds([earlier, user, answer], { userId: user.id, assistantId: answer.id }, { ...after, thinkingMs: 1200 });
    expect(next).toEqual([
      earlier,
      { ...user, id: base.userMessageId, renderKey: "local-user" },
      { ...answer, id: base.assistantMessageId, renderKey: "local-answer", thinkingMs: 1200 },
    ]);
  });

  it("keeps an existing render key and the local thinking time when the server has none", () => {
    const next = reconcileTurnIds([{ ...user, renderKey: "k1" }, answer], { userId: user.id, assistantId: answer.id }, { ...base, parentId: "root" });
    expect(next?.[0].renderKey).toBe("k1");
    expect(next?.[1].thinkingMs).toBe(1500);
  });

  it("takes the model and reasoning level the server saved", () => {
    const sent = { ...answer, model: "gone-model", reasoningEffort: "XHIGH" };
    const next = reconcileTurnIds([earlier, user, sent], { userId: user.id, assistantId: answer.id }, { ...after, model: "gpt-6-luna", reasoningEffort: "MEDIUM" });
    expect(next?.[2]).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "MEDIUM" });
    expect(next?.[1]).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "MEDIUM" });
  });

  it("returns null when the turn is no longer shown", () => {
    expect(reconcileTurnIds([earlier, user], { userId: user.id, assistantId: answer.id }, after)).toBeNull();
  });

  it("returns null when what comes before the turn does not match the server", () => {
    const local = { userId: user.id, assistantId: answer.id };
    // 前の回が手元の ID のまま（読み直しが捨てられた）。
    const unsaved: Message = { id: "local-earlier", role: "ASSISTANT", content: "before" };
    expect(reconcileTurnIds([unsaved, user, answer], local, after)).toBeNull();
    // 別の端末で発言が増えていた（サーバーの親は手元に無い発言）。
    expect(reconcileTurnIds([earlier, user, answer], local, { ...base, parentId: "cother00000000000000000" })).toBeNull();
    // 先頭の発言なのに、手元では前に何かある。
    expect(reconcileTurnIds([earlier, user, answer], local, { ...base, parentId: "root" })).toBeNull();
    // 親が分からない。
    expect(reconcileTurnIds([earlier, user, answer], local, base)).toBeNull();
  });
});

describe("patchSessionsWithDone", () => {
  const rows = [
    { id: "s0", title: "Other", icon: null, updatedAt: "2026-12-08T00:00:00.000Z" },
    { id: "s1", title: "New chat", icon: null, updatedAt: "2026-12-07T00:00:00.000Z" },
  ];

  it("sets the title, a first AI icon and the update time of the finished chat only", () => {
    const next = patchSessionsWithDone(rows, { ...base, title: "Trip plan", icon: "🧳", updatedAt: "2026-12-09T00:00:00.000Z" });
    expect(next).toEqual([rows[0], { id: "s1", title: "Trip plan", icon: "🧳", updatedAt: "2026-12-09T00:00:00.000Z" }]);
  });

  it("never replaces an icon the chat already has and leaves the title when none is sent", () => {
    const next = patchSessionsWithDone([{ ...rows[1], title: "Mine", icon: "🍳" }], { ...base, icon: "🧳" });
    expect(next).toEqual([{ ...rows[1], title: "Mine", icon: "🍳" }]);
  });

  it("returns null when the chat is not in the list yet", () => {
    expect(patchSessionsWithDone([rows[0]], base)).toBeNull();
  });
});

describe("SessionDonePatches", () => {
  const stale = [{ id: "s1", title: "Trip", icon: null, updatedAt: "2026-12-09T00:00:00.000Z" }];
  const done = { ...base, updatedAt: "2026-12-09T00:00:05.000Z", icon: "🧳" };

  it("puts a finished turn back over a list that was read before it", () => {
    const patches = new SessionDonePatches();
    const started = patches.mark();
    patches.remember(done);
    expect(patches.reconcile(stale, started)).toEqual([{ id: "s1", title: "Trip", icon: "🧳", updatedAt: "2026-12-09T00:00:05.000Z" }]);
  });

  it("leaves lists read after the turn, or newer rows, alone", () => {
    const patches = new SessionDonePatches();
    patches.remember(done);
    const after = patches.mark();
    expect(patches.reconcile(stale, after)).toBe(stale);
    // 忘れたので、それより前に読み始めた一覧にも重ねない。
    expect(patches.reconcile(stale, 0)).toBe(stale);

    const again = new SessionDonePatches();
    const started = again.mark();
    again.remember(done);
    const newer = [{ ...stale[0], updatedAt: "2026-12-09T00:01:00.000Z" }];
    expect(again.reconcile(newer, started)).toBe(newer);
  });
});

describe("upsertChatRowWithDone", () => {
  const rows = [
    { id: "s2", title: "Newer", updatedAt: "2026-12-08T00:00:00.000Z" },
    { id: "s1", title: "Older", updatedAt: "2026-12-07T00:00:00.000Z" },
  ];

  it("moves the finished chat to the top with its new title", () => {
    expect(upsertChatRowWithDone(rows, { ...base, title: "Renamed by AI", icon: "🧳", updatedAt: "2026-12-09T00:00:00.000Z" })).toEqual([
      { id: "s1", title: "Renamed by AI", updatedAt: "2026-12-09T00:00:00.000Z" },
      rows[0],
    ]);
  });

  it("adds a chat that was just created, but only with a title and an update time", () => {
    const created = { ...base, sessionId: "s3", title: "Fresh", updatedAt: "2026-12-09T00:00:00.000Z" };
    expect(upsertChatRowWithDone(rows, created)?.[0]).toEqual({ id: "s3", title: "Fresh", updatedAt: "2026-12-09T00:00:00.000Z" });
    expect(upsertChatRowWithDone(rows, { ...created, title: undefined })).toBeNull();
    expect(upsertChatRowWithDone(rows, { ...created, updatedAt: undefined })).toBeNull();
  });
});

it("only accepts a saved, active image with an ID-bound same-origin attachment URL", () => {
  const generatedImage = { id: "cat", dataUrl: "/api/attachments/cat/image", mimeType: "image/png", modelLabel: "Nano Banana 3" };
  const sent = chatStreamDone({ ...base, updatedAt: undefined, attachments: true, generatedImage });
  expect(parseChatStreamDone(sent)?.generatedImage).toEqual(generatedImage);
  expect(parseChatStreamDone({ ...sent, active: false })?.generatedImage).toBeUndefined();
  for (const dataUrl of ["https://other.test/image", "/api/attachments/dog/image", "data:image/png;base64,..."]) {
    expect(parseChatStreamDone({ ...sent, generatedImage: { ...generatedImage, dataUrl } })?.generatedImage).toBeUndefined();
  }
});

it("reloads version metadata after a quick follow-up interrupts image sync", () => {
  const messages: Message[] = [
    { id: "image", role: "ASSISTANT", content: "", isImageTurn: true, generatedImages: [{ id: "pic", dataUrl: "/api/attachments/pic/image", mimeType: "image/png" }] },
    { id: "u", role: "USER", content: "Next" }, { id: "a", role: "ASSISTANT", content: "OK" },
  ];
  expect(reconcileTurnIds(messages, { userId: "u", assistantId: "a" }, { ...base, parentId: "image" })).toBeNull();
});
