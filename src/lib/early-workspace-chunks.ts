import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// assistant-markdown-body.tsx の displayName。ビルド時の静的生成（src/app/[locale]/app/layout.tsx）で
// 生成済みの .next/static/chunks/ から遅延チャンクのパスを特定するために使う。
const MARKDOWN_BODY_MARKER = "NoteFableAssistantMarkdownBody";
const VALID_CHUNK_FILE = /^[A-Za-z0-9._~-]+\.js$/;
const CHUNK_LIST_PATTERN = /\[((?:"static\/chunks\/[A-Za-z0-9._~-]+\.js",?)+)\]/g;

let cachedDefaultChunks: readonly string[] | null = null;

// ビルド済みの .next/static/chunks/ から、assistant-markdown-body の動的 import() が読むチャンク URL を返す。
// 開発時・テスト時・未ビルド時は空配列を返し、ハイドレーション後の通常の import() に委ねる。
export function resolveAssistantMarkdownChunks(chunksDir?: string): readonly string[] {
  if (!chunksDir) {
    if (process.env.NODE_ENV !== "production") return [];
    if (cachedDefaultChunks !== null) return cachedDefaultChunks;
  }
  const dir = chunksDir ?? join(process.cwd(), ".next", "static", "chunks");
  const resolved = scanChunks(dir);
  if (!chunksDir) cachedDefaultChunks = resolved;
  return resolved;
}

function scanChunks(dir: string): readonly string[] {
  try {
    const files = readdirSync(dir).filter((name) => VALID_CHUNK_FILE.test(name));
    const contents = new Map<string, string>();
    let bodyFile: string | null = null;
    for (const file of files) {
      const text = readFileSync(join(dir, file), "utf8");
      contents.set(file, text);
      if (text.includes(MARKDOWN_BODY_MARKER)) {
        bodyFile = file;
      }
    }
    if (!bodyFile) return [];
    const targetRef = `"static/chunks/${bodyFile}"`;
    for (const text of contents.values()) {
      if (!text.includes(targetRef)) continue;
      for (const match of text.matchAll(CHUNK_LIST_PATTERN)) {
        if (!match[1].includes(targetRef)) continue;
        const parsed = JSON.parse(`[${match[1]}]`) as string[];
        const urls = [...new Set(parsed)]
          .map((item) => item.replace(/^static\/chunks\//, ""))
          .filter((name) => VALID_CHUNK_FILE.test(name))
          .map((name) => `/_next/static/chunks/${name}`);
        if (urls.length > 0) return urls;
      }
    }
    return [`/_next/static/chunks/${bodyFile}`];
  } catch {
    return [];
  }
}
