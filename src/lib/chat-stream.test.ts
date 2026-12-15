import { describe, expect, it, vi } from "vitest";
import { applyActivityEvent, type ActivityStep } from "./chat-activity";
import { deriveTurnCharacterState } from "./characters";
import { parseChatStreamLine, readChatEventStream } from "./chat-stream";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "./workspace-page-list";

function sseStreamFrom(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("parseChatStreamLine", () => {
  it("reads text deltas, activity events, and ignores everything else", () => {
    expect(parseChatStreamLine('data: "Hello"')).toBe("Hello");
    expect(parseChatStreamLine('  data:"\\n"  ')).toBe("\n");
    const event = { type: "tool", id: "1", status: "running", name: "read_note" };
    expect(parseChatStreamLine(`data: ${JSON.stringify({ activity: event })}`)).toEqual(event);
    expect(parseChatStreamLine('data: {"generatingImage":true}')).toEqual({ generatingImage: true });
    expect(parseChatStreamLine('data: {"generatingImage":"true"}')).toBeNull();
    expect(parseChatStreamLine("data: {}")).toBeNull();
    expect(parseChatStreamLine("data: [DONE]")).toBeNull();
    expect(parseChatStreamLine("data:")).toBeNull();
    expect(parseChatStreamLine(": keep-alive")).toBeNull();
    expect(parseChatStreamLine("")).toBeNull();
  });

  it("throws on a malformed data line so callers can skip it", () => {
    expect(() => parseChatStreamLine("data: {oops")).toThrow();
  });
});

describe("readChatEventStream", () => {
  it("flags streamFailed=true and preserves partial output when a stream emits failure before normal EOF", async () => {
    const partial = "Photosynthesis converts light";
    const errorLine = "\n\nRequest failed: Provider connection reset.";
    const failureEvent = {
      type: "failure" as const,
      id: "request-failure",
      offset: partial.length + 2,
      detail: "Provider connection reset.",
    };
    const stream = sseStreamFrom([
      `data: ${JSON.stringify(partial)}\n\n`,
      `data: ${JSON.stringify(errorLine)}\n\ndata: ${JSON.stringify({ activity: failureEvent })}\n\n`,
    ]);

    let content = "";
    let steps: ActivityStep[] = [];
    const { streamFailed } = await readChatEventStream(stream, (chunk, activity) => {
      content += chunk;
      steps = activity.reduce(applyActivityEvent, steps);
    });

    expect(streamFailed).toBe(true);
    expect(content).toBe(`${partial}${errorLine}`);
    expect(steps).toEqual([
      { kind: "failure", id: "request-failure", offset: partial.length + 2, detail: "Provider connection reset." },
    ]);

    const outcome = streamFailed ? "error" : "completed";
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: true, outcome })).toBe("error");
  });

  it("flags streamFailed=true and preserves partial output when a data frame is malformed before normal EOF", async () => {
    const stream = sseStreamFrom([
      `data: "Hello "\n\n`,
      `data: {oops\n\n`,
      `data: "world"\n\n`,
    ]);
    let content = "";
    const { streamFailed } = await readChatEventStream(stream, (chunk) => {
      content += chunk;
    });
    expect(streamFailed).toBe(true);
    expect(content).toBe("Hello world");
  });

  it("returns streamFailed=false on a clean completed stream", async () => {
    const stream = sseStreamFrom([
      `data: "Hello "\n\n`,
      `data: "world"\n\n`,
    ]);
    let content = "";
    const { streamFailed } = await readChatEventStream(stream, (chunk) => {
      content += chunk;
    });
    expect(streamFailed).toBe(false);
    expect(content).toBe("Hello world");
  });
});

describe("readChatEventStream coalescing and completion", () => {
  // 手で流す時を決めるスケジューラー（テストでは flush を呼ぶまで流さない）。
  function manualScheduler() {
    const queued: (() => void)[] = [];
    return {
      schedule: (flush: () => void) => {
        queued.push(flush);
        return () => { const index = queued.indexOf(flush); if (index >= 0) queued.splice(index, 1); };
      },
      runAll: () => { for (const flush of queued.splice(0)) flush(); },
      get pending() { return queued.length; },
    };
  }

  function controlledStream() {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    return {
      stream,
      push: (text: string) => controller.enqueue(encoder.encode(text)),
      close: () => controller.close(),
      error: (reason: unknown) => controller.error(reason),
    };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("flushes the generation marker immediately before the caption, outside activity", async () => {
    const scheduler = manualScheduler();
    const source = controlledStream();
    let clock = 10;
    const batch = vi.fn();
    const reading = readChatEventStream(source.stream, batch, { schedule: scheduler.schedule, now: () => clock });
    source.push('data: {"activity":{"type":"thought","id":"t","delta":"x"}}\n\ndata: {"generatingImage":false}\n\n');
    await tick();
    expect(batch).not.toHaveBeenCalled();
    clock = 45;
    source.push('data: {"generatingIm');
    source.push('age":true}\n\ndata: "Caption"\n\n');
    await tick();
    expect(batch).toHaveBeenCalledExactlyOnceWith("", [{ type: "thought", id: "t", delta: "x" }], 45, true);
    source.close();
    expect((await reading).streamFailed).toBe(false);
    expect(batch).toHaveBeenLastCalledWith("Caption", [], 45);
  });

  it("merges many network chunks into one render per scheduled frame and records when text first arrived", async () => {
    const scheduler = manualScheduler();
    const source = controlledStream();
    let clock = 1_000;
    const batches: { chunk: string; activity: number; receivedAt: number }[] = [];
    const reading = readChatEventStream(source.stream, (chunk, activity, receivedAt) => {
      batches.push({ chunk, activity: activity.length, receivedAt });
    }, { schedule: scheduler.schedule, now: () => clock });

    source.push(`data: ${JSON.stringify({ activity: { type: "thinking", id: "r1", delta: "…" } })}\n\n`);
    await tick();
    clock = 1_250;
    source.push(`data: "Hel"\n\n`);
    await tick();
    clock = 1_260;
    source.push(`data: "lo"\n\ndata: " world"\n\n`);
    await tick();
    expect(batches).toEqual([]);
    expect(scheduler.pending).toBe(1);

    scheduler.runAll();
    expect(batches).toEqual([{ chunk: "Hello world", activity: 1, receivedAt: 1_250 }]);

    clock = 1_400;
    source.push(`data: "!"\n\n`);
    await tick();
    source.close();
    await reading;
    // The tail is flushed right away when the stream ends, without waiting for another frame.
    expect(batches.at(-1)).toEqual({ chunk: "!", activity: 0, receivedAt: 1_400 });
    expect(scheduler.pending).toBe(0);
  });

  it("flushes the pending text before rethrowing when the read is aborted (stop fallback)", async () => {
    const scheduler = manualScheduler();
    const source = controlledStream();
    let content = "";
    const reading = readChatEventStream(source.stream, (chunk) => { content += chunk; }, { schedule: scheduler.schedule });
    source.push(`data: "partial answer"\n\n`);
    await tick();
    expect(content).toBe("");
    source.error(new DOMException("aborted", "AbortError"));
    await expect(reading).rejects.toThrow("aborted");
    expect(content).toBe("partial answer");
    expect(scheduler.pending).toBe(0);
  });

  it("stops reading and rejects when rendering a scheduled batch throws", async () => {
    const scheduler = manualScheduler();
    const source = controlledStream();
    const reading = readChatEventStream(source.stream, () => { throw new Error("render failed"); }, { schedule: scheduler.schedule });
    source.push(`data: "Hel"\n\n`);
    await tick();
    expect(() => scheduler.runAll()).not.toThrow();
    await expect(reading).rejects.toThrow("render failed");
  });

  it("returns the completion event and ignores it as text, while older streams without it return null", async () => {
    const done = {
      sessionId: "s1", userMessageId: "cuser000000000000000000", assistantMessageId: "cansw000000000000000000",
      active: true, versions: false, attachments: false, proposals: 0, thinkingMs: 1200, updatedAt: "2026-12-09T00:00:00.000Z", title: "Plan",
    };
    let content = "";
    const result = await readChatEventStream(sseStreamFrom([`data: "Hi"\n\ndata: ${JSON.stringify({ done })}\n\n`]), (chunk) => { content += chunk; });
    expect(content).toBe("Hi");
    expect(result).toEqual({ streamFailed: false, done });
    expect(parseChatStreamLine(`data: ${JSON.stringify({ done })}`)).toBeNull();

    const older = await readChatEventStream(sseStreamFrom([`data: "Hi"\n\n`]), () => {});
    expect(older.done).toBeNull();
    // An incomplete completion event is ignored rather than trusted.
    const broken = await readChatEventStream(sseStreamFrom([`data: {"done":{"sessionId":"s1"}}\n\n`]), () => {});
    expect(broken).toEqual({ streamFailed: false, done: null });
  });

  it("detaches in-flight workspace page list reads immediately when an auto-applied proposal arrives in the stream", async () => {
    try {
      resetWorkspacePageListForTests();
      vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true });
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url === "/api/pages") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        // Keep syncAutoAppliedProposal's readPage(/api/pages/pg-auto) pending so detachment is proven immediate.
        return new Promise<Response>(() => {});
      }));

      const preCall = fetchWorkspacePageList();
      expect(listResolvers).toHaveLength(1);

      const autoApplied = {
        type: "create_proposal",
        id: "auto-stream-1",
        title: "Auto note",
        icon: null,
        content: "",
        proposed: { title: "Auto note", icon: null, blocks: [] },
        status: "applied",
        autoApplied: true,
        appliedPageId: "pg-auto",
      };
      await readChatEventStream(sseStreamFrom([`data: ${JSON.stringify({ activity: autoApplied })}\n\n`]), () => {});

      const postCall = fetchWorkspacePageList();
      expect(listResolvers).toHaveLength(2);

      const preRows = [{ id: "p1", kind: "note", title: "Before", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }];
      const postRows = [...preRows, { id: "pg-auto", kind: "note", title: "Auto note", icon: null, version: 1, updatedAt: "2026-12-01T00:01:00.000Z" }];
      listResolvers[0](Response.json({ pages: preRows }));
      listResolvers[1](Response.json({ pages: postRows }));
      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
    } finally {
      resetWorkspacePageListForTests();
      vi.unstubAllGlobals();
    }
  });
});

it("accepts a committed answer without waiting for a transport close", async () => {
  const done = { sessionId: "s", userMessageId: "u", assistantMessageId: "a", active: true, attachments: true, versions: false, proposals: 0 };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ done })}\n\n`)); },
    pull() { throw new Error("reset after done"); },
  });
  expect((await readChatEventStream(stream, () => {})).done).toEqual(done);
});
