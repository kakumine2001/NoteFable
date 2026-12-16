import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findProject: vi.fn(),
  updateProject: vi.fn(),
  countFiles: vi.fn(),
  createFile: vi.fn(),
  findFile: vi.fn(),
  deleteFile: vi.fn(),
  lock: vi.fn(),
  commit: vi.fn(),
  releaseFiles: vi.fn(),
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
    storedFile: { updateMany: mocks.releaseFiles },
    $executeRaw: mocks.lock,
  };
  const $transaction = async (work: (client: unknown) => unknown) => {
    const result = await work(tx);
    await mocks.commit();
    return result;
  };
  return { prisma: { ...tx, $transaction } };
});

import { POST } from "./route";
import { DELETE, GET } from "./[fileId]/route";
import { PROJECT_FILE_ACCEPT, PROJECT_TEXT_EXTENSIONS } from "@/lib/chat-project-meta";
import { prepareProjectFile } from "@/lib/chat-project-files";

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

  it("offers every supported text and code extension in the file picker", async () => {
    const accept = PROJECT_FILE_ACCEPT.split(",");
    for (const extension of PROJECT_TEXT_EXTENSIONS) {
      expect(accept).toContain("." + extension);
      const file = await prepareProjectFile(Buffer.from("text"), "test." + extension);
      expect(file).toMatchObject({ kind: "text", extension });
    }
  });

  it("keeps the final extension of long uploads and rejects misleading or multiple files", async () => {
    const prefix = "a".repeat(116);
    expect((await POST(uploadReq(new File(["abc"], prefix + ".foo.txt")), projectCtx)).status).toBe(201);
    expect(mocks.createFile.mock.calls[0][0].data).toMatchObject({ filename: prefix + ".txt", mimeType: "text/plain" });
    expect((await POST(uploadReq(new File(["abc"], prefix + ".txt.exe")), projectCtx)).status).toBe(400);
    const form = new FormData();
    form.append("file", new File(["a"], "a.txt"));
    form.append("file", new File(["b"], "b.txt"));
    expect((await POST(new Request("http://localhost", { method: "POST", body: form }), projectCtx)).status).toBe(400);
    expect(mocks.storeFile).toHaveBeenCalledOnce();
  });

  it("discards uploaded blob if concurrent transaction hits file limit", async () => {
    mocks.countFiles.mockResolvedValue(10);
    const res = await POST(uploadReq(new File(["hello"], "extra.txt", { type: "text/plain" })), projectCtx);
    expect(res.status).toBe(400);
    expect(mocks.discardStoredFiles).toHaveBeenCalledOnce();
  });

  it("keeps the uploaded file when the transaction committed but the acknowledgement was lost", async () => {
    mocks.commit.mockRejectedValueOnce(new Error("commit acknowledgement lost"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(uploadReq(new File(["hello"], "input.txt")), projectCtx);
      expect(res.status).toBe(503);
      expect(mocks.createFile.mock.calls[0][0].data.storagePath).toBe(mocks.storeFile.mock.calls[0][1].path);
      expect(mocks.discardStoredFiles).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });

  it("discards the uploaded file if the transaction rolls back after attempting the insert", async () => {
    mocks.updateProject.mockRejectedValueOnce(new Error("transaction rolled back"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(uploadReq(new File(["hello"], "input.txt")), projectCtx);
      expect(res.status).toBe(503);
      expect(mocks.commit).not.toHaveBeenCalled();
      expect(mocks.discardStoredFiles).toHaveBeenCalledExactlyOnceWith([mocks.createFile.mock.calls[0][0].data.storagePath]);
    } finally { error.mockRestore(); }
  });

  it("deletes an owned file and starts its grace period without removing its blob", async () => {
    mocks.findFile.mockResolvedValue({ id: "f1", storagePath: "project-files/mine/a.pdf" });
    const res = await DELETE(new Request("http://localhost/api/chat-projects/p1/files/f1", { method: "DELETE" }), fileCtx);
    expect(res.status).toBe(200);
    expect(mocks.deleteFile).toHaveBeenCalledWith({ where: { id: "f1" } });
    expect(mocks.releaseFiles).toHaveBeenCalledExactlyOnceWith({
      where: { userId: "mine", path: { in: ["project-files/mine/a.pdf"] }, kind: "PROJECT_FILE", deletingAt: null },
      data: { releasedAt: expect.any(Date) },
    });
    expect(mocks.discardStoredFiles).not.toHaveBeenCalled();
  });

  it.each(["png", "gif"])("redirects owned %s files via short-lived signed URL when Blob is enabled", async (extension) => {
    mocks.findFile.mockResolvedValue({ filename: "pic." + extension, mimeType: "image/" + extension, storagePath: "project-files/mine/a." + extension });
    mocks.getStoredImageReadUrl.mockResolvedValue("https://blob.example/signed-single");
    const res = await GET(new Request("http://localhost/api/chat-projects/p1/files/f1"), fileCtx);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://blob.example/signed-single");
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
  });

  it("serves uploaded GIFs inline when signed URLs are unavailable", async () => {
    const bytes = Buffer.from("GIF89a");
    const gif = await prepareProjectFile(bytes, "test.gif");
    mocks.findFile.mockResolvedValue({ ...gif, storagePath: "project-files/mine/test.gif" });
    mocks.readStoredImage.mockResolvedValue(bytes);
    const res = await GET(new Request("http://localhost"), fileCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
    expect(res.headers.get("content-disposition")).toContain("inline;");
    expect(mocks.getStoredImageReadUrl).toHaveBeenCalledWith("project-files/mine/test.gif");
  });

  it("neither signs nor reads a missing or unowned file", async () => {
    mocks.findFile.mockResolvedValue(null);
    expect((await GET(new Request("http://localhost"), fileCtx)).status).toBe(404);
    expect(mocks.findFile.mock.calls[0][0].where).toEqual({ id: "f1", projectId: "p1", project: { userId: "mine" } });
    expect(mocks.getStoredImageReadUrl).not.toHaveBeenCalled();
    expect(mocks.readStoredImage).not.toHaveBeenCalled();
    expect((await DELETE(new Request("http://localhost", { method: "DELETE" }), fileCtx)).status).toBe(404);
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(mocks.releaseFiles).not.toHaveBeenCalled();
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
