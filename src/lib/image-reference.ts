import sharp from "sharp";

export async function fitImageReference(buffer: Buffer, mimeType: string, maxBytes: number) {
  if (buffer.byteLength <= maxBytes) return { buffer, mimeType };
  // Optimize only the model's reference copy. Preserve originals in storage.
  for (const width of [2048, 1536, 1024, 768]) {
    const copy = await sharp(buffer).rotate().resize({ width, height: width, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    if (copy.byteLength <= maxBytes) return { buffer: copy, mimeType: "image/webp" };
  }
  throw new Error("Reference image exceeds the model transport budget.");
}
