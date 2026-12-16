import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  geminiKey: undefined as string | undefined,
  transactions: [] as string[][],
  escaped: [] as string[],
  findSession: vi.fn(), history: vi.fn(), createMessage: vi.fn(), read: vi.fn(), write: vi.fn(), fetch: vi.fn(), consumeUsage: vi.fn(), refundUsage: vi.fn(), room: vi.fn(), discard: vi.fn(),
  // 既存の会話の行を押さえる問い合わせ（FOR UPDATE）。行が無ければ空。
  lock: vi.fn<(query: unknown) => Promise<unknown[]>>(async () => [{ id: "owned", locked: true }]),
  // 消す前に確かめる、どの添付の行からも指されていない画像（既定ではすべて）。
  unreferenced: vi.fn(async (paths: readonly string[]) => [...paths]),
  createSession: vi.fn<(args: { data: object }) => Promise<{ id: string; title: string }>>(async () => ({ id: "new", title: "New" })),
  // 新しいチャットを入れるプロジェクトの所有者確認（chatProject.findFirst）。
  findProject: vi.fn(),
  // 参照画像の一時ファイルを読む（読んだら消す）。
  loadUploads: vi.fn(),
  // 保存されて残った行（トランザクションの中で作った行は、その中で失敗すると消える）。
  rows: { sessions: [] as object[], messages: [] as { id?: string }[], attachments: [], notes: [] },
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "owner" }) }));
vi.mock("@/lib/usage-limits", async (importOriginal) => ({ ...await importOriginal<object>(), consumeUsage: mocks.consumeUsage, refundUsage: mocks.refundUsage, clientNetworkKey: () => null }));
vi.mock("@/lib/env", () => ({ optionalEnv: (key: string) => key === "GEMINI_API_KEY" ? mocks.geminiKey : undefined, requireEnv: () => "test-key" }));
vi.mock("@/lib/chat-uploads", async (importOriginal) => ({ ...await importOriginal<object>(), loadChatUploads: mocks.loadUploads }));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read, newChatImagePath: () => "images/new.png" }));
vi.mock("@/lib/stored-files", async (importOriginal) => ({
  storageLimitResponse: (await importOriginal<typeof import("@/lib/stored-files")>()).storageLimitResponse,
  assertStorageRoom: mocks.room,
  discardStoredFiles: mocks.discard,
  unreferencedChatImages: mocks.unreferenced,
  storeFile: async (_owner: unknown, file: { buffer: Buffer; mimeType: string }) => mocks.write(file.buffer, file.mimeType),
}));
vi.mock("@/lib/prisma", async () => {
  const { recordingClient } = await import("../send-transaction.test-helper");
  const prisma: Record<string, unknown> = {
    session: {
      findFirst: mocks.findSession,
      create: async (args: { data: object }) => { const row = await mocks.createSession(args); mocks.rows.sessions.push(args.data); return row; },
      updateMany: async () => ({}), update: async () => ({}),
    },
    chatProject: { findFirst: mocks.findProject },
    // findFirst は表示中の枝の末尾（次の発言の親）。ID を指定したときは、保存されて残った行から探す。
    message: {
      findMany: mocks.history,
      findFirst: async (args?: { where?: { id?: string } }) => {
        const id = args?.where?.id;
        return id ? (mocks.rows.messages as { id?: string }[]).find((row) => row.id === id) ?? null : { id: "last" };
      },
      create: mocks.createMessage,
    },
  };
  prisma.$queryRaw = mocks.lock;
  // 中で例外が出たら、その中で作った行を取り消す（本物のトランザクションと同じく、何も残らない）。
  return { prisma: recordingClient(prisma, mocks.rows, mocks.transactions, mocks.escaped), databaseSchema: "notefable" };
});

beforeEach(() => {
  for (const table of Object.values(mocks.rows)) table.length = 0;
  mocks.transactions.length = 0;
  mocks.escaped.length = 0;
});
afterEach(() => { mocks.geminiKey = undefined; expect(mocks.escaped).toEqual([]); });

import { POST } from "./route";

const generatedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";

const request = (sessionId?: string) => new Request("http://localhost/api/images", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "これを画像にして", sessionId }),
});

function setHistory(rows: object[]) {
  mocks.history.mockResolvedValue(rows);
}

describe("image generation conversation wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.consumeUsage.mockResolvedValue({ ok: true, ticket: { buckets: [{ key: "user:owner", kind: "image", day: "2026-01-01" }] } });
    mocks.refundUsage.mockResolvedValue(undefined);
    mocks.findSession.mockResolvedValue({ id: "owned", title: "Chat" });
    setHistory([{ role: "USER", content: "富士山と桜", attachments: [] }]);
    mocks.read.mockResolvedValue(Buffer.from("reference"));
    mocks.write.mockResolvedValue("saved.png");
    mocks.createMessage.mockResolvedValue({ id: "saved" });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: generatedPng }] })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("returns the saved attachment id with the inline image so history can reuse it", async () => {
    const response = await POST(request());
    const created = mocks.createMessage.mock.calls[1][0].data.attachments.create;
    expect(created.id).toBeTruthy();
    expect(created.imageModel).toBe("gpt-image-2.6-sunburst");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).image).toEqual({
      id: created.id, modelLabel: "GPT Image 2.6 Sunburst", mimeType: "image/png", dataUrl: `data:image/png;base64,${generatedPng}`,
    });
  });

  it("rejects a PNG truncated after the header and refunds the generation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: generatedPng.slice(0, 64) }] }));
    expect((await POST(request())).status).toBe(500);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(mocks.refundUsage).toHaveBeenCalledTimes(1);
  });

  it("refuses with the storage limit before calling the provider or counting a generation", async () => {
    const { StorageLimitError } = await import("@/lib/usage-plans");
    mocks.room.mockRejectedValueOnce(new StorageLimitError("full", "member", 600, 500));
    const response = await POST(request());
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ turnStored: false, error: "full", code: "storage_limit", tier: "member", used: 600, limit: 500 });
    expect(mocks.consumeUsage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("returns the image limit before calling the provider", async () => {
    mocks.geminiKey = "test-key";
    mocks.consumeUsage.mockResolvedValueOnce({ ok: false, tier: "guest", message: "limit" });
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ turnStored: false, error: "limit", code: "usage_limit", tier: "guest", kind: "image" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it.each(["provider", "storage", "database"])("refunds when %s failure prevents image delivery", async (failure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (failure === "provider") mocks.fetch.mockRejectedValue(new Error("upstream failed"));
    if (failure === "storage") mocks.write.mockRejectedValueOnce(new Error("storage failed"));
    if (failure === "database") mocks.createMessage.mockRejectedValueOnce(new Error("database failed"));
    expect((await POST(request())).status).toBe(500);
    expect(mocks.refundUsage).toHaveBeenCalledExactlyOnceWith({ buckets: [{ key: "user:owner", kind: "image", day: "2026-01-01" }] });
  });

  it("never sends a historical reference to the selector, even for a vague edit", async () => {
    mocks.geminiKey = "test-key";
    const buffer = Buffer.from(generatedPng, "base64");
    setHistory([{ role: "USER", content: "private", attachments: [
      { filename: "sensitive.png", mimeType: "image/png", size: buffer.length, imageStoragePath: "old.png" },
    ] }]);
    mocks.read.mockResolvedValue(buffer);
    mocks.fetch.mockResolvedValueOnce(Response.json({ answers: { generator: { type: "choice", choice: "sunburst" } } }));
    const res = await POST(new Request("http://localhost/api/images", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "美化一下", sessionId: "owned" }),
    }));
    expect(res.status).toBe(200);
    expect(JSON.parse(JSON.parse(mocks.fetch.mock.calls[0][1].body).input)).toEqual({ prompt: "美化一下", referenceCount: 1 });
    expect(mocks.fetch.mock.calls[1][0]).toMatch(/\/images\/edits$/);
  });

  it("chooses once on the current request, sends history only to the generator and retries the same model", async () => {
    mocks.geminiKey = "test-key";
    mocks.fetch.mockResolvedValueOnce(Response.json({ answers: { generator: { type: "choice", choice: "sunburst" } } }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    const response = await POST(request("owned"));
    expect(response.status).toBe(200);
    expect((await response.json()).image.modelLabel).toBe("GPT Image 2.6 Sunburst");
    const [decision, ...attempts] = mocks.fetch.mock.calls;
    expect(decision[0]).toMatch(/\/decisions$/);
    expect(JSON.parse(JSON.parse(decision[1].body).input)).toEqual({ prompt: "これを画像にして", referenceCount: 0 });
    expect(attempts).toHaveLength(2);
    for (const [url, init] of attempts) {
      expect(url).toMatch(/\/images\/generations$/);
      expect(JSON.parse(init.body)).toMatchObject({ model: "gpt-image-2.6-sunburst", prompt: expect.stringContaining("富士山と桜") });
    }
    expect(mocks.consumeUsage).toHaveBeenCalledTimes(1);
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it.each([
    [400, { error: { message: "private organization details" } }],
    [429, { error: { type: "insufficient_quota", code: "rate_limit_exceeded", message: "private billing details" } }],
    [200, { error: { code: "moderation_blocked", message: "private" }, data: [{ b64_json: generatedPng }] }],
  ] as const)("keeps OpenAI image errors private and refunds once without resending HTTP %i", async (status, data) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetch.mockResolvedValueOnce(Response.json(data, { status }));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.refundUsage).toHaveBeenCalledOnce();
  });

  it("returns a Nano Banana result through the same attachment and PNG delivery path", async () => {
    mocks.geminiKey = "test-key";
    mocks.fetch.mockResolvedValueOnce(Response.json({ answers: { generator: { type: "choice", choice: "nano_banana" } } }))
      .mockResolvedValueOnce(Response.json({
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", data: generatedPng }] }],
      }));
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect((await response.json()).image).toMatchObject({ dataUrl: "data:image/png;base64," + generatedPng, modelLabel: "Nano Banana 3" });
    expect(mocks.createMessage.mock.calls[1][0].data.attachments.create.imageModel).toBe("gemini-nano-banana-3");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls[1][0]).toMatch(/\/interactions$/);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it("retries an interrupted Nano Banana download without choosing or charging again", async () => {
    mocks.geminiKey = "test-key";
    const interrupted = new ReadableStream({
      start(controller) { controller.error(new TypeError("connection reset")); },
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({ answers: { generator: { type: "choice", choice: "nano_banana" } } }))
      .mockResolvedValueOnce(new Response(interrupted))
      .mockResolvedValueOnce(Response.json({
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", data: generatedPng }] }],
      }));
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(mocks.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/v1beta/decisions", "/v1beta/interactions", "/v1beta/interactions",
    ]);
    expect(mocks.consumeUsage).toHaveBeenCalledTimes(1);
    expect(mocks.refundUsage).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it("does not switch providers on a rejected image and refunds once", async () => {
    mocks.geminiKey = "test-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetch.mockResolvedValueOnce(Response.json({ answers: { generator: { type: "choice", choice: "nano_banana" } } }))
      .mockResolvedValueOnce(new Response("private provider detail", { status: 400 }));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private provider detail");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.refundUsage).toHaveBeenCalledTimes(1);
  });

  it("loads only the owned conversation and sends context upstream while saving only the user's input", async () => {
    expect((await POST(request("owned"))).status).toBe(200);
    expect(mocks.findSession).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "owned", userId: "owner" } }));
    expect(mocks.history).toHaveBeenCalledWith(expect.objectContaining({ where: { sessionId: "owned", active: true, session: { userId: "owner" }, role: { in: ["USER", "ASSISTANT"] } }, take: 24 }));
    // 表示中の枝の末尾に続け、生成した画像の回答はその発言の下に置く。
    expect(mocks.createMessage.mock.calls[0][0].data.parentId).toBe("last");
    expect(mocks.createMessage.mock.calls[1][0].data.parentId).toBe("saved");
    const upstream = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    // Proxy JSON escapes non-ASCII characters, so inspect its decoded request.
    expect(upstream.prompt).toContain("富士山と桜");
    expect(upstream.prompt).toContain("これを画像にして");
    expect(mocks.createMessage.mock.calls[0][0].data.content).toBe("これを画像にして");
  });

  it("rejects unowned sessions before reading history or calling the image provider", async () => {
    mocks.findSession.mockResolvedValue(null);
    expect((await POST(request("foreign"))).status).toBe(404);
    expect(mocks.history).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("sends the previous assistant image as an edit reference and does not duplicate it in storage", async () => {
    setHistory([{ role: "ASSISTANT", content: "", attachments: [{ filename: "generated-image.png", mimeType: "image/png", size: 9, extractedText: null, imageStoragePath: "old.png" }] }]);
    expect((await POST(request("owned"))).status).toBe(200);
    expect(mocks.fetch.mock.calls[0][0]).toMatch(/\/images\/edits$/);
    const form = mocks.fetch.mock.calls[0][1].body as FormData;
    expect(form.get("prompt")).toContain("これを画像にして");
    const reference = form.get("image") as File;
    expect(Buffer.from(await reference.arrayBuffer()).toString()).toBe("reference");
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(mocks.createMessage.mock.calls[0][0].data.attachments).toBeUndefined();
  });

  it("keeps the user's reference order even when uploads arrive in one millisecond", async () => {
    const body = new FormData();
    body.set("prompt", "Use the second picture as a background for the first.");
    for (const name of ["subject.png", "background.png"]) {
      body.append("files", new File([name], name, { type: "image/png" }));
    }
    expect((await POST(new Request("http://localhost/api/images", { method: "POST", body }))).status).toBe(200);
    const references = mocks.createMessage.mock.calls[0][0].data.attachments.create as { filename: string; createdAt: Date }[];
    expect(references.map(item => item.filename)).toEqual(["subject.png", "background.png"]);
    expect(references[1].createdAt.getTime()).toBeGreaterThan(references[0].createdAt.getTime());
  });

  it("does not read unrelated history for a new chat", async () => {
    expect((await POST(request())).status).toBe(200);
    expect(mocks.history).not.toHaveBeenCalled();
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).prompt).toBe("これを画像にして");
    expect(mocks.fetch.mock.calls[0][0]).toMatch(/\/images\/generations$/);
  });

  it("sends both the previous poster and the new logo, storing only the newly uploaded reference", async () => {
    setHistory([{ role: "ASSISTANT", content: "", attachments: [{ filename: "poster.png", mimeType: "image/png", size: 9, extractedText: null, imageStoragePath: "poster.png" }] }]);
    const body = new FormData();
    body.set("sessionId", "owned");
    body.set("prompt", "このロゴをさっきのポスターに追加して");
    body.append("files", new File(["logo"], "logo.png", { type: "image/png" }));
    const response = await POST(new Request("http://localhost/api/images", { method: "POST", body }));
    expect(response.status).toBe(200);
    const upstream = mocks.fetch.mock.calls[0][1].body as FormData;
    const images = upstream.getAll("image") as File[];
    expect(images.map((image) => image.name)).toEqual(["poster.png", "logo.png"]);
    expect(Buffer.from(await images[0].arrayBuffer()).toString()).toBe("reference");
    expect(Buffer.from(await images[1].arrayBuffer()).toString()).toBe("logo");
    expect(upstream.get("prompt")).toContain('"image":2,"source":"current upload","upload":1,"filename":"logo.png"');
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.createMessage.mock.calls[0][0].data.attachments.create).toHaveLength(1);
    expect(mocks.createMessage.mock.calls[0][0].data.attachments.create[0].filename).toBe("logo.png");
  });

  it("stores an uploaded reference before paying for the generation and deletes it when the generation fails", async () => {
    const order: string[] = [];
    mocks.write.mockImplementation(async () => { order.push("store"); return "logo-saved.png"; });
    mocks.consumeUsage.mockImplementation(async () => { order.push("usage"); return { ok: true, ticket: { buckets: [] } }; });
    mocks.fetch.mockResolvedValue(new Response("upstream failed", { status: 500 }));
    const body = new FormData();
    body.set("sessionId", "owned");
    body.set("prompt", "このロゴを使って");
    body.append("files", new File(["logo"], "logo.png", { type: "image/png" }));
    const response = await POST(new Request("http://localhost/api/images", { method: "POST", body }));
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(order).toEqual(["store", "usage"]);
    expect(mocks.discard).toHaveBeenCalledWith(["logo-saved.png"]);
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it("deletes a stored reference when the generation limit is reached", async () => {
    mocks.write.mockResolvedValue("logo-saved.png");
    mocks.consumeUsage.mockResolvedValueOnce({ ok: false, tier: "guest", message: "limit" });
    const body = new FormData();
    body.set("sessionId", "owned");
    body.set("prompt", "このロゴを使って");
    body.append("files", new File(["logo"], "logo.png", { type: "image/png" }));
    expect((await POST(new Request("http://localhost/api/images", { method: "POST", body }))).status).toBe(429);
    expect(mocks.discard).toHaveBeenCalledWith(["logo-saved.png"]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("makes the original upload available alongside the generated edit", async () => {
    const image = (filename: string) => ({ filename, mimeType: "image/png", size: 9, extractedText: null, imageStoragePath: filename });
    setHistory([
      { role: "ASSISTANT", content: "", attachments: [image("edited.png")] },
      { role: "USER", content: "元の写真", attachments: [image("original.png")] },
    ]);
    mocks.read.mockImplementation(async (path: string) => Buffer.from(path));
    const response = await POST(new Request("http://localhost/api/images", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "元の写真に戻って露出だけ調整", sessionId: "owned" }) }));
    expect(response.status).toBe(200);
    const upstream = mocks.fetch.mock.calls[0][1].body as FormData;
    expect((upstream.getAll("image") as File[]).map((file) => file.name)).toEqual(["original.png", "edited.png"]);
    expect(upstream.get("prompt")).toContain('"image":1,"source":"history","turn":1,"attachment":1,"role":"USER","filename":"original.png"');
    expect(upstream.get("prompt")).toContain('"image":2,"source":"history","turn":2,"attachment":1,"role":"ASSISTANT","filename":"edited.png"');
  });
});

describe("an image chat is saved all at once", () => {
  const ticket = { buckets: [{ key: "user:owner", kind: "image", day: "2026-01-01" }] };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rows.sessions.length = 0;
    mocks.rows.messages.length = 0;
    mocks.consumeUsage.mockResolvedValue({ ok: true, ticket });
    mocks.refundUsage.mockResolvedValue(undefined);
    mocks.findSession.mockResolvedValue({ id: "owned", title: "Chat" });
    setHistory([]);
    // 1 枚目は今回の参照画像、2 枚目は生成した画像。
    mocks.write.mockReset().mockResolvedValueOnce("images/logo.png").mockResolvedValueOnce("images/generated.png");
    mocks.createMessage.mockReset().mockResolvedValue({ id: "saved" });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: generatedPng }] })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  // 参照画像を 1 枚付けた生成。sessionId を渡すと既存の会話への生成になる。
  function post(sessionId?: string) {
    const body = new FormData();
    if (sessionId) body.set("sessionId", sessionId);
    body.set("prompt", "このロゴでポスターを作って");
    body.append("files", new File(["logo"], "logo.png", { type: "image/png" }));
    return POST(new Request("http://localhost/api/images", { method: "POST", body }));
  }

  it.each([
    ["the prompt", () => mocks.createMessage.mockRejectedValueOnce(new Error("database failed"))],
    ["the answer", () => mocks.createMessage.mockResolvedValueOnce({ id: "saved" }).mockRejectedValueOnce(new Error("database failed"))],
  ])("leaves no chat, no message and no stored image when %s of a new chat cannot be saved", async (_, fail) => {
    fail();
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ turnStored: false });
    expect(mocks.refundUsage).toHaveBeenCalledExactlyOnceWith(ticket);
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.rows.sessions).toEqual([]);
    expect(mocks.rows.messages).toEqual([]);
    expect(mocks.rows.attachments).toEqual([]);
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith(["images/logo.png", "images/generated.png"]);
  });

  it("does not leave the prompt behind in an existing chat when the answer cannot be saved", async () => {
    mocks.createMessage.mockResolvedValueOnce({ id: "saved" }).mockRejectedValueOnce(new Error("database failed"));
    const response = await post("owned");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ turnStored: false });
    expect(mocks.refundUsage).toHaveBeenCalledExactlyOnceWith(ticket);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.rows.messages).toEqual([]);
    expect(mocks.rows.attachments).toEqual([]);
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith(["images/logo.png", "images/generated.png"]);
  });

  it("answers 404 Session not found, refunds and deletes both images when the chat was deleted during the generation", async () => {
    mocks.lock.mockResolvedValueOnce([]);
    const response = await post("owned");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ turnStored: false, code: "session_not_found", error: "Session not found." });
    expect(mocks.refundUsage).toHaveBeenCalledExactlyOnceWith(ticket);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith(["images/logo.png", "images/generated.png"]);
  });

  it("leaves cleanup to the sweep if a chat is being copied during a failed save", async () => {
    mocks.lock.mockResolvedValueOnce([{ id: "owned" }]).mockResolvedValueOnce([{ locked: false }]);
    mocks.createMessage.mockRejectedValueOnce(new Error("save failed"));
    expect((await post("owned")).status).toBe(500);
    expect(mocks.unreferenced).not.toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("locks an existing chat before reading where the new messages go", async () => {
    expect((await post("owned")).status).toBe(200);
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.transactions).toEqual([["$queryRaw", "message.findFirst", "message.create", "message.create", "session.updateMany", "session.update"]]);
    expect(mocks.rows.messages).toMatchObject([{ sessionId: "owned", role: "USER", parentId: "last" }, { sessionId: "owned", role: "ASSISTANT", parentId: "saved" }]);
  });

  it("never deletes an image that a saved attachment points to", async () => {
    mocks.createMessage.mockRejectedValueOnce(new Error("database failed"));
    // 保存の確定だけが伝わらず、実は生成画像の回答が保存されていた。
    mocks.unreferenced.mockResolvedValueOnce(["images/logo.png"]);
    expect((await post()).status).toBe(500);
    expect(mocks.unreferenced).toHaveBeenCalledWith(["images/logo.png", "images/generated.png"], expect.any(Object));
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith(["images/logo.png"]);
  });

  it("creates a new chat together with its prompt and generated answer, and returns its id", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect((await response.json()).sessionId).toBe("new");
    expect(mocks.rows.sessions).toEqual([{ id: expect.stringMatching(/^c[0-9a-z]{24}$/), userId: "owner", title: "このロゴでポスターを作って" }]);
    expect(mocks.rows.messages).toMatchObject([
      { sessionId: "new", role: "USER", content: "このロゴでポスターを作って", parentId: "root", attachments: { create: [{ filename: "logo.png", imageStoragePath: "images/logo.png" }] } },
      { sessionId: "new", role: "ASSISTANT", content: "", parentId: "saved", attachments: { create: { filename: "generated-image.png", imageStoragePath: "images/generated.png" } } },
    ]);
    // 会話の行を作ってから発言を保存する（順序は今までと同じ）。
    expect(mocks.createSession.mock.invocationCallOrder[0]).toBeLessThan(mocks.createMessage.mock.invocationCallOrder[0]);
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  const transient = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: "P1017" });

  it("saves once more after a temporary database failure instead of throwing the paid image away", async () => {
    mocks.createMessage.mockRejectedValueOnce(transient());
    const response = await post();
    expect(response.status).toBe(200);
    expect(mocks.createSession).toHaveBeenCalledTimes(2);
    // 1 回目は取り消され、2 回目だけが残る（同じ ID で作り直す）。
    expect(mocks.rows.sessions).toHaveLength(1);
    expect(mocks.rows.messages).toMatchObject([{ role: "USER" }, { role: "ASSISTANT", attachments: { create: { imageStoragePath: "images/generated.png" } } }]);
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it("uses the first save when only its confirmation was lost, without saving the chat twice", async () => {
    const { prisma } = await import("@/lib/prisma");
    const commit = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => unknown) => Promise<unknown>;
    // 1 回目は保存できたが、確定の返事が届かなかった。
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: (tx: unknown) => unknown) => {
      await commit(fn);
      throw transient();
    }) as never);
    // 送り直しは同じ ID の会話を作ろうとして、一意制約で失敗する。
    mocks.createSession.mockResolvedValueOnce({ id: "new", title: "New" }).mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    const response = await post();
    expect(response.status).toBe(200);
    expect((await response.json()).sessionId).toBe("new");
    expect(mocks.rows.sessions).toHaveLength(1);
    expect(mocks.rows.messages).toHaveLength(2);
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it.each(["P2034", "P1017"])("distinguishes a confirmed rollback from an uncertain commit (%s)", async (code) => {
    const { prisma } = await import("@/lib/prisma");
    const original = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => unknown) => Promise<unknown>;
    const fail = (fn: (tx: unknown) => unknown) => original(async (tx) => {
      await fn(tx);
      throw Object.assign(new Error("write failed"), { code });
    });
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(fail as never).mockImplementationOnce(fail as never);
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ turnStored: code === "P2034" ? false : null });
    expect(mocks.rows).toEqual({ sessions: [], messages: [], attachments: [], notes: [] });
    expect(mocks.discard).toHaveBeenCalledTimes(code === "P2034" ? 1 : 0);
  });

  it("does not try again after an error that is not temporary", async () => {
    mocks.createMessage.mockRejectedValueOnce(new Error("database failed"));
    expect((await post()).status).toBe(500);
    expect(mocks.createSession).toHaveBeenCalledOnce();
  });
});

describe("an image chat can be started inside a project (projectId)", () => {
  const ticket = { buckets: [{ key: "user:owner", kind: "image", day: "2026-01-01" }] };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rows.sessions.length = 0;
    mocks.rows.messages.length = 0;
    mocks.consumeUsage.mockResolvedValue({ ok: true, ticket });
    mocks.refundUsage.mockResolvedValue(undefined);
    mocks.findSession.mockResolvedValue({ id: "owned", title: "Chat" });
    mocks.findProject.mockImplementation(async ({ where }: { where: { id: string; userId: string } }) => (where.id === "p1" && where.userId === "owner" ? { id: "p1" } : null));
    setHistory([]);
    mocks.write.mockReset().mockResolvedValue("images/generated.png");
    mocks.createMessage.mockReset().mockResolvedValue({ id: "saved" });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: generatedPng }] })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function post(fields: Record<string, string | File>) {
    const body = new FormData();
    body.set("prompt", "猫のイラスト");
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return POST(new Request("http://localhost/api/images", { method: "POST", body }));
  }

  it("creates the new image chat in the user's project", async () => {
    const response = await post({ projectId: "p1" });
    expect(response.status).toBe(200);
    expect((await response.json()).sessionId).toBe("new");
    expect(mocks.findProject).toHaveBeenCalledExactlyOnceWith({ where: { id: "p1", userId: "owner" }, select: { id: true } });
    expect(mocks.rows.sessions).toEqual([{ id: expect.stringMatching(/^c[0-9a-z]{24}$/), userId: "owner", title: "猫のイラスト", projectId: "p1" }]);
  });

  it("also takes projectId from a text-only JSON request", async () => {
    const response = await POST(new Request("http://localhost/api/images", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "猫のイラスト", projectId: "p1" }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.rows.sessions).toEqual([expect.objectContaining({ projectId: "p1" })]);
  });

  it.each([
    ["another user's project or a missing one", "someone-elses", true],
    ["an empty value", "", false],
  ])("refuses %s with 404 Project not found before storing, counting or generating anything", async (_, projectId, looksUp) => {
    const response = await post({ projectId, uploads: JSON.stringify(["ticket"]) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ turnStored: false, error: "Project not found." });
    expect(mocks.findProject).toHaveBeenCalledTimes(looksUp ? 1 : 0);
    // 参照画像の一時ファイルも読まない（消さない）。容量も回数も数えず、生成も保存もしない。
    expect(mocks.loadUploads).not.toHaveBeenCalled();
    expect(mocks.room).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.consumeUsage).not.toHaveBeenCalled();
    expect(mocks.refundUsage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.rows.sessions).toEqual([]);
    expect(mocks.rows.messages).toEqual([]);
  });

  it("refuses a malformed JSON projectId the same way", async () => {
    const response = await POST(new Request("http://localhost/api/images", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "猫のイラスト", projectId: 5 }),
    }));
    expect(response.status).toBe(404);
    expect(mocks.findProject).not.toHaveBeenCalled();
    expect(mocks.consumeUsage).not.toHaveBeenCalled();
  });

  it("ignores projectId when the image goes into an existing chat", async () => {
    const response = await post({ sessionId: "owned", projectId: "someone-elses" });
    expect(response.status).toBe(200);
    expect((await response.json()).sessionId).toBe("owned");
    expect(mocks.findProject).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});
