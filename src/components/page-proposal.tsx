"use client";

import { useEffect, useState } from "react";
import { useT } from "@/components/i18n-provider";
import {
  initialProposalStatus,
  isSettledProposalStatus,
  ProposalHeading,
  proposalHeading,
  ProposalHostContext,
  type ProposalHost,
} from "@/components/proposal-card-parts";
import { NETWORK_FAILURE_MESSAGE } from "@/lib/i18n/translate";
import { useOffline } from "@/lib/lazy-ui";
import { reloadPage } from "@/lib/chunk-load-error";
import { keepDraftsForReload } from "@/lib/pending-draft";
import { proposalCardModule } from "@/lib/proposal-card-preload";
import type { StoredProposal } from "@/types/chat";

// AI の提案カード（チャットの回答の下・ページの AI アシスタント）の入り口。本体（page-proposal-card.tsx）は最初の画面に載せず、
// 提案を初めて出すとき（または先読み。proposal-card-preload.ts）に読み込む。
// ・読み込み済みなら、最初の描画から本体をそのまま出す（仮のカードも、ちらつきも無い）。
// ・まだなら、本体と同じ見出しの仮のカードをすぐ出して場所を取っておく（後から回答の下が跳ねない）。処理済みの提案は本体も
//   1 行に畳んで出すので、替わっても見た目は変わらない。待確認の提案は、本体が届くと中身と「適用」「破棄」が開く。
// ・ダウンロードに失敗したら（chunk-retry.ts のやり直しの後）、仮のカードの中で「ページを再読み込み」を出す（同じページの中では
//   取り直せない。lazy-ui.tsx の createLazyModule の説明）。

export { ProposalHostContext, type ProposalHost };

export function PageProposal({ proposal }: { proposal: StoredProposal }) {
  const [card, setCard] = useState(() => (typeof window === "undefined" ? null : proposalCardModule.peek()));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (card) return;
    let live = true;
    proposalCardModule.load().then(
      (mod) => { if (live) setCard(mod); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [card]);

  if (card) return <card.PageProposalCard proposal={proposal} />;
  return <ProposalCardPlaceholder proposal={proposal} failed={failed} />;
}

function ProposalCardPlaceholder({ proposal, failed }: { proposal: StoredProposal; failed: boolean }) {
  const t = useT();
  const heading = proposalHeading(proposal, t);
  const status = initialProposalStatus(proposal);
  const settled = isSettledProposalStatus(status);
  // 本体と同じ開き方（処理済みは畳む）。失敗したときは知らせが見えるよう開く。
  const offline = useOffline();
  const open = failed || offline || !settled;

  // 再読み込みを勧めたので、ブラウザの再読み込みでも入力欄の本文を預ける（pending-draft.ts）。
  useEffect(() => {
    if (failed) keepDraftsForReload();
  }, [failed]);

  return (
    <section className={`page-edit ${settled ? "is-settled" : ""} ${open ? "" : "is-minimized"}`} aria-label={heading.label} aria-busy={failed || offline ? undefined : true}>
      <header className="page-edit-header">
        {/* 本体では開閉のボタン。届くまでは押せない枠にする。 */}
        <div className="page-edit-toggle" style={{ cursor: "default" }}>
          <ProposalHeading heading={heading} status={status} open={open} t={t} />
        </div>
        {/* 本体の「AI の内容を報告」と同じ大きさを空けておき、見出しの高さと標題の幅を本体とそろえる。 */}
        <span aria-hidden="true" style={{ width: "1.5rem", height: "1.5rem", flexShrink: 0 }} />
      </header>
      {offline && !failed && <p className="page-edit-error" role="status">{t(NETWORK_FAILURE_MESSAGE)}</p>}
      {failed && <>
        <p className="page-edit-error" role="alert" style={{ paddingTop: "0.5rem" }}>{t("Check your connection, then reload the page.")}</p>
        <footer className="page-edit-actions">
          <button type="button" className="page-edit-discard" onClick={reloadPage}>{t("Reload page")}</button>
        </footer>
      </>}
    </section>
  );
}
