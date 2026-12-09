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

const user: Message = { id: "u1", role: "USER", content: "Hi" };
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

  it("merges live replies into the session's messages and returns the same array when there is nothing to merge", () => {
    const store = createChatStreamStore();
    const messages = [user, assistant];
    expect(store.merge("s1", messages)).toBe(messages);
    frame(store, "s1", "a1", "Answer", 700);
    const merged = store.merge("s1", messages);
    expect(merged).not.toBe(messages);
    expect(merged[0]).toBe(user);
    expect(merged[1]).toEqual({ ...assistant, content: "Answer", activity: undefined, thinkingMs: 700 });
    expect(messages[1]).toBe(assistant);
    // ほかの会話の一覧には重ねない。
    expect(store.merge("s2", messages)).toBe(messages);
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
    expect(store.hasSession("s1")).toBe(false);
    expect(store.merge("s1", [assistant])).toEqual([assistant]);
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
    expect(store.hasSession("__new__")).toBe(false);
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
    expect(store.hasSession("session-2")).toBe(false);
  });

  it("keeps background sessions independent", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "first");
    frame(store, "s2", "b1", "second");
    expect(store.hasSession("s1")).toBe(true);
    expect(store.hasSession("s2")).toBe(true);
    store.remove("s1", "a1");
    expect(store.hasSession("s1")).toBe(false);
    expect(store.get("s2", "b1")?.content).toBe("second");
    expect(store.merge("s2", [{ ...assistant, id: "b1" }])[0].content).toBe("second");
  });

  it("moves an entry when the same message is updated under another session key", () => {
    const store = createChatStreamStore();
    frame(store, "s1", "a1", "x");
    store.update("s2", "a1", (current) => current ?? { content: "fresh", activity: undefined, thinkingMs: undefined });
    expect(store.get("s1", "a1")).toBeUndefined();
    expect(store.hasSession("s1")).toBe(false);
    expect(store.get("s2", "a1")?.content).toBe("fresh");
  });

  it("drops listener sets when the last subscriber leaves", () => {
    const store = createChatStreamStore();
    const stop = store.subscribe("a1", () => {});
    stop();
    stop();
    expect(() => frame(store, "s1", "a1", "x")).not.toThrow();
  });
});
