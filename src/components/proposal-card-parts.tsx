"use client";

import { ChevronRight, FilePenLine, FilePlus2 } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { PageKindIcon } from "@/components/page-kind-icon";
import { displayPageTitle } from "@/lib/page-title";
import type { Translate } from "@/lib/i18n/translate";
import { noteIconText } from "@/lib/note-icon";
import { pageKindOf } from "@/lib/page-kinds";
import type { StoredProposal } from "@/types/chat";

// 提案カードのうち、本体（page-proposal-card.tsx、初めて提案を出すときに読み込む）と、本体が届くまでの仮のカード
// （page-proposal.tsx）の両方が使う小さな部分：カードを出している場所、状態の種類、見出し（開閉の矢印・アイコン・標題・状態の札）。
// 仮のカードは本体と同じ見出しを出すので、処理済みの提案（最初から 1 行に畳んである）は本体に替わっても見た目が変わらない。

// カードを出している場所。AI パネルの中では、そのパネルのページへの「開く」は出さない（もう開いている）。
// openPage はアプリ（/note-embed）の中で、ページをアプリに開いてもらう（開けたら true）。noOpen はページを開く手段が無い（古いアプリ）。
export type ProposalHost = { currentPageId?: string; openPage?: (id: string) => boolean; noOpen?: boolean };
export const ProposalHostContext = createContext<ProposalHost>({});

export type ProposalStatus = "idle" | "applying" | "discarding" | "applied" | "discarded" | "undoing" | "undone";

// サーバーに保存された状態から、カードの最初の状態を決める。
export function initialProposalStatus(proposal: StoredProposal): ProposalStatus {
  return proposal.status === "applied" ? "applied" : proposal.status === "discarded" ? "discarded" : proposal.status === "undone" ? "undone" : "idle";
}

// 処理済み（適用・破棄・元に戻した）。元に戻している間も処理済みとして扱う（適用・破棄のボタンは出さない）。最初から 1 行に畳む。
export function isSettledProposalStatus(status: ProposalStatus) {
  return status === "applied" || status === "undoing" || status === "discarded" || status === "undone";
}

export type ProposalHeadingText = { icon: ReactNode; title: string; label: string; doneBadge: string };

// 見出しの中身と、カードの読み上げ用の名前。新しいページの案と既存のページの編集案で変わる。
export function proposalHeading(proposal: StoredProposal, t: Translate): ProposalHeadingText {
  const kind = pageKindOf({ kind: proposal.pageKind });
  if (proposal.kind === "create_proposal") {
    const icon = noteIconText(proposal.icon);
    const title = displayPageTitle(proposal.title, t, kind);
    return {
      icon: kind === "note" ? <FilePlus2 size={14} strokeWidth={1.9} aria-hidden="true" /> : <PageKindIcon kind={kind} size={14} aria-hidden="true" />,
      title: kind === "whiteboard" ? t("New whiteboard “{title}”", { title })
        : kind === "slides" ? t("New slide deck “{title}”", { title })
        : t("New note{icon} “{title}”", { icon: icon ? ` ${icon}` : "", title }),
      label: kind === "note" ? t("Proposed new note") : t("Proposed new page"),
      doneBadge: proposal.autoApplied ? t("Created automatically") : t("Created"),
    };
  }
  return {
    icon: kind === "note" ? <FilePenLine size={14} strokeWidth={1.9} aria-hidden="true" /> : <PageKindIcon kind={kind} size={14} aria-hidden="true" />,
    title: t("Proposed edit to “{title}”", { title: displayPageTitle(proposal.pageTitle, t, kind) }),
    label: kind === "note" ? t("Proposed note edit") : t("Proposed page edit"),
    doneBadge: proposal.autoApplied ? t("Applied automatically") : t("Applied"),
  };
}

// 見出しの行の中身（開閉の矢印・アイコン・標題・状態の札）。本体では開閉のボタンの中に、仮のカードでは押せない枠の中に置く。
export function ProposalHeading({ heading, status, open, t }: { heading: ProposalHeadingText; status: ProposalStatus; open: boolean; t: Translate }) {
  const badge = status === "applied" || status === "undoing" ? heading.doneBadge : status === "discarded" ? t("Discarded") : status === "undone" ? t("Undone") : "";
  return <>
    <ChevronRight size={14} strokeWidth={2} className={`page-edit-chevron ${open ? "is-open" : ""}`} aria-hidden="true" />
    {heading.icon}
    <span className="min-w-0 flex-1 truncate">{heading.title}</span>
    {badge && <span className="page-edit-badge">{badge}</span>}
  </>;
}
