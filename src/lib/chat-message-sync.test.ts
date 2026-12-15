import { describe, expect, it } from "vitest";
import { isSavedMessageId, isStructurallyEqual, reconcileFetchedMessages } from "@/lib/chat-message-sync";
import type { Message } from "@/types/chat";

function msg(
  id: string,
  role: "USER" | "ASSISTANT",
  content = "hi",
  extra?: Partial<Message>,
): Message {
  return { id, role, content, ...extra };
}

const CUID_1 = "cm1aaaaaaaaaaaaaaaaaaaaaa";
const CUID_2 = "cm2bbbbbbbbbbbbbbbbbbbbbb";
const CUID_3 = "cm3cccccccccccccccccccccc";
const CUID_4 = "cm4dddddddddddddddddddddd";
const CUID_ALT = "cm5eeeeeeeeeeeeeeeeeeeeee";

describe("isSavedMessageId", () => {
  it("recognizes cuid IDs and rejects client UUIDs", () => {
    expect(isSavedMessageId(CUID_1)).toBe(true);
    expect(isSavedMessageId("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
    expect(isSavedMessageId("local-1")).toBe(false);
  });
});

describe("reconcileFetchedMessages", () => {
  it("transfers explicit handoff optimistic IDs to renderKey when a turn is persisted", () => {
    const previous = [
      msg("uuid-user-1", "USER", "Hello"),
      msg("uuid-asst-1", "ASSISTANT", "Hi there"),
    ];
    const fetched = [
      msg(CUID_1, "USER", "Hello"),
      msg(CUID_2, "ASSISTANT", "Hi there"),
    ];

    const result = reconcileFetchedMessages(previous, fetched, ["uuid-user-1", "uuid-asst-1"]);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, "uuid-user-1"],
      [CUID_2, "uuid-asst-1"],
    ]);
  });

  it("retains the image turn for the same failed caption without restoring its drawing", () => {
    const previous = msg("local", "ASSISTANT", "Caption", { isImageTurn: true });
    const saved = msg(CUID_1, "ASSISTANT", "Caption");
    const merged = reconcileFetchedMessages([previous], [saved], ["local"]);
    expect(merged[0].isImageTurn).toBe(true);
    expect(merged[0].isGeneratingImage).toBeFalsy();
    expect(reconcileFetchedMessages(merged, [saved])[0].isImageTurn).toBe(true);
    expect(reconcileFetchedMessages([previous], [{ ...saved, content: "Earlier" }], ["local"])[0].isImageTurn).toBeUndefined();
  });

  it("preserves prior renderKeys across subsequent turns", () => {
    const previous = [
      msg(CUID_1, "USER", "First", { renderKey: "uuid-user-1" }),
      msg(CUID_2, "ASSISTANT", "Reply 1", { renderKey: "uuid-asst-1" }),
      msg("uuid-user-2", "USER", "Second"),
      msg("uuid-asst-2", "ASSISTANT", "Reply 2"),
    ];
    const fetched = [
      msg(CUID_1, "USER", "First"),
      msg(CUID_2, "ASSISTANT", "Reply 1"),
      msg(CUID_3, "USER", "Second"),
      msg(CUID_4, "ASSISTANT", "Reply 2"),
    ];

    const result = reconcileFetchedMessages(previous, fetched, ["uuid-user-2", "uuid-asst-2"]);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, "uuid-user-1"],
      [CUID_2, "uuid-asst-1"],
      [CUID_3, "uuid-user-2"],
      [CUID_4, "uuid-asst-2"],
    ]);
  });

  it("transfers renderKey for regenerate (single optimistic assistant)", () => {
    const previous = [
      msg(CUID_1, "USER", "Prompt", { renderKey: "uuid-user-1" }),
      msg("uuid-regen", "ASSISTANT", "New reply"),
    ];
    const fetched = [
      msg(CUID_1, "USER", "Prompt"),
      msg(CUID_ALT, "ASSISTANT", "New reply"),
    ];

    const result = reconcileFetchedMessages(previous, fetched, ["uuid-regen"]);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, "uuid-user-1"],
      [CUID_ALT, "uuid-regen"],
    ]);
  });

  it("does not transfer optimistic keys on rollback (e.g. rejected edit) when handoffIds is omitted", () => {
    const previous = [
      msg("uuid-edited-user", "USER", "Edited draft"),
      msg("uuid-empty-asst", "ASSISTANT", ""),
    ];
    const fetched = [
      msg(CUID_1, "USER", "Original prompt"),
      msg(CUID_2, "ASSISTANT", "Original reply"),
    ];

    const result = reconcileFetchedMessages(previous, fetched);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, undefined],
      [CUID_2, undefined],
    ]);
  });

  it("hands off the newly succeeded turn's keys even when an earlier failed local turn is still visible", () => {
    const previous = [
      msg(CUID_1, "USER", "Earlier", { renderKey: "uuid-u0" }),
      msg(CUID_2, "ASSISTANT", "Earlier reply", { renderKey: "uuid-a0" }),
      msg("uuid-failed-u", "USER", "Failed prompt"),
      msg("uuid-failed-a", "ASSISTANT", "Request failed", { failed: true }),
      msg("uuid-retry-u", "USER", "Retry prompt"),
      msg("uuid-retry-a", "ASSISTANT", "Retry reply"),
    ];
    const fetched = [
      msg(CUID_1, "USER", "Earlier"),
      msg(CUID_2, "ASSISTANT", "Earlier reply"),
      msg(CUID_3, "USER", "Retry prompt"),
      msg(CUID_4, "ASSISTANT", "Retry reply"),
    ];

    const result = reconcileFetchedMessages(previous, fetched, ["uuid-retry-u", "uuid-retry-a"]);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, "uuid-u0"],
      [CUID_2, "uuid-a0"],
      [CUID_3, "uuid-retry-u"],
      [CUID_4, "uuid-retry-a"],
    ]);
  });

  it("does not inherit renderKey when switching between already-saved versions", () => {
    const previous = [
      msg(CUID_1, "USER", "Prompt", { renderKey: "uuid-user-1" }),
      msg(CUID_2, "ASSISTANT", "Version 1", { renderKey: "uuid-asst-1" }),
    ];
    const fetched = [
      msg(CUID_1, "USER", "Prompt"),
      msg(CUID_ALT, "ASSISTANT", "Version 2"),
    ];

    const result = reconcileFetchedMessages(previous, fetched);
    expect(result.map((m) => [m.id, m.renderKey])).toEqual([
      [CUID_1, "uuid-user-1"],
      [CUID_ALT, undefined],
    ]);
  });

  it("does not inherit renderKey when roles do not match", () => {
    const previous = [
      msg("uuid-user-1", "USER", "Hello"),
    ];
    const fetched = [
      msg(CUID_2, "ASSISTANT", "Unexpected"),
    ];

    const result = reconcileFetchedMessages(previous, fetched, ["uuid-user-1"]);
    expect(result[0]?.renderKey).toBeUndefined();
  });

  it("returns fetched directly when previous or fetched is empty", () => {
    const fetched = [msg(CUID_1, "USER", "Hello")];
    expect(reconcileFetchedMessages([], fetched, ["uuid-1"])).toBe(fetched);
    expect(reconcileFetchedMessages(fetched, [], ["uuid-1"])).toEqual([]);
  });

  it("keeps held message references when unchanged while always returning a new array", () => {
    const heldUser = msg(CUID_1, "USER", "Hello", {
      renderKey: "uuid-user-1",
      attachments: [
        { id: "att-1", filename: "a.png", mimeType: "image/png", size: 100, dataUrl: "/api/attachments/att-1/image" },
      ],
      pages: [{ id: "p-1", kind: "note", title: "Spec", icon: "📝" }],
    });
    const heldAssistant = msg(CUID_2, "ASSISTANT", "World", {
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
      thinkingMs: 1200,
      versions: { index: 1, total: 2, prevId: null, nextId: CUID_ALT },
      activity: [
        { id: "th-1", kind: "thought", text: "Thinking" },
        { id: "web-1", kind: "web", status: "done", action: { kind: "search", queries: ["q"], sources: ["https://example.com/"] } },
      ],
      proposals: [
        {
          kind: "proposal",
          id: "prop-1",
          pageId: "p-1",
          pageTitle: "Spec",
          baseVersion: 1,
          status: "pending",
          changes: [{ op: "replace", block: 1, before: "a", after: "b" }],
          proposed: { title: "Spec", blocks: [] },
        },
      ],
      generatedImages: [],
      attachments: [],
    });
    const previous = [heldUser, heldAssistant];
    const fetched = [
      // キー順が違っていても構造が同じなら既存の参照を保つ。
      {
        pages: [{ icon: "📝", title: "Spec", kind: "note" as const, id: "p-1" }],
        attachments: [
          { dataUrl: "/api/attachments/att-1/image", size: 100, mimeType: "image/png", filename: "a.png", id: "att-1" },
        ],
        content: "Hello",
        role: "USER" as const,
        id: CUID_1,
      },
      structuredClone(heldAssistant),
    ];

    const result = reconcileFetchedMessages(previous, fetched);
    expect(result).not.toBe(previous);
    expect(result).not.toBe(fetched);
    expect(result[0]).toBe(heldUser);
    expect(result[1]).toBe(heldAssistant);
  });

  describe("returns a new message object when any field differs", () => {
    type MessageWithTimestamp = Message & { createdAt?: string; futureField?: string };

    const baseMessage = (): MessageWithTimestamp => ({
      id: CUID_2,
      renderKey: "uuid-2",
      role: "ASSISTANT",
      content: "Original answer",
      model: "claude-opus-5-5",
      reasoningEffort: "high",
      thinkingMs: 2400,
      generatedImages: [
        { id: "gen-1", dataUrl: "/api/attachments/gen-1/image", mimeType: "image/png" },
        { id: "gen-2", dataUrl: "/api/attachments/gen-2/image", mimeType: "image/png" },
      ],
      isGeneratingImage: false,
      isImageTurn: false,
      failed: false,
      usageLimit: undefined,
      storageLimit: false,
      versions: { index: 1, total: 2, prevId: null, nextId: CUID_ALT },
      pages: [
        { id: "page-1", kind: "note", title: "Notes", icon: "📄" },
        { id: "page-2", kind: "slides", title: "Deck", icon: null },
      ],
      attachments: [
        { id: "att-1", filename: "first.txt", mimeType: "text/plain", size: 10 },
        { id: "att-2", filename: "second.png", mimeType: "image/png", size: 20, dataUrl: "/api/attachments/att-2/image" },
      ],
      activity: [
        { id: "t-1", kind: "thought", text: "Plan" },
        { id: "w-1", kind: "web", status: "done", action: { kind: "search", queries: ["a", "b"], sources: ["https://a.test/"] } },
        { id: "tl-1", kind: "tool", status: "done", name: "read_note", label: "Notes" },
        { id: "c-1", kind: "context", projectName: "Proj", hasInstructions: true, notes: [{ id: "page-1", title: "Notes" }] },
        { id: "f-1", kind: "failure", offset: 15, detail: "The connection was closed." },
      ],
      proposals: [
        {
          kind: "proposal",
          id: "prop-edit",
          pageId: "page-1",
          pageTitle: "Notes",
          baseVersion: 3,
          status: "pending",
          changes: [{ op: "replace", block: 1, before: "old", after: "new" }],
          proposed: { title: "Notes", blocks: [] },
        },
        {
          kind: "create_proposal",
          id: "prop-create",
          title: "New page",
          icon: null,
          content: "Body",
          status: "pending",
          proposed: { title: "New page", icon: null, blocks: [] },
        },
      ],
      createdAt: "2026-12-10T10:00:00.000Z",
    });

    const cases: Array<[string, (next: MessageWithTimestamp) => void]> = [
      ["text content", (next) => { next.content = "Updated answer"; }],
      ["role", (next) => { next.role = "USER"; }],
      ["attachment field", (next) => { next.attachments![0].size = 999; }],
      ["attachment order", (next) => { next.attachments!.reverse(); }],
      ["attachment previewUrl added", (next) => { next.attachments![1].previewUrl = "blob:local"; }],
      ["generatedImages field", (next) => { next.generatedImages![0].dataUrl = "/api/attachments/gen-9/image"; }],
      ["generatedImages order", (next) => { next.generatedImages!.reverse(); }],
      ["activity step content", (next) => { next.activity![0] = { id: "t-1", kind: "thought", text: "Revised plan" }; }],
      ["activity web sources", (next) => {
        next.activity![1] = { id: "w-1", kind: "web", status: "done", action: { kind: "search", queries: ["a", "b"], sources: ["https://b.test/"] } };
      }],
      ["activity failure detail", (next) => { next.activity![4] = { id: "f-1", kind: "failure", offset: 15, detail: "Timed out." }; }],
      ["proposal status", (next) => { next.proposals![0].status = "applied"; }],
      ["create_proposal content", (next) => {
        const create = next.proposals![1];
        if (create.kind === "create_proposal") create.content = "Changed body";
      }],
      ["version / sibling info", (next) => { next.versions = { index: 1, total: 3, prevId: null, nextId: CUID_ALT }; }],
      ["version info removed", (next) => { delete next.versions; }],
      ["model", (next) => { next.model = "gpt-6.2-sol"; }],
      ["reasoningEffort", (next) => { next.reasoningEffort = "xhigh"; }],
      ["thinkingMs", (next) => { next.thinkingMs = 3100; }],
      ["failed flag", (next) => { next.failed = true; }],
      ["usageLimit", (next) => { next.usageLimit = "chat"; }],
      ["storageLimit", (next) => { next.storageLimit = true; }],
      ["isGeneratingImage", (next) => { next.isGeneratingImage = true; }],
      ["isImageTurn", (next) => { next.isImageTurn = true; }],
      ["attached page title", (next) => { next.pages![0].title = "Renamed"; }],
      ["attached page order", (next) => { next.pages!.reverse(); }],
      ["timestamp (createdAt)", (next) => { next.createdAt = "2026-12-10T10:00:01.000Z"; }],
      ["unknown future field", (next) => { next.futureField = "server-added"; }],
    ];

    for (const [label, mutate] of cases) {
      it(`replaces the message when ${label} changes`, () => {
        const held = baseMessage();
        const fetched = baseMessage();
        delete fetched.renderKey;
        mutate(fetched);

        const result = reconcileFetchedMessages([held], [fetched]);
        expect(result[0]).not.toBe(held);
        expect(result[0]).toEqual({ ...fetched, renderKey: held.renderKey });
      });
    }
  });

  it("handles messages added, removed, and reordered on the server while keeping unchanged identities", () => {
    const m1 = msg(CUID_1, "USER", "One", { renderKey: "rk-1" });
    const m2 = msg(CUID_2, "ASSISTANT", "Two", { renderKey: "rk-2" });
    const m3 = msg(CUID_3, "USER", "Three");

    // 追加: 既存 2 件は参照維持、3 件目は新規。
    const withAdded = reconcileFetchedMessages(
      [m1, m2],
      [msg(CUID_1, "USER", "One"), msg(CUID_2, "ASSISTANT", "Two"), msg(CUID_3, "USER", "Three")],
    );
    expect(withAdded[0]).toBe(m1);
    expect(withAdded[1]).toBe(m2);
    expect(withAdded[2]).toEqual(m3);

    // 削除: 残った発言は参照維持。
    const withRemoved = reconcileFetchedMessages(
      [m1, m2, m3],
      [msg(CUID_1, "USER", "One"), msg(CUID_3, "USER", "Three")],
    );
    expect(withRemoved).toHaveLength(2);
    expect(withRemoved[0]).toBe(m1);
    expect(withRemoved[1]).toBe(m3);

    // 並び替え: 位置が変わっても内容が同じなら既存の参照を維持。
    const reordered = reconcileFetchedMessages(
      [m1, m2, m3],
      [msg(CUID_3, "USER", "Three"), msg(CUID_1, "USER", "One"), msg(CUID_2, "ASSISTANT", "Two")],
    );
    expect(reordered[0]).toBe(m3);
    expect(reordered[1]).toBe(m1);
    expect(reordered[2]).toBe(m2);
  });
});

describe("isStructurallyEqual", () => {
  it("compares primitives with Object.is including NaN and signed zero", () => {
    expect(isStructurallyEqual(NaN, NaN)).toBe(true);
    expect(isStructurallyEqual(0, -0)).toBe(false);
    expect(isStructurallyEqual("a", "a")).toBe(true);
    expect(isStructurallyEqual("a", "b")).toBe(false);
    expect(isStructurallyEqual(null, undefined)).toBe(false);
    expect(isStructurallyEqual(true, true)).toBe(true);
    const sym = Symbol("x");
    expect(isStructurallyEqual(sym, sym)).toBe(true);
    expect(isStructurallyEqual(sym, Symbol("x"))).toBe(false);
  });

  it("ignores key order in plain objects and distinguishes explicit undefined from missing keys", () => {
    expect(isStructurallyEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(isStructurallyEqual({ a: undefined }, {})).toBe(false);
    expect(isStructurallyEqual({}, { a: undefined })).toBe(false);
    expect(isStructurallyEqual({ a: undefined, b: 1 }, { c: undefined, b: 1 })).toBe(false);
    expect(isStructurallyEqual({ a: undefined }, { a: undefined })).toBe(true);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.a = 1;
    expect(isStructurallyEqual(nullProto, { a: 1 })).toBe(true);

    const hidden = {};
    Object.defineProperty(hidden, "a", { value: 1, enumerable: false });
    expect(isStructurallyEqual(hidden, { a: 1 })).toBe(false);

    const sym = Symbol("k");
    expect(isStructurallyEqual({ [sym]: 1 }, { [sym]: 1 })).toBe(false);
  });

  it("compares nested arrays by length, order, and elements", () => {
    expect(isStructurallyEqual([1, [2, { a: [3, NaN] }]], [1, [2, { a: [3, NaN] }]])).toBe(true);
    expect(isStructurallyEqual([1, 2], [2, 1])).toBe(false);
    expect(isStructurallyEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(isStructurallyEqual([], {})).toBe(false);
    // 疎配列の穴と明示的な undefined を区別する。
    const sparse: unknown[] = [];
    sparse.length = 1;
    expect(isStructurallyEqual(sparse, [undefined])).toBe(false);
  });

  it("treats non-plain objects as equal only by reference", () => {
    const d1 = new Date(1_700_000_000_000);
    const d2 = new Date(1_700_000_000_000);
    expect(isStructurallyEqual(d1, d1)).toBe(true);
    expect(isStructurallyEqual(d1, d2)).toBe(false);

    const m1 = new Map([["a", 1]]);
    const m2 = new Map([["a", 1]]);
    expect(isStructurallyEqual(m1, m1)).toBe(true);
    expect(isStructurallyEqual(m1, m2)).toBe(false);

    const s1 = new Set([1]);
    const s2 = new Set([1]);
    expect(isStructurallyEqual(s1, s1)).toBe(true);
    expect(isStructurallyEqual(s1, s2)).toBe(false);

    const r1 = /abc/g;
    const r2 = /abc/g;
    expect(isStructurallyEqual(r1, r1)).toBe(true);
    expect(isStructurallyEqual(r1, r2)).toBe(false);

    class Box { constructor(public value: number) {} }
    const b1 = new Box(1);
    const b2 = new Box(1);
    expect(isStructurallyEqual(b1, b1)).toBe(true);
    expect(isStructurallyEqual(b1, b2)).toBe(false);

    class SubArray extends Array<number> {}
    const sa1 = SubArray.from([1, 2]);
    const sa2 = SubArray.from([1, 2]);
    expect(isStructurallyEqual(sa1, sa1)).toBe(true);
    expect(isStructurallyEqual(sa1, sa2)).toBe(false);
    expect(isStructurallyEqual(sa1, [1, 2])).toBe(false);

    const f1 = () => 1;
    const f2 = () => 1;
    expect(isStructurallyEqual(f1, f1)).toBe(true);
    expect(isStructurallyEqual(f1, f2)).toBe(false);
  });
});
