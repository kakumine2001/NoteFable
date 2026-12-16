import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER, STEP_LIMIT_MESSAGE, type PendingDraft, type ToolCall, type ToolRun, type ToolRunner } from "./chat-tools";
import { estimateTokens } from "./context-budget";
import { ToolBudget } from "./tool-budget";
import { delimitFileContent, delimitPageContent } from "./page-ai/delimit";

const read = (id: string, input: unknown = { noteId: "p" }): ToolCall => ({ id, name: "read_note", input });
const edit = (id: string, input: unknown = { noteId: "p", version: 4, draft: true }): ToolCall => ({ id, name: "propose_whiteboard_edit", input });
const ref = { noteId: "draft:x", version: 3 };
const submit: ToolCall = { id: "submit", name: "finish_page_draft", input: { ...ref, action: "submit", checks: [] } };
const discard: ToolCall = { ...submit, id: "discard", input: { ...ref, action: "discard" } };
const active: PendingDraft = { ...ref, kind: "whiteboard", pageId: "p" };
const done = (content = "ok"): ToolRun => ({ content, label: "Result" });
const saved = { ...done(), events: [{ type: "notefable.proposal", status: "applied" }] };
const invalid = { ...done("Invalid input"), isError: true };
const step = (budget: ToolBudget, calls: ToolCall[], run: ToolRunner) =>
  budget.execute(calls, run, vi.fn(), new AbortController().signal);
afterEach(() => { vi.useRealTimers(); });

describe("shared tool budget", () => {
  it("rescues the previous checked candidate when the replacement fails after 214 seconds", async () => {
    vi.useFakeTimers();
    let refs: PendingDraft[] = [];
    const budget = new ToolBudget({ deadlineAt: Date.now() + 270_000, pendingRefs: () => refs });
    await step(budget, [read("source")], async () => done("version: 4"));
    await step(budget, [edit("first")], async () => { refs = [active]; return done("draft"); });
    await step(budget, [read("preview")], async () => done("preview"));
    vi.advanceTimersByTime(214_000);
    const replace = vi.fn<ToolRunner>().mockResolvedValue(invalid);
    const runs = await step(budget, [discard, edit("second")], replace);
    expect(replace).toHaveBeenCalledExactlyOnceWith("propose_whiteboard_edit", edit("second").input, undefined, ref);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ isError: true, code: "replacement_failed" });
    const note = budget.annotate(runs).at(-1)!.content;
    expect(note).toContain("finish_page_draft");
    expect(note).toContain(JSON.stringify(ref));
    expect(budget.canCorrectDraft()).toBe(false);
    expect(budget.final).toBe(false);
    const save = vi.fn<ToolRunner>().mockImplementation(async () => { refs = []; return saved; });
    const delivery = await step(budget, [read("late"), discard, submit], save);
    expect(save).toHaveBeenCalledExactlyOnceWith("finish_page_draft", submit.input, undefined);
    expect(delivery.slice(0, 2).map(r => r.code)).toEqual(["reserved", "reserved"]);
    expect(budget.final).toBe(true);
    expect(budget.annotate(delivery).at(-1)!.content).not.toContain("left unsubmitted");
    expect(budget.report()).toMatchObject({ wrapReason: "time", toolRounds: 5, pageWork: { applied: 1, discarded: 0, pendingDrafts: 0 } });
    expect(JSON.stringify(budget.report())).not.toContain("draft:x");
  });

  it("allows a late failed mutation one focused repair, then requires an explicit submit", async () => {
    const budget = new ToolBudget({ deadlineAt: Date.now() + 56_000 });
    const failed = await step(budget, [edit("one")], async () => invalid);
    expect(budget.annotate(failed)[0].content).toContain("one correction");
    const repaired = await step(budget, [edit("fixed")], async () => ({ ...done(), hasDrafts: true }));
    expect(budget.annotate(repaired)[0].content).toContain("finish_page_draft");
    const run = vi.fn<ToolRunner>();
    const skipped = await step(budget, [edit("rebuild")], run);
    expect(run).not.toHaveBeenCalled();
    expect(budget.annotate(skipped)[0].content).toContain("left unsubmitted");
    await expect(step(budget, [submit], run)).rejects.toThrow(STEP_LIMIT_MESSAGE);
    expect(run).not.toHaveBeenCalled();
  });

  it("guards the actual working limit even if every call makes progress", async () => {
    const budget = new ToolBudget();
    for (let i = 0; i < MAX_TOOL_ROUNDS - 1; i++) {
      const calls = [read("a", { fromBlock: i + 1 }), read("b", { fromBlock: i + 2 })];
      const runs = await step(budget, calls, async () => done());
      const hinted = budget.annotate(runs);
      expect(hinted[0]).toBe(runs[0]);
      if (i === MAX_TOOL_ROUNDS - 3) expect(hinted[1].content).toContain("time permitting");
      expect(runs[1].content).toBe("ok");
    }
    expect(budget.final).toBe(true);
    expect(budget.report()).toMatchObject({ wrapReason: "steps", toolRounds: MAX_TOOL_ROUNDS - 1 });
  });

  it.each([delimitFileContent, delimitPageContent])("detects repeated private reads despite fresh boundaries", async delimit => {
    const budget = new ToolBudget();
    const run = async () => done(delimit("private"));
    await step(budget, [read("1", { fromBlock: 1, noteId: "id" })], run);
    const repeat = await step(budget, [read("2", { noteId: "id", fromBlock: 1 })], run);
    expect(budget.annotate(repeat)[0].content).toContain("No new result");
    await step(budget, [read("3", { noteId: "id", fromBlock: 1 })], run);
    expect(budget.report()).toMatchObject({ wrapReason: "stalled", repeatedReads: 2 });
    expect(JSON.stringify(budget.report())).not.toContain("private");
  });

  it("treats subsequent image batches, changed pages and successful corrections as new work", async () => {
    const budget = new ToolBudget();
    for (let i = 0; i < 5; i++) {
      await step(budget, [read("images")], async () => ({ ...done(), images: [{ mimeType: "image/png", base64: btoa(String(i)) }] }));
    }
    const page = async () => done("v1");
    await step(budget, [read("a")], page);
    await step(budget, [edit("bad")], async () => invalid);
    await step(budget, [read("verify")], page);
    expect(budget.final).toBe(false);
    await step(budget, [edit("correction")], async () => saved);
    await step(budget, [read("latest")], async () => done("v2"));
    expect(budget.final).toBe(false);
    expect(budget.report()).toMatchObject({ repeatedReads: 1, pageWork: { applied: 1 } });
  });

  it("does not duplicate a delivered write with reordered object keys and does allow an updated version", async () => {
    const budget = new ToolBudget();
    const run = vi.fn<ToolRunner>().mockResolvedValue(saved);
    await step(budget, [edit("a", { noteId: "p", edits: [{ op: "rotate", angle: 45 }], version: 4 })], run);
    const duplicate = await step(budget, [edit("b", { version: 4, noteId: "p", edits: [{ angle: 45, op: "rotate" }] })], run);
    expect(duplicate[0].code).toBe("duplicate");
    expect(run).toHaveBeenCalledOnce();
    await step(budget, [edit("c", { version: 5, noteId: "p", edits: [{ angle: 45, op: "rotate" }] })], run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("prioritizes current time over tool counts and preserves the final reply window", async () => {
    vi.useFakeTimers();
    const budget = new ToolBudget({ deadlineAt: Date.now() + 120_000 });
    const result = await step(budget, [read("large")], async () => {
      vi.advanceTimersByTime(70_000);
      return done();
    });
    expect(budget.annotate(result)[0].content).toContain("last tool step");
    expect(budget.report().wrapReason).toBe("time");
    expect(budget.canCorrectDraft()).toBe(false);
  });

  it("leaves room for an answer on small contexts and stops search at its independent cap", async () => {
    const budget = new ToolBudget({ contextWindow: 128_000 });
    await step(budget, [read("large")], async () => done("字".repeat(20_000)));
    expect(budget.final).toBe(false);
    await step(budget, [read("second")], async () => done("文".repeat(10_000)));
    expect(budget.report().wrapReason).toBe("context");
    const search = new ToolBudget();
    search.recordSearches(MAX_WEB_SEARCHES_PER_ANSWER);
    await step(search, [read("search")], async () => done());
    expect(search.report().wrapReason).toBe("search");
  });

  it("holds the correction step for the failed page and never admits image generation", async () => {
    const budget = new ToolBudget({ deadlineAt: Date.now() + 55_000 });
    await step(budget, [edit("fail")], async () => invalid);
    const run = vi.fn<ToolRunner>().mockResolvedValue(done());
    const result = await step(budget, [
      { id: "image", name: "generate_image", input: { prompt: "unrelated" } },
      edit("other", { noteId: "other", version: 1, draft: true }),
      edit("publish", { noteId: "p", version: 4, draft: false }),
      edit("corrected", { noteId: "p", version: 5, draft: true }),
    ], run);
    expect(result.slice(0, 3).map(r => r.code)).toEqual(["reserved", "reserved", "reserved"]);
    expect(run).toHaveBeenCalledExactlyOnceWith("propose_whiteboard_edit", { noteId: "p", version: 5, draft: true }, undefined);
  });

  it("keeps the draft when a replacement uses an equivalent page ID", async () => {
    const budget = new ToolBudget({ pendingRefs: () => [active] });
    const run = vi.fn<ToolRunner>().mockResolvedValue(invalid);
    const input = { noteId: " p ", version: 2, draft: true };
    const result = await step(budget, [discard, edit("new", input)], run);
    expect(run).toHaveBeenCalledExactlyOnceWith("propose_whiteboard_edit", input, undefined, ref);
    expect(result[0].code).toBe("replacement_failed");
  });

  it("does not count recycling the same draft with fresh temporary IDs as new work", async () => {
    let current = { ...active };
    const budget = new ToolBudget({ pendingRefs: () => [current] });
    const run = async () => {
      current = { ...current, noteId: current.noteId + "x" };
      return { ...done(), hasDrafts: true };
    };
    await step(budget, [edit("start")], run);
    for (let i = 0; i < 3; i++) {
      await step(budget, [{ ...discard, input: { noteId: current.noteId, version: current.version, action: "discard" } }, edit("same")], run);
    }
    expect(budget.report().wrapReason).toBe("stalled");
    expect(budget.annotate([done()])[0].content).toContain("finish_page_draft");
  });

  it.each([false, true])("can submit before finalizing a paused Claude search (waiting: %s)", async waiting => {
    vi.useFakeTimers();
    const budget = new ToolBudget({ deadlineAt: Date.now() + 70_000 });
    await step(budget, [edit("first")], async () => ({ ...done(), hasDrafts: true }));
    vi.advanceTimersByTime(15_000);
    expect(budget.pause(waiting)).toBe(false);
    const run = vi.fn<ToolRunner>().mockResolvedValue(saved);
    await step(budget, [submit], run);
    expect(run).toHaveBeenCalledOnce();
    expect(budget.final).toBe(true);
  });

  it("disables optional review on the search that exhausts the allowance", async () => {
    const budget = new ToolBudget();
    expect(budget.canCorrectDraft()).toBe(true);
    budget.recordSearches(MAX_WEB_SEARCHES_PER_ANSWER);
    await step(budget, [submit], async () => {
      expect(budget.canCorrectDraft()).toBe(false);
      return saved;
    });
    expect(budget.final).toBe(true);
  });

  it("fits a burst of long CJK reads into the remaining context without cutting private boundaries", async () => {
    const budget = new ToolBudget({ contextWindow: 128_000 });
    const content = delimitFileContent("文".repeat(19_500));
    const calls = Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: "read_file", input: { fileId: String(i) } }));
    const results = budget.annotate(await step(budget, calls, async () => done(content)));
    expect(results).toHaveLength(calls.length);
    expect(results[0].content).toBe(content);
    expect(results.slice(1).every(run => run.isError && !run.content.includes("文"))).toBe(true);
    expect(results.reduce((n, run) => n + estimateTokens(run.content), 0)).toBeLessThan(25_600);
    expect(budget.report()).toMatchObject({ omittedResults: 9, wrapReason: "context" });
  });
});
