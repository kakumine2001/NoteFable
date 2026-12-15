import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildTree } from "@/lib/chat-branches";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  savedPages: vi.fn(),
  transaction: vi.fn(),
  proposalsByMessage: vi.fn(),
  loadBranchTree: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findMany: mocks.findMany },
    savedAnswerPage: { findMany: mocks.savedPages },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/page-ai/proposals", () => ({
  proposalsByMessage: mocks.proposalsByMessage,
}));
vi.mock("@/lib/chat-branch-store", () => ({
  loadBranchTree: mocks.loadBranchTree,
}));

import { loadPublicSessionMessages } from "./session-messages";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("loadPublicSessionMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.savedPages.mockResolvedValue([]);
  });

  it("loads active messages, proposals, and branch tree concurrently via Promise.all without a transaction", async () => {
    const messagesDeferred = deferred<unknown[]>();
    const proposalsDeferred = deferred<Map<string, unknown[]>>();
    const branchTreeDeferred = deferred<ReturnType<typeof buildTree>>();

    mocks.findMany.mockReturnValue(messagesDeferred.promise);
    mocks.proposalsByMessage.mockReturnValue(proposalsDeferred.promise);
    mocks.loadBranchTree.mockReturnValue(branchTreeDeferred.promise);
    mocks.savedPages.mockResolvedValue([{ messageId: "m3", pageId: "saved" }]);

    const pending = loadPublicSessionMessages("u1", "s1", { includeVersions: true });

    // The saved-page lookup starts without waiting for messages, proposals or versions.
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.proposalsByMessage).toHaveBeenCalledExactlyOnceWith("u1", "s1");
    expect(mocks.loadBranchTree).toHaveBeenCalledExactlyOnceWith("s1");
    expect(mocks.savedPages).toHaveBeenCalledExactlyOnceWith({
      where: {
        message: { sessionId: "s1", session: { userId: "u1" }, role: "ASSISTANT", active: true },
        page: { userId: "u1", deletedAt: null, kind: "note" },
      },
      select: { messageId: true, pageId: true },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();

    const findArg = mocks.findMany.mock.calls[0][0];
    expect(findArg.where).toEqual({ sessionId: "s1", active: true });
    expect(findArg.select.attachments.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(findArg.select.attachments.select.imageModel).toBe(true);
    expect(findArg.select.notes.where).toEqual({ note: { userId: "u1", deletedAt: null } });

    const t1 = new Date("2026-12-01T00:00:00.000Z");
    const t2 = new Date("2026-12-01T00:00:01.000Z");
    const t3 = new Date("2026-12-01T00:00:02.000Z");

    messagesDeferred.resolve([
      {
        id: "m1",
        role: "USER",
        content: "Hi",
        model: null,
        reasoningEffort: null,
        activity: null,
        thinkingMs: null,
        createdAt: t1,
        attachments: [
          { id: "a1", filename: "photo.png", mimeType: "image/png", size: 123, imageStoragePath: "images/a1.png", imageModel: null },
        ],
        notes: [{ note: { id: "n1", kind: "note", title: "Spec", icon: "📄" } }],
      },
      {
        id: "m3",
        role: "ASSISTANT",
        content: "Hello v2",
        model: "gpt",
        reasoningEffort: "MEDIUM",
        activity: null,
        thinkingMs: 420,
        createdAt: t3,
        attachments: [
          { id: "a2", filename: "gen.png", mimeType: "image/png", size: 456, imageStoragePath: "images/a2.png", imageModel: "gpt-image-2.6-flare" },
          { id: "a3", filename: "legacy.png", mimeType: "image/png", size: 123, imageStoragePath: "images/a3.png", imageModel: null },
          { id: "a4", filename: "other.png", mimeType: "image/png", size: 123, imageStoragePath: "images/a4.png", imageModel: "private-alias" },
        ],
        notes: [],
      },
    ]);
    proposalsDeferred.resolve(
      new Map([["m3", [{ kind: "proposal", id: "p1", status: "pending" }]]]),
    );
    branchTreeDeferred.resolve(
      buildTree([
        { id: "m1", parentId: "root", active: true, role: "USER", createdAt: t1 },
        { id: "m2", parentId: "m1", active: false, role: "ASSISTANT", createdAt: t2 },
        { id: "m3", parentId: "m1", active: true, role: "ASSISTANT", createdAt: t3 },
      ]),
    );

    const result = await pending;
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: "m1",
      pages: [{ id: "n1", kind: "note", title: "Spec", icon: "📄" }],
      generatedImages: [],
      proposals: [],
      attachments: [{ id: "a1", filename: "photo.png", mimeType: "image/png", size: 123, dataUrl: "/api/attachments/a1/image" }],
    });
    expect(result[0]).not.toHaveProperty("versions");
    expect(result[0]).not.toHaveProperty("savedPageId");
    expect(result[0].attachments[0]).not.toHaveProperty("imageStoragePath");

    expect(result[0].attachments[0]).not.toHaveProperty("imageModel");

    // Check the exact public payload, including the absence of private IDs and guessed labels.
    expect(JSON.parse(JSON.stringify(result[1].generatedImages))).toStrictEqual([
      { id: "a2", dataUrl: "/api/attachments/a2/image", mimeType: "image/png", modelLabel: "GPT Image 2.6 Flare" },
      { id: "a3", dataUrl: "/api/attachments/a3/image", mimeType: "image/png" },
      { id: "a4", dataUrl: "/api/attachments/a4/image", mimeType: "image/png" },
    ]);
    expect(result[1]).toMatchObject({
      id: "m3",
      savedPageId: "saved",
      pages: [],
      thinkingMs: 420,
      attachments: [],
      proposals: [{ kind: "proposal", id: "p1", status: "pending" }],
      versions: { index: 2, total: 2, prevId: "m2", nextId: null },
    });
  });

  it("omits savedPageId entirely if the answer has no live owned page", async () => {
    mocks.findMany.mockResolvedValue([{ id: "m1", role: "ASSISTANT", notes: [], attachments: [] }]);
    mocks.proposalsByMessage.mockResolvedValue(new Map());

    const result = await loadPublicSessionMessages("u1", "s1", { includeVersions: false });
    expect(result[0]).not.toHaveProperty("savedPageId");
  });

  it("skips loading the branch tree when includeVersions is false", async () => {
    mocks.findMany.mockResolvedValue([]);
    mocks.proposalsByMessage.mockResolvedValue(new Map());

    const result = await loadPublicSessionMessages("u1", "s1", { includeVersions: false });
    expect(result).toEqual([]);
    expect(mocks.loadBranchTree).not.toHaveBeenCalled();
  });
});
