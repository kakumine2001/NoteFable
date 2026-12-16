// Excel の UTF-16 テキストも BOM があれば読み分ける。TextDecoder は各形式の BOM を取り除く。
export function decodeUploadText(bytes: Uint8Array) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes);
}

// PostgreSQL の text には NUL を保存できない。PDF から抽出した文字にも含まれることがある。
export function cleanUploadText(text: string) {
  return text.replace(/\0+/g, "").toWellFormed();
}
