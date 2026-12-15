import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  findSession: vi.fn(),
  createSession: vi.fn(),
  updateManySession: vi.fn(),
  findMessages: vi.fn(),
  createManyMessages: vi.fn(),
  updateManyMessages: vi.fn(),
  createManyAttachments: vi.fn(),
  createManyNotes: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    $executeRaw: mocks.executeRaw,
    $queryRaw: mocks.queryRaw,
    session: { findFirst: mocks.findSession, create: mocks.createSession, updateMany: mocks.updateManySession },
    message: { findMany: mocks.findMessages, createMany: mocks.createManyMessages, updateMany: mocks.updateManyMessages },
    attachment: { createMany: mocks.createManyAttachments },
    messageNote: { createMany: mocks.createManyNotes },
  };
  return {
    databaseSchema: "notefable",
    prisma: {
      ...tx,
      $transaction: async <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
    },
  };
});

import { forkSession, requestStop, switchMessageVersion } from "./chat-branch-store";

describe("forkSession", () => {
  const date = new Date("2026-11-10T01:02:03.000Z");
  const attached = Array.from({ length: 10 }, (_, index) => ({
    filename: `image-${index}.png`,
    mimeType: "image/png",
    size: 3,
    extractedText: null,
    imageStoragePath: `images/${index}.png`,
    imageModel: null,
    createdAt: date,
  }));
  const question = {
    id: "q",
    active: true,
    role: "USER",
    parentId: "root",
    createdAt: date,
    selectedAt: null,
    content: "Use my first image to edit the fifth.",
    model: "gpt-6-luna",
    reasoningEffort: "MEDIUM",
    activity: null,
    thinkingMs: null,
    attachments: attached,
    notes: [],
  };
  const answer = {
    ...question,
    id: "a",
    role: "ASSISTANT",
    parentId: "q",
    createdAt: new Date(date.getTime() + 1000),
    content: "Done",
    attachments: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findSession.mockResolvedValue({ icon: null, projectId: null, noteId: null });
    mocks.createSession.mockResolvedValue({ id: "new-session", title: "copy" });
    mocks.findMessages.mockResolvedValue([question, answer]);
  });

  it("preserves multi-attachment order under (createdAt, id) sorting even when original timestamps tie", async () => {
    for (let run = 0; run < 100; run++) {
      const session = await forkSession("u1", "s1", "a", "copy");
      expect(session).toEqual({ id: "new-session", title: "copy" });
      const copies = mocks.createManyAttachments.mock.calls.at(-1)![0].data as {
        id: string;
        filename: string;
        createdAt: Date;
      }[];
      const sorted = [...copies].sort(
        (left, right) => left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );
      expect(sorted.map((item) => item.filename)).toEqual(attached.map((item) => item.filename));
      for (let i = 1; i < copies.length; i++) {
        expect(copies[i].createdAt.getTime()).toBeGreaterThan(copies[i - 1].createdAt.getTime());
      }
    }
  });

  it("keeps attachment timestamps strictly increasing across closely spaced messages in a forked chat", async () => {
    const secondQuestion = {
      ...question,
      id: "q2",
      parentId: "a",
      createdAt: new Date(date.getTime() + 2),
      attachments: [
        { ...attached[0], filename: "later-0.png", createdAt: new Date(date.getTime() + 2) },
        { ...attached[1], filename: "later-1.png", createdAt: new Date(date.getTime() + 2) },
      ],
    };
    const secondAnswer = { ...answer, id: "a2", parentId: "q2", createdAt: new Date(date.getTime() + 3) };
    mocks.findMessages.mockResolvedValue([question, answer, secondQuestion, secondAnswer]);

    await forkSession("u1", "s1", "a2", "copy");
    const copies = mocks.createManyAttachments.mock.calls.at(-1)![0].data as { filename: string; createdAt: Date }[];
    expect(copies.map((item) => item.filename)).toEqual([...attached.map((item) => item.filename), "later-0.png", "later-1.png"]);
    for (let i = 1; i < copies.length; i++) {
      expect(copies[i].createdAt.getTime()).toBeGreaterThan(copies[i - 1].createdAt.getTime());
    }
  });

  it("aborts without creating a session when another device switches branch between tree and content reads", async () => {
    mocks.findMessages
      .mockResolvedValueOnce([question, answer])
      .mockResolvedValueOnce([question]);

    const result = await forkSession("u1", "s1", "a", "copy");
    expect(result).toBeNull();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.createManyMessages).not.toHaveBeenCalled();
    expect(mocks.createManyAttachments).not.toHaveBeenCalled();
  });

  it("aborts without querying contents or creating a session when an ancestor on the path is inactive", async () => {
    mocks.findMessages.mockResolvedValueOnce([{ ...question, active: false }, answer]);

    const result = await forkSession("u1", "s1", "a", "copy");
    expect(result).toBeNull();
    expect(mocks.findMessages).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.createManyMessages).not.toHaveBeenCalled();
  });
});

describe("switchMessageVersion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([{ id: "s1" }]);
  });

  it("advances selectedAt strictly past a sibling with a later clock timestamp", async () => {
    const future = new Date(Date.now() + 60_000);
    const earlier = new Date(Date.now() - 5_000);
    mocks.findMessages.mockResolvedValue([
      { id: "u1", parentId: "root", active: true, role: "USER", createdAt: earlier, selectedAt: null },
      { id: "a1", parentId: "u1", active: false, role: "ASSISTANT", createdAt: earlier, selectedAt: null },
      { id: "a2", parentId: "u1", active: true, role: "ASSISTANT", createdAt: future, selectedAt: null },
    ]);

    expect(await switchMessageVersion("u1", "s1", "a1")).toBe(true);
    const selectCall = mocks.updateManyMessages.mock.calls.at(-1)![0] as { where: { id: string }; data: { selectedAt: Date } };
    expect(selectCall.where.id).toBe("a1");
    expect(selectCall.data.selectedAt.getTime()).toBeGreaterThan(future.getTime());
  });

  it("returns false without updating messages when the session cannot be locked or target is missing", async () => {
    mocks.queryRaw.mockResolvedValueOnce([]);
    expect(await switchMessageVersion("u1", "s1", "a1")).toBe(false);
    expect(mocks.findMessages).not.toHaveBeenCalled();

    mocks.findMessages.mockResolvedValueOnce([]);
    expect(await switchMessageVersion("u1", "s1", "missing")).toBe(false);
    expect(mocks.updateManyMessages).not.toHaveBeenCalled();
  });
});

describe("requestStop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("monotonically advances stopRequestedAt in SQL without touching updatedAt", async () => {
    mocks.executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    expect(await requestStop("user-1", "session-1")).toBe(true);
    expect(await requestStop("user-1", "missing")).toBe(false);

    const query = mocks.executeRaw.mock.calls[0][0] as { strings?: string[]; values?: unknown[] };
    const sql = (query.strings ?? []).join("?");
    expect(sql).toContain('"stopRequestedAt"');
    expect(sql).toContain("GREATEST(");
    expect(sql).toContain("interval '1 millisecond'");
    expect(sql).not.toContain('"updatedAt"');
    expect(query.values).toContain("session-1");
    expect(query.values).toContain("user-1");
  });
});
