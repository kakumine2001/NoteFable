import { afterEach, describe, expect, it, vi } from "vitest";
import * as decisions from "@/lib/gemini-decisions";
import { reviewContent, reviewNote } from "./content-review";
import { draftReviewer } from "./draft-review";
import { markdownToBlocks } from "@/lib/note-markdown";

afterEach(() => vi.restoreAllMocks());

describe("bounded semantic checks", () => {
  it("treats long content as excerpts and never infers an omission from truncation alone", async () => {
    const judge = vi.spyOn(decisions, "decide").mockResolvedValue(null);
    const long = "文".repeat(15_000);
    expect(await reviewNote("Use Japanese", undefined, long, new AbortController().signal)).toBe("");
    expect(judge.mock.calls[0][2].missing.instructions).toContain("Do not flag omissions");
    expect(JSON.stringify(judge.mock.calls[0][1]).length).toBeLessThan(5000);
    await reviewContent({ request: "slides", units: [{ text: long, expected: "Biology" }] });
    expect(judge.mock.calls[1][2].r0.instructions).toContain("Do not flag omissions");
  });

  it("never turns arbitrary provider text into a correction and skips low probability findings", async () => {
    const judge = vi.spyOn(decisions, "decide").mockResolvedValue({
      missing: { type: "noul", probability: 0.25 },
      s0: { type: "noul", probability: 0.96 },
    });
    const feedback = await reviewNote("Summarize", "Reference", "A [@page](page:privateKey) with evidence.", new AbortController().signal);
    expect(feedback).toContain("Section 1");
    expect(feedback).not.toMatch(/Whole draft|privateKey|0.96/);
    expect(JSON.stringify(judge.mock.calls[0][1])).not.toContain("privateKey");
  });

  it("does not attribute a whole-deck check to the first slide", async () => {
    vi.spyOn(decisions, "decide").mockResolvedValue({ s0: { type: "noul", probability: 0.96 } });
    const deck = {
      id: "draft:slides", kind: "slides" as const, title: "Deck", blocks: [], version: 1, icon: null, updatedAt: new Date(),
      segments: Array.from({ length: 41 }, (_, index) => ({ id: "s" + index, index, text: "Visible content " + index })),
    };
    const feedback = await draftReviewer("Check my edits", () => true)(deck, deck);
    expect(feedback).toContain("Whole draft");
    expect(feedback).not.toContain("Slide 1");
  });

  it("checks an answer-scoped draft at most once and protects time to submit", async () => {
    const judge = vi.spyOn(decisions, "decide").mockResolvedValue({ missing: { type: "noul", probability: 0.98 } });
    const page = { id: "draft:one", title: "Title", kind: "note" as const, blocks: markdownToBlocks("Draft material ".repeat(50)), version: 1, icon: null, updatedAt: new Date() };
    const check = draftReviewer("Include examples", () => true);
    expect(await check(page, null)).toContain("Whole draft");
    expect(await check({ ...page, version: 2 }, null)).toBeNull();
    expect(await draftReviewer("Do it", () => false)(page, null)).toBeNull();
    expect(await check({ ...page, id: "draft:two" }, null, AbortSignal.abort())).toBeNull();
    expect(judge).toHaveBeenCalledOnce();
  });
});
