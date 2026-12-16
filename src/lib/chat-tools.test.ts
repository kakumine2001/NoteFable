import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_READ_CALLS_PER_ROUND, MAX_TOOL_CALLS_PER_ROUND, isReadOnlyTool, readToolArguments, runToolCalls,
  type ToolCall, type ToolRun, type ToolRunner,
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

  it("reads a changed target again after its write while unrelated reads continue", async () => {
    const gate = deferred<ToolRun>();
    const order: string[] = [];
    let value = "before";
    const run = vi.fn<ToolRunner>(async (name, input) => {
      if (name === "propose_note_edit") {
        const result = await gate.promise;
        value = "after";
        return result;
      }
      order.push((input as { noteId: string }).noteId);
      return done(value);
    });
    const pending = runToolCalls([read("a", { noteId: "p1" }), write("w"), read("b", { noteId: "p1" }), read("c")], run, () => {});
    await Promise.resolve();
    expect(order).toEqual(["p1", "c"]);
    gate.resolve(done("saved"));
    const result = await pending;
    expect(result.map(r => r.content)).toEqual(["before", "saved", "after", "before"]);
  });

  it("does not discard the old draft when the next edit cannot run", async () => {
    const pending = [{ noteId: "draft:d", version: 2, kind: "note", pageId: "p1" }];
    const discard = { id: "d", name: "finish_page_draft", input: { noteId: "draft:d", version: 2, action: "discard" } };
    const edit = write("new", { noteId: "p1", version: 1, draft: true });
    const run = vi.fn<ToolRunner>().mockResolvedValue(done());
    const broken = await runToolCalls([discard, { ...edit, argumentsError: "incomplete" }], run, () => {}, { pending });
    expect(broken.map(r => r.code)).toEqual(["replacement_failed", "invalid_args"]);
    expect(run).not.toHaveBeenCalled();
    const capped = await runToolCalls([read("a"), read("b"), read("c"), read("d"), discard, edit], run, () => {}, { pending });
    expect(capped.slice(-2).map(r => r.code)).toEqual(["replacement_failed", "too_many"]);
    expect(run.mock.calls.map(([name]) => name)).toEqual(Array(4).fill("read_note"));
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
    const calls = Array.from({ length: MAX_READ_CALLS_PER_ROUND + 1 }, (_, index) => read(`c${index}`));
    const runs = await runToolCalls(calls, runTool, () => {});
    expect(runTool).toHaveBeenCalledTimes(MAX_READ_CALLS_PER_ROUND);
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
      write("c6", { noteId: "over the limit" }),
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

describe("read concurrency", () => {
  it("starts queued reads as soon as any earlier read finishes", async () => {
    const slow = deferred<ToolRun>();
    const started: string[] = [];
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_ROUND + 1 }, (_, index) => read(String(index)));
    const batch = runToolCalls(calls, async (_, input) => {
      const id = (input as { noteId: string }).noteId;
      started.push(id);
      return id === "0" ? slow.promise : done(id);
    }, () => {});
    try {
      await vi.waitFor(() => expect(started).toContain(String(MAX_TOOL_CALLS_PER_ROUND)));
    } finally {
      slow.resolve(done("0"));
    }
    expect((await batch).map(r => r.content)).toEqual(calls.map(c => c.id));
  });

  it("accepts a second wave without increasing parallelism or reordering results", async () => {
    let active = 0;
    let peak = 0;
    const calls = Array.from({ length: MAX_READ_CALLS_PER_ROUND }, (_, index) => read(String(index)));
    const runs = await runToolCalls(calls, async (_, input) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return done((input as { noteId: string }).noteId);
    }, () => {});
    expect(peak).toBe(MAX_TOOL_CALLS_PER_ROUND);
    expect(runs.map(run => run.content)).toEqual(calls.map(call => call.id));
  });
  it("classifies page, file and preview reads separately from mutations", () => {
    expect(["search_notes", "list_pages", "list_projects", "read_note", "list_chat_attachments", "preview_page"].every(isReadOnlyTool)).toBe(true);
    expect(["propose_note_edit", "propose_slides_create"].some(isReadOnlyTool)).toBe(false);
  });
});
