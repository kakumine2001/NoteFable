import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerToNoteContent } from "@/lib/answer-export";
import { createTranslator } from "@/lib/i18n/translate";
import { validateNoteContent } from "@/lib/note-document";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), create: vi.fn(), transaction: vi.fn(), lock: vi.fn(), answer: vi.fn(),
  saved: vi.fn(), link: vi.fn(), schedule: vi.fn(), order: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/note-embeddings", () => ({ scheduleNoteEmbeddingSync: mocks.schedule }));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {
    session: { findFirst: mocks.session },
    $transaction: mocks.transaction,
  },
}));
import { POST } from "./route";
import { POST as createPage } from "../route";

const sessionId = "chat12345678901234567890";
const messageId = "msg12345678901234567890";
const answerSource = { sessionId, messageId };
function webSave(source: unknown = answerSource, kind = "note") {
  return createPage(new Request("https://notefable.example/api/pages", {
    method: "POST", body: JSON.stringify({ kind, title: "Plan", blocks: [], answerSource: source }),
  }));
}
function post(body: unknown) {
  return new Request("https://notefable.example/api/pages/from-answer", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
}
type Block = { type: string; content?: { type: string; text?: string; href?: string }[]; children: Block[] };
const stripIds = (blocks: unknown) => JSON.parse(JSON.stringify(blocks), (key, value) => (key === "id" ? undefined : value));

describe("POST /api/pages/from-answer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.session.mockResolvedValue({ title: "Weekly sync" });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "page1", ...data }));
    mocks.lock.mockResolvedValue([{ id: sessionId }]);
    mocks.answer.mockResolvedValue({ content: "Hello", activity: null });
    mocks.saved.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async (run: (tx: unknown) => unknown) => run({
      $queryRaw: mocks.lock, $executeRaw: mocks.order, message: { findFirst: mocks.answer },
      notePage: { create: mocks.create, findFirst: mocks.saved }, savedAnswerPage: { upsert: mocks.link },
    }));
  });

  it("builds the note with the same conversion the browser uses and creates it for the owner", async () => {
    const markdown = "# Plan\n\n- one\n- two\n\nSee [docs](<https://x.test/a b>).";
    const response = await POST(post({ markdown, sessionId, messageId, savedOn: "2026-10-16" }));
    expect(response.status).toBe(201);
    const { page } = await response.json();
    expect(page.id).toBe("page1");
    expect(mocks.order.mock.calls[0][1]).toBe("note-order:mine");
    expect(mocks.order.mock.invocationCallOrder[0]).toBeLessThan(mocks.lock.mock.invocationCallOrder[0]);
    expect(mocks.session).toHaveBeenCalledWith({ where: { id: sessionId, userId: "mine" }, select: { title: true } });
    expect(mocks.link).toHaveBeenCalledExactlyOnceWith({
      where: { messageId }, create: { messageId, pageId: page.id }, update: { pageId: page.id },
    });
    const data = mocks.create.mock.calls[0][0].data;
    expect(data.userId).toBe("mine");
    expect(data.cover).toBeNull();
    const expected = answerToNoteContent(markdown, {
      conversationTitle: "Weekly sync",
      conversationUrl: `https://notefable.example/c/${sessionId}?message=${messageId}`,
      savedAt: new Date(2026, 9, 16, 12),
    }, createTranslator({}));
    expect(data.title).toBe("Plan");
    expect(stripIds(data.blocks)).toEqual(stripIds(expected.blocks));
    expect(() => validateNoteContent({ title: data.title, icon: null, cover: null, coverPosition: null, blocks: data.blocks })).not.toThrow();
    const sourceBlock = (data.blocks as Block[]).at(-1)!;
    expect(sourceBlock.content?.[1]).toMatchObject({ type: "link", href: `https://notefable.example/c/${sessionId}?message=${messageId}` });
    expect(sourceBlock.content?.[2].text).toBe("” · 2026-10-16");
  });

  it.each([undefined, null, "local-2", "0f8c2c43-1111-2222-3333-444455556666"])("keeps legacy saves without a stored message ID (%s)", async (id) => {
    expect((await POST(post({ markdown: "Hello", sessionId, messageId: id }))).status).toBe(201);
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.link).not.toHaveBeenCalled();
    const sourceBlock = (mocks.create.mock.calls[0][0].data.blocks as Block[]).at(-1)!;
    expect(sourceBlock.content?.[1].href).toBe(`https://notefable.example/c/${sessionId}`);
  });

  it("waits for the concurrent Web save, then returns its page to the native client without rewriting it", async () => {
    const waiting = Promise.withResolvers<{ id: string }[]>();
    mocks.lock.mockReturnValueOnce(waiting.promise);
    const native = POST(post({ markdown: "Other copy", ...answerSource }));
    await vi.waitFor(() => expect(mocks.lock).toHaveBeenCalledTimes(1));
    expect(mocks.saved).not.toHaveBeenCalled();
    const response = await webSave();
    expect(response.status).toBe(201);
    const { page } = await response.json();
    expect(mocks.lock.mock.calls[1][0].values).toEqual([sessionId, "mine"]);
    expect(mocks.lock.mock.calls[1][0].sql).toContain("FOR UPDATE");
    expect(mocks.answer).toHaveBeenCalledWith({
      where: { id: messageId, sessionId, role: "ASSISTANT", active: true }, select: { content: true, activity: true },
    });
    expect(mocks.saved.mock.calls[0][0].where).toEqual({ answerSource: { messageId }, userId: "mine", deletedAt: null, kind: "note" });
    const edited = { ...page, title: "Edited", version: 2 };
    mocks.saved.mockResolvedValue(edited);
    waiting.resolve([{ id: sessionId }]);
    const retry = await native;
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual({ page: edited });
    expect(await (await webSave()).json()).toEqual({ page: edited });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.link).toHaveBeenCalledTimes(1);
    expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith("mine", [page.id]);
  });

  it.each(["native", "web"])("rebuilds only a marked partial reply from a legacy %s save, preserving the source", async (platform) => {
    const markdown = "# 🦉\n\nRequest failed: quoted text\n\n```js\nconsole.log(42)";
    const content = markdown + "\n\nRequest failed: Stream ended.";
    const activity = JSON.stringify([{ kind: "failure", id: "request-failure", offset: markdown.length + 2, detail: "Stream ended." }]);
    mocks.answer.mockResolvedValue({ content, activity });
    const source = { conversationTitle: "Weekly sync", savedAt: new Date(2026, 9, 16, 12),
      conversationUrl: `https://notefable.example/c/${sessionId}?message=${messageId}` };
    const t = createTranslator({});
    const response = platform === "web"
      ? await createPage(new Request("https://notefable.example/api/pages", {
          method: "POST", body: JSON.stringify({ ...answerToNoteContent(content, source, t), answerSource }),
        }))
      : await POST(post({ markdown: content, ...answerSource, savedOn: "2026-10-16" }));
    expect(response.status).toBe(201);
    const { page } = await response.json();
    const expected = answerToNoteContent(markdown, source, t);
    expect(page.title).toBe(expected.title);
    expect(stripIds(page.blocks)).toEqual(stripIds(expected.blocks));
  });

  it("rejects new notes for failure-only messages and never rewrites already saved pages", async () => {
    const content = "Request failed: Stream ended.";
    const activity = JSON.stringify([{ kind: "failure", id: "request-failure", offset: 0, detail: "Stream ended." }]);
    mocks.answer.mockResolvedValue({ content, activity });
    expect((await webSave()).status).toBe(400);
    expect((await POST(post({ markdown: content, ...answerSource }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.link).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
    mocks.saved.mockResolvedValue({ id: "edited", title: "Keep me", version: 2, blocks: [] });
    expect(await (await webSave()).json()).toMatchObject({ page: { id: "edited", title: "Keep me", version: 2 } });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("does not keep the error as a legacy title when the answer contains only code", async () => {
    const prefix = "```js\nalert(42)\n```\n\n";
    const content = prefix + "Request failed: Stream ended.";
    const activity = JSON.stringify([{ kind: "failure", id: "request-failure", offset: prefix.length, detail: "Stream ended." }]);
    mocks.answer.mockResolvedValue({ content, activity });
    const response = await POST(post({ markdown: content, ...answerSource }));
    expect((await response.json()).page.title).toBe("Weekly sync");
  });

  it("preserves a quoted failure with missing or mismatched metadata", async () => {
    const content = "Request failed: Stream ended.";
    for (const activity of [null, JSON.stringify([{ kind: "failure", id: "f", offset: 1, detail: "Stream ended." }])]) {
      mocks.answer.mockResolvedValue({ content, activity });
      const response = await POST(post({ markdown: content, ...answerSource }));
      expect(response.status).toBe(201);
      expect((await response.json()).page.title).toBe(content);
    }
  });

  it("rejects malformed Web references and attaching a saved answer to a canvas", async () => {
    for (const source of [false, {}, { sessionId }, { ...answerSource, sessionId: "../chat" }, { ...answerSource, messageId: "local-2" }]) {
      expect((await webSave(source)).status).toBe(400);
    }
    expect((await webSave(answerSource, "whiteboard")).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects an account change and unavailable, inactive or non-assistant messages before looking up a page", async () => {
    mocks.lock.mockResolvedValueOnce([]);
    expect((await webSave()).status).toBe(404);
    expect(mocks.answer).not.toHaveBeenCalled();
    mocks.answer.mockResolvedValue(null);
    expect((await webSave()).status).toBe(404);
    expect((await POST(post({ markdown: "Hi", ...answerSource }))).status).toBe(404);
    expect(mocks.saved).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("keeps checking the active answer and reusing its note even when a create request ID is supplied", async () => {
    const save = () => createPage(new Request("https://notefable.example/api/pages", {
      method: "POST", body: JSON.stringify({ title: "Copy", blocks: [], answerSource, clientRequestId: "copy-request-1" }),
    }));
    mocks.saved.mockResolvedValue({ id: "saved", title: "Edited", version: 3 });
    const response = await save();
    expect(response.status).toBe(201);
    expect((await response.json()).page.id).toBe("saved");
    mocks.answer.mockResolvedValue(null);
    expect((await save()).status).toBe(404);
    expect(mocks.saved).toHaveBeenCalledOnce();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("fails the transaction if the relationship cannot be saved", async () => {
    mocks.link.mockRejectedValueOnce(new Error("database unavailable"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await webSave()).status).toBe(503);
    expect(mocks.schedule).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("does not save from a chat that belongs to someone else", async () => {
    mocks.session.mockResolvedValue(null);
    const response = await POST(post({ markdown: "Hello", sessionId, messageId }));
    expect(response.status).toBe(404);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["not json"],
    [{}],
    [{ markdown: "  ", sessionId }],
    [{ markdown: 5, sessionId }],
    [{ markdown: "Hi", sessionId: "../x" }],
    [{ markdown: "Hi", sessionId, messageId: 5 }],
    [["Hi"]],
  ])("rejects %j", async (body) => {
    expect((await POST(post(body))).status).toBe(400);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a body over 1 MiB with 413", async () => {
    const response = await POST(post({ markdown: "a".repeat(1024 * 1024 + 10), sessionId }));
    expect(response.status).toBe(413);
  });

  it("uses the app language for the source and truncation notice on a long answer", async () => {
    const markdown = Array.from({ length: 2600 }, (_, index) => `Line ${index}`).join("\n\n");
    const request = post({ markdown, sessionId, messageId, savedOn: "2026-10-16" });
    request.headers.set("Accept-Language", "zh-TW");
    expect((await POST(request)).status).toBe(201);
    const blocks = mocks.create.mock.calls[0][0].data.blocks as Block[];
    expect(blocks.length).toBeLessThanOrEqual(2000);
    expect(blocks.at(-1)?.content).toMatchObject([
      { text: "來自對話「" },
      { type: "link", href: `https://notefable.example/c/${sessionId}?message=${messageId}`, content: [{ text: "Weekly sync" }] },
      { text: "」 · 2026-10-16 · 內容太長，超出的部分已省略。" },
    ]);
  });

  it("returns 503 when the database fails", async () => {
    mocks.transaction.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await POST(post({ markdown: "Hello", sessionId }))).status).toBe(503);
  });
});
