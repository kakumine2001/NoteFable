import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { runToolCalls } from "@/lib/chat-tools";
import { withWebpageReader } from "@/lib/webpage-tool";

const mocks = vi.hoisted(() => ({
  runPageTool: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {}, databaseSchema: "notefable" }));

vi.mock("@/lib/page-ai/tools", () => ({
  runPageTool: mocks.runPageTool,
}));

vi.mock("@/lib/page-ai/registry", () => ({
  allAdapters: () => [
    { kind: "note", edit: { tool: { name: "propose_note_edit" } } },
    { kind: "whiteboard", edit: { tool: { name: "propose_whiteboard_edit" } } },
  ],
}));

import { createToolRunner, pageImageBudgetForInput, PENDING_PROPOSAL_RESULT, resolveSelectionContext } from "./tool-runner";

describe("page image allowance", () => {
  const part = (bytes: Buffer) => ({ type: "input_image", image_url: "data:image/png;base64," + bytes.toString("base64") });
  const picture = async (width: number) => part(await sharp({ create: { width, height: 16, channels: 3, background: "white" } }).png().toBuffer());

  it("deducts actual image bytes from the history and current turn, ignoring non-image parts", async () => {
    const messages = [
      { content: "just text" },
      { content: [part(Buffer.alloc(3 * 1024 * 1024))] },
      { content: [{ type: "input_text", text: "now" }, part(Buffer.alloc(2))] },
    ];
    expect((await pageImageBudgetForInput({ provider: "gemini", messages })).remainingBytes).toBe(9 * 1024 * 1024 - 2);
    expect((await pageImageBudgetForInput({ provider: "gemini", messages: messages.slice(-1) })).remainingBytes).toBe(10 * 1024 * 1024);
  });

  it.each([["anthropic", 3000, 20], ["deepseek", 4096, 14]] as const)(
    "keeps %s requests under the stricter dimension threshold when a large image is already present",
    async (provider, edge, max) => {
      const messages = [{ content: [await picture(edge)] }, { content: [await picture(320)] }];
      expect((await pageImageBudgetForInput({ provider, messages })).maxImages).toBe(50);
      messages[0].content = [await picture(edge + 1)];
      expect((await pageImageBudgetForInput({ provider, messages })).maxImages).toBe(max - 2);
    },
  );
});

describe("resolveSelectionContext", () => {
  it("builds focusSelection for panel requests without attachedSelection", () => {
    const result = resolveSelectionContext({
      note: { id: "note-1" },
      rerun: false,
      rerunSelection: null,
      selectionPageId: "",
      selectionIds: ["el-1", "el-2"],
      pageIds: [],
      attachedNotes: [],
      projectContext: null,
    });

    expect(result).toEqual({
      attachedSelection: null,
      focusSelection: { pageId: "note-1", ids: ["el-1", "el-2"] },
    });
  });

  it("resolves split-view selection on an attached canvas page and falls back to project notes", () => {
    const fromAttached = resolveSelectionContext({
      note: null,
      rerun: false,
      rerunSelection: null,
      selectionPageId: "wb-1",
      selectionIds: ["s1"],
      pageIds: ["wb-1"],
      attachedNotes: [{ id: "wb-1", title: "Board", kind: "whiteboard", markdown: "", truncated: false, latest: true }],
      projectContext: null,
    });
    expect(fromAttached).toEqual({
      attachedSelection: { id: "wb-1", title: "Board", kind: "whiteboard", ids: ["s1"] },
      focusSelection: { pageId: "wb-1", ids: ["s1"] },
    });

    const fromProject = resolveSelectionContext({
      note: null,
      rerun: false,
      rerunSelection: null,
      selectionPageId: "sl-1",
      selectionIds: ["slide-2"],
      pageIds: ["sl-1"],
      attachedNotes: [],
      projectContext: {
        projectName: "Proj",
        instructions: "",
        notes: [{ id: "sl-1", title: "Deck", kind: "slides", markdown: "", truncated: false }],
      },
    });
    expect(fromProject).toEqual({
      attachedSelection: { id: "sl-1", title: "Deck", kind: "slides", ids: ["slide-2"] },
      focusSelection: { pageId: "sl-1", ids: ["slide-2"] },
    });
  });

  it("ignores non-canvas pages and selectionPageIds not present in pageIds, and uses rerunSelection on reruns", () => {
    const nonCanvas = resolveSelectionContext({
      note: null,
      rerun: false,
      rerunSelection: null,
      selectionPageId: "note-1",
      selectionIds: ["b1"],
      pageIds: ["note-1"],
      attachedNotes: [{ id: "note-1", title: "Note", kind: "note", markdown: "", truncated: false, latest: true }],
      projectContext: null,
    });
    expect(nonCanvas).toEqual({ attachedSelection: null, focusSelection: undefined });

    const notAttached = resolveSelectionContext({
      note: null,
      rerun: false,
      rerunSelection: null,
      selectionPageId: "wb-1",
      selectionIds: ["e1"],
      pageIds: ["wb-2"],
      attachedNotes: [{ id: "wb-1", title: "Board", kind: "whiteboard", markdown: "", truncated: false, latest: true }],
      projectContext: null,
    });
    expect(notAttached).toEqual({ attachedSelection: null, focusSelection: undefined });

    const rerun = resolveSelectionContext({
      note: null,
      rerun: true,
      rerunSelection: { pageId: "wb-1", ids: ["e9"] },
      selectionPageId: "",
      selectionIds: [],
      pageIds: [],
      attachedNotes: [{ id: "wb-1", title: "Board", kind: "whiteboard", markdown: "", truncated: false, latest: true }],
      projectContext: null,
    });
    expect(rerun).toEqual({
      attachedSelection: { id: "wb-1", title: "Board", kind: "whiteboard", ids: ["e9"] },
      focusSelection: { pageId: "wb-1", ids: ["e9"] },
    });
  });
});

describe("createToolRunner", () => {
  beforeEach(() => {
    mocks.runPageTool.mockReset();
  });

  it("propagates the read timeout even in chats with links, leaving the shared allowance available for a retry", async () => {
    const cutoff = new AbortController();
    const workspace = createToolRunner({
      userId: "u", sessionId: "s", replacedIds: [], autoApply: false, panelPageId: "wb", vision: true,
      imageInput: { provider: "gemini", messages: [] }, focusSelection: undefined, cutoffSignal: cutoff.signal,
      isClosed: () => false, onProposalId: () => {},
    });
    const run = withWebpageReader(["https://example.com"], new AbortController().signal, workspace);
    mocks.runPageTool.mockImplementationOnce((_name, _args, { signal }) =>
      new Promise(resolve => signal.addEventListener("abort", () => resolve({ content: "partial", label: "Read" }))));
    const call = { id: "r", name: "read_note", input: { noteId: "wb" } };
    const [result] = await runToolCalls([call], run, () => {}, { readTimeoutMs: 10 });
    expect(result.code).toBe("timeout");
    expect(mocks.runPageTool.mock.calls[0][2].signal.aborted).toBe(true);
    expect(cutoff.signal.aborted).toBe(false);
    mocks.runPageTool.mockResolvedValueOnce({ content: "board", label: "Read" });
    await runToolCalls([call], run, () => {});
    const retry = mocks.runPageTool.mock.calls[1][2];
    expect(retry.signal.aborted).toBe(false);
    expect(retry.imageBudget).toBe(mocks.runPageTool.mock.calls[0][2].imageBudget);
    expect(retry.imageBudget.sent.size).toBe(0);
  });

  it("blocks a second pending edit proposal for the same page, allows another page, and clears pending on auto-apply", async () => {
    const proposalIds: string[] = [];
    const cutoff = new AbortController();
    const runner = createToolRunner({
      userId: "u1",
      sessionId: "s1",
      replacedIds: ["old-1"],
      autoApply: true,
      panelPageId: "p1",
      vision: true,
      imageInput: { provider: "openai", messages: [] },
      focusSelection: { pageId: "p1", ids: ["e1"] },
      cutoffSignal: cutoff.signal,
      isClosed: () => false,
      onProposalId: (id) => proposalIds.push(id),
    });

    mocks.runPageTool.mockResolvedValueOnce({
      content: "ok",
      label: "Proposed",
      events: [{ type: "notefable.proposal", id: "prop-1", pageId: "p1", status: "pending" }],
    });
    await runner("propose_note_edit", { noteId: " p1 " });
    expect(proposalIds).toEqual(["prop-1"]);
    expect(mocks.runPageTool).toHaveBeenCalledWith("propose_note_edit", { noteId: " p1 " }, {
      userId: "u1",
      drafts: expect.anything(),
      sessionId: "s1",
      excludeMessageIds: ["old-1"],
      autoApply: true,
      panelPageId: "p1",
      vision: true,
      focusSelection: { pageId: "p1", ids: ["e1"] },
      signal: cutoff.signal,
    });

    // Second edit to p1 is blocked locally without calling runPageTool.
    const blocked = await runner("propose_note_edit", { noteId: "p1" });
    expect(blocked).toEqual({
      content: PENDING_PROPOSAL_RESULT,
      isError: true,
      label: "Proposal already pending",
      code: "pending_proposal",
    });
    expect(mocks.runPageTool).toHaveBeenCalledTimes(1);

    // Edit to another page p2 goes through and auto-apply keeps p2 unblocked.
    mocks.runPageTool.mockResolvedValueOnce({
      content: "applied",
      label: "Applied",
      events: [{ type: "notefable.proposal", id: "prop-2", pageId: "p2", status: "applied" }],
    });
    await runner("propose_whiteboard_edit", { noteId: "p2" });
    expect(proposalIds).toEqual(["prop-1", "prop-2"]);

    mocks.runPageTool.mockResolvedValueOnce({ content: "again", label: "Applied", events: [] });
    await runner("propose_whiteboard_edit", { noteId: "p2" });
    expect(mocks.runPageTool).toHaveBeenCalledTimes(3);
  });

  it("checks isClosed() after runPageTool resolves and drops late proposal IDs", async () => {
    let closed = false;
    const proposalIds: string[] = [];
    const runner = createToolRunner({
      userId: "u1",
      sessionId: "s1",
      replacedIds: [],
      autoApply: false,
      panelPageId: "",
      vision: false,
      imageInput: { provider: "openai", messages: [] },
      focusSelection: undefined,
      cutoffSignal: new AbortController().signal,
      isClosed: () => closed,
      onProposalId: (id) => proposalIds.push(id),
    });

    mocks.runPageTool.mockImplementationOnce(async () => {
      closed = true;
      return {
        content: "late",
        label: "Proposed",
        events: [{ type: "notefable.proposal", id: "late-prop", pageId: "p1", status: "pending" }],
      };
    });

    const result = await runner("propose_note_edit", { noteId: "p1" });
    expect(result.content).toBe("late");
    expect(proposalIds).toEqual([]);
  });
});
