import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_ROUNDS, isNearDeadline, isReadOnlyTool, readToolArguments, runToolCalls, toolStepsLeft, withBudgetNote,
  type ToolCall, type ToolRun,
} from "./chat-tools";
import type { ToolOutcome } from "./answer-stats";

const read = (id: string, input: unknown = { noteId: id }): ToolCall => ({ id, name: "read_note", input });
const write = (id: string, input: unknown = { noteId: "p1", edit: id }): ToolCall => ({ id, name: "propose_note_edit", input });
const done = (content = "ok"): ToolRun => ({ content, label: "Done" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

let logs: ReturnType<typeof vi.spyOn>;
beforeEach(() => { logs = vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("readToolArguments", () => {
  it("reads objects and explains what is wrong with anything else", () => {
    expect(readToolArguments('{"noteId":"p1"}')).toEqual({ input: { noteId: "p1" } });
    expect(readToolArguments("")).toEqual({ input: {} });
    expect(readToolArguments({ noteId: "p1" })).toEqual({ input: { noteId: "p1" } });
    const broken = readToolArguments('{"noteId":');
    expect(broken.input).toEqual({});
    expect(broken.error).toBeTruthy();
    expect(readToolArguments("[1,2]")).toEqual({ input: {}, error: "the arguments must be a JSON object" });
  });
});

describe("runToolCalls", () => {
  it("does not run a call whose arguments were not valid JSON and asks the model to resend it", async () => {
    const runTool = vi.fn();
    const send = vi.fn();
    const [run] = await runToolCalls([{ ...read("c1", {}), argumentsError: "Unexpected end of JSON input" }], runTool, send);
    expect(runTool).not.toHaveBeenCalled();
    expect(run).toMatchObject({ isError: true, label: "Invalid tool arguments" });
    expect(run.content).toContain("not valid JSON (Unexpected end of JSON input)");
    expect(send.mock.calls.map(([event]) => event.status)).toEqual(["running", "done"]);
  });

  it("runs an identical call only once and points the duplicate at the first result", async () => {
    const runTool = vi.fn(async () => done("page text"));
    const send = vi.fn();
    const runs = await runToolCalls([read("c1", { noteId: "p1" }), read("c2", { noteId: "p1" }), read("c3", { noteId: "p2" })], runTool, send);
    expect(runTool).toHaveBeenCalledTimes(2);
    expect(runs[0].content).toBe("page text");
    expect(runs[1].content).toContain("identical to an earlier call");
    expect(runs[2].content).toBe("page text");
    // 重複分は途中経過に出さない。
    expect(send.mock.calls.filter(([event]) => event.id === "c2")).toEqual([]);
  });

  it("runs read tools together but proposal tools one at a time, in order", async () => {
    const order: string[] = [];
    const gates = new Map([["r1", deferred<ToolRun>()], ["r2", deferred<ToolRun>()], ["w1", deferred<ToolRun>()], ["w2", deferred<ToolRun>()]]);
    const runTool = vi.fn((name: string, input: unknown) => {
      const id = (input as { tag: string }).tag;
      order.push(`start ${id}`);
      return gates.get(id)!.promise.then((run) => { order.push(`end ${id}`); return run; });
    });
    const pending = runToolCalls([
      write("w1", { tag: "w1" }), read("r1", { tag: "r1" }), write("w2", { tag: "w2" }), read("r2", { tag: "r2" }),
    ], runTool, () => {});
    await Promise.resolve();
    await Promise.resolve();
    // 読むツールは 2 つとも始まり、2 つ目の提案は 1 つ目が終わるまで始まらない。
    expect(order).toEqual(["start r1", "start r2", "start w1"]);
    gates.get("w1")!.resolve(done("w1"));
    await vi.waitFor(() => expect(order).toContain("start w2"));
    for (const id of ["r1", "r2", "w2"]) gates.get(id)!.resolve(done(id));
    const runs = await pending;
    expect(runs.map((run) => run.content)).toEqual(["w1", "r1", "w2", "r2"]);
    expect(order.indexOf("end w1")).toBeLessThan(order.indexOf("start w2"));
  });

  it("aborts a slow read and keeps its timeout error even if cancellation produces a partial result", async () => {
    const cancelled = vi.fn();
    const runs = await runToolCalls([read("c1")], (_name, _args, signal) => new Promise<ToolRun>(resolve => {
      signal?.addEventListener("abort", () => { cancelled(); resolve(done("partial")); });
    }), () => {}, { readTimeoutMs: 10 });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(runs[0]).toMatchObject({ isError: true, label: "Tool timed out", code: "timeout" });
    expect(runs[0].content).toContain("did not finish within");
  });

  it("does not start additional reads after a disconnect", async () => {
    const controller = new AbortController();
    const runTool = vi.fn(async () => { controller.abort(); return done(); });
    const results = await runToolCalls([read("a"), read("b")], runTool, () => {}, { signal: controller.signal });
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(results.map(result => result.code)).toEqual(["stopped", "stopped"]);
  });

  it("stops waiting for read tools when the answer is stopped, and skips proposals that have not started", async () => {
    const abort = new AbortController();
    const gate = deferred<ToolRun>();
    const runTool = vi.fn((name: string, _args: unknown, signal?: AbortSignal) => {
      if (name !== "read_note") return gate.promise;
      return new Promise<ToolRun>(resolve => signal?.addEventListener("abort", () => resolve(done("partial"))));
    });
    const pending = runToolCalls([read("r1"), write("w1"), write("w2")], runTool, () => {}, { signal: abort.signal });
    await Promise.resolve();
    abort.abort();
    expect(runTool.mock.calls[0][2]?.aborted).toBe(true);
    expect(runTool.mock.calls[1][2]).toBeUndefined();
    // 実行中の提案は最後まで待つ（作った提案が回答に届くように）。
    gate.resolve(done("w1"));
    const runs = await pending;
    expect(runs[0].content).toContain("stopped before this tool finished");
    expect(runs[1].content).toBe("w1");
    expect(runs[2]).toMatchObject({ isError: true, label: "Skipped tool call" });
    expect(runTool).toHaveBeenCalledTimes(2);
  });

  it("tells the model a temporary failure may be retried once, and logs no arguments or Prisma text", async () => {
    const transient = Object.assign(new Error("Connection terminated unexpectedly"), { name: "Error" });
    const prisma = Object.assign(new Error("Invalid `prisma.note.update()` invocation: PRIVATE PAGE TEXT"), {
      name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.0.0",
    });
    const runTool = vi.fn(async (name: string) => { throw name === "read_note" ? transient : prisma; });
    const runs = await runToolCalls([read("c1", { noteId: "SECRET-ARG" }), write("c2", { noteId: "p1", markdown: "SECRET-ARG" })], runTool, () => {});
    expect(runs[0]).toMatchObject({ isError: true, label: "Tool failed" });
    expect(runs[0].content).toContain("temporary server error");
    expect(runs[1].content).toBe("The tool failed. Tell the user it could not be completed.");
    const written = logs.mock.calls.map(([line]) => String(line)).join("\n");
    expect(written).toContain('"evt":"chat.tool_threw"');
    expect(written).toContain('"errorCode":"P2002"');
    expect(written).not.toContain("SECRET-ARG");
    expect(written).not.toContain("PRIVATE PAGE TEXT");
  });

  it("repairs lone surrogates in tool results before they reach the provider", async () => {
    const [run] = await runToolCalls([read("c1")], async () => done("a\uD800b"), () => {});
    expect(run.content).toBe("a�b");
  });

  it("answers calls beyond the per-round limit without running them", async () => {
    const runTool = vi.fn(async () => done());
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_ROUND + 1 }, (_, index) => read(`c${index}`));
    const runs = await runToolCalls(calls, runTool, () => {});
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_ROUND);
    expect(runs.at(-1)).toMatchObject({ isError: true, label: "Skipped tool call" });
    expect(runs.at(-1)!.content).toContain("Too many tool calls");
  });
});

describe("tool outcomes for the answer log", () => {
  it("records each call's name, result kind and time, never its arguments", async () => {
    const outcomes: ToolOutcome[] = [];
    const runTool = vi.fn(async (_name: string, input: unknown) => {
      const id = (input as { noteId?: string }).noteId;
      if (id === "slow") return new Promise<ToolRun>(() => {});
      if (id === "missing") return { content: "Page not found.", isError: true, label: "Page not found" };
      return done();
    });
    await runToolCalls([
      read("c1", { noteId: "SECRET-ARG" }),
      read("c2", { noteId: "SECRET-ARG" }),
      read("c3", { noteId: "missing" }),
      read("c4", { noteId: "slow" }),
      { id: "c5", name: "read_note", input: {}, argumentsError: "Unexpected token" },
      read("c6", { noteId: "over the limit" }),
    ], runTool, () => {}, { readTimeoutMs: 10, outcomes });
    const byCode = (code?: string) => outcomes.filter((item) => item.code === code);
    expect(outcomes).toHaveLength(6);
    expect(byCode(undefined)).toEqual([{ name: "read_note", ok: true, ms: expect.any(Number) }]);
    expect(byCode("duplicate")).toEqual([{ name: "read_note", ok: true, code: "duplicate", ms: 0 }]);
    expect(byCode("error")).toHaveLength(1);
    expect(byCode("timeout")).toHaveLength(1);
    expect(byCode("invalid_args")).toHaveLength(1);
    expect(byCode("too_many")).toHaveLength(1);
    expect(JSON.stringify(outcomes)).not.toContain("SECRET-ARG");
  });
});

describe("tool budget", () => {
  it("reserves time for submission and explicitly distinguishes expired drafts from real proposals", () => {
    const runs = [{ content: "draft", label: "Previewed", hasDrafts: true }];
    expect(withBudgetNote(runs, { round: MAX_TOOL_ROUNDS - 3, wrapUp: false })[0].content).toContain("finish_page_draft");
    expect(withBudgetNote(runs, { round: 1, wrapUp: true })[0].content).toContain("left unsubmitted");
    expect(runs[0].content).toBe("draft");
  });
  it("adds the steps left to the last result once few are left, and the wrap-up note on the last step", () => {
    const runs = [done("first"), { ...done("second"), images: [{ mimeType: "image/png" as const, base64: "AAAA" }] }];
    expect(toolStepsLeft(0)).toBe(6);
    expect(withBudgetNote(runs, { round: 0, wrapUp: false })).toBe(runs);
    const hinted = withBudgetNote(runs, { round: 4, wrapUp: false });
    expect(hinted[0].content).toBe("first");
    expect(hinted[1].content).toBe("second\n\n(Tool steps left in this answer: 2)");
    expect(hinted[1].images).toEqual(runs[1].images);
    const last = withBudgetNote(runs, { round: 6, wrapUp: true });
    expect(last[1].content).toContain("This was your last tool step for this answer.");
    expect(withBudgetNote([], { round: 6, wrapUp: true })).toEqual([]);
  });

  it("knows when the deadline is near and which tools only read", () => {
    expect(isNearDeadline(undefined)).toBe(false);
    expect(isNearDeadline(Date.now() + 30_000)).toBe(true);
    expect(isNearDeadline(Date.now() + 120_000)).toBe(false);
    expect(["search_notes", "list_pages", "list_projects", "read_note", "list_chat_attachments", "preview_page"].every(isReadOnlyTool)).toBe(true);
    expect(["propose_note_edit", "propose_slides_create"].some(isReadOnlyTool)).toBe(false);
  });
});
