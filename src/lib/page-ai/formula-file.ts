import { randomUUID } from "node:crypto";
import { MAX_NOTE_FILE_BYTES, noteFileUrl } from "@/lib/note-file-keys";
import { storeFile } from "@/lib/stored-files";
import { StorageLimitError } from "@/lib/usage-plans";
import { AdapterError, type AdapterContext } from "./adapter";

export async function renderFormulaFile(ctx: AdapterContext, latex: string) {
  const { renderFormulaPng } = await import("./formula-png");
  const { buffer, width, height } = await renderFormulaPng(latex);
  if (buffer.byteLength > MAX_NOTE_FILE_BYTES) throw new AdapterError("The equation image is too large. Simplify the expression.");
  const path = `note-files/${ctx.userId}/${randomUUID()}.png`;
  const mimeType = "image/png" as const;
  try {
    await storeFile(ctx.userId, { path, kind: "NOTE_FILE", buffer, mimeType }, { held: true });
  } catch (error) {
    if (error instanceof StorageLimitError) throw new AdapterError("There is not enough file storage for the equation. Tell the user the equation could not be added.");
    throw error;
  }
  return { path, url: noteFileUrl(path, "formula.png"), width, height, mimeType };
}
