import { describe, expect, it, vi } from "vitest";
import { prepareProjectFile } from "./chat-project-files";
import { MAX_PROJECT_FILE_TEXT_CHARS } from "./chat-project-meta";
import { buildAttachmentPrompt, MAX_TEXT_CHARS, prepareAttachments } from "./files";

const pdf = vi.hoisted(() => ({ getText: vi.fn(), destroy: vi.fn() }));
vi.mock("pdf-parse", () => ({
  PDFParse: class {
    getText = pdf.getText;
    destroy = pdf.destroy;
  },
}));

describe("text extracted for saved attachments", () => {
  const csv = "名前,英語\r\n日本語,Japanese😀";
  it.each([
    ["utf-8", Buffer.from(csv)],
    ["utf-8 with BOM", Buffer.from("\ufeff" + csv)],
    ["utf-16le", Buffer.from("\ufeff" + csv, "utf16le")],
    ["utf-16be", Buffer.from("\ufeff" + csv, "utf16le").swap16()],
  ] as const)("decodes %s for chat and project files", async (_encoding, bytes) => {
    const [chat] = await prepareAttachments([new File([new Uint8Array(bytes)], "日.csv")]);
    expect(chat.extractedText).toBe(csv);
    expect(chat.size).toBe(bytes.byteLength);
    const project = await prepareProjectFile(bytes, "日.csv");
    expect(project.extractedText).toBe(csv.replace("\r\n", "\n"));
  });

  it("removes NULs from chat text and names while retaining project binary rejection", async () => {
    const [chat] = await prepareAttachments([new File(["a\0b"], "na\0me.txt")]);
    expect(chat).toMatchObject({ filename: "name.txt", extractedText: "ab" });
    await expect(prepareProjectFile(Buffer.from([0, 1, 2]), "data.txt")).rejects.toMatchObject({ status: 400 });
  });

  it.each(["txt", "pdf"])("cleans and clips %s without leaving a half emoji or hiding the truncation", async ext => {
    const isPdf = ext === "pdf";
    const name = "a".repeat(199) + "😀." + ext;
    const text = "x".repeat(MAX_TEXT_CHARS - 1) + "😀";
    if (isPdf) pdf.getText.mockResolvedValueOnce({ text: "\0" + text });
    const [chat] = await prepareAttachments([new File([isPdf ? "%PDF-" : text], name)]);
    expect(chat.extractedText).toBe("x".repeat(MAX_TEXT_CHARS - 1));
    expect(buildAttachmentPrompt([chat])).toContain("[truncated:");
    expect(buildAttachmentPrompt([chat])).not.toContain("\\ud83d");

    const projectText = "y".repeat(MAX_PROJECT_FILE_TEXT_CHARS - 1) + "😀";
    if (isPdf) pdf.getText.mockResolvedValueOnce({ text: "\0" + projectText });
    const project = await prepareProjectFile(Buffer.from(isPdf ? "%PDF-" : projectText), name);
    expect(project.extractedText).toBe("y".repeat(MAX_PROJECT_FILE_TEXT_CHARS - 1));
    if (isPdf) expect(pdf.destroy).toHaveBeenCalledTimes(2);
  });
});
