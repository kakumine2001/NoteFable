import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openProviderStream: vi.fn(),
  saveAssistant: vi.fn(),
  refundUsage: vi.fn(),
  findStop: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ isAccountUser: () => false }));
vi.mock("./providers", () => ({ openProviderStream: mocks.openProviderStream }));
vi.mock("./persistence", async (importOriginal) => ({
  ...await importOriginal<object>(),
  saveAssistant: mocks.saveAssistant,
  saveGeneratedTitle: vi.fn(async () => ({})),
}));
vi.mock("@/lib/usage-limits", () => ({ refundUsage: mocks.refundUsage }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    session: { findUnique: mocks.findStop, findFirst: vi.fn(async () => null) },
  },
}));

import { streamChatAnswer } from "./stream";
import type { PreparedChatTurn } from "./prepare";
import { resolveTimeZone } from "@/lib/chat-turn-context";
import { getModelOption } from "@/lib/models";
import { getModelRegistry } from "@/lib/model-registry";

function makeTurn(): PreparedChatTurn {
  const now = new Date("2026-12-15T00:00:00.000Z");
  const modelOption = getModelOption("gpt-6-luna", getModelRegistry().options);
  return {
    deadlineAt: Date.now() + 270_000,
    drainCutoffAt: Date.now() + 280_000,
    requestedAt: now,
    zone: resolveTimeZone("UTC"),
    uiLocale: "en",
    message: "create a note",
    links: [],
    noteId: "",
    noteSelection: false,
    selectionPageId: "",
    selectionIds: [],
    autoApply: false,
    model: "gpt-6-luna",
    upstreamModel: "gpt-6-luna",
    modelOption: { ...modelOption, supportsPageTools: false },
    reasoning: "medium",
    webSearchMode: "off",
    rerun: false,
    pageIds: [],
    user: { id: "u1", deviceId: "d1", googleSub: null, verifiedEmail: null, appleSub: null, customInstructions: null } as PreparedChatTurn["user"],
    note: null,
    usageTicket: { buckets: [{ key: "user:u1", kind: "chat", day: "2026-12-15" }] },
    sessionId: "s1",
    stopBaseline: 0,
    contextNote: null,
    projectContext: null,
    hasAttachments: false,
    userMessageId: "m1",
    replacedIds: [],
    rerunSelection: null,
    isFirstMessage: false,
    placeholderTitle: "create a note",
    attachedNotes: [],
    restoredItems: [],
    coveredMessageIds: ["m1"],
    imageSources: {},
    historyInput: [],
    currentTurn: { role: "user", content: "create a note" },
    tail: "",
    currentTurnWithTail: { role: "user", content: "create a note" },
  };
}

describe("streamChatAnswer buffered drain on stop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.findStop.mockResolvedValue({ stopRequestedAt: null });
    mocks.saveAssistant.mockResolvedValue({ id: "a1", active: true, versions: false, parentId: "root", touched: null });
  });

  it("flushes a buffered notefable proposal event when stop fires right before stream done", async () => {
    const encoder = new TextEncoder();
    const requestAbort = new AbortController();
    const proposal = {
      type: "notefable.create_proposal",
      id: "pr-buffered",
      title: "Draft",
      content: "hello",
      proposed: { title: "Draft", blocks: [] },
    };
    mocks.openProviderStream.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
      start(controller) {
        // Send an unterminated SSE frame (no trailing \n\n) so it stays in stream.ts's buffer,
        // then abort and close immediately so the next reader.read() returns { done: true }.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(proposal)}`));
        setTimeout(() => {
          requestAbort.abort();
          controller.close();
        }, 15);
      },
    }));

    const request = new Request("http://localhost/api/chat", { method: "POST", signal: requestAbort.signal });
    const stream = streamChatAnswer(makeTurn(), request, () => "instructions");
    const raw = await new Response(stream).text();

    // The buffered proposal was flushed via forwardToolActivity and counted as delivered (no refund).
    expect(raw).toContain('"id":"pr-buffered"');
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it("flushes a buffered discard_activity event on stop before stream done so failed-try reasoning is not persisted", async () => {
    const encoder = new TextEncoder();
    const requestAbort = new AbortController();
    mocks.openProviderStream.mockResolvedValueOnce(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "r0-0:rs_1", summary_index: 0, delta: "stale reasoning" })}\n\n`
          + `data: ${JSON.stringify({ type: "notefable.discard_activity", ids: ["r0-0:rs_1:0"] })}`,
        ));
        setTimeout(() => {
          requestAbort.abort();
          controller.close();
        }, 15);
      },
    }));

    const request = new Request("http://localhost/api/chat", { method: "POST", signal: requestAbort.signal });
    const stream = streamChatAnswer(makeTurn(), request, () => "instructions");
    await new Response(stream).text();

    const saved = mocks.saveAssistant.mock.calls.at(-1)?.[0] as { activitySteps: { id: string }[] };
    expect(saved.activitySteps.map((step) => step.id)).toEqual(["request-failure"]);
  });
});
