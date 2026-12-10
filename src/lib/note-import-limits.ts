// 1 回の取り込みで受け付ける Markdown ファイル数と容量の上限（Vercel の 4.5 MB リクエスト上限の内側に収める）。
// 画面側の事前検証（use-note-pages.ts）が Markdown 変換（note-markdown.ts / answer-export.ts）を初回読み込みへ引き込まないよう分離する。
export const MAX_IMPORT_FILES = 20;
export const MAX_IMPORT_FILE_BYTES = 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 4 * 1024 * 1024;

export const IMPORT_FILE_EXTENSIONS = [".md", ".markdown", ".txt"] as const;

export function isImportableMarkdownFile(name: string) {
  const lower = name.trim().toLowerCase();
  return IMPORT_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}
