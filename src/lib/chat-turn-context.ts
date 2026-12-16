import type { ToolHints } from "@/lib/auto-model";
import type { Locale } from "@/lib/i18n/locale";
import type { PageKind } from "@/lib/page-kinds";

// チャットの入力に NoteFable が書き足す、モデル向けの短い注記と日時の文。
// 注記は必ず利用者の発言（user）側に置き、モデルの回答（assistant）には足さない（回答に印を真似されないように）。
// 履歴の注記は回答時の事実と実際に送る画像だけで決める（プロンプトキャッシュを崩さない）。
// 変わる情報（今の時刻・提案の今の状態）は、今回の発言の末尾にだけ付ける turnTail に入れ、保存も履歴への再送もしない。

// 利用者が書いた文ではないことを示す印。システム指示（buildInstructions）でこの印の意味を説明する。
export const SYSTEM_NOTE_PREFIX = "[Added by NoteFable, not written by the user]";

export function systemNote(sentences: string[]) {
  return `${SYSTEM_NOTE_PREFIX} ${sentences.join(" ")}`;
}

export type ProposalStatus = "PENDING" | "APPLIED" | "DISCARDED" | "UNDONE";

// 回答が出した提案（NoteProposal）のうち、モデルに伝える項目。ページ本文は入れない。
export type ProposalFact = {
  id: string;
  messageId: string;
  kind: "EDIT" | "CREATE";
  pageKind: PageKind;
  // 提案した時点のタイトル（編集は対象ページ、新規は作るページ）。
  title: string;
  // 編集の対象ページ。新規は null。
  pageId: string | null;
  // ここから下は時間とともに変わる。今回の発言の末尾の注記（turnTail）にだけ使う。
  status: ProposalStatus;
  // 待ちの編集案のもとの版から、ページが変わった・消えた（もう適用できない）。
  stale: boolean;
  // 適用で作ったページ（新規）。
  appliedPageId: string | null;
};

const PAGE_NOUNS: Record<PageKind, string> = { note: "note", whiteboard: "whiteboard", slides: "slide deck" };
// 履歴の注記に並べる提案の数と、末尾の注記に並べる状態の数。
const MAX_NOTE_PROPOSALS = 5;
const MAX_TAIL_PROPOSALS = 10;

const quoteTitle = (title: string) => JSON.stringify((title.trim() || "Untitled").slice(0, 80));

// 提案した時点で決まっている事実だけで書く（状態は入れない）。
function describeProposal(fact: ProposalFact) {
  const noun = PAGE_NOUNS[fact.pageKind] ?? "page";
  return fact.kind === "EDIT"
    ? `an edit to the ${noun} ${quoteTitle(fact.title)}${fact.pageId ? ` (noteId: ${fact.pageId})` : ""}`
    : `a new ${noun} ${quoteTitle(fact.title)}`;
}

function listProposals(facts: readonly ProposalFact[], max: number, describe: (fact: ProposalFact) => string) {
  const shown = facts.slice(0, max).map(describe);
  const more = facts.length - shown.length;
  return shown.join("; ") + (more > 0 ? `; and ${more} more` : "");
}

const proposalNoun = (count: number) => (count === 1 ? "this proposal" : "these proposals");

type ReplyFacts = {
  generated: number;
  attached: number;
  interrupted: boolean;
  proposals: readonly ProposalFact[];
};

function generatedImageNote(lead: string, { generated, attached }: ReplyFacts) {
  if (generated === 1) {
    return `${lead} a generated image. ` + (attached
      ? "It is attached below and visible to you. It can also be edited by reference."
      : "Its pixels are not visible to you, but the image can be edited by reference.");
  }
  const visible = attached ? `${attached} of them ${attached === 1 ? "is" : "are"} attached below and visible to you.` : "Their pixels are not visible to you.";
  const missing = attached > 0 && attached < generated ? " The rest are not visible to you." : "";
  return `${lead} ${generated} generated images. ${visible}${missing} They can be edited by reference.`;
}

// 本文のある前の回答について、次の発言の先頭に足す注記。足すことが無ければ null。
export function previousReplyNote(facts: ReplyFacts) {
  const { generated, interrupted, proposals } = facts;
  const sentences: string[] = [];
  if (generated) sentences.push(generatedImageNote("Your previous reply included", facts));
  if (interrupted) sentences.push("Your previous reply was interrupted before it finished.");
  if (proposals.length) {
    sentences.push(`Your previous reply made ${proposalNoun(proposals.length)}, shown to the user as cards: ${listProposals(proposals, MAX_NOTE_PROPOSALS, describeProposal)}.`);
  }
  return sentences.length ? systemNote(sentences) : null;
}

// 本文の無い回答（画像モードの画像だけ・提案だけ・本文の前の失敗）は回答として送らず、答えた発言の後ろにこの注記を足す。
export function blankReplyNote(facts: ReplyFacts) {
  const { generated, interrupted, proposals } = facts;
  if (generated) return systemNote([generatedImageNote("This message was answered with", facts)]);
  if (proposals.length) {
    return systemNote([
      `Your reply to this message had no text and only made ${proposalNoun(proposals.length)}, shown to the user as cards: ${listProposals(proposals, MAX_NOTE_PROPOSALS, describeProposal)}.`,
      ...(interrupted ? ["It was interrupted before it finished."] : []),
    ]);
  }
  return systemNote([interrupted ? "Your reply to this message failed before showing any text." : "Your reply to this message had no text."]);
}

function describeStatus(fact: ProposalFact) {
  if (fact.status === "APPLIED") return `applied${fact.kind === "CREATE" && fact.appliedPageId ? ` (noteId: ${fact.appliedPageId})` : ""}`;
  if (fact.status === "DISCARDED") return "discarded by the user";
  if (fact.status === "UNDONE") return "undone by the user";
  return fact.stale ? "out of date (the page changed or was deleted since, so it can no longer be applied)" : "still waiting for the user";
}

// 今回の発言の末尾にだけ付ける注記（保存しない・履歴にも入れない）。今の時刻と、この会話で出した提案の今の状態（新しい順）。
export function turnTail({ localTime, proposals, hints }: { localTime: string; proposals: readonly ProposalFact[]; hints?: ToolHints }) {
  const newestFirst = [...proposals].reverse();
  return systemNote([
    `Local time ${localTime}.`,
    ...(hints?.workspace ? ["The question may refer to the user's existing Workspace pages."] : []),
    ...(hints?.drawing === "board" ? ["The requested visual may be an editable whiteboard with movable parts."] : []),
    ...(hints?.drawing === "image" ? ["The request may be for a finished image."] : []),
    ...(hints ? ["These are tentative intent labels only. The user's actual request takes precedence."] : []),
    ...(newestFirst.length
      ? [`Current status of proposals you made earlier in this chat (newest first): ${listProposals(newestFirst, MAX_TAIL_PROPOSALS, (fact) => `${describeProposal(fact)}: ${describeStatus(fact)}`)}.`]
      : []),
  ]);
}

// 利用者のいる時間帯。Vercel が IP から付ける x-vercel-ip-timezone を Intl で確かめ、読めなければ UTC にする。
export type UserTimeZone = { timeZone: string; known: boolean };

export function resolveTimeZone(header: string | null | undefined): UserTimeZone {
  const value = header?.trim();
  if (value && value.length <= 64 && /^[A-Za-z0-9_+\-/]+$/.test(value)) {
    try {
      // Intl は名前を古い別名に直すことがある（Asia/Kolkata → Asia/Calcutta）ので、確かめるだけでヘッダーの名前を使う。
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return { timeZone: value, known: true };
    } catch { /* 知らない時間帯名 */ }
  }
  return { timeZone: "UTC", known: false };
}

function zonedParts(now: Date, timeZone: string, options: Intl.DateTimeFormatOptions) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, ...options }).formatToParts(now);
  return Object.fromEntries(parts.map((part) => [part.type, part.value])) as Partial<Record<Intl.DateTimeFormatPartTypes, string>>;
}

// システム指示の最後に置く日付の文。時刻は入れない（1 日の間はシステム指示が変わらず、キャッシュが効く）。
export function dateLine(now: Date, zone: UserTimeZone) {
  const parts = zonedParts(now, zone.timeZone, { year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" });
  const date = `${parts.year}-${parts.month}-${parts.day} (${parts.weekday})`;
  return zone.known
    ? `Today is ${date}, time zone ${zone.timeZone}. Dates and times returned by tools are in UTC.`
    : `Today is ${date} in UTC; the user's time zone is unknown. Dates and times returned by tools are in UTC.`;
}

// 末尾の注記に入れる今の時刻（24 時間制の HH:MM）。
export function localTime(now: Date, zone: UserTimeZone) {
  const parts = zonedParts(now, zone.timeZone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${parts.hour}:${parts.minute}${zone.known ? "" : " UTC"}`;
}

// 画面の言語の英語名（システム指示は英語で書く）。
const LOCALE_ENGLISH_NAMES: Record<Locale, string> = {
  en: "English",
  zh: "Simplified Chinese",
  "zh-Hant": "Traditional Chinese",
  ja: "Japanese",
  ko: "Korean",
  es: "Spanish",
  fr: "French",
  de: "German",
  "pt-BR": "Brazilian Portuguese",
  it: "Italian",
  id: "Indonesian",
  vi: "Vietnamese",
  th: "Thai",
  hi: "Hindi",
  ar: "Arabic",
  tr: "Turkish",
  ru: "Russian",
};

// 画面の言語の文。発言の言語が分からないとき（短い・コード・引用・ボタンが送る決まった英文）に使う言語を決める。
export function uiLanguageLine(locale: Locale) {
  const name = LOCALE_ENGLISH_NAMES[locale] ?? "English";
  return `The user's app interface language is ${name}. Reply in the language the user writes in; when a message gives no clear sign of one (a very short message, code, quoted or pasted text, or a fixed instruction sent by an app button), reply in ${name}.`;
}

export type ImagePart = { type: "input_image"; image_url: string };
export type ReplyNote = { text: string; images: ImagePart[] };
type Note = string | ReplyNote | null;

function noteParts(note?: Note) {
  if (!note) return [];
  const { text, images } = typeof note === "string" ? { text: note, images: [] } : note;
  return [{ type: "input_text", text }, ...images];
}

// user の発言の中身（文字列または Responses の input パート）の前後に注記のパートを足す。足すものが無ければそのまま返す。
export function withNotes(content: unknown, { before, after }: { before?: Note; after?: Note }): unknown {
  if (!before && !after) return content;
  const parts: unknown[] = typeof content === "string"
    ? [{ type: "input_text", text: content }]
    : Array.isArray(content) ? content : [];
  return [...noteParts(before), ...parts, ...noteParts(after)];
}
