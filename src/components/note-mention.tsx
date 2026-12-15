"use client";

import { createReactInlineContentSpec } from "@blocknote/react";
import { createContext, useContext, useRef } from "react";
import { useI18n } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { isNoteDate } from "@/lib/note-mention";
import { PageKindIcon } from "@/components/page-kind-icon";
import type { PageKind } from "@/lib/page-kinds";
import { useLivePageTitle } from "@/lib/live-page-titles";

// Notion の「@」メンション: ページへのリンク（いまのタイトルとアイコンを表示し、押すとそのページを開く）と日付。
export type MentionPage = { id: string; kind?: PageKind; title: string; icon: string | null };

export type NoteMentionContextValue = {
  // 自分のページの一覧。まだ読んでいない間は null（/note-embed では「@」を初めて打った時に読む）。
  pages: MentionPage[] | null;
  loadPages: () => void;
  openPage: (id: string) => void;
};

export const NoteMentionContext = createContext<NoteMentionContextValue>({ pages: null, loadPages: () => {}, openPage: () => {} });

export function formatNoteDate(date: string, locale: string) {
  if (!isNoteDate(date)) return date;
  const [year, month, day] = date.split("-").map(Number);
  try {
    return new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
  } catch { return date; }
}

export const createMentionSpec = createReactInlineContentSpec(
  {
    type: "mention",
    // kind が page のときは pageId と title（作った時のタイトル。ページが見つからない時に出す）、date のときは date（YYYY-MM-DD）。
    propSchema: { kind: { default: "page" }, pageId: { default: "" }, title: { default: "" }, date: { default: "" } },
    content: "none",
  },
  {
    render: function Mention({ inlineContent, updateInlineContent, editor }) {
      const { t, locale } = useI18n();
      const { pages, openPage } = useContext(NoteMentionContext);
      const dateInput = useRef<HTMLInputElement>(null);
      const { kind, pageId, title, date } = inlineContent.props;
      // 題名の入力中に一覧より先に進んでいる題名。そのページを指すメンションだけが、入力のたびに描き直される。
      const liveTitle = useLivePageTitle(kind === "date" ? null : pageId);
      if (kind === "date") {
        // 透明の日付入力欄をメンションに重ね、押されたのは入力欄そのものにする（iOS の WebView は showPicker が効かないことがあり、
        // 入力欄を直接タップしたときだけ日付の選択画面を出す）。パソコンのブラウザでは押したときに showPicker で開く。
        return <span className="note-mention note-mention-date" contentEditable={false}
          onMouseDown={(event) => { if (event.target !== dateInput.current) event.preventDefault(); }}>
          <span className="note-mention-at">@</span>{formatNoteDate(date, locale)}
          {/* このインライン要素は editable の切り替えでは描き直されないので、入力欄は常に置き、変更の時に確かめる。ロック中は CSS で押せなくする。 */}
          <input ref={dateInput} type="date" className="note-mention-date-input" aria-label={t("Change date")} value={isNoteDate(date) ? date : ""}
            onClick={(event) => { if (!editor.isEditable) { event.preventDefault(); return; } try { event.currentTarget.showPicker(); } catch { /* 直接のタップで開く端末 */ } }}
            onChange={(event) => { if (editor.isEditable && isNoteDate(event.target.value)) updateInlineContent({ type: "mention", props: { ...inlineContent.props, date: event.target.value } }); }} />
        </span>;
      }
      const page = pages?.find((entry) => entry.id === pageId);
      // 一覧にない（ゴミ箱・削除済み・他の人のページ）ときは、作った時のタイトルを薄く出す。
      const missing = pages !== null && !page;
      const currentTitle = page ? liveTitle ?? page.title : title;
      const label = displayPageTitle(currentTitle, t, page?.kind);
      return <a className={`note-mention note-mention-page${missing ? " is-missing" : ""}`} contentEditable={false} href={`/app?view=pages&page=${encodeURIComponent(pageId)}`}
        title={missing ? t("This page is not available") : label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => { event.preventDefault(); if (!missing) openPage(pageId); }}>
        <span className="note-mention-icon" aria-hidden><NoteIcon icon={page?.icon} fallback={<PageKindIcon kind={page?.kind} size={14} strokeWidth={1.8} />} /></span>
        <span className={pageTitleClassName("note-mention-title", currentTitle)}>{label}</span>
      </a>;
    },
  },
);
