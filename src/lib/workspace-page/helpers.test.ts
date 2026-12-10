import type React from "react";
import { describe, expect, it } from "vitest";
import type { Message } from "@/types/chat";
import {
  getMessagesKey,
  hasDraggedFiles,
  NEW_SESSION_MESSAGES_KEY,
  readErrorMessage,
  readJsonObject,
  stripAttachmentPreviewUrls,
} from "./helpers";

describe("workspace-page pure helpers", () => {
  describe("getMessagesKey", () => {
    it("returns the session ID when present", () => {
      expect(getMessagesKey("sess_123")).toBe("sess_123");
      expect(getMessagesKey("")).toBe("");
    });

    it("falls back to NEW_SESSION_MESSAGES_KEY for null", () => {
      expect(getMessagesKey(null)).toBe(NEW_SESSION_MESSAGES_KEY);
    });
  });

  describe("stripAttachmentPreviewUrls", () => {
    it("returns the exact same message reference when no attachments exist", () => {
      const message: Message = { id: "m1", role: "USER", content: "hi" };
      expect(stripAttachmentPreviewUrls(message)).toBe(message);
    });

    it("returns the exact same message reference when no attachment has previewUrl", () => {
      const message: Message = {
        id: "m1",
        role: "USER",
        content: "hi",
        attachments: [
          { id: "a1", filename: "doc.pdf", mimeType: "application/pdf", size: 100 },
          { id: "a2", filename: "img.png", mimeType: "image/png", size: 200, dataUrl: "/api/images/1" },
        ],
      };
      expect(stripAttachmentPreviewUrls(message)).toBe(message);
    });

    it("strips previewUrl while preserving other fields and attachments", () => {
      const message: Message = {
        id: "m1",
        role: "USER",
        content: "see image",
        attachments: [
          {
            id: "a1",
            filename: "photo.png",
            mimeType: "image/png",
            size: 512,
            previewUrl: "blob:https://example.com/123",
            dataUrl: "/api/images/1",
          },
          { id: "a2", filename: "note.txt", mimeType: "text/plain", size: 12 },
        ],
      };

      const stripped = stripAttachmentPreviewUrls(message);
      expect(stripped).not.toBe(message);
      expect(stripped.attachments).toEqual([
        { id: "a1", filename: "photo.png", mimeType: "image/png", size: 512, dataUrl: "/api/images/1" },
        { id: "a2", filename: "note.txt", mimeType: "text/plain", size: 12 },
      ]);
      expect("previewUrl" in (stripped.attachments?.[0] ?? {})).toBe(false);
    });
  });

  describe("readJsonObject", () => {
    it("parses a JSON object body", async () => {
      const response = new Response(JSON.stringify({ ok: true, count: 2 }), {
        headers: { "Content-Type": "application/json" },
      });
      await expect(readJsonObject(response)).resolves.toEqual({ ok: true, count: 2 });
    });

    it("returns an empty object for empty bodies", async () => {
      await expect(readJsonObject(new Response(""))).resolves.toEqual({});
    });

    it("returns an empty object for invalid JSON / HTML error pages", async () => {
      const response = new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 });
      await expect(readJsonObject(response)).resolves.toEqual({});
    });
  });

  describe("readErrorMessage", () => {
    it("returns non-empty string error field", () => {
      expect(readErrorMessage({ error: "Not found" }, "Fallback")).toBe("Not found");
    });

    it("returns fallback when error is missing, empty, or non-string", () => {
      expect(readErrorMessage({}, "Fallback")).toBe("Fallback");
      expect(readErrorMessage({ error: "" }, "Fallback")).toBe("Fallback");
      expect(readErrorMessage({ error: 404 }, "Fallback")).toBe("Fallback");
      expect(readErrorMessage({ error: { message: "nested" } }, "Fallback")).toBe("Fallback");
    });
  });

  describe("hasDraggedFiles", () => {
    const fakeEvent = (types: string[]) =>
      ({ dataTransfer: { types } }) as unknown as React.DragEvent;

    it("returns true when Files is in dataTransfer.types", () => {
      expect(hasDraggedFiles(fakeEvent(["Files"]))).toBe(true);
      expect(hasDraggedFiles(fakeEvent(["text/plain", "Files"]))).toBe(true);
    });

    it("returns false when Files is absent", () => {
      expect(hasDraggedFiles(fakeEvent([]))).toBe(false);
      expect(hasDraggedFiles(fakeEvent(["text/plain", "text/uri-list"]))).toBe(false);
    });
  });
});
