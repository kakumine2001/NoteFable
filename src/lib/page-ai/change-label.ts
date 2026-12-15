import { msg, type Translate } from "@/lib/i18n/translate";
import { displayPageTitle } from "@/lib/page-title";
import type { PageKind } from "@/lib/page-kinds";
import type { ProposalChange, ProposalOp } from "@/lib/page-ai/types";

// 提案の変更 1 件の見出し（操作と対象）。ノートはブロック番号、スライドは何枚目か、ホワイトボードは要素。
// チャットの提案カード（page-proposal-card.tsx）と、/note-embed のキャンバス提案プレビュー（proposal-embed-preview.tsx）が使う。
// どちらも遅延読み込みなので、片方を読むときにもう片方を連れてこないよう、ここに置く。

const OP_LABEL: Record<ProposalOp, string> = {
  replace: msg("Replace"), insert_after: msg("Insert"), delete: msg("Delete"),
  add: msg("Add"), update: msg("Update"), move: msg("Move"), reorder: msg("Reorder"),
};

export function changeLabel(change: ProposalChange, t: Translate, kind: PageKind) {
  const op = t(OP_LABEL[change.op] ?? msg("Update"));
  const target = change.target;
  if (target?.type === "slide") return t("{op} · slide {number}", { op, number: target.number });
  if (target?.type === "elements") return target.name ? t("{op} · “{name}”", { op, name: target.name }) : t("{op} · {count} elements", { op, count: target.count });
  if (kind !== "note") return op;
  return change.block ? t("{op} · block {block}", { op, block: change.block }) : t("{op} · start of note", { op });
}

export function proposalLocation(placement: { parentTitle?: string; projectName?: string }, t: Translate) {
  const title = placement.parentTitle !== undefined ? displayPageTitle(placement.parentTitle, t) : placement.projectName?.trim();
  return title ? t("Inside “{title}”", { title }) : null;
}
