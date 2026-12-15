import { describe, expect, it, vi } from "vitest";
import {
  appendLiveReply,
  createChatStreamStore,
  liveReplyHasOutput,
  liveReplyOf,
  withLiveReply,
  type LiveReply,
} from "./chat-stream-store";
import type { Message } from "@/types/chat";

const assistant: Message = { id: "a1", role: "ASSISTANT", content: "", model: "m" };

function frame(store: ReturnType<typeof createChatStreamStore>, sessionKey: string, messageId: string, chunk: string, elapsedMs = 100) {
  store.update(sessionKey, messageId, (current) => appendLiveReply(current ?? liveReplyOf(undefined), chunk, [], elapsedMs));
}

describe("appendLiveReply", () => {
  it("appends text, applies activity events and keeps the time until the first text", () => {
    let live = liveReplyOf(assistant);
    live = appendLiveReply(live, "", [{ type: "thought", id: "t1", delta: "Thinking" }], 50);
    expect(live).toEqual({ content: "", activity: [{ id: "t1", kind: "thought", text: "Thinking" }], thinkingMs: undefined });
    live = appendLiveReply(live, "Hel", [], 900);
    live = appendLiveReply(live, "lo", [], 1500);
    expect(live.content).toBe("Hello");
    expect(live.thinkingMs).toBe(900);
    expect(live.activity).toHaveLength(1);
  });

  it("keeps the image stage and freezes thinking at the first text or image", () => {
    const live = appendLiveReply(liveReplyOf(assistant), "", [], 900, true);
    expect(liveReplyHasOutput(live)).toBe(true);
    const caption = appendLiveReply(live, "Caption", [], 1200);
    const message = withLiveReply(assistant, caption);
    expect(message).toMatchObject({ isGeneratingImage: true, isImageTurn: true, thinkingMs: 900, content: "Caption" });
    expect(liveReplyOf(message)).toEqual(caption);
    const earlier = appendLiveReply(liveReplyOf(assistant), "Hi", [], 300);
    expect(appendLiveReply(earlier, "", [], 1000, true).thinkingMs).toBe(300);
  });

  it("reports output once text or a proposal arrives", () => {
    expect(liveReplyHasOutput(undefined)).toBe(false);
    expect(liveReplyHasOutput(liveReplyOf(assistant))).toBe(false);
    expect(liveReplyHasOutput({ content: "x", activity: undefined, thinkingMs: 1 })).toBe(true);
    const proposal = { content: "", activity: [{ kind: "proposal", id: "p1" }], thinkingMs: undefined } as unknown as LiveReply;
    expect(liveReplyHasOutput(proposal)).toBe(true);
  });

  it("overlays the live fields on a message without touching the rest", () => {
    const merged = withLiveReply(assistant, { content: "Done", activity: undefined, thinkingMs: 300 });
    expect(merged).toEqual({ ...assistant, content: "Done", activity: undefined, thinkingMs: 300 });
    expect(assistant.content).toBe("");
  });
});

describe("createChatStreamStore", () => {
  it("keeps a new immutable snapshot per update", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "Hel");
    const first = store.get("s1", "a1");
    frame(store, "s1", "a1", "lo");
    const second = store.get("s1", "a1");
    expect(first?.content).toBe("Hel");
    expect(second?.content).toBe("Hello");
    expect(second).not.toBe(first);
    expect(store.find("a1")).toBe(second);
    expect(store.get("other", "a1")).toBeUndefined();
  });

  it("notifies only the subscribers of the updated message", () => {
    const store = createChatStreamStore();
    const onA = vi.fn();
    const onB = vi.fn();
    const stopA = store.subscribe("a1", onA);
    store.subscribe("b1", onB);
    frame(store, "s1", "a1", "x");
    frame(store, "s1", "a1", "y");
    expect(onA).toHaveBeenCalledTimes(2);
    expect(onB).not.toHaveBeenCalled();
    frame(store, "s2", "b1", "z");
    expect(onB).toHaveBeenCalledTimes(1);
    stopA();
    frame(store, "s1", "a1", "!");
    expect(onA).toHaveBeenCalledTimes(2);
  });

  it("does not notify when the updater returns the same snapshot", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "x");
    const listener = vi.fn();
    store.subscribe("a1", listener);
    store.update("s1", "a1", (current) => current!);
    expect(listener).not.toHaveBeenCalled();
  });

  it("commits by removing the entry and notifying the subscriber", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "Answer");
    const listener = vi.fn();
    store.subscribe("a1", listener);
    expect(store.remove("other", "a1")).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
    expect(store.remove("s1", "a1")?.content).toBe("Answer");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.find("a1")).toBeUndefined();
    expect(store.get("s1", "a1")).toBeUndefined();
    expect(store.remove("s1", "a1")).toBeUndefined();
  });

  it("migrates a new chat's live replies to the saved session without changing what readers see", () => {
    const store = createChatStreamStore();
    frame(store, "__new__", "a1", "Partial");
    const before = store.find("a1");
    const listener = vi.fn();
    store.subscribe("a1", listener);
    store.migrate("__new__", "session-1");
    expect(store.get("__new__", "a1")).toBeUndefined();
    expect(store.get("session-1", "a1")).toBe(before);
    expect(store.find("a1")).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    // 移した後の差分は新しいキーで続く。
    frame(store, "session-1", "a1", " more");
    expect(store.find("a1")?.content).toBe("Partial more");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.remove("session-1", "a1")?.content).toBe("Partial more");
    // 何も無い会話・同じキーへの移動は何もしない。
    store.migrate("missing", "session-2");
    store.migrate("session-1", "session-1");
    expect(store.get("session-2", "a1")).toBeUndefined();
    expect(store.find("a1")).toBeUndefined();
  });

  it("keeps background sessions independent", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "first");
    frame(store, "s2", "b1", "second");
    expect(store.get("s1", "a1")?.content).toBe("first");
    expect(store.get("s2", "b1")?.content).toBe("second");
    // 会話のキーが違えば読めない。
    expect(store.get("s1", "b1")).toBeUndefined();
    store.remove("s1", "a1");
    expect(store.find("a1")).toBeUndefined();
    expect(store.get("s2", "b1")?.content).toBe("second");
    expect(store.find("b1")?.content).toBe("second");
  });

  it("moves an entry when the same message is updated under another session key", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "x");
    store.update("s2", "a1", (current) => current ?? { content: "fresh", activity: undefined, thinkingMs: undefined });
    expect(store.get("s1", "a1")).toBeUndefined();
    expect(store.get("s2", "a1")?.content).toBe("fresh");
    expect(store.find("a1")?.content).toBe("fresh");
  });

  it("drops listener sets when the last subscriber leaves", () => {
    const store = createChatStreamStore();
    const stop = store.subscribe("a1", () => {});
    stop();
    stop();
    expect(() => frame(store, "s1", "a1", "x")).not.toThrow();
  });
});
