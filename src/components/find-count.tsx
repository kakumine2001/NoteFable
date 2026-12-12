"use client";

import { useT } from "@/components/i18n-provider";

// 検索欄（ページ内検索・聊天の中の検索）の数：「いま / 全部」（3/12）、一致がなければ「No results」、語が空なら何も出さない。
// 欄が狭いと長い訳（Keine Ergebnisse など）で入力欄が潰れるので、狭いときは見た目だけ「0/0」にする（globals.css の find-count）。
// 読み上げ（role="status"）はいつも訳した文を読む。
export function FindCount({ className, searched, count, index }: { className: string; searched: boolean; count: number; index: number }) {
  const t = useT();
  return <span className={`find-count ${className}`} role="status">
    {!searched ? "" : count > 0 ? `${index + 1}/${count}` : <>
      <span className="find-count-full">{t("No results")}</span>
      <span className="find-count-short" aria-hidden="true">0/0</span>
    </>}
  </span>;
}
