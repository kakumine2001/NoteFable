import * as decisions from "@/lib/gemini-decisions";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findPage: vi.fn(),
  findPages: vi.fn(),
  findGroup: vi.fn(),
  consume: vi.fn(),
  refund: vi.fn(),
  generate: vi.fn(),
  createNote: vi.fn(),
  createCanvas: vi.fn(),
  embed: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getOrCreateUser: async () => ({ id: "mine", googleSub: null }),
  isAccountUser: (user: { googleSub: string | null }) => Boolean(user.googleSub),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    notePage: { findFirst: mocks.findPage, findMany: mocks.findPages },
    chatProject: { findFirst: mocks.findGroup },
  },
}));
vi.mock("@/lib/usage-limits", () => ({
  clientNetworkKey: () => null,
  consumeUsage: mocks.consume,
  refundUsage: mocks.refund,
  usageLimitResponse: (result: { message: string }) => Response.json({ error: result.message, code: "usage_limit", tier: "guest" }, { status: 429 }),
}));
vi.mock("@/lib/one-shot-model", async (importOriginal) => ({ ...(await importOriginal<object>()), generateOneShotText: mocks.generate }));
vi.mock("@/lib/note-create", () => ({
  createNotePage: mocks.createNote,
  createCanvasPage: mocks.createCanvas,
}));
vi.mock("@/lib/note-embeddings", () => ({ scheduleNoteEmbeddingSync: mocks.embed }));

import { GET, POST } from "./route";
import { aiRequestPageId } from "@/lib/page-ai/one-shot";

const ticket = { buckets: [{ key: "user:mine", kind: "chat", day: "2026-11-28" }] };
const requestId = "req-0123456789";

function post(body: unknown) {
  return POST(new Request("https://notefable.example/api/pages/generate", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

describe("GET /api/pages/generate", () => {
  it("returns a stable per-user draft scope", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(typeof data.scope).toBe("string");
    expect(data.scope.length).toBeGreaterThan(10);
    expect(data.signedIn).toBe(false);
  });
});

describe("POST /api/pages/generate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findPage.mockResolvedValue(null);
    mocks.findPages.mockResolvedValue([]);
    mocks.findGroup.mockResolvedValue({ id: "cgroup1" });
    mocks.consume.mockResolvedValue({ ok: true, ticket });
    mocks.createNote.mockImplementation(async (_user: string, content: { title: string }, options: { id: string; parentId: string | null; groupId: string | null; ai: boolean }) => ({
      id: options.id,
      kind: "note",
      title: content.title,
      icon: null,
      cover: null,
      coverPosition: null,
      version: 0,
      projectId: options.groupId,
      groupId: options.groupId,
      parentId: options.parentId,
      position: 0,
      favoritedAt: null,
      fullWidth: false,
      smallText: false,
      font: "default",
      locked: false,
      shareEnabled: false,
      shareExpiresAt: null,
      aiUpdatedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      blocks: [],
    }));
    mocks.createCanvas.mockImplementation(async (_user: string, kind: string, input: { title: string }, options: { id: string; parentId: string | null; groupId: string | null; ai: boolean }) => ({
      page: {
        id: options.id,
        kind,
        title: input.title,
        icon: null,
        cover: null,
        coverPosition: null,
        version: 0,
        projectId: options.groupId,
        groupId: options.groupId,
        parentId: options.parentId,
        position: 0,
        favoritedAt: null,
        fullWidth: false,
        smallText: false,
        font: "default",
        locked: false,
        shareEnabled: false,
        shareExpiresAt: null,
        aiUpdatedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      data: {},
    }));
  });

  it.each(["corrected", "unavailable", "truncated"])("repairs an Auto note once, keeping a valid draft if the correction is %s", async state => {
    vi.stubEnv("OPENAI_API_KEY", "test");
    const judge = vi.spyOn(decisions, "decide").mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ missing: { type: "noul", probability: 0.98 } });
    try {
      mocks.generate.mockResolvedValueOnce({ text: "# Original\n\nA useful draft", cutOff: false });
      if (state === "unavailable") mocks.generate.mockRejectedValueOnce(new Error("timeout"));
      else mocks.generate.mockResolvedValueOnce({ text: "# Checked\n\nA useful draft with an example", cutOff: state === "truncated" });
      const response = await post({ model: "auto", kind: "note", prompt: "Summarize and include an example", clientRequestId: requestId });
      expect(response.status).toBe(201);
      expect(judge.mock.calls.map(args => args[0])).toEqual(["route", "review"]);
      expect(mocks.generate).toHaveBeenCalledTimes(2);
      expect(mocks.generate.mock.calls[1][0].input[2].content).toContain("missing requested content");
      expect(mocks.createNote).toHaveBeenCalledOnce();
      expect(mocks.createNote.mock.calls[0][1].title).toBe(state === "corrected" ? "Checked" : "Original");
      expect(mocks.consume).toHaveBeenCalledOnce();
      expect(mocks.refund).not.toHaveBeenCalled();
    } finally {
      judge.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(["note", "whiteboard"])("refunds %s without external calls when the Auto target has changed", async kind => {
    const decide = vi.spyOn(decisions, "decide");
    try {
      vi.stubEnv("OPENAI_API_KEY", "test");
      vi.stubEnv("NOTEFABLE_MODELS", '[{"id":"gpt-6-luna","autoTarget":"openai:retired"}]');
      const response = await post({ model: "auto", kind, prompt: "Test", clientRequestId: requestId });
      expect(response.status).toBe(503);
      expect(decide).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(mocks.refund).toHaveBeenCalledWith(ticket);
    } finally {
      decide.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not send anything for Auto routing or review when quota is denied", async () => {
    const judge = vi.spyOn(decisions, "decide").mockResolvedValue(null);
    try {
      mocks.consume.mockResolvedValueOnce({ ok: false, message: "limit" });
      expect((await post({ model: "auto", kind: "note", prompt: "Test", clientRequestId: requestId })).status).toBe(429);
      expect(judge).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
    } finally {
      judge.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("generates a validated note with ai: true and deterministic pageId", async () => {
    mocks.generate.mockResolvedValueOnce({
      text: "# French Revolution\n\n## Causes\n\n- Fiscal crisis\n- Enlightenment ideas",
      cutOff: false,
    });
    const res = await post({
      kind: "note",
      prompt: "Summarize the French Revolution",
      noteStyle: "study-guide",
      groupId: "cgroup1",
      clientRequestId: requestId,
    });
    expect(res.status).toBe(201);
    const { page } = await res.json();
    expect(page).toMatchObject({
      id: aiRequestPageId("mine", "ai-note", requestId),
      kind: "note",
      title: "French Revolution",
      groupId: "cgroup1",
    });
    expect(page).not.toHaveProperty("blocks");
    expect(mocks.createNote).toHaveBeenCalledTimes(1);
    expect(mocks.createNote.mock.calls[0][2]).toMatchObject({ ai: true, groupId: "cgroup1", id: aiRequestPageId("mine", "ai-note", requestId) });
    expect(mocks.refund).not.toHaveBeenCalled();
    expect(mocks.embed).toHaveBeenCalledWith("mine", [page.id]);
  });

  it("generates an editable native mindmap and marks ai: true", async () => {
    mocks.generate.mockResolvedValueOnce({
      text: JSON.stringify({ title: "Neural Networks", elements: [{ type: "mindmap", source: "Neural Networks\n  Layers\n    Input\n    Hidden\n  Training\n    Backprop" }] }),
      cutOff: false,
    });
    const res = await post({
      kind: "whiteboard",
      prompt: "Neural networks overview",
      clientRequestId: requestId,
    });
    expect(res.status).toBe(201);
    const { page } = await res.json();
    expect(page).toMatchObject({
      id: aiRequestPageId("mine", "ai-whiteboard", requestId),
      kind: "whiteboard",
      title: "Neural Networks",
    });
    const [, kind, input, options] = mocks.createCanvas.mock.calls[0];
    expect(kind).toBe("whiteboard");
    expect(options).toMatchObject({ ai: true, id: aiRequestPageId("mine", "ai-whiteboard", requestId) });
    const elementTypes = (input.data.elements as { type: string }[]).map((e) => e.type);
    expect(elementTypes.length).toBeGreaterThan(0);
    expect(elementTypes).not.toContain("image");
  });

  it("generates a structured sticky-note board for a legacy client", async () => {
    mocks.generate.mockResolvedValueOnce({
      text: JSON.stringify({
        title: "Product SWOT",
        frames: [{ ref: "s", name: "Strengths", layout: "column" }],
        items: [{ ref: "i1", type: "stickynote", text: "Fast UX", color: "green", frameRef: "s" }],
      }),
      cutOff: false,
    });
    const res = await post({
      kind: "whiteboard",
      prompt: "SWOT analysis",
      whiteboardStructure: "board",
      clientRequestId: requestId,
    });
    expect(res.status).toBe(201);
    const { page } = await res.json();
    expect(page.title).toBe("Product SWOT");
    const elementTypes = (mocks.createCanvas.mock.calls[0][2].data.elements as { type: string }[]).map((e) => e.type);
    expect(elementTypes).toContain("frame");
    expect(elementTypes).toContain("stickynote");
  });

  it("retries invalid drawings once with feedback, accepting only owned page cards", async () => {
    mocks.findPages.mockResolvedValueOnce([{ id: "cnote1", kind: "note", title: "Sketch", icon: "🎨", blocks: [] }]);
    const scene = (pageId: string) => ({ cutOff: false, text: JSON.stringify({ title: "Drawing", elements: [
      { type: "line", points: [[10, 5], [20, 6]] }, { type: "pageCard", x: 30, y: 40, pageId },
    ] }) });
    mocks.generate.mockResolvedValueOnce(scene("unknown")).mockResolvedValueOnce(scene("cnote1"));
    const res = await post({ kind: "whiteboard", prompt: "Sketch", noteIds: ["cnote1"], clientRequestId: requestId });
    expect(res.status).toBe(201);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    const retry = mocks.generate.mock.calls[1][0];
    expect(retry.instructions).toContain("draw a person");
    expect(retry.input[0].content).toContain("cnote1");
    expect(retry.input.at(-1).content).toContain("pageCard");
    expect(mocks.createCanvas).toHaveBeenCalledTimes(1);
    expect(mocks.createCanvas.mock.calls[0][2].data.elements).toContainEqual(expect.objectContaining({ link: "/app?view=pages&page=cnote1" }));
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("refunds a rejected scene without creating a partial whiteboard", async () => {
    const invalid = { text: '{"elements":[{"type":"image"}]}', cutOff: false };
    mocks.generate.mockResolvedValueOnce(invalid).mockResolvedValueOnce(invalid);
    const res = await post({ kind: "whiteboard", prompt: "Sketch", clientRequestId: requestId });
    expect(res.status).toBe(422);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.refund).toHaveBeenCalledTimes(1);
    expect(mocks.createCanvas).not.toHaveBeenCalled();
  });

  it("rejects missing reference notes before consuming quota", async () => {
    const res = await post({ kind: "whiteboard", prompt: "Sketch", noteIds: ["cnote1"], clientRequestId: requestId });
    expect(res.status).toBe(404);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("delimits referenced notes as private data and verifies ownership with deletedAt: null", async () => {
    mocks.findPages.mockResolvedValueOnce([{
      id: "cnote1",
      kind: "note",
      title: "Private Note",
      blocks: [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "Secret study facts", styles: {} }], children: [] }],
    }]);
    mocks.generate.mockResolvedValueOnce({ text: "# Study Summary\n\n- Secret study facts", cutOff: false });
    const res = await post({
      kind: "note",
      prompt: "Turn into outline",
      noteIds: ["cnote1"],
      clientRequestId: requestId,
    });
    expect(res.status).toBe(201);
    expect(mocks.findPages.mock.calls[0][0].where).toEqual({
      id: { in: ["cnote1"] },
      userId: "mine",
      deletedAt: null,
      kind: "note",
    });
    const sentInput = mocks.generate.mock.calls[0][0].input as string;
    expect(sentInput).toMatch(/<<<page-content [0-9a-f]{12}>>>\nSecret study facts\n<<<end page-content/);
  });

  it("replays an already created page for the same clientRequestId without double-charging or creating a second page", async () => {
    mocks.findPage.mockResolvedValueOnce({ id: "cexisting", kind: "note", title: "Existing", deletedAt: null });
    const res = await post({ kind: "note", prompt: "Hello", clientRequestId: requestId });
    expect(res.status).toBe(200);
    expect((await res.json()).page.id).toBe("cexisting");
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.createNote).not.toHaveBeenCalled();
  });

  it("refunds usage and leaves no page when upstream fails or returns invalid output", async () => {
    mocks.generate.mockRejectedValueOnce(new Error("upstream down"));
    const res = await post({ kind: "note", prompt: "Topic", clientRequestId: requestId });
    expect(res.status).toBe(502);
    expect(mocks.refund).toHaveBeenCalledWith(ticket);
    expect(mocks.createNote).not.toHaveBeenCalled();
  });

  it("returns 429 usage_limit when chat quota is exhausted", async () => {
    mocks.consume.mockResolvedValueOnce({ ok: false, message: "Limit reached" });
    const res = await post({ kind: "note", prompt: "Topic", clientRequestId: requestId });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "usage_limit" });
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.createNote).not.toHaveBeenCalled();
  });

  it("refunds and replays on concurrent P2002 duplicate create", async () => {
    mocks.generate.mockResolvedValueOnce({ text: "# Dup\n\nBody", cutOff: false });
    mocks.createNote.mockRejectedValueOnce({ code: "P2002" });
    mocks.findPage
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "cwinner", kind: "note", title: "Dup", deletedAt: null });
    const res = await post({ kind: "note", prompt: "Dup", clientRequestId: requestId });
    expect(res.status).toBe(200);
    expect((await res.json()).page.id).toBe("cwinner");
    expect(mocks.refund).toHaveBeenCalledWith(ticket);
  });
});
