import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findPage: vi.fn(), findPages: vi.fn(), findGroup: vi.fn(), consume: vi.fn(), refund: vi.fn(), generate: vi.fn(), create: vi.fn(), embed: vi.fn(), readCanvas: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine", googleSub: null }) }));
vi.mock("@/lib/canvas-store", () => ({ readCanvasData: mocks.readCanvas }));
vi.mock("@/lib/prisma", () => ({ prisma: { notePage: { findFirst: mocks.findPage, findMany: mocks.findPages }, chatProject: { findFirst: mocks.findGroup } } }));
vi.mock("@/lib/usage-limits", () => ({
  clientNetworkKey: () => null,
  consumeUsage: mocks.consume,
  refundUsage: mocks.refund,
  usageLimitResponse: (result: { message: string }) => Response.json({ error: result.message, code: "usage_limit" }, { status: 429 }),
}));
vi.mock("@/lib/one-shot-model", async (importOriginal) => ({ ...(await importOriginal<object>()), generateOneShotText: mocks.generate }));
vi.mock("@/lib/note-create", () => ({ createCanvasPage: mocks.create }));
vi.mock("@/lib/note-embeddings", () => ({ scheduleNoteEmbeddingSync: mocks.embed }));
import { NoteValidationError } from "@/lib/note-document";
import { aiRequestPageId } from "@/lib/page-ai/one-shot";
import { deckInstructions } from "@/lib/slides/ai-prompt";
import { maxDuration, POST } from "./route";

const ticket = { buckets: [{ key: "user:mine", kind: "chat", day: "2026-11-26" }] };
const requestId = "req-0123456789";
const outline = { title: "光合作用", slides: [{ title: "光反应", points: ["类囊体"] }, { title: "暗反应", points: ["基质"] }] };
const REPLY = "@@@SLIDE 光反应\n@@@BODY\n- 类囊体\n- $ATP$\n@@@NOTES\n先讲光反应。\n@@@SLIDE 暗反应\n@@@BODY\n- 基质\n@@@NOTES\n\n@@@END";
const topicBody = { source: { type: "topic", topic: "光合作用" }, outline, options: { theme: { id: "tech", mode: "dark" } }, model: "claude-haiku-5-5", clientRequestId: requestId };
const noteBody = { source: { type: "notes", pageIds: ["cnote1"] }, outline, clientRequestId: requestId };

function post(body: unknown) {
  return POST(new Request("https://notefable.example/api/pages/slides/deck", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
}

describe("POST /api/pages/slides/deck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findPage.mockReset().mockResolvedValue(null);
    mocks.findGroup.mockReset().mockResolvedValue(null);
    mocks.readCanvas.mockReset().mockResolvedValue(null);
    mocks.findPages.mockResolvedValue([{ id: "cnote1", kind: "note", title: "光合作用笔记", blocks: [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "光反应和暗反应", styles: {} }], children: [] }] }]);
    mocks.consume.mockResolvedValue({ ok: true, ticket });
    mocks.generate.mockResolvedValue({ text: REPLY, cutOff: false });
    mocks.create.mockReset().mockImplementation(async (_user: string, _kind: string, input: { title: string }, options: { id: string; parentId: string | null }) => ({
      page: { id: options.id, kind: "slides", title: input.title, parentId: options.parentId, position: 0, icon: null, version: 0, projectId: null, groupId: null, aiUpdatedAt: new Date(), blocks: [] },
      data: {},
    }));
  });

  it("writes the confirmed outline into one new slides page marked as AI content", async () => {
    expect(maxDuration).toBe(300);
    const response = await post(topicBody);
    expect(response.status).toBe(201);
    const body = await response.json();
    const id = aiRequestPageId("mine", "slides", requestId);
    expect(body.page).toMatchObject({ id, kind: "slides", title: "光合作用", parentId: null });
    expect(body.page).not.toHaveProperty("blocks");
    expect(body).not.toHaveProperty("partial");
    expect(mocks.consume).toHaveBeenCalledWith({ id: "mine", googleSub: null }, "chat", null);
    const call = mocks.generate.mock.calls[0][0];
    expect(call).toMatchObject({ provider: "anthropic", instructions: deckInstructions("topic"), maxOutputTokens: 32_000 });
    expect(call.input).toContain("<outline>\n# 光合作用\n## 光反应\n- 类囊体\n## 暗反应\n- 基质\n</outline>");
    const [userId, kind, input, options] = mocks.create.mock.calls[0];
    expect([userId, kind]).toEqual(["mine", "slides"]);
    expect(options).toEqual({ ai: true, id, parentId: null, groupId: null });
    expect(input.data.theme).toEqual({ id: "tech", mode: "dark" });
    expect(input.data.slides).toHaveLength(3);
    expect(input.data.slides[1].notes).toBe("先讲光反应。");
    expect(mocks.embed).toHaveBeenCalledWith("mine", [id]);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("places slides from one note under that note, and otherwise where the request says", async () => {
    expect((await post(noteBody)).status).toBe(201);
    expect(mocks.create.mock.calls[0][3]).toMatchObject({ parentId: "cnote1", groupId: null });
    expect(mocks.generate.mock.calls[0][0].input).toMatch(/<<<page-content [0-9a-f]{12}>>>\n光反应和暗反应\n<<<end page-content/);
    // replay findFirst -> null, parentId pre-check -> found
    mocks.findPage.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "cother" });
    expect((await post({ ...noteBody, parentId: "cother", clientRequestId: "req-aaaaaaaaaa" })).status).toBe(201);
    expect(mocks.create.mock.calls[1][3]).toMatchObject({ parentId: "cother" });
    mocks.findGroup.mockResolvedValueOnce({ id: "cgroup1" });
    expect((await post({ ...topicBody, groupId: "cgroup1", clientRequestId: "req-bbbbbbbbbb" })).status).toBe(201);
    expect(mocks.create.mock.calls[2][3]).toMatchObject({ parentId: null, groupId: "cgroup1" });
  });

  it("rejects missing parentId or groupId with 404 before charging usage or calling the model", async () => {
    mocks.findPage.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const badParent = await post({ ...topicBody, parentId: "cmissingparent", clientRequestId: "req-parent404" });
    expect(badParent.status).toBe(404);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();

    mocks.findGroup.mockResolvedValueOnce(null);
    const badGroup = await post({ ...topicBody, groupId: "cmissinggroup", clientRequestId: "req-group404" });
    expect(badGroup.status).toBe(404);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("returns the page made for the same request without generating or counting again", async () => {
    mocks.findPage.mockResolvedValueOnce({ id: "cexisting", kind: "slides", title: "Old", deletedAt: null });
    const response = await post(noteBody);
    expect(response.status).toBe(200);
    expect((await response.json()).page).toMatchObject({ id: "cexisting" });
    expect(mocks.findPage.mock.calls[0][0].where).toEqual({ id: aiRequestPageId("mine", "slides", requestId), userId: "mine" });
    // 材料は読む前に返す。
    expect(mocks.findPages).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("does not hand back slides from the same request that are now in the trash", async () => {
    mocks.findPage.mockResolvedValueOnce({ id: "cexisting", deletedAt: new Date() });
    const response = await post(topicBody);
    expect([response.status, (await response.json()).error]).toEqual([404, "These slides were moved to the trash."]);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it("returns the page created by a request that arrived at the same time, and refunds this one", async () => {
    mocks.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    mocks.findPage.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "cother", deletedAt: null });
    const response = await post(topicBody);
    expect(response.status).toBe(200);
    expect((await response.json()).page).toMatchObject({ id: "cother" });
    expect(mocks.refund).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an upstream error", () => mocks.generate.mockRejectedValue(new Error("boom"))],
    ["a reply cut off by the output limit with too little left", () => mocks.generate.mockResolvedValue({ text: REPLY.slice(0, REPLY.indexOf("@@@SLIDE 暗反应") + 20), cutOff: true })],
    ["a reply without the end marker", () => mocks.generate.mockResolvedValue({ text: REPLY.replace("@@@END", ""), cutOff: false })],
    ["a reply with a slide missing", () => mocks.generate.mockResolvedValue({ text: "@@@SLIDE 光反应\n@@@BODY\nx\n@@@END", cutOff: false })],
  ])("refunds after %s", async (_name, arrange) => {
    arrange();
    const response = await post(topicBody);
    expect([response.status, (await response.json()).error]).toEqual([502, "Could not generate slides. Try again."]);
    expect(mocks.refund).toHaveBeenCalledWith(ticket);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  describe("salvaging a long deck", () => {
    const longOutline = { title: "Deck", slides: Array.from({ length: 5 }, (_, i) => ({ title: `Topic ${i + 1}`, points: [`point ${i + 1}`] })) };
    const block = (i: number) => `@@@SLIDE Topic ${i}\n@@@BODY\n- body ${i}\n@@@NOTES\nnotes ${i}`;
    const cutReply = `${[1, 2, 3, 4].map(block).join("\n")}\n@@@SLIDE Topic 5\n@@@BODY\n- half`;
    const slideTexts = () => {
      const slides = mocks.create.mock.calls[0][2].data.slides as { notes?: string; elements: { doc?: { content?: { content?: { content?: { text?: string }[] }[] }[] } }[] }[];
      return slides.map((slide) => JSON.stringify(slide.elements));
    };

    it("keeps the complete slides of a cut-off reply and asks once more for the missing ones only", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mocks.generate
        .mockResolvedValueOnce({ text: cutReply, cutOff: true })
        .mockResolvedValueOnce({ text: `${block(5)}\n@@@END`, cutOff: false });
      const response = await post({ ...topicBody, outline: longOutline });
      expect(response.status).toBe(201);
      expect(await response.json()).not.toHaveProperty("partial");
      expect(mocks.generate).toHaveBeenCalledTimes(2);
      const retry = mocks.generate.mock.calls[1][0];
      expect(retry.input).toContain("<outline>\n# Deck\n## Topic 5\n- point 5\n</outline>");
      expect(retry.input).toContain("Number of slides: exactly 1.");
      expect(slideTexts().slice(1).map((text) => /body (\d)/.exec(text)?.[1])).toEqual(["1", "2", "3", "4", "5"]);
      const line = String(warn.mock.calls.find(([value]) => String(value).includes("deck_parse.salvaged"))?.[0]);
      expect(JSON.parse(line)).toMatchObject({ evt: "deck_parse.salvaged", code: "cut_off", counts: { blocks: 4, outlineSlides: 5, missing: 1, extra: 0, repaired: 1, drafts: 0 } });
      expect(line).not.toContain("Topic");
      expect(mocks.refund).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("saves the missing slides as outline drafts and says the deck is partial when the second try fails", async () => {
      mocks.generate
        .mockResolvedValueOnce({ text: cutReply, cutOff: true })
        .mockRejectedValueOnce(new Error("busy"));
      const response = await post({ ...topicBody, outline: longOutline });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ partial: true });
      expect(slideTexts()[5]).toContain("point 5");
      expect(mocks.refund).not.toHaveBeenCalled();
    });

    it("drops an added cover block without a second request", async () => {
      mocks.generate.mockResolvedValueOnce({ text: `@@@SLIDE Deck\n@@@BODY\nWelcome\n${[1, 2, 3, 4, 5].map(block).join("\n")}\n@@@END`, cutOff: false });
      const response = await post({ ...topicBody, outline: longOutline });
      expect(response.status).toBe(201);
      expect(mocks.generate).toHaveBeenCalledTimes(1);
      expect(slideTexts().slice(1).map((text) => /body (\d)/.exec(text)?.[1])).toEqual(["1", "2", "3", "4", "5"]);
    });
  });

  it("logs why a reply could not be parsed with counts only, never the reply text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.generate.mockResolvedValue({ text: "@@@SLIDE 光反应\n@@@BODY\nSECRET\n@@@END", cutOff: false });
    await post(topicBody);
    const line = String(warn.mock.calls.find(([value]) => String(value).includes("deck_parse.failed"))?.[0]);
    expect(JSON.parse(line)).toMatchObject({ evt: "deck_parse.failed", code: "too_few_slides", counts: { slides: 1, outlineSlides: expect.any(Number), replyChars: expect.any(Number) } });
    expect(line).not.toContain("SECRET");
    expect(line).not.toContain("光反应");
    warn.mockRestore();
  });

  it("refunds when the page cannot be saved, keeping the reason for a missing parent or project", async () => {
    mocks.create.mockRejectedValueOnce(new Error("down"));
    expect((await post(topicBody)).status).toBe(503);
    expect(mocks.refund).toHaveBeenLastCalledWith(ticket);
    mocks.findGroup.mockResolvedValueOnce({ id: "cgone" });
    mocks.create.mockRejectedValueOnce(new NoteValidationError("Project not found.", 404));
    const response = await post({ ...topicBody, groupId: "cgone" });
    expect([response.status, (await response.json()).error]).toEqual([404, "Project not found."]);
    expect(mocks.refund).toHaveBeenCalledTimes(2);
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it("stops at the usage limit before calling the model", async () => {
    mocks.consume.mockResolvedValue({ ok: false, tier: "guest", message: "limit" });
    expect((await post(topicBody)).status).toBe(429);
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("rejects bad requests and missing sources before counting", async () => {
    for (const body of [
      "not json", { ...topicBody, outline: undefined }, { ...topicBody, outline: { title: "t", slides: [] } }, { ...topicBody, clientRequestId: "x" },
      { ...topicBody, parentId: "../x" }, { ...topicBody, groupId: 3 },
    ]) expect((await post(body)).status).toBe(400);
    mocks.findPages.mockResolvedValueOnce([]);
    expect((await post(noteBody)).status).toBe(404);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it("refuses a body over 1 MiB", async () => {
    expect((await post({ ...topicBody, padding: "x".repeat(1_100_000) })).status).toBe(413);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it("returns imageTasks when generateImages is enabled on create (201) and replay (200)", async () => {
    const replyWithImages = [
      "@@@SLIDE 光反应",
      "@@@BODY",
      "- 类囊体",
      "@@@NOTES",
      "讲光反应。",
      "@@@IMAGE",
      "Minimalist sunlit green chloroplast illustration",
      "@@@SLIDE 暗反应",
      "@@@BODY",
      "- 基质",
      "@@@NOTES",
      "",
      "@@@IMAGE",
      "none",
      "@@@END",
    ].join("\n");
    mocks.generate.mockResolvedValueOnce({ text: replyWithImages, cutOff: false });
    const reqBody = { ...topicBody, options: { ...topicBody.options, generateImages: true } };
    const created = await post(reqBody);
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(mocks.generate.mock.calls[0][0].instructions).toBe(deckInstructions("topic", true));
    expect(createdBody.imageTasks).toEqual([{
      slideId: expect.any(String),
      elementId: expect.any(String),
      slideTitle: "光反应",
      prompt: "Minimalist sunlit green chloroplast illustration",
    }]);

    // Replay returns only tasks that still have pendingImagePrompt and no src.
    const savedDeck = mocks.create.mock.calls[0][2].data;
    mocks.findPage.mockResolvedValueOnce({ id: "cexisting", kind: "slides", title: "光合作用", deletedAt: null });
    mocks.readCanvas.mockResolvedValueOnce(savedDeck);
    const replayed = await post(reqBody);
    expect(replayed.status).toBe(200);
    const replayedBody = await replayed.json();
    expect(mocks.readCanvas).toHaveBeenCalledWith("mine", "cexisting");
    expect(replayedBody.imageTasks).toEqual(createdBody.imageTasks);
  });
});
