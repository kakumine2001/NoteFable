import { MAX_CANVAS_LINKS } from "@/lib/note-backlinks";
import type { CanvasKind } from "@/lib/page-kinds";
import { pageCardOf, pageLinkUrl } from "@/lib/whiteboard/links";
import { storedToScene } from "@/lib/whiteboard/scene";

export { MAX_CANVAS_LINKS };

// NoteCanvas.links に入れる 1 件の長さの上限（本体の大きさの上限の中で、列だけが膨らまないように）。
const MAX_CANVAS_LINK_CHARS = 2048;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// ホワイトボード・スライドの本体が持つ、アプリ内のページへのリンクの候補（保存のたびにサーバー側で NoteCanvas.links に入れる）。
// ホワイトボードは要素のリンクとページカードの印（消した要素・置けない種類の要素は見ない：storedToScene と同じ）、
// スライドは文字のリンク（{ type: "link", attrs: { href } }）。どのオリジンへのリンクかは読む時に確かめるので、
// href のまま持つ（view=pages を含むものだけ）。深さに依存しないよう再帰は使わない。
// 追加した時のマイグレーション（20261126000000_note_canvas_links）が、同じ規則で今ある行を埋める。
// 画面側（note-backlinks.ts）が whiteboard/links・scene を初回読み込みへ引き込まないようサーバー専用モジュールに分ける。
export function extractCanvasLinks(kind: CanvasKind, data: unknown): string[] {
  const links = new Set<string>();
  const add = (href: unknown) => {
    if (links.size < MAX_CANVAS_LINKS && typeof href === "string" && href.length <= MAX_CANVAS_LINK_CHARS && href.includes("view=pages")) links.add(href);
  };
  if (kind === "whiteboard") {
    for (const element of storedToScene(data).elements) {
      add(element.link);
      const card = pageCardOf(element.customData);
      if (card) add(pageLinkUrl(card.id));
    }
  } else {
    const stack: unknown[] = [object(data) ? data.slides : null];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) { for (let index = node.length - 1; index >= 0; index--) stack.push(node[index]); continue; }
      if (!object(node)) continue;
      if (node.type === "link" && object(node.attrs)) add(node.attrs.href);
      for (const value of Object.values(node)) if (typeof value === "object" && value !== null) stack.push(value);
    }
  }
  return [...links];
}
