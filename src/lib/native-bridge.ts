import { isLocale, type Locale } from "@/lib/i18n/locale";
import { isImageIcon, parseCharacterIcon, saveAppIcon, toCharacterIcon } from "@/lib/app-icon";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { uploadedCoverPath } from "@/lib/note-document";
import { parseThemePreference, saveThemePreference, type ThemePreference } from "@/lib/theme";
import { pageSettingsOf, type NotePage, type NotePageSummary, type NoteSaveStatus, type PageKind } from "@/types/notes";
import { isPageKind } from "@/lib/page-kinds";
import { isClientRequestId } from "@/lib/page-ai/ids";
import { safeSlice } from "@/lib/page-ai/clip";
import { PAGES_TRASHED_EVENT } from "@/lib/page-assistant-events";
import { dispatchBacklinksStale } from "@/lib/note-backlinks";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import type { UsageKind, UsageTier } from "@/lib/usage-plans";
import { dispatchEditCommand, EDIT_BAR_INSET_VAR, parseEditBarInset, parseEditCommand, setEditBarInset, type EditCommand, type EditMenus, type EditState } from "@/lib/note-edit-bridge";

// Android アプリ（mobile/android）の WebView にノートのエディターだけを載せる /note-embed と、アプリ側とのやり取り。
// 取り決めは docs/architecture/notes-flow.md の「Android アプリへの埋め込み」。ここを変えたらアプリ側も合わせる。

// web → アプリ。アプリは @JavascriptInterface の window.NoteFableNative.postMessage(JSON 文字列) で受け取る。
export type EmbedSaveState = "saved" | "saving" | "unsaved" | "error" | "conflict";
export type NativeMessage =
  // kind はページの種類（note / whiteboard / slides）。古いアプリは読まない（知らない項目は無視する）。
  | { type: "ready"; page: { id: string; title: string; icon: string | null; kind?: PageKind; version?: number } }
  | { type: "meta"; title: string; icon: string | null; version?: number }
  | { type: "saveState"; state: EmbedSaveState }
  | { type: "missing"; id?: string }
  | { type: "trashed" }
  // ノートの中のページのメンションを押した。アプリはそのページを開く（自分のページか、無いかはアプリ側で確かめる）。
  | { type: "openPage"; id: string; reveal?: string }
  // ノートの下のバックリンク（このページを使った会話）を押した。アプリはその会話を開き、messageId があればそこまで動かす。canOpenChat を持つアプリにだけ送る。
  | { type: "openChat"; id: string; messageId?: string }
  // ページを新しく作った（ノートの AI パネルの「画成図」、AI のスライド生成）。アプリは一覧を読み直す（知らない古いアプリは無視する）。
  | { type: "pagesChanged" }
  // 「AI でスライドを作る」の窓が出た・消えた（ノートの AI パネルから開いたときも）。open の間、アプリは自分の上部バーを隠し、
  // 戻る操作を slidesWizard({ action: "back" }) に渡す。busy はまだ生成中（WebView をしばらく残してほしい）。canShowSlidesWizard を持つアプリにだけ送る。
  | { type: "slidesWizard"; state: "open" }
  | { type: "slidesWizard"; state: "closed"; busy: boolean }
  // いまスライドを作っているノート（入口がノートのもの）。アプリはそのノートの「…」の「Generate slides」を作成中の表示にする。
  // 読み込んだとき（空でも）と変わるたびに送る。canShowSlidesWizard を持つアプリにだけ送り、知らない古いアプリは無視する。
  | { type: "slidesJobs"; pageIds: string[] }
  // kept: 保存できなかったが、下書きはこの WebView の localStorage に残っていて後で送り直す（衝突ではない）。アプリはこのとき離れてよい。
  | { type: "flushed"; requestId: string; ok: boolean; kept?: boolean }
  // ファイル置き場の容量が足りず、画像・ファイル・カバーのアップロードが断られた（used / limit はバイト）。
  // アプリは自分の画面で理由と、ログイン・アップグレードの案内を出す。canShowStorageLimit を持つアプリにだけ送る。
  | { type: "storageLimit"; tier: UsageTier; used: number; limit: number }
  // メッセージや画像生成の使用回数上限（429 usage_limit）に達した。
  // アプリは自分の画面でログイン（未ログイン）やアップグレード（無料会員）の案内を出す。canShowUsageLimit を持つアプリにだけ送る。
  // pageId は発生元のページ ID。常駐 WebView で別ページへ切り替えたあとに届いた古い応答が別ページへ出ないよう確認に使う。
  | { type: "usageLimit"; tier: UsageTier; kind: UsageKind; pageId?: string }
  // スライドの放映。start / end で、アプリは横向き・全画面・画面の常時点灯にする（戻す）。slide は見せている枚が替わった（index は 0 から、count は全体の枚数）。
  // canPresent を持つアプリにだけ送る。
  | { type: "presentation"; state: "start" | "slide" | "end"; index: number; count: number }
  // 書き出したファイル（ホワイトボードの PNG・SVG・PDF、スライドの PDF・PNG・PPTX など）を、アプリに保存してもらう。canSaveFile を持つアプリにだけ送る。
  // 大きいファイルを 1 つの文字列にしないよう分けて送る：fileStart → fileChunk（中身の base64、元のバイトで 512 KiB まで、index は 0 から）×n → fileEnd。
  // fileEnd でアプリが保存先を選ばせる。途中でやめたら fileAbort（src/lib/export-file.ts）。
  | { type: "fileStart"; id: string; name: string; mime: string; size: number }
  | { type: "fileChunk"; id: string; index: number; data: string }
  | { type: "fileEnd"; id: string }
  | { type: "fileAbort"; id: string }
  // ホワイトボードで描く道具（ペン・図形など）を使っているか。アプリはこの間、端の戻るジェスチャーを避ける（Android は端ごとに 200dp まで）。
  // 古いアプリは知らない種類として無視する。
  | { type: "drawing"; active: boolean }
  // PowerPoint（.pptx）取り込みの窓が出た・消えた。open の間、アプリは上部バーを隠し、戻る操作を pptxImport({ action: "back" }) に渡す。
  // canShowPptxImport を持つアプリにだけ送る。
  | { type: "pptxImport"; state: "open" | "closed" }
  // 統合「AI で生成」パネル（ノート・ホワイトボード・スライド）が出た・消えた。open の間、アプリは上部バーを隠し、
  // 戻る操作を aiGenerate({ action: "back" }) に渡す。busy は裏で生成が続いている状態。canShowAiGenerate を持つアプリにだけ送る。
  | { type: "aiGenerate"; state: "open" }
  | { type: "aiGenerate"; state: "closed"; busy: boolean }
  | { type: "aiGenerateReady"; openId: string }
  // ページ内検索（notefableEmbed.find）の結果。query はいま探している語、count は一致の数、index はいまの一致（0 から。無ければ -1）。
  // 探し直すたび・次や前へ動くたびに送る。アプリは自分の検索欄に「index + 1 / count」を出す。find を呼んだアプリにだけ届く。
  | { type: "find"; query: string; count: number; index: number }
  // ノートのエディターの今の編集状態（カーソル・選択の種類、有効な書式、ブロックの種類など。src/lib/note-edit-bridge.ts）。
  // アプリはこれを見て自分の編集バーを出し分ける。変わるたびに送る。canShowEditBar を持つアプリにだけ送る。
  | ({ type: "editState" } & EditState)
  // edit({ action: "menus" }) への返事：アプリの編集バーのメニューの中身（「＋」の一覧・種類の変更先・色の名前。表示中の言語）。
  | ({ type: "editMenus" } & EditMenus)
  // iOS App Store 5.1.2(i)：ページ内の AI 機能を使う前に、アプリ側で第三者 AI へのデータ送信同意シートを出してもらう。
  | { type: "requestAiConsent" }
  // モバイルのブロック長押しドラッグ（start: 持ち上げ触覚 + 戻るスワイプ抑止、move: 挿入先変更の触覚、end: 終了）。古いアプリは無視する。
  | { type: "blockDrag"; state: "start" | "move" | "end" };

// appIcon はアプリの設定で選んだアイコン（絵文字 1 つか画像の data URL、既定のロゴは空文字）を返す。古いアプリにはない。
// canOpenPage は openPage を処理できるアプリだけが持つ（古いアプリは持たない。そのときは送らずに元のリンクの動きにする）。
// canShowStorageLimit は storageLimit を処理できるアプリだけが持つ（古いアプリには送らず、WebView の中に理由だけを出す）。
// canShowUsageLimit は usageLimit を処理できるアプリだけが持つ（古いアプリには送らず、WebView 内でウェブのログイン画面を出さずに理由だけを出す）。
// canPresent は放映（presentation）を、canSaveFile はファイルの保存（fileStart…fileEnd）を受け持てるアプリだけが持つ。
// canShowSlidesWizard は slidesWizard の消息を処理して、スライド生成の窓を出し入れできるアプリだけが持つ
// （持たない古いアプリの AI パネルには「Generate slides」を出さない）。
// canOpenChat は openChat を処理できるアプリだけが持つ（古いアプリにはバックリンクの会話を出さない）。
// canShowEditBar は自分の編集バー（キーボードの上の書式・挿入・ブロック操作）を描くアプリだけが持つ。
// 持つアプリでは web の書式ツールバーとブロック選択のバーを出さず、編集中は AI ボタンも隠す（editState を送る）。
// canEditPageMeta は自分の上部バーでページの題名・アイコンを編集できるアプリだけが持つ。
// 持つアプリではホワイトボードのキャンバス上に重複する題名バーを出さない。
export type NativeHost = {
  postMessage: (json: string) => void; appIcon?: () => string; language?: () => string; theme?: () => string; canOpenPage?: () => boolean; canShowStorageLimit?: () => boolean;
  canShowUsageLimit?: () => boolean; canPresent?: () => boolean; canSaveFile?: () => boolean; canShowSlidesWizard?: () => boolean; canOpenChat?: () => boolean; canShowPptxImport?: () => boolean; canShowAiGenerate?: () => boolean; canShowEditBar?: () => boolean; canEditPageMeta?: () => boolean;
  canUseVoiceInput?: () => boolean; canRequestAiConsent?: () => boolean; aiConsent?: () => boolean;
  // ページ本文の端末キャッシュの範囲（persistent-cache.ts）。識別子の指紋とアプリ側のキャッシュの名前空間。空なら使わない。
  cacheScope?: () => string;
};
// アプリ → web。アプリは evaluateJavascript で window.notefableEmbed.flush("<requestId>") などを呼ぶ。
// pageUpdated はアプリのチャットで編集案を適用したときに、サーバーが返した新しいページ（JSON 文字列かオブジェクト）を渡す。
export type EmbedApi = {
  language: (locale: unknown) => Promise<boolean>;
  theme: (value: unknown) => boolean;
  flush: (requestId?: unknown) => Promise<boolean>;
  openHistory: () => void;
  pageUpdated: (page: unknown) => boolean;
  // アプリの「…」メニューで表示設定・ロック・お気に入りを変えたとき、PUT が返した一覧の 1 件（JSON 文字列かオブジェクト）を渡す。
  pageSettings: (page: unknown) => boolean;
  // アプリの設定でアイコンを替えたとき、その値（絵文字 1 つか画像の data URL。null か空文字は既定のロゴ）を渡す。
  appIcon: (icon: unknown) => boolean;
  // アプリの頂欄・サイドバーから開いているページのアイコンを替える（絵文字 1 つ、アップロード画像のキー、または null / 空文字で解除）。
  // pageId を渡したときは、いま開いているページと一致するときだけ反映する。
  pageIcon: (icon: unknown, pageId?: unknown) => boolean;
  // 開いているページの中で、検索で一致したブロック（ノート）・要素（ホワイトボード）まで動かす（URL の reveal と同じ）。
  // 開き直さずに済むよう、すでに開いているページの検索結果を選んだときにアプリが呼ぶ。ID の形でなければ false。
  reveal: (target: unknown) => boolean;
  // スライドの操作（アプリの「…」メニュー・戻るボタン）：{ action: "present" | "end" | "next" | "previous" | "goto" | "export", index?, format? }（JSON 文字列でもよい）。
  slides: (command: unknown) => boolean;
  // 常駐再利用している /note-embed WebView 内で、ページ全体を再読み込みせずに別ページへ切り替える。
  openPage: (request: unknown) => boolean;
  // アプリが一覧を出したとき、次に開きそうなページを先に読ませる（JSON 文字列でもよい）：{ pages: [{ id, kind? }] }（先頭から 8 件まで）。
  // openPage で開くとすぐ表示し、裏で最新版と照合する。アプリはこの関数があるかで、ウェブが対応しているかを見分ける。
  prefetch: (request: unknown) => boolean;
  // 一覧・チャットへ戻るときに現在のエディター DOM を閉じてメモリを解放し、WebView とキャッシュだけ残す。
  close: () => boolean;
  // アプリ側でゴミ箱へ移したページ（およびサブページ）の ID を知らせ、常駐 WebView 内のキャッシュを消す（未保存の下書きは復元時のため残す）。
  pageTrashed: (ids: unknown) => boolean;
  // 「AI でスライドを作る」の窓（JSON 文字列でもよい）：{ action: "open", source, model?, reasoning? } で開き、
  // { action: "back" } で一番上の面（ノートを選ぶ面、次に窓）を閉じる。何も開いていない・形が違うときは false。
  // アプリはこの関数があるかで、ウェブが対応しているかを見分ける。
  slidesWizard: (request: unknown) => boolean;
  // アプリの画面（ドロワー・ゴミ箱）で、ページや会話の名前・アイコンを変えた、消した、元に戻したので、バックリンクを読み直させる。
  refreshBacklinks: () => boolean;
  // PowerPoint（.pptx）取り込みの窓（JSON 文字列でもよい）：{ action: "open", groupId?, parentId? } または { action: "back" }。
  pptxImport: (request: unknown) => boolean;
  // 統合「AI で生成」パネル（JSON 文字列でもよい）：{ action: "open", kind?, groupId?, parentId?, prompt?, autoStart?, model?, reasoning? } または { action: "back" }。
  aiGenerate: (request: unknown) => boolean;
  // キャンバス提案の改前・改後プレビュー（JSON 文字列でもよい）：{ action: "open", id }。ページを開いていない（温めただけ・close() 後の）
  // 常駐 WebView の中に、読み込み直さずに出す（?proposal= の画面と同じ部品）。消すのは close() と openPage()。
  // ページを開いている・形が違うときは false。アプリはこの関数があるかで対応を見分け、古いウェブでは別の WebView（?proposal=）を使う。
  proposalPreview: (request: unknown) => boolean;
  // ページ内検索（アプリの「…」メニューの Find in page。JSON 文字列でもよい）：{ action: "search", query } で探して最初の一致へ、
  // { action: "next" } / { action: "previous" } で次・前の一致へ、{ action: "close" } でやめる。結果は find の消息で返す。
  // ページを開いていない・形が違うときは false。アプリはこの関数があるかで、ウェブが対応しているかを見分ける。
  find: (request: unknown) => boolean;
  // アプリの編集バーからの操作（JSON 文字列でもよい。形は src/lib/note-edit-bridge.ts の EditCommand）。
  // ノートのエディターが開いていない・形が違うときは false。アプリはこの関数があるかで、ウェブが対応しているかを見分ける。
  edit: (command: unknown) => boolean;
  // アプリの編集バーが本文を隠す高さ（CSS ピクセル。出ていないときは 0）。本文の下の余白にして、カーソルがバーの下に隠れないようにする。
  editBar: (height: unknown) => boolean;
  // iOS の第三者 AI データ送信同意状態が更新された（同意 / 拒否 / 設定での切替）。
  aiConsent: (granted: unknown) => boolean;
};

type BridgeWindow = { NoteFableNative?: unknown; notefableEmbed?: EmbedApi };

function host(target: BridgeWindow | undefined): NativeHost | null {
  const candidate = target?.NoteFableNative as Partial<NativeHost> | undefined;
  // @JavascriptInterface のメソッドは typeof で "function" になる。
  return candidate && typeof candidate.postMessage === "function" ? (candidate as NativeHost) : null;
}

const browserWindow = () => (typeof window === "undefined" ? undefined : (window as unknown as BridgeWindow));

// アプリの外（普通のブラウザ）で開いたときは何も送らず false を返す。送れなくても画面は動き続ける。
export function postToNative(message: NativeMessage, target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native) return false;
  try {
    native.postMessage(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

// アプリから渡されたアイコン設定を確かめる。null・空文字・Quill は既定キャラクター（null）、
// 他のプリセットは "character:<id>"、画像の data URL はそのまま、それ以外（旧絵文字や壊れた値）は undefined。
export function parseAppIcon(value: unknown): string | null | undefined {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  if (isImageIcon(value)) return value;
  const characterId = parseCharacterIcon(value);
  return characterId ? toCharacterIcon(characterId) : undefined;
}

// アプリの設定で選んだアイコンを読む。アプリの外や、アイコンを渡さない古いアプリでは undefined（WebView に覚えている値を変えない）。
// 読めない値は既定のロゴ（null）にする。
export function readNativeAppIcon(target: BridgeWindow | undefined = browserWindow()): string | null | undefined {
  const native = host(target);
  if (!native || typeof native.appIcon !== "function") return undefined;
  try {
    return parseAppIcon(native.appIcon()) ?? null;
  } catch {
    return undefined;
  }
}

// Read the native effective language after mounting; it can change while the
// initial HTML is loading. Never accept an untranslated or invalid locale.
// アプリがノートの中のページへのリンク（openPage）を開けるか。古いアプリや普通のブラウザでは false。
export function nativeCanOpenPage(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canOpenPage !== "function") return false;
  try { return native.canOpenPage() === true; } catch { return false; }
}

// アプリが会話を開けるか（openChat）。古いアプリや普通のブラウザでは false。
export function nativeCanOpenChat(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canOpenChat !== "function") return false;
  try { return native.canOpenChat() === true; } catch { return false; }
}

// アプリが容量の上限の案内（storageLimit）を自分の画面で出せるか。古いアプリや普通のブラウザでは false。
export function nativeCanShowStorageLimit(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowStorageLimit !== "function") return false;
  try { return native.canShowStorageLimit() === true; } catch { return false; }
}

// アプリが使用回数上限の案内（usageLimit）を自分の画面で出せるか。古いアプリや普通のブラウザでは false。
export function nativeCanShowUsageLimit(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowUsageLimit !== "function") return false;
  try { return native.canShowUsageLimit() === true; } catch { return false; }
}

// アプリが放映（横向き・全画面・常時点灯）を受け持てるか。古いアプリや普通のブラウザでは false（そのときは WebView の中だけで放映する）。
export function nativeCanPresent(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canPresent !== "function") return false;
  try { return native.canPresent() === true; } catch { return false; }
}

// アプリがスライド生成の窓の出し入れ（slidesWizard の消息）を受け持てるか。古いアプリや普通のブラウザでは false。
export function nativeCanShowSlidesWizard(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowSlidesWizard !== "function") return false;
  try { return native.canShowSlidesWizard() === true; } catch { return false; }
}

// アプリが PowerPoint 取り込みの窓の出し入れ（pptxImport の消息）を受け持てるか。古いアプリや普通のブラウザでは false。
export function nativeCanShowPptxImport(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowPptxImport !== "function") return false;
  try { return native.canShowPptxImport() === true; } catch { return false; }
}

// アプリが統合「AI で生成」パネルの出し入れ（aiGenerate の消息）を受け持てるか。古いアプリや普通のブラウザでは false。
export function nativeCanShowAiGenerate(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowAiGenerate !== "function") return false;
  try { return native.canShowAiGenerate() === true; } catch { return false; }
}

// アプリの中（WebView）で開いているか。
// アプリが自分の編集バーを描くか（canShowEditBar）。
export function nativeCanShowEditBar(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canShowEditBar !== "function") return false;
  try { return native.canShowEditBar() === true; } catch { return false; }
}

// アプリが上部バーでページの題名・アイコンを編集できるか（canEditPageMeta）。古いアプリや普通のブラウザでは false。
export function nativeCanEditPageMeta(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canEditPageMeta !== "function") return false;
  try { return native.canEditPageMeta() === true; } catch { return false; }
}

// iOS アプリが第三者 AI 同意シート（requestAiConsent / aiConsent）を扱えるか。
export function nativeCanRequestAiConsent(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canRequestAiConsent !== "function") return false;
  try { return native.canRequestAiConsent() === true; } catch { return false; }
}

// アプリ起動時に注入された第三者 AI 同意状態。未対応のアプリや普通のブラウザでは undefined。
export function readNativeAiConsent(target: BridgeWindow | undefined = browserWindow()): boolean | undefined {
  const native = host(target);
  if (!native || typeof native.aiConsent !== "function") return undefined;
  try {
    const value = native.aiConsent();
    return typeof value === "boolean" ? value : undefined;
  } catch { return undefined; }
}

const SESSION_PAGE_PATH = /^\/api\/sessions\/[^/]+\/page$/;
const THIRD_PARTY_AI_PATHS = new Set([
  "/api/chat",
  "/api/images",
  "/api/transcribe",
  "/api/transcribe/live",
  "/api/pages/generate",
  "/api/pages/diagram",
  "/api/pages/images",
  "/api/pages/slides/outline",
  "/api/pages/slides/deck",
]);

export function isThirdPartyAiApiPath(pathname: string): boolean {
  return THIRD_PARTY_AI_PATHS.has(pathname) || SESSION_PAGE_PATH.test(pathname);
}

let aiConsentRequester: (() => Promise<boolean>) | null = null;

export function registerNativeAiConsentHandler(handler: (() => Promise<boolean>) | null): () => void {
  aiConsentRequester = handler;
  return () => {
    if (aiConsentRequester === handler) aiConsentRequester = null;
  };
}

/**
 * Resolves to true when third-party AI requests may proceed.
 * Outside an iOS WebView with native AI consent gating, resolves immediately to true.
 */
export function ensureNativeAiConsent(): Promise<boolean> {
  if (!aiConsentRequester) return Promise.resolve(true);
  return aiConsentRequester();
}

// 編集バーの高さを CSS 変数に置く（本文の下の余白・スクロールの余白に使う）。
export function applyEditBarInset(height: number) {
  setEditBarInset(height);
  if (typeof document === "undefined") return;
  if (height > 0) document.documentElement.style.setProperty(EDIT_BAR_INSET_VAR, `${height}px`);
  else document.documentElement.style.removeProperty(EDIT_BAR_INSET_VAR);
}

// Older embedded editors lack mic handling or the disclosure about sending audio to Google.
export function nativeCanUseVoiceInput(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  try { return native?.canUseVoiceInput?.() === true; } catch { return false; }
}

export function inNativeApp(target: BridgeWindow | undefined = browserWindow()): boolean {
  return host(target) !== null;
}

// アプリがファイルの保存（fileStart … fileEnd）を処理できるか。古いアプリや普通のブラウザでは false。
export function nativeCanSaveFile(target: BridgeWindow | undefined = browserWindow()): boolean {
  const native = host(target);
  if (!native || typeof native.canSaveFile !== "function") return false;
  try { return native.canSaveFile() === true; } catch { return false; }
}

export type SlidesCommand = { action: "present" | "end" | "next" | "previous" | "goto" | "export"; index?: number; format?: "pdf" | "pdf-notes" | "png" | "pptx" };
const SLIDES_ACTIONS = ["present", "end", "next", "previous", "goto", "export"];
const EXPORT_FORMATS = ["pdf", "pdf-notes", "png", "pptx"];

// アプリから渡されたスライドの操作を確かめる。知らない操作・形式は捨てる。
export function parseSlidesCommand(value: unknown): SlidesCommand | null {
  let command: unknown = value;
  if (typeof command === "string") {
    try { command = JSON.parse(command); } catch { command = { action: command }; }
  }
  if (!command || typeof command !== "object") return null;
  const candidate = command as { action?: unknown; index?: unknown; format?: unknown };
  if (typeof candidate.action !== "string" || !SLIDES_ACTIONS.includes(candidate.action)) return null;
  const result: SlidesCommand = { action: candidate.action as SlidesCommand["action"] };
  if (typeof candidate.index === "number" && Number.isSafeInteger(candidate.index) && candidate.index >= 0) result.index = candidate.index;
  if (candidate.action === "goto" && result.index === undefined) return null;
  if (candidate.action === "export") {
    if (typeof candidate.format !== "string" || !EXPORT_FORMATS.includes(candidate.format)) return null;
    result.format = candidate.format as SlidesCommand["format"];
  }
  return result;
}

export function readNativeLanguage(target: BridgeWindow | undefined = browserWindow()): Locale | null {
  try {
    const value = host(target)?.language?.();
    return isLocale(value) ? value : null;
  } catch { return null; }
}

// Read the native effective theme ("light" / "dark" / "system") after mounting.
export function readNativeTheme(target: BridgeWindow | undefined = browserWindow()): ThemePreference | null {
  try {
    const value = host(target)?.theme?.();
    return parseThemePreference(value) ?? null;
  } catch { return null; }
}

// 保存キューの状態を、アプリへ渡す語に直す。pending（入力が止まるのを待っている）は unsaved。
// web の上部バーは pending と saving のどちらも「Saving…」と出す。
export function toEmbedSaveState(status: NoteSaveStatus): EmbedSaveState {
  return status === "pending" ? "unsaved" : status;
}

// 題名は保存時と同じく、空なら Untitled。
export function pageMeta(content: { title: string; icon: string | null }) {
  return { title: content.title.trim() || "Untitled", icon: content.icon ?? null };
}

// flush の requestId はアプリが付ける文字列。数値などで来ても文字列にそろえ、無ければ空文字で返す。
function requestIdOf(value: unknown) {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

// アプリから渡されたページを確かめる。JSON 文字列でも受け、id・version・本文（blocks）がそろっていなければ捨てる。
export function parseUpdatedPage(value: unknown): NotePage | null {
  let page: unknown = value;
  if (typeof page === "string") {
    try { page = JSON.parse(page); } catch { return null; }
  }
  if (!page || typeof page !== "object") return null;
  const candidate = page as Partial<NotePage>;
  if (typeof candidate.id !== "string" || !candidate.id) return null;
  if (typeof candidate.version !== "number" || !Number.isFinite(candidate.version)) return null;
  if (typeof candidate.title !== "string" || !Array.isArray(candidate.blocks)) return null;
  return candidate as NotePage;
}

// アプリから渡された一覧の 1 件（表示設定・お気に入り）を確かめる。id がなければ捨て、設定は不明な値を既定値にそろえる。
export type PageMetaUpdate = Pick<NotePageSummary, "id" | "favoritedAt" | "fullWidth" | "smallText" | "font" | "locked">;
export function parsePageSettings(value: unknown): PageMetaUpdate | null {
  let page: unknown = value;
  if (typeof page === "string") {
    try { page = JSON.parse(page); } catch { return null; }
  }
  if (!page || typeof page !== "object") return null;
  const candidate = page as Partial<NotePageSummary>;
  if (typeof candidate.id !== "string" || !candidate.id) return null;
  const favoritedAt = typeof candidate.favoritedAt === "string" ? candidate.favoritedAt : null;
  return { id: candidate.id, favoritedAt, ...pageSettingsOf(candidate) };
}

// useNotePages が受け取り、一覧のその 1 件の表示設定・お気に入りを置き換える（/note-embed では開いているページに効く）。
export function dispatchPageMeta(page: PageMetaUpdate) {
  window.dispatchEvent(new CustomEvent<PageMetaUpdate>("notefable:page-meta", { detail: page }));
}

// web の編集案カードと同じ notefable:page-updated を出す。useNotePages が受け取り、未保存の編集がなければ最新版に替え、
// あれば衝突として知らせる（docs/architecture/notes-flow.md）。
export function dispatchPageUpdated(page: NotePage) {
  window.dispatchEvent(new CustomEvent<NotePage>("notefable:page-updated", { detail: page }));
}

// window.notefableEmbed の中身。flush は保存し切れたか（未保存が残っていないか）を返し、同じ結果を flushed で知らせる。
// 保存できなかったときは、下書きが端末に残っていて後で送り直せるか（draftKept）も添える。
// 検索の一致先（ブロック・要素の ID）の形。
export const REVEAL_TARGET = /^[A-Za-z0-9_-]{1,120}$/;

// スライドのエディターへ操作を渡す（エディターは notefable:slides-command を聞いている。src/lib/slides/ai-context.ts）。
export function dispatchSlidesCommand(command: SlidesCommand) {
  window.dispatchEvent(new CustomEvent<SlidesCommand>("notefable:slides-command", { detail: command }));
}

export type OpenPageRequest = {
  id: string;
  reveal: string | null;
  model: string | null;
  reasoning: string | null;
};

export type PrefetchEntry = { id: string; kind?: PageKind };
export const MAX_PREFETCH_ENTRIES = 8;

// 先読みの依頼を確かめる。{ pages: [{ id, kind? }] }（JSON 文字列でもよい）。形の合わない項目は飛ばし、同じ ID は 1 回だけ。
export function parsePrefetchRequest(value: unknown): PrefetchEntry[] | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  const pages = (raw as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(pages)) return null;
  const seen = new Set<string>();
  const entries: PrefetchEntry[] = [];
  for (const item of pages) {
    if (entries.length >= MAX_PREFETCH_ENTRIES) break;
    const candidate = item as { id?: unknown; kind?: unknown } | null;
    if (!candidate || typeof candidate.id !== "string" || !REVEAL_TARGET.test(candidate.id) || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    entries.push(isPageKind(candidate.kind) ? { id: candidate.id, kind: candidate.kind } : { id: candidate.id });
  }
  return entries;
}

// 常駐 WebView のページ切り替え依頼を確かめる。ID 文字列か JSON（{ id, reveal?, model?, reasoning? }）を受け付ける。
export function parseOpenPageRequest(value: unknown): OpenPageRequest | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try { raw = JSON.parse(trimmed); } catch { return null; }
    } else {
      raw = { id: trimmed };
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { id?: unknown; reveal?: unknown; model?: unknown; reasoning?: unknown };
  if (typeof candidate.id !== "string" || !REVEAL_TARGET.test(candidate.id)) return null;
  const reveal = typeof candidate.reveal === "string" && REVEAL_TARGET.test(candidate.reveal) ? candidate.reveal : null;
  const model = typeof candidate.model === "string" && candidate.model.trim() ? candidate.model.trim() : null;
  const reasoning = typeof candidate.reasoning === "string" && candidate.reasoning.trim() ? candidate.reasoning.trim() : null;
  return { id: candidate.id, reveal, model, reasoning };
}

// ゴミ箱へ移したページ ID の配列を確かめる（JSON 文字列でもよい）。
export function parseTrashedPageIds(value: unknown): string[] | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((item): item is string => typeof item === "string" && REVEAL_TARGET.test(item));
  return ids.length ? ids : null;
}

export function dispatchPagesTrashed(ids: string[]) {
  window.dispatchEvent(new CustomEvent<{ ids: string[]; preserveDrafts?: boolean }>(PAGES_TRASHED_EVENT, { detail: { ids, preserveDrafts: true } }));
}

export type SlidesWizardCommand =
  | {
    action: "open";
    // 窓の入口（src/lib/slides-wizard-draft.ts の SlidesEntry と同じ形）。
    source: { type: "new"; groupId: string | null; parentId: string | null } | { type: "note"; pageId: string } | { type: "chat"; sessionId: string };
    model: string | null;
    reasoning: string | null;
  }
  | { action: "back" };

// アプリから渡されたスライド生成の窓の依頼を確かめる。知らない操作・入口、ID の形でない値は捨てる。
export function parseSlidesWizardRequest(value: unknown): SlidesWizardCommand | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { action?: unknown; source?: unknown; model?: unknown; reasoning?: unknown };
  if (candidate.action === "back") return { action: "back" };
  if (candidate.action !== "open" || !candidate.source || typeof candidate.source !== "object") return null;
  const source = candidate.source as { type?: unknown; groupId?: unknown; parentId?: unknown; pageId?: unknown; sessionId?: unknown };
  const id = (item: unknown): item is string => typeof item === "string" && REVEAL_TARGET.test(item);
  const text = (item: unknown) => (typeof item === "string" && item.trim() ? item.trim() : null);
  const open = (parsed: Extract<SlidesWizardCommand, { action: "open" }>["source"]): SlidesWizardCommand =>
    ({ action: "open", source: parsed, model: text(candidate.model), reasoning: text(candidate.reasoning) });
  if (source.type === "note") return id(source.pageId) ? open({ type: "note", pageId: source.pageId }) : null;
  if (source.type === "chat") return id(source.sessionId) ? open({ type: "chat", sessionId: source.sessionId }) : null;
  if (source.type !== "new") return null;
  const groupId = source.groupId ?? null;
  const parentId = source.parentId ?? null;
  if ((groupId !== null && !id(groupId)) || (parentId !== null && !id(parentId))) return null;
  return open({ type: "new", groupId, parentId });
}

export type PptxImportCommand =
  | { action: "open"; groupId: string | null; parentId: string | null }
  | { action: "back" };

export function parsePptxImportRequest(value: unknown): PptxImportCommand | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { action?: unknown; groupId?: unknown; parentId?: unknown };
  if (candidate.action === "back") return { action: "back" };
  if (candidate.action !== "open") return null;
  const id = (item: unknown): item is string => typeof item === "string" && REVEAL_TARGET.test(item);
  const groupId = candidate.groupId ?? null;
  const parentId = candidate.parentId ?? null;
  if ((groupId !== null && !id(groupId)) || (parentId !== null && !id(parentId))) return null;
  return { action: "open", groupId, parentId };
}

export type FindCommand = { action: "search"; query: string } | { action: "next" | "previous" | "close" };
// 探す語の長さの上限（アプリの入力欄と同じ）。
export const FIND_QUERY_MAX = 200;

export function parseFindRequest(value: unknown): FindCommand | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { action?: unknown; query?: unknown };
  if (candidate.action === "next" || candidate.action === "previous" || candidate.action === "close") return { action: candidate.action };
  if (candidate.action !== "search" || typeof candidate.query !== "string") return null;
  return { action: "search", query: candidate.query.slice(0, FIND_QUERY_MAX) };
}

export type AiGenerateFallback = { kind: PageKind | null; prompt: string | null };
export type AiGenerateCommand =
  | {
    action: "open";
    kind: PageKind | null;
    groupId: string | null;
    parentId: string | null;
    prompt: string | null;
    autoStart: boolean;
    openId?: string;
    fallback?: AiGenerateFallback;
    model: string | null;
    reasoning: string | null;
  }
  | { action: "back" };

// アプリから渡された統合「AI で生成」パネルの依頼を確かめる。知らない操作や不正な ID は捨てる。
export function parseAiGenerateRequest(value: unknown): AiGenerateCommand | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as {
    action?: unknown;
    kind?: unknown;
    groupId?: unknown;
    parentId?: unknown;
    prompt?: unknown;
    autoStart?: unknown;
    openId?: unknown;
    fallback?: unknown;
    model?: unknown;
    reasoning?: unknown;
  };
  if (candidate.action === "back") return { action: "back" };
  if (candidate.action !== "open") return null;
  const id = (item: unknown): item is string => typeof item === "string" && REVEAL_TARGET.test(item);
  const text = (item: unknown) => (typeof item === "string" && item.trim() ? item.trim() : null);
  const kind = candidate.kind ?? null;
  if (kind !== null && !isPageKind(kind)) return null;
  const groupId = candidate.groupId ?? null;
  const parentId = candidate.parentId ?? null;
  if ((groupId !== null && !id(groupId)) || (parentId !== null && !id(parentId))) return null;
  const promptText = (value: unknown) => typeof value === "string" && value.trim() ? safeSlice(value, 2000) : null;
  const openId = candidate.openId;
  if (openId !== undefined && !isClientRequestId(openId)) return null;
  let fallback: AiGenerateFallback | undefined;
  if (candidate.fallback !== undefined) {
    if (!openId || candidate.autoStart === true || kind || candidate.prompt != null) return null;
    if (!candidate.fallback || typeof candidate.fallback !== "object" || Array.isArray(candidate.fallback)) return null;
    const saved = candidate.fallback as { kind?: unknown; prompt?: unknown };
    if (saved.kind != null && !isPageKind(saved.kind)) return null;
    if (saved.prompt != null && typeof saved.prompt !== "string") return null;
    fallback = { kind: saved.kind ?? null, prompt: promptText(saved.prompt) };
  }
  return {
    action: "open",
    kind,
    groupId,
    parentId,
    prompt: promptText(candidate.prompt),
    autoStart: candidate.autoStart === true,
    ...(openId && { openId }),
    ...(fallback && { fallback }),
    model: text(candidate.model),
    reasoning: text(candidate.reasoning),
  };
}

// アプリから渡された提案プレビューの依頼を確かめる。{ action: "open", id }（JSON 文字列でもよい）で、id は ?proposal= と同じ形だけ。
export function parseProposalPreviewRequest(value: unknown): { id: string } | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { action?: unknown; id?: unknown };
  if (candidate.action !== "open" || typeof candidate.id !== "string" || !REVEAL_TARGET.test(candidate.id)) return null;
  return { id: candidate.id };
}

// アプリから渡されたページアイコンを確かめる。null・空文字は解除（null）、絵文字 1 つまたはアップロード画像のキーはそのまま、それ以外は undefined。
export function parsePageIcon(value: unknown): string | null | undefined {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  if (isEmojiIcon(value) || uploadedCoverPath(value)) return value;
  return undefined;
}

export function createEmbedApi({ flush, draftKept = () => false, openHistory, pageUpdated = dispatchPageUpdated, pageSettings = dispatchPageMeta, pageIcon, appIcon = saveAppIcon, theme = saveThemePreference, slides = dispatchSlidesCommand, openPage, prefetch, close, pageTrashed = dispatchPagesTrashed, slidesWizard, pptxImport, edit = dispatchEditCommand, editBar = applyEditBarInset, aiConsent, aiGenerate, proposalPreview, find, refreshBacklinks = dispatchBacklinksStale, language, reveal = () => {}, post }: {
  flush: () => Promise<boolean>;
  reveal?: (target: string) => void;
  language?: (locale: Locale) => Promise<boolean>;
  theme?: (value: ThemePreference) => unknown;
  draftKept?: () => boolean;
  openHistory: () => void;
  pageUpdated?: (page: NotePage) => void;
  pageSettings?: (page: PageMetaUpdate) => void;
  pageIcon?: (icon: string | null, pageId?: string) => boolean;
  // 既定では web の設定と同じ場所（この WebView の localStorage）に書き、表示中のアイコンをその場で替える。
  appIcon?: (icon: string | null) => unknown;
  slides?: (command: SlidesCommand) => void;
  openPage?: (request: OpenPageRequest) => void;
  prefetch?: (entries: PrefetchEntry[]) => void;
  close?: () => void;
  pageTrashed?: (ids: string[]) => void;
  // 開けた・閉じられたら true。
  slidesWizard?: (command: SlidesWizardCommand) => boolean;
  pptxImport?: (command: PptxImportCommand) => boolean;
  aiGenerate?: (command: AiGenerateCommand) => boolean;
  // 出せたら true（ページを開いているときは false）。
  proposalPreview?: (id: string) => boolean;
  find?: (command: FindCommand) => boolean;
  // 渡せたら true（ノートのエディターが開いていないときは false）。
  edit?: (command: EditCommand) => boolean;
  editBar?: (height: number) => void;
  aiConsent?: (granted: boolean) => void;
  refreshBacklinks?: () => void;
  post: (message: NativeMessage) => void;
}): EmbedApi {
  return {
    async language(value) {
      if (!isLocale(value) || !language) return false;
      try { return await language(value); } catch { return false; }
    },
    theme(value) {
      const parsed = parseThemePreference(value);
      if (!parsed) return false;
      theme(parsed);
      return true;
    },
    async flush(requestId) {
      let ok = false;
      try { ok = (await flush()) === true; }
      catch { ok = false; }
      let kept = false;
      if (!ok) { try { kept = draftKept() === true; } catch { kept = false; } }
      post(ok ? { type: "flushed", requestId: requestIdOf(requestId), ok } : { type: "flushed", requestId: requestIdOf(requestId), ok, kept });
      return ok;
    },
    openHistory() { openHistory(); },
    reveal(value) {
      if (typeof value !== "string" || !REVEAL_TARGET.test(value)) return false;
      reveal(value);
      return true;
    },
    pageUpdated(value) {
      const page = parseUpdatedPage(value);
      if (!page) return false;
      markWorkspacePageListMutated();
      pageUpdated(page);
      return true;
    },
    pageSettings(value) {
      const page = parsePageSettings(value);
      if (!page) return false;
      markWorkspacePageListMutated();
      pageSettings(page);
      return true;
    },
    appIcon(value) {
      const icon = parseAppIcon(value);
      if (icon === undefined) return false;
      appIcon(icon);
      return true;
    },
    pageIcon(value, expectedPageId) {
      if (!pageIcon) return false;
      const icon = parsePageIcon(value);
      if (icon === undefined) return false;
      if (expectedPageId !== undefined && expectedPageId !== null) {
        if (typeof expectedPageId !== "string" || !REVEAL_TARGET.test(expectedPageId)) return false;
        return pageIcon(icon, expectedPageId);
      }
      return pageIcon(icon);
    },
    slides(value) {
      const command = parseSlidesCommand(value);
      if (!command) return false;
      slides(command);
      return true;
    },
    openPage(value) {
      if (!openPage) return false;
      const request = parseOpenPageRequest(value);
      if (!request) return false;
      markWorkspacePageListMutated();
      openPage(request);
      return true;
    },
    prefetch(value) {
      if (!prefetch) return false;
      const entries = parsePrefetchRequest(value);
      if (!entries) return false;
      if (entries.length) prefetch(entries);
      return true;
    },
    close() {
      if (!close) return false;
      markWorkspacePageListMutated();
      close();
      return true;
    },
    pageTrashed(value) {
      const ids = parseTrashedPageIds(value);
      if (!ids) return false;
      markWorkspacePageListMutated();
      pageTrashed(ids);
      return true;
    },
    slidesWizard(value) {
      if (!slidesWizard) return false;
      const command = parseSlidesWizardRequest(value);
      if (!command) return false;
      if (command.action === "open") markWorkspacePageListMutated();
      return slidesWizard(command);
    },
    refreshBacklinks() {
      markWorkspacePageListMutated();
      refreshBacklinks();
      return true;
    },
    pptxImport(value) {
      if (!pptxImport) return false;
      const command = parsePptxImportRequest(value);
      if (!command) return false;
      if (command.action === "open") markWorkspacePageListMutated();
      return pptxImport(command);
    },
    aiGenerate(value) {
      if (!aiGenerate) return false;
      const command = parseAiGenerateRequest(value);
      if (!command) return false;
      if (command.action === "open") markWorkspacePageListMutated();
      return aiGenerate(command);
    },
    proposalPreview(value) {
      if (!proposalPreview) return false;
      const request = parseProposalPreviewRequest(value);
      return request ? proposalPreview(request.id) : false;
    },
    find(value) {
      if (!find) return false;
      const command = parseFindRequest(value);
      return command ? find(command) : false;
    },
    edit(value) {
      const command = parseEditCommand(value);
      return command ? edit(command) : false;
    },
    editBar(value) {
      const height = parseEditBarInset(value);
      if (height === null) return false;
      editBar(height);
      return true;
    },
    aiConsent(value) {
      if (typeof value !== "boolean" || !aiConsent) return false;
      aiConsent(value);
      return true;
    },
  };
}

// window.notefableEmbed を置く。戻り値で外す（別の API に置き換わっていたら触らない）。
export function installEmbedApi(api: EmbedApi, target: BridgeWindow | undefined = browserWindow()) {
  if (!target) return () => {};
  target.notefableEmbed = api;
  return () => { if (target.notefableEmbed === api) delete target.notefableEmbed; };
}
