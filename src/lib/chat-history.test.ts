import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readStoredImage: vi.fn(),
  prepareClaudeImage: vi.fn(),
}));
vi.mock("@/lib/claude-image", () => ({ prepareClaudeImage: mocks.prepareClaudeImage }));

vi.mock("@/lib/storage", () => ({
  readStoredImage: mocks.readStoredImage,
}));

import { buildHistoryInput, imageReferenceSources, type HistoryHygiene, type HistoryMessage } from "./chat-history";
import { buildAnthropicRequest } from "./anthropic-messages";
import { SYSTEM_NOTE_PREFIX, type ProposalFact } from "./chat-turn-context";
import { failureText } from "./failure-text";
import { UPSTREAM_ERROR_SENTENCES } from "./upstream-fetch";

function textAttachment(filename: string, extractedText: string) {
  return {
    filename,
    mimeType: "text/plain",
    size: extractedText.length,
    extractedText,
    imageStoragePath: null,
  };
}

function imageAttachment(filename: string, storagePath: string, size = 3) {
  return {
    filename,
    mimeType: "image/png",
    size,
    extractedText: null,
    imageStoragePath: storagePath,
  };
}

describe("buildHistoryInput", () => {
  it("respects the image budget left after current-turn images", async () => {
    mocks.readStoredImage.mockResolvedValue(Buffer.from("image"));
    const messages: HistoryMessage[] = [{ id: "old", role: "USER", content: "Earlier image", attachments: [imageAttachment("old.png", "old.png", 5)] }];
    const { history: input } = await buildHistoryInput(messages, true, 5, 120_000, 0);
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).not.toContain("input_image");
  });
  it("excludes broken assistant tool markup without changing user text", async () => {
    const markup = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="search">';
    const { history: input } = await buildHistoryInput([
      { id: "bad", role: "ASSISTANT", content: markup, attachments: [] },
      { id: "good", role: "ASSISTANT", content: "Normal answer", attachments: [] },
      { id: "user", role: "USER", content: markup, attachments: [] },
    ], false);
    expect(input).toEqual([
      { role: "user", content: markup },
      { role: "assistant", content: "Normal answer" },
    ]);
  });
  beforeEach(() => {
    mocks.readStoredImage.mockReset();
  });

  it("restores recent text attachments within the shared character budget", async () => {
    const messages: HistoryMessage[] = [
      {
        id: "newer",
        role: "USER",
        content: "Continue with the newer file",
        attachments: [textAttachment("newer.txt", "n".repeat(100_000))],
      },
      {
        id: "older",
        role: "USER",
        content: "Read the older file",
        attachments: [textAttachment("older.txt", "o".repeat(100_000))],
      },
    ];

    const { history: input } = await buildHistoryInput(messages, false);
    const olderContent = input[0].content as { type: string; text: string }[];
    const newerContent = input[1].content as { type: string; text: string }[];

    expect(input.map((item) => item.role)).toEqual(["user", "user"]);
    expect(olderContent[0].text).toContain("o".repeat(20_000));
    expect(olderContent[0].text).not.toContain("o".repeat(20_001));
    expect(newerContent[0].text).toContain("n".repeat(100_000));

    // Claude can retain stored attachment text beyond the shared 120k-character budget.
    const { history: fullInput } = await buildHistoryInput(messages, false, undefined, Infinity);
    const fullOlderContent = fullInput[0].content as { type: string; text: string }[];
    expect(fullOlderContent[0].text).toContain("o".repeat(100_000));
  });

  it("restores stored images only for image-capable models and skips missing files", async () => {
    mocks.readStoredImage
      .mockResolvedValueOnce(Buffer.from("new"))
      .mockRejectedValueOnce(new Error("missing"));
    const messages: HistoryMessage[] = [
      {
        id: "user",
        role: "USER",
        content: "Compare these images",
        attachments: [
          imageAttachment("available.png", "images/available.png"),
          imageAttachment("missing.png", "images/missing.png"),
        ],
      },
    ];

    const { history: input } = await buildHistoryInput(messages, true);
    const content = input[0].content as { type: string; text?: string; image_url?: string }[];

    expect(content).toEqual([
      { type: "input_text", text: "Compare these images" },
      {
        type: "input_image",
        image_url: `data:image/png;base64,${Buffer.from("new").toString("base64")}`,
      },
    ]);

    mocks.readStoredImage.mockClear();
    const { history: textOnlyInput } = await buildHistoryInput(messages, false);
    expect(textOnlyInput[0].content).toBe("Compare these images");
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
  });

  it("keeps assistant messages as plain text", async () => {
    const { history: input } = await buildHistoryInput(
      [
        {
          id: "assistant",
          role: "ASSISTANT",
          content: "Previous answer",
          attachments: [textAttachment("ignored.txt", "ignored")],
        },
      ],
      true,
    );

    expect(input).toEqual([{ role: "assistant", content: "Previous answer" }]);
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
  });

  it("skips historical images beyond the selected provider's per-image limit", async () => {
    const { history: input } = await buildHistoryInput([{ id: "user", role: "USER", content: "previous image", attachments: [imageAttachment("large.png", "images/large.png", 6 * 1024 * 1024)] }], true, 5 * 1024 * 1024);
    expect(input).toEqual([{ role: "user", content: "previous image" }]);
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
  });
  it("starts reading the images that can still fit at the same time, then adds them newest first", async () => {
    const pending = new Map<string, (buffer: Buffer) => void>();
    mocks.readStoredImage.mockImplementation((path: string) => new Promise<Buffer>((resolve) => pending.set(path, resolve)));
    const messages: HistoryMessage[] = [
      { id: "u3", role: "USER", content: "newest", attachments: [imageAttachment("c.png", "images/c.png"), imageAttachment("d.png", "images/d.png")] },
      { id: "u2", role: "USER", content: "middle", attachments: [imageAttachment("b.png", "images/b.png")] },
      { id: "u1", role: "USER", content: "oldest", attachments: [imageAttachment("a.png", "images/a.png")] },
    ];
    const building = buildHistoryInput(messages, true);
    await vi.waitFor(() => expect(pending.size).toBe(3));
    // Only the three newest images can be sent (MAX_HISTORY_IMAGE_FILES), so the oldest one is never read.
    expect([...pending.keys()]).toEqual(["images/c.png", "images/d.png", "images/b.png"]);
    // Finishing out of order still assembles the newest-first selection in order.
    pending.get("images/b.png")!(Buffer.from("B"));
    pending.get("images/d.png")!(Buffer.from("D"));
    pending.get("images/c.png")!(Buffer.from("C"));
    const { history: input } = await building;
    const images = (turn: number) => (input[turn].content as { type: string; image_url?: string }[])
      .filter((part) => part.type === "input_image")
      .map((part) => Buffer.from(part.image_url!.split(",")[1], "base64").toString());
    expect(input[0].content).toBe("oldest");
    expect(images(1)).toEqual(["B"]);
    expect(images(2)).toEqual(["C", "D"]);
    expect(mocks.readStoredImage).toHaveBeenCalledTimes(3);
  });

  it("reads further back when a newer image is missing or no longer fits, keeping the byte budget", async () => {
    mocks.readStoredImage.mockImplementation(async (path: string) => {
      if (path === "images/missing.png") throw new Error("missing");
      return Buffer.from(path === "images/big.png" ? "x".repeat(8) : "ok");
    });
    const messages: HistoryMessage[] = [
      { id: "u3", role: "USER", content: "newest", attachments: [imageAttachment("missing.png", "images/missing.png"), imageAttachment("big.png", "images/big.png", 8)] },
      { id: "u2", role: "USER", content: "middle", attachments: [imageAttachment("fits.png", "images/fits.png", 2)] },
      { id: "u1", role: "USER", content: "oldest", attachments: [imageAttachment("old.png", "images/old.png", 2)] },
    ];
    // 10 bytes in total: big (8) fits first, fits (2) uses up the rest, old is never sent.
    const { history: input } = await buildHistoryInput(messages, true, 10, 120_000, 10);
    const sent = input.flatMap((turn) => Array.isArray(turn.content)
      ? (turn.content as { type: string; image_url?: string }[]).filter((part) => part.type === "input_image").map((part) => Buffer.from(part.image_url!.split(",")[1], "base64").toString())
      : []);
    expect(sent).toEqual(["ok", "x".repeat(8)]);
    expect(input[0].content).toBe("oldest");
    // Reading ahead counts the newer images against the budget first: big.png (8) would not fit after missing.png (3),
    // so it is read only once missing.png turns out to be gone.
    expect(mocks.readStoredImage.mock.calls.map((call) => call[0])).toEqual(["images/missing.png", "images/fits.png", "images/old.png", "images/big.png"]);
  });

  it("does not download images that the byte budget will turn away", async () => {
    mocks.readStoredImage.mockImplementation(async () => Buffer.from("x".repeat(10)));
    const messages: HistoryMessage[] = [
      { id: "u3", role: "USER", content: "newest", attachments: [imageAttachment("a.png", "images/a.png", 10)] },
      { id: "u2", role: "USER", content: "middle", attachments: [imageAttachment("b.png", "images/b.png", 10)] },
      { id: "u1", role: "USER", content: "oldest", attachments: [imageAttachment("c.png", "images/c.png", 10)] },
    ];
    // 15 bytes in total: only the newest 10-byte image fits.
    await buildHistoryInput(messages, true, 15, 120_000, 15);
    expect(mocks.readStoredImage.mock.calls.map((call) => call[0])).toEqual(["images/a.png"]);
  });

  it("never reads more than four images ahead when rebuilding a turn with many images", async () => {
    let inFlight = 0;
    let peak = 0;
    mocks.readStoredImage.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return Buffer.from("img");
    });
    const attachments = Array.from({ length: 10 }, (_, index) => imageAttachment(`${index}.png`, `images/${index}.png`));
    const { history: [turn] } = await buildHistoryInput([{ id: "prompt", role: "USER", content: "ten images", attachments }], true, 1024, Infinity, Infinity, false, true);
    expect((turn.content as { type: string }[]).filter((part) => part.type === "input_image")).toHaveLength(10);
    expect(mocks.readStoredImage.mock.calls.map((call) => call[0])).toEqual(attachments.map((item) => item.imageStoragePath));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("optimizes historical Claude originals instead of dropping images over five MiB", async () => {
    mocks.readStoredImage.mockResolvedValue(Buffer.from("large original"));
    mocks.prepareClaudeImage.mockResolvedValue({ buffer: Buffer.from("small copy"), mimeType: "image/jpeg" });
    const { history: input } = await buildHistoryInput([{ id: "user", role: "USER", content: "previous image", attachments: [imageAttachment("large.png", "images/large.png", 7 * 1024 * 1024)] }], true, 5 * 1024 * 1024, 120_000, 15 * 1024 * 1024, true);
    expect(mocks.prepareClaudeImage).toHaveBeenCalled();
    expect(JSON.stringify(input)).toContain("data:image/jpeg;base64,");
  });
});

describe("generated images in ordinary history", () => {
  const upload = (id: string, ...paths: string[]): HistoryMessage => ({
    id, role: "USER", content: id, attachments: paths.map(path => imageAttachment(path, path)),
  });
  const result = (id: string, content: string, ...paths: string[]): HistoryMessage => ({
    ...upload(id, ...paths), role: "ASSISTANT", content,
  });
  const image = (data: string) => ({ type: "input_image", image_url: "data:image/png;base64," + Buffer.from(data).toString("base64") });
  const text = (value: unknown) => ({ type: "input_text", text: value });
  const visible = text(expect.stringContaining("attached below and visible to you"));
  const invisible = text(expect.stringContaining("Its pixels are not visible to you"));
  beforeEach(() => {
    mocks.readStoredImage.mockReset().mockImplementation(async path => Buffer.from(path));
    mocks.prepareClaudeImage.mockReset();
  });

  it("picks the newest three uploads and results together, and pairs both notes on one question", async () => {
    const rows = [
      result("a3", "", "C"), upload("u3", "U"), result("a2", "diagram", "B"), upload("u2"),
      result("a1", "", "A"), upload("u1", "old"),
    ];
    const { history, carry } = await buildHistoryInput(rows, true);
    expect(mocks.readStoredImage.mock.calls.map(([key]) => key)).toEqual(["C", "U", "B"]);
    expect(carry).toBeNull();
    expect(history).toEqual([
      { role: "user", content: [text("u1"), invisible] },
      { role: "user", content: "u2" },
      { role: "assistant", content: "diagram" },
      { role: "user", content: [visible, image("B"), text("u3"), image("U"), visible, image("C")] },
    ]);
    expect(imageReferenceSources(rows, new Map(), "u4")).toEqual({ previous: "a3", original: "u3" });
  });

  it("counts pending reads against the window when an earlier failure changes which files fit", async () => {
    const pending = new Map<string, (data: Buffer | null) => void>();
    mocks.readStoredImage.mockImplementation((key: string) => new Promise<Buffer | null>(resolve => pending.set(key, resolve)));
    const files = ["miss", "new", "old", "x", "y"].map((key, index) => imageAttachment(key, key, [5, 7, 5, 1, 1][index]));
    const building = buildHistoryInput([
      { ...result("a", "caption"), attachments: files.slice(0, 2) }, { ...upload("u"), attachments: files.slice(2) },
    ], true, 10, Infinity, 10);
    expect([...pending.keys()]).toEqual(["miss", "old"]);
    pending.get("miss")!(null);
    await vi.waitFor(() => expect(pending.has("new")).toBe(true));
    expect([...pending.keys()]).toEqual(["miss", "old", "new", "x"]);
    pending.get("old")!(Buffer.alloc(5));
    pending.get("new")!(Buffer.alloc(7));
    pending.get("x")!(Buffer.from("x"));
    await vi.waitFor(() => expect(pending.has("y")).toBe(true));
    pending.get("y")!(Buffer.from("y"));
    const { history, carry } = await building;
    expect(history[0].content).toEqual([text("u"), image("x"), image("y")]);
    expect(carry?.images).toHaveLength(1);
  });

  it("preserves attachment order, reports partial visibility and spends only actual bytes", async () => {
    const rows = [result("a", "caption", "one", "two", "six"), upload("u", "old")];
    const { carry, history } = await buildHistoryInput(rows, true, 3, Infinity, 6);
    expect(carry?.images).toEqual([image("one"), image("two")]);
    expect(carry?.text).toContain("2 of them are attached below and visible to you. The rest are not visible to you.");
    expect(history[0].content).toBe("u");
    expect(mocks.readStoredImage.mock.calls.map(([key]) => key)).toEqual(["one", "two"]);
  });

  it.each(["null", "rejected", "empty", "invalid type", "too large", "non-vision", "no budget", "cannot compress"])(
    "falls back to an edit reference for both reply types when %s", async reason => {
      const row = result("a", "", "png");
      if (reason === "invalid type") row.attachments[0].mimeType = "image/svg+xml";
      if (reason === "too large") row.attachments[0].size = 21 * 1024 * 1024;
      if (reason === "null") mocks.readStoredImage.mockResolvedValue(null);
      if (reason === "rejected") mocks.readStoredImage.mockRejectedValue(new Error("missing"));
      if (reason === "empty") mocks.readStoredImage.mockResolvedValue(Buffer.alloc(0));
      if (reason === "cannot compress") mocks.prepareClaudeImage.mockRejectedValue(new Error("unreadable"));
      const build = (content: string) => buildHistoryInput(
        [{ ...row, content }, upload("u")], reason !== "non-vision", 4096, Infinity, reason === "no budget" ? 0 : 4096, reason === "cannot compress",
      );
      expect((await build("")).history).toEqual([{ role: "user", content: [text("u"), invisible] }]);
      const { carry } = await build("caption");
      expect(carry?.text).toContain("Its pixels are not visible to you, but the image can be edited by reference.");
      expect(carry?.images).toEqual([]);
      if (["invalid type", "too large", "non-vision", "no budget"].includes(reason)) expect(mocks.readStoredImage).not.toHaveBeenCalled();
      else expect(mocks.readStoredImage).toHaveBeenCalledTimes(2);
    },
  );

  it("skips dropped tool markup, keeps the budget for older images, and never replays assistant text attachments", async () => {
    const broken = result("bad", "<｜｜DSML｜｜ calls>", "bad");
    const good = result("good", "", "img");
    good.attachments.push(textAttachment("private.txt", "private"));
    const { history } = await buildHistoryInput([broken, upload("u2"), good, upload("u1")], true);
    expect(mocks.readStoredImage.mock.calls.map(([key]) => key)).toEqual(["img"]);
    expect(history).toEqual([{ role: "user", content: [text("u1"), visible, image("img")] }, { role: "user", content: "u2" }]);
  });

  it("uses the bytes left by a missing result for earlier images", async () => {
    mocks.readStoredImage.mockRejectedValueOnce(new Error("unavailable"));
    const { history } = await buildHistoryInput([result("a", "", "bad"), upload("u", "old")], true, 3, Infinity, 3);
    expect(history).toEqual([{ role: "user", content: [text("u"), image("old"), invisible] }]);
  });
});

describe("history hygiene", () => {
  const fact = (overrides: Partial<ProposalFact> = {}): ProposalFact => ({
    id: "pr1", messageId: "a1", kind: "EDIT", pageKind: "note", title: "Biology", pageId: "page1",
    status: "PENDING", stale: false, appliedPageId: null, ...overrides,
  });
  const user = (id: string, content: string): HistoryMessage => ({ id, role: "USER", content, attachments: [] });
  const assistant = (id: string, content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage => ({ id, role: "ASSISTANT", content, attachments: [], ...extra });
  const failed = (partial: string, detail: string) => {
    const errorText = failureText(detail);
    const content = partial ? `${partial}\n\n${errorText}` : errorText;
    return { content, failure: { offset: content.length - errorText.length, detail } };
  };
  const isDeepSeekModel = (model: string) => model.startsWith("deepseek");
  // 新しい順に渡す（route.ts の問い合わせと同じ）。
  const replay = (oldestFirst: HistoryMessage[], hygiene: HistoryHygiene = {}) => buildHistoryInput([...oldestFirst].reverse(), false, undefined, undefined, undefined, false, false, { isDeepSeekModel, ...hygiene });
  const build = async (oldestFirst: HistoryMessage[], hygiene?: HistoryHygiene) => (await replay(oldestFirst, hygiene)).history;
  const texts = (content: unknown) => typeof content === "string" ? [content] : (content as { text: string }[]).map((part) => part.text);

  it("treats a line-start <tool_result> as broken markup only in DeepSeek answers and only outside code fences", async () => {
    const xml = "Here is the format:\n<tool_result>{}</tool_result>";
    const fenced = "```xml\n<tool_result>{}</tool_result>\n```";
    const input = await build([
      user("u1", "q1"), assistant("a1", xml, { model: "gpt-6-luna" }),
      user("u2", "q2"), assistant("a2", xml, { model: "deepseek-flash" }),
      user("u3", "q3"), assistant("a3", fenced, { model: "deepseek-flash" }),
      user("u4", "q4"), assistant("a4", xml, { model: null }),
    ]);
    expect(input.filter((item) => item.role === "assistant").map((item) => item.content)).toEqual([xml, fenced, xml]);
  });

  it("cuts the stored failure sentence and tells the next turn that the answer was interrupted", async () => {
    const { content, failure } = failed("Half an answer", UPSTREAM_ERROR_SENTENCES.network);
    const input = await build([user("u1", "q1"), assistant("a1", content, { failure }), user("u2", "go on")]);
    expect(input[1]).toEqual({ role: "assistant", content: "Half an answer" });
    expect(texts(input[2].content)).toEqual([
      `${SYSTEM_NOTE_PREFIX} Your previous reply was interrupted before it finished.`,
      "go on",
    ]);
    expect(JSON.stringify(input)).not.toContain("Request failed");
  });

  it("keeps text that only looks like a failure when the stored offset does not match", async () => {
    const content = "Quote: Request failed: something";
    const input = await build([user("u1", "q1"), assistant("a1", content, { failure: { offset: 0, detail: "something" } })]);
    expect(input[1]).toEqual({ role: "assistant", content });
  });

  it("skips a failure-only answer and notes it after the message it answered", async () => {
    const { content, failure } = failed("", UPSTREAM_ERROR_SENTENCES.server);
    const input = await build([user("u1", "q1"), assistant("a1", content, { failure }), user("u2", "again")]);
    expect(input.map((item) => item.role)).toEqual(["user", "user"]);
    expect(texts(input[0].content)).toEqual(["q1", `${SYSTEM_NOTE_PREFIX} Your reply to this message failed before showing any text.`]);
    expect(input[1].content).toBe("again");
  });

  it("leaves out a refused request together with the refusal, current and legacy", async () => {
    const refusal = failed("Partial", UPSTREAM_ERROR_SENTENCES.refusal);
    const legacy = failed("", "Claude response stopped: refusal. Please retry.");
    const input = await build([
      user("u1", "hello"), assistant("a1", "hi", { failure: null }),
      user("u2", "bad request"), assistant("a2", refusal.content, { failure: refusal.failure }),
      user("u3", "another bad one"), assistant("a3", legacy.content, { failure: legacy.failure }),
      user("u4", "next"),
    ]);
    expect(input).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "next" },
    ]);
  });

  // 断られた依頼の添付は送らないので、履歴の上限を使わず、ストレージも読まない（外さない古い発言の分を残す）。
  it("ignores concurrent uploads and their results after this prompt", () => {
    const images = [imageAttachment("photo.png", "a.png")];
    const rows = [
      { ...assistant("new", ""), parentId: "later", attachments: images },
      { ...user("later", "upload"), parentId: "this", attachments: images },
      { ...user("before", "first"), parentId: "root", attachments: images },
    ];
    expect(imageReferenceSources(rows, new Map(), "this")).toEqual({ previous: "before", original: "before" });
  });

  it("excludes a refused upload from both previous and original image sources", () => {
    const refusal = failed("", UPSTREAM_ERROR_SENTENCES.refusal);
    const rows = [
      assistant("a2", refusal.content),
      { ...user("u2", "bad"), attachments: [imageAttachment("b.png", "b.png")] },
      { ...user("u1", "ok"), attachments: [imageAttachment("a.png", "a.png")] },
    ];
    expect(imageReferenceSources(rows, new Map([["a2", refusal.failure]]), "next")).toEqual({ previous: "u1", original: "u1" });
  });

  it("does not spend the history attachment budgets on a refused request", async () => {
    mocks.readStoredImage.mockReset();
    mocks.readStoredImage.mockResolvedValue(Buffer.from("image"));
    const refusal = failed("", UPSTREAM_ERROR_SENTENCES.refusal);
    const messages: HistoryMessage[] = [
      { id: "u1", role: "USER", content: "read", attachments: [textAttachment("old.txt", "o".repeat(1_000)), imageAttachment("old.png", "images/old.png")] },
      assistant("a1", "ok"),
      {
        id: "u2", role: "USER", content: "bad",
        attachments: [textAttachment("big.txt", "b".repeat(120_000)), imageAttachment("a.png", "images/a.png"), imageAttachment("b.png", "images/b.png"), imageAttachment("c.png", "images/c.png")],
      },
      assistant("a2", refusal.content, { failure: refusal.failure }),
    ];
    const { history: input } = await buildHistoryInput([...messages].reverse(), true);
    expect(input.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(input)).toContain("old.txt");
    expect(JSON.stringify(input)).toContain("input_image");
    expect(JSON.stringify(input)).not.toContain("big.txt");
    expect(mocks.readStoredImage.mock.calls.map((call) => call[0])).toEqual(["images/old.png"]);
  });

  it("moves the note about earlier proposals past a refused request to the next message", async () => {
    const refusal = failed("", UPSTREAM_ERROR_SENTENCES.refusal);
    const proposals = new Map([["a1", [fact()]]]);
    const rows = [user("u1", "edit"), assistant("a1", "Done.", { failure: null }), user("u2", "bad"), assistant("a2", refusal.content, { failure: refusal.failure })];
    const input = await build([...rows, user("u3", "next")], { proposals });
    expect(texts(input[2].content)[0]).toContain('an edit to the note "Biology" (noteId: page1)');
    expect(texts(input[2].content)[1]).toBe("next");
    // 今回の発言の前が断られた依頼なら、その前の回答の注記が今回の発言に付く。
    expect((await replay(rows, { proposals })).carry?.text).toContain("(noteId: page1)");
  });

  it("preserves the image cue after a mixed reply for follow-up edits", async () => {
    const rows = [assistant("a", "The process has two stages.", { attachments: [imageAttachment("diagram.png", "images/diagram.png")] }),
      user("u", "Explain with a diagram")];
    expect((await buildHistoryInput(rows, false)).carry?.text).toContain("included a generated image");
    expect((await build([...rows].reverse()))[1].content).toBe("The process has two stages.");
  });

  it("replaces a blank image-mode answer with a note on the request", async () => {
    const input = await build([
      user("u1", "draw a cat"),
      assistant("a1", "", { attachments: [imageAttachment("generated-image.png", "images/cat.png")] }),
      user("u2", "make it blue"),
    ]);
    expect(input.map((item) => item.role)).toEqual(["user", "user"]);
    expect(texts(input[0].content)[1]).toBe(`${SYSTEM_NOTE_PREFIX} This message was answered with a generated image. Its pixels are not visible to you, but the image can be edited by reference.`);
  });

  it("describes a proposal-only answer by its fixed facts, never by its status", async () => {
    const proposals = new Map([["a1", [fact(), fact({ id: "pr2", kind: "CREATE", pageKind: "whiteboard", title: "Plan", pageId: null })]]]);
    const rows = [user("u1", "make changes"), assistant("a1", ""), user("u2", "thanks")];
    const pending = await build(rows, { proposals });
    expect(texts(pending[0].content)[1]).toBe(
      `${SYSTEM_NOTE_PREFIX} Your reply to this message had no text and only made these proposals, shown to the user as cards: an edit to the note "Biology" (noteId: page1); a new whiteboard "Plan".`,
    );
    // 適用・破棄で状態が変わっても、履歴の文は変わらない（キャッシュを崩さない）。
    const applied = await build(rows, { proposals: new Map([["a1", proposals.get("a1")!.map((item) => ({ ...item, status: "APPLIED" as const, stale: true }))]]) });
    expect(applied).toEqual(pending);
  });

  it("adds a stable note about proposals to the message after an answer with text", async () => {
    const proposals = new Map([["a1", [fact({ title: "x".repeat(200) })]]]);
    const rows = [user("u1", "edit"), assistant("a1", "I proposed an edit."), user("u2", "ok")];
    const input = await build(rows, { proposals });
    expect(input[1]).toEqual({ role: "assistant", content: "I proposed an edit." });
    const note = texts(input[2].content)[0];
    expect(note).toBe(`${SYSTEM_NOTE_PREFIX} Your previous reply made this proposal, shown to the user as cards: an edit to the note "${"x".repeat(80)}" (noteId: page1).`);
    expect(texts(input[2].content)[1]).toBe("ok");
    // 今回の発言に付けた注記は、次の送信で履歴として送り直すときも同じ文になる。
    expect((await replay(rows.slice(0, 2), { proposals })).carry?.text).toBe(note);
  });

  it("gives the current turn a note only when the newest row is an answer with something to say", async () => {
    expect((await buildHistoryInput([user("u1", "q")], false)).carry).toBeNull();
    expect((await buildHistoryInput([assistant("a1", "plain"), user("u1", "q")], false)).carry).toBeNull();
    expect((await buildHistoryInput([assistant("a1", ""), user("u1", "q")], false)).carry).toBeNull();
    const { content, failure } = failed("part", UPSTREAM_ERROR_SENTENCES.timeout);
    expect((await buildHistoryInput([assistant("a1", content, { failure }), user("u1", "q")], false)).carry?.text).toBe(`${SYSTEM_NOTE_PREFIX} Your previous reply was interrupted before it finished.`);
  });

  it("builds a Claude request after a stopped proposal-only answer", async () => {
    const input = await build([user("u1", "edit"), assistant("a1", ""), user("u2", "and now?")], { proposals: new Map([["a1", [fact()]]]) });
    const body = buildAnthropicRequest({ model: "claude-haiku-5-5", instructions: "x", effort: "low", input: [...input, { role: "user", content: "current" }] });
    expect(body.messages.map((message) => message.role)).toEqual(["user", "user", "user"]);
  });
});

describe("uploaded files in history", () => {
  it("frames stored file text with markers and marks text cut by the history budget", async () => {
    const { history: input } = await buildHistoryInput([
      { id: "newer", role: "USER", content: "Newer", attachments: [textAttachment("a.txt", "a".repeat(100))] },
      { id: "older", role: "USER", content: "Older", attachments: [textAttachment("b.txt", "b".repeat(100))] },
    ], false, undefined, 150);
    const older = (input[0].content as { text: string }[])[0].text;
    const newer = (input[1].content as { text: string }[])[0].text;
    expect(newer).toContain('=== Uploaded file 1: "a.txt" (text/plain) ===');
    expect(newer).not.toContain("[truncated");
    expect(older).toContain(`${"b".repeat(50)}\n[truncated: only the first 50 characters of this file are shown]\n=== End of uploaded file 1 ===`);
  });
});
