import { describe, expect, it } from "vitest";
import { mergeSemanticNotes, SEARCH_RESULT_LIMIT, wantsSemanticNotes, type NoteSearchResult } from "./search";

const note = (id: string): NoteSearchResult => ({ kind: "note", id, pageKind: "note", title: id, icon: null, snippet: "", blockId: null, projectId: null, updatedAt: "" });

describe("wantsSemanticNotes", () => {
  it("asks for semantic notes only for page scopes, unfilled lists and queries of 2+ non-space characters", () => {
    expect(wantsSemanticNotes("all", "plan", 3)).toBe(true);
    expect(wantsSemanticNotes("notes", "plan", 14)).toBe(true);
    expect(wantsSemanticNotes("chats", "plan", 0)).toBe(false);
    expect(wantsSemanticNotes("all", "plan", SEARCH_RESULT_LIMIT)).toBe(false);
    expect(wantsSemanticNotes("all", " a ", 0)).toBe(false);
    expect(wantsSemanticNotes("all", "a b", 0)).toBe(true);
    expect(wantsSemanticNotes("all", "猫犬", 0)).toBe(true);
  });
});

describe("mergeSemanticNotes", () => {
  it("keeps keyword hits first and in order, appends new semantic hits once and caps the list", () => {
    expect(mergeSemanticNotes([note("a"), note("b")], [note("b"), note("c"), note("c"), note("a"), note("d")]).map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
    const many = Array.from({ length: 14 }, (_, index) => note(`k${index}`));
    expect(mergeSemanticNotes(many, [note("s1"), note("s2")]).map((item) => item.id)).toEqual([...many.map((item) => item.id), "s1"]);
    expect(mergeSemanticNotes([], [])).toEqual([]);
  });
});
