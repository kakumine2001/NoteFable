import { describe, expect, it, vi } from "vitest";
import { runProgressiveSearch } from "./progressive-search";
import type { NoteSearchResult, SearchMode, SearchResponse } from "@/types/search";

const note = (id: string): NoteSearchResult => ({ kind: "note", id, pageKind: "note", title: id, icon: null, snippet: "", blockId: null, projectId: null, updatedAt: "" });
const response = (notes: string[], chats = 0): SearchResponse => ({
  query: "plan",
  notes: notes.map(note),
  chats: Array.from({ length: chats }, (_, index) => ({ kind: "chat", id: `c${index}`, title: "", icon: null, snippet: "", messageId: null, role: null, attachmentName: null, projectId: null, titleMatch: false, updatedAt: "" })),
});

function handlers() {
  return { onKeyword: vi.fn(), onSemantic: vi.fn(), onError: vi.fn() };
}

describe("runProgressiveSearch", () => {
  it("shows keyword results first, then appends deduplicated semantic notes", async () => {
    const calls: SearchMode[] = [];
    let releaseSemantic: (value: SearchResponse) => void = () => {};
    const fetchMode = vi.fn((mode: SearchMode) => {
      calls.push(mode);
      return mode === "keyword" ? Promise.resolve(response(["a", "b"], 2)) : new Promise<SearchResponse>((resolve) => { releaseSemantic = resolve; });
    });
    const on = handlers();
    const running = runProgressiveSearch({ scope: "all", query: "plan", signal: new AbortController().signal, fetchMode }, on);
    await vi.waitFor(() => expect(on.onKeyword).toHaveBeenCalledWith(response(["a", "b"], 2), true));
    expect(on.onSemantic).not.toHaveBeenCalled();
    releaseSemantic({ query: "plan", notes: [note("b"), note("c")], chats: [] });
    await running;
    expect(calls).toEqual(["keyword", "semantic"]);
    expect(on.onSemantic).toHaveBeenCalledWith({ ...response(["a", "b"], 2), notes: [note("a"), note("b"), note("c")] }, 1);
    expect(on.onError).not.toHaveBeenCalled();
  });

  it("does not ask for semantic notes for Chats, a full list or a one-character query", async () => {
    for (const [scope, query, notes] of [["chats", "plan", []], ["all", "plan", Array.from({ length: 15 }, (_, i) => `n${i}`)], ["notes", " a ", []]] as const) {
      const fetchMode = vi.fn(async () => response([...notes]));
      const on = handlers();
      await runProgressiveSearch({ scope, query, signal: new AbortController().signal, fetchMode }, on);
      expect(fetchMode).toHaveBeenCalledTimes(1);
      expect(fetchMode).toHaveBeenCalledWith("keyword");
      expect(on.onKeyword).toHaveBeenCalledWith(expect.anything(), false);
      expect(on.onSemantic).not.toHaveBeenCalled();
    }
  });

  it("keeps the keyword results when the semantic search fails", async () => {
    const fetchMode = vi.fn(async (mode: SearchMode) => {
      if (mode === "semantic") throw new Error("down");
      return response(["a"]);
    });
    const on = handlers();
    await runProgressiveSearch({ scope: "notes", query: "plan", signal: new AbortController().signal, fetchMode }, on);
    expect(on.onSemantic).toHaveBeenCalledWith(response(["a"]), 0);
    expect(on.onError).not.toHaveBeenCalled();
  });

  it("reports a failed keyword search and skips the semantic one", async () => {
    const fetchMode = vi.fn(async () => { throw new Error("down"); });
    const on = handlers();
    await runProgressiveSearch({ scope: "all", query: "plan", signal: new AbortController().signal, fetchMode }, on);
    expect(on.onError).toHaveBeenCalledTimes(1);
    expect(fetchMode).toHaveBeenCalledTimes(1);
  });

  it("drops answers that arrive after the search was cancelled (query changed or dialog closed)", async () => {
    const controller = new AbortController();
    let releaseSemantic: (value: SearchResponse) => void = () => {};
    const fetchMode = vi.fn((mode: SearchMode) => mode === "keyword" ? Promise.resolve(response(["a"])) : new Promise<SearchResponse>((resolve) => { releaseSemantic = resolve; }));
    const on = handlers();
    const running = runProgressiveSearch({ scope: "all", query: "plan", signal: controller.signal, fetchMode }, on);
    await vi.waitFor(() => expect(fetchMode).toHaveBeenCalledWith("semantic"));
    controller.abort();
    releaseSemantic(response(["z"]));
    await running;
    expect(on.onSemantic).not.toHaveBeenCalled();

    const aborted = new AbortController();
    aborted.abort();
    const late = handlers();
    await runProgressiveSearch({ scope: "all", query: "plan", signal: aborted.signal, fetchMode: async () => { throw new Error("aborted"); } }, late);
    expect(late.onError).not.toHaveBeenCalled();
  });
});
