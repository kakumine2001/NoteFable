import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message, StoredProposal } from "@/types/chat";

// 提案カードの本体を先読みする合図：チャットの回答の読み始め（提案は AI がツールの引数を書き上げた後に届く）と、提案を含む会話の発言（AI アシスタントの控え）。

const preload = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/lib/proposal-card-preload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proposal-card-preload")>()),
  preloadProposalCard: preload,
}));

import { hasProposalMessages } from "@/lib/proposal-card-preload";
import { readChatEventStream } from "@/lib/chat-stream";
import { fetchSessionMessages, resetPageAssistantCacheForTests } from "@/lib/page-assistant-cache";

const editProposal: Extract<StoredProposal, { kind: "proposal" }> = {
  kind: "proposal", id: "prop-1", pageId: "pg", pageTitle: "Doc", baseVersion: 1, changes: [], proposed: { title: "Doc", blocks: [] }, status: "pending",
};

describe("proposal card preload triggers", () => {
  afterEach(() => {
    preload.mockClear();
    resetPageAssistantCacheForTests();
    vi.unstubAllGlobals();
  });

  it("finds saved proposals and proposals left in a message's activity", () => {
    const plain = { id: "m1", role: "ASSISTANT", content: "Hi" } as Message;
    expect(hasProposalMessages([plain])).toBe(false);
    expect(hasProposalMessages([plain, { ...plain, proposals: [] }])).toBe(false);
    expect(hasProposalMessages([plain, { ...plain, proposals: [editProposal] }])).toBe(true);
    expect(hasProposalMessages([{ ...plain, activity: [editProposal] }])).toBe(true);
    expect(hasProposalMessages([{ ...plain, activity: [{ id: "t", kind: "tool", status: "done", name: "read_note" }] }])).toBe(false);
  });

  it("preloads the card as soon as a chat answer starts streaming, before any event arrives", async () => {
    let release!: () => void;
    const held = new ReadableStream<Uint8Array>({ start(controller) { release = () => controller.close(); } });
    expect(preload).not.toHaveBeenCalled();
    const reading = readChatEventStream(new ReadableStream({ start(controller) { controller.close(); } }), () => {});
    // サーバー（window が無い）では読まない。
    await reading;
    expect(preload).not.toHaveBeenCalled();
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true });
    const pending = readChatEventStream(held, () => {});
    expect(preload).toHaveBeenCalledTimes(1);
    release();
    await pending;
  });

  it("preloads the card when a page assistant conversation with proposals is read", async () => {
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
    const replies: Record<string, unknown> = {
      "/api/sessions/plain/messages": { messages: [{ id: "m1", role: "ASSISTANT", content: "Hi" }] },
      "/api/sessions/edits/messages": { messages: [{ id: "m2", role: "ASSISTANT", content: "Done", proposals: [editProposal] }] },
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(replies[url])));
    await expect(fetchSessionMessages("plain")).resolves.toMatchObject({ status: "ok" });
    expect(preload).not.toHaveBeenCalled();
    await expect(fetchSessionMessages("edits")).resolves.toMatchObject({ status: "ok" });
    expect(preload).toHaveBeenCalledTimes(1);
  });
});
