import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findProject: vi.fn(),
  updateProject: vi.fn(),
  countFiles: vi.fn(),
  createFile: vi.fn(),
  findFile: vi.fn(),
  deleteFile: vi.fn(),
  lock: vi.fn(),
  storeFile: vi.fn(),
  discardStoredFiles: vi.fn(),
  scheduleStorageMaintenance: vi.fn(),
  readStoredImage: vi.fn(),
  getStoredImageReadUrl: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine", googleSub: null, verifiedEmail: null }) }));
vi.mock("@/lib/stored-files", () => ({
  storeFile: mocks.storeFile,
  discardStoredFiles: mocks.discardStoredFiles,
  scheduleStorageMaintenance: mocks.scheduleStorageMaintenance,
}));
vi.mock("@/lib/storage", () => ({
  readStoredImage: mocks.readStoredImage,
  getStoredImageReadUrl: mocks.getStoredImageReadUrl,
}));
vi.mock("@/lib/prisma", () => {
  const tx = {
    chatProject: { findFirst: mocks.findProject, updateMany: mocks.updateProject },
    chatProjectFile: { count: mocks.countFiles, create: mocks.createFile, findFirst: mocks.findFile, delete: mocks.deleteFile },
    $executeRaw: mocks.lock,
  };
  return { prisma: { ...tx, $transaction: async (work: (client: unknown) => unknown) => work(tx) } };
});

import { POST } from "./route";
import { DELETE, GET } from "./[fileId]/route";

const projectCtx = { params: Promise.resolve({ projectId: "p1" }) };
const fileCtx = { params: Promise.resolve({ projectId: "p1", fileId: "f1" }) };

function uploadReq(file: File) {
  const form = new FormData();
  form.append("file", file);
  return new Request("http://localhost/api/chat-projects/p1/files", { method: "POST", body: form });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findProject.mockResolvedValue({ id: "p1", name: "Work", instructions: null, pinned: false, _count: { notes: 0, files: 1 } });
  mocks.updateProject.mockResolvedValue({ count: 1 });
  mocks.countFiles.mockResolvedValue(0);
  mocks.storeFile.mockResolvedValue("project-files/mine/uuid.txt");
  mocks.discardStoredFiles.mockResolvedValue(undefined);
  mocks.createFile.mockResolvedValue({
    id: "f1",
    filename: "notes.md",
    mimeType: "text/markdown",
    size: 11,
    extractedText: "Hello world",
    createdAt: new Date("2026-12-03T00:00:00.000Z"),
  });
});

describe("project knowledge files API", () => {
  it("uploads a text file, extracts text, tracks storage, and returns file + summary", async () => {
    const res = await POST(uploadReq(new File(["Hello world"], "notes.md", { type: "text/markdown" })), projectCtx);
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.file).toMatchObject({ id: "f1", filename: "notes.md", mimeType: "text/markdown", hasText: true, isImage: false });
    expect(data.project).toMatchObject({ id: "p1", fileCount: 1 });
    expect(mocks.storeFile).toHaveBeenCalledOnce();
    expect(mocks.storeFile.mock.calls[0][1]).toMatchObject({ kind: "PROJECT_FILE", mimeType: "text/markdown" });
    expect(mocks.scheduleStorageMaintenance).toHaveBeenCalledOnce();
  });

  it("rejects unsupported binary file types without touching storage", async () => {
    const res = await POST(uploadReq(new File([new Uint8Array([0x00, 0x01, 0x02])], "evil.exe", { type: "application/octet-stream" })), projectCtx);
    expect(res.status).toBe(400);
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it("discards uploaded blob if concurrent transaction hits file limit", async () => {
    mocks.countFiles.mockResolvedValue(10);
    const res = await POST(uploadReq(new File(["hello"], "extra.txt", { type: "text/plain" })), projectCtx);
    expect(res.status).toBe(400);
    expect(mocks.discardStoredFiles).toHaveBeenCalledOnce();
  });

  it("deletes an owned file and discards its stored blob", async () => {
    mocks.findFile.mockResolvedValue({ id: "f1", storagePath: "project-files/mine/a.pdf" });
    const res = await DELETE(new Request("http://localhost/api/chat-projects/p1/files/f1", { method: "DELETE" }), fileCtx);
    expect(res.status).toBe(200);
    expect(mocks.deleteFile).toHaveBeenCalledWith({ where: { id: "f1" } });
    expect(mocks.discardStoredFiles).toHaveBeenCalledWith(["project-files/mine/a.pdf"]);
  });

  it("redirects owned image files via short-lived signed URL when Blob is enabled", async () => {
    mocks.findFile.mockResolvedValue({ filename: "pic.png", mimeType: "image/png", storagePath: "project-files/mine/a.png" });
    mocks.getStoredImageReadUrl.mockResolvedValue("https://blob.example/signed-single");
    const res = await GET(new Request("http://localhost/api/chat-projects/p1/files/f1"), fileCtx);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://blob.example/signed-single");
  });

  it("serves non-image files with attachment disposition and sandbox CSP", async () => {
    mocks.findFile.mockResolvedValue({ filename: "doc.html", mimeType: "text/html", storagePath: "project-files/mine/a.html" });
    mocks.readStoredImage.mockResolvedValue(Buffer.from("<h1>hi</h1>"));
    const res = await GET(new Request("http://localhost/api/chat-projects/p1/files/f1"), fileCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment;");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
