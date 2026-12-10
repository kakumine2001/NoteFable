"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useI18n } from "@/components/i18n-provider";
import { DrawDiagramHost } from "@/components/draw-diagram-dialog";
import { LazyNoteHistoryDialog, useIdlePreloadLazyDialogs } from "@/lib/lazy-dialogs";
import { NotesWorkspace } from "@/components/notes-workspace";
import { ProposalEmbedPreview } from "@/components/proposal-embed-preview";
import { useModels } from "@/components/models-provider";
import { readEmbedModelPreference, readModelPreference, resolveModelPreference } from "@/lib/model-preference";
import { saveAppIcon } from "@/lib/app-icon";
import {
  createEmbedApi,
  installEmbedApi,
  isThirdPartyAiApiPath,
  nativeCanRequestAiConsent,
  pageMeta,
  postToNative,
  readNativeAiConsent,
  readNativeAppIcon,
  readNativeLanguage,
  readNativeTheme,
  registerNativeAiConsentHandler,
  REVEAL_TARGET,
  toEmbedSaveState,
} from "@/lib/native-bridge";
import { parseThemePreference, saveThemePreference } from "@/lib/theme";
import { useNotePages } from "@/lib/use-note-pages";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
import { isPageKind, isCanvasKind, pageKindFeatures } from "@/lib/page-kinds";
import { pageSettingsOf } from "@/types/notes";
import { loadBlockNoteDictionary } from "@/lib/i18n/blocknote-locales";
import { preloadPageEditor } from "@/lib/preload-editor";
import { PageFindSession } from "@/lib/page-find";
import { cancelCanvasReveal, revealNoteBlock } from "@/lib/search-reveal";
import { cancelWhiteboardReveal, requestWhiteboardReveal } from "@/lib/whiteboard/reveal";
import { flushCanvasEditors } from "@/lib/canvas-flush";
import { cancelNativeExports } from "@/lib/export-file";
import { closeDiagramDialog } from "@/lib/draw-diagram-jobs";
import { SlidesWizardHost } from "@/components/slides-wizard";
import { hideSlidesWizard, openSlidesWizard, slidesWizardBack } from "@/lib/slides-wizard-jobs";
import { AiGenerateHost } from "@/components/ai-generate-panel";
import { hideAiGenerate, openAiGenerate, aiGenerateBack } from "@/lib/ai-generate-jobs";
import { PptxImportHost } from "@/components/pptx-import-dialog";
import { hidePptxImport, openPptxImport, pptxImportBack } from "@/lib/pptx-import-jobs";
import { afterSheetHistory } from "@/lib/use-back-to-close";

const noop = () => {};

function cancelReveals(abortRef: { current: AbortController | null }) {
  cancelWhiteboardReveal();
  cancelCanvasReveal();
  abortRef.current?.abort();
  abortRef.current = null;
}

type FindRef = { pageId: string; session: PageFindSession } | null;
function closeFind(ref: { current: FindRef }) {
  ref.current?.session.close();
  ref.current = null;
}

function revealBlock(abortRef: { current: AbortController | null }, target: string) {
  abortRef.current?.abort();
  const controller = new AbortController();
  abortRef.current = controller;
  void revealNoteBlock(target, { signal: controller.signal });
}

// 保存キューの題名・アイコン・版・保存状態・404（gone）だけを useSyncExternalStore で購読してネイティブアプリへ通知する橋渡し。
// NoteEmbed 本体を本文入力ごとに再描画させないよう、購読と effect をこの子部品へ閉じ込める。
function NoteEmbedNativeSync({
  idle,
  active,
  activeId,
  loading,
  openToken,
  openTokenRef,
  expectedPageRef,
  activeRef,
  sentRef,
  flushPendingRef,
  afterFlushRef,
}: {
  idle: boolean;
  active: NoteQueueHandle | undefined;
  activeId: string | null;
  loading: boolean;
  openToken: number;
  openTokenRef: RefObject<number>;
  expectedPageRef: RefObject<string | null>;
  activeRef: RefObject<NoteQueueHandle | undefined>;
  sentRef: RefObject<{ readyId: string; meta: string; state: string; goneId: string }>;
  flushPendingRef: RefObject<number>;
  afterFlushRef: RefObject<(() => void) | null>;
}) {
  const title = useNoteQueueSelector(active, (s) => s.content.title);
  const icon = useNoteQueueSelector(active, (s) => s.content.icon);
  const version = useNoteQueueSelector(active, (s) => s.version);
  const status = useNoteQueueSelector(active, (s) => s.status);
  const gone = useNoteQueueSelector(active, (s) => s.gone);
  const kind = active?.kind ?? "note";

  useEffect(() => {
    if (idle || !active || !activeId || loading || title === undefined) return;
    if (openToken !== openTokenRef.current) return;
    // 子 effect は親 effect より先に走るため、ready 受信直後の同期呼び出し（flush / pageIcon 等）に備えて参照を先に揃える。
    activeRef.current = active;
    const emit = () => {
      if (openToken !== openTokenRef.current || activeRef.current !== active) return;
      const snap = active.readCurrent();
      const meta = pageMeta({ title: snap.content.title, icon: snap.content.icon ?? null });
      const metaKey = JSON.stringify({ ...meta, version: snap.version });
      // 衝突を「新しいノートとして保存」すると、開いているノートが新しいページに替わる。そのときも ready を送り直す。
      if (sentRef.current.readyId !== activeId) {
        expectedPageRef.current = activeId;
        sentRef.current = { readyId: activeId, meta: metaKey, state: "", goneId: "" };
        postToNative({ type: "ready", page: { id: activeId, ...meta, kind, version: snap.version } });
      } else if (sentRef.current.meta !== metaKey) {
        sentRef.current.meta = metaKey;
        postToNative({ type: "meta", ...meta, version: snap.version });
      }
      const state = toEmbedSaveState(snap.status);
      if (sentRef.current.state !== state) {
        sentRef.current.state = state;
        postToNative({ type: "saveState", state });
      }
      // 保存が 404（別の端末でゴミ箱に入れた・完全に削除した）なら、再送しても通らない。下書きは localStorage に残したまま、
      // アプリに missing を送って編集画面を閉じてもらう（閉じないと flush が失敗し続けて、どこへも移れなくなる）。
      if (snap.gone && sentRef.current.goneId !== activeId) {
        sentRef.current.goneId = activeId;
        postToNative({ type: "missing", id: activeId });
      }
    };
    // React 19 の useSyncExternalStore は SyncLane で microtask 内に effect を流すため、native-bridge の flush() 完了処理と順序が前後しうる。
    // flush 進行中の完了状態（saved / error / conflict）は flushed 返信の直後に揃え、saving 中はネットワーク待ちが続く場合だけ送る。
    if (flushPendingRef.current > 0 && sentRef.current.readyId === activeId) {
      if (status !== "saving") {
        afterFlushRef.current = emit;
        return;
      }
      let cancelled = false;
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => Promise.resolve())
        .then(() => Promise.resolve())
        .then(() => {
          if (!cancelled && flushPendingRef.current > 0 && active.readCurrent().status === "saving") emit();
        });
      return () => { cancelled = true; };
    }
    emit();
  }, [idle, active, activeId, loading, title, icon, version, status, gone, kind, openToken, openTokenRef, expectedPageRef, activeRef, sentRef, flushPendingRef, afterFlushRef]);

  return null;
}

// Android / iOS アプリが WebView に載せる埋め込みノート画面（/note-embed?page=<id>）。
// ホワイトボード・スライドもこの同じ URL で開く（古いアプリは別の URL をシステムのブラウザに渡してしまうため）。
// 新しいアプリは 1 つの WebView を常駐再利用し、window.notefableEmbed.openPage / close / pageTrashed で
// ページ全体を再読み込みせずにキャッシュ済みのページへ即座に切り替える。
// 中身は /app のスマホのノート画面の本文（封面・アイコン・題名・BlockNote・AI ボタン）と同じ部品で、上部バーとサイドバーはアプリ側が描く。
// 保存・下書きの退避・衝突の扱いは useNotePages と NoteSaveQueue をそのまま使う。アプリとのやり取りは src/lib/native-bridge.ts。
// AI のスライド生成の窓（SlidesWizardHost）は、ページを開いていない（温めただけ・閉じた）間も同じ位置に置き、
// アプリが window.notefableEmbed.slidesWizard で開けるようにする。
export function NoteEmbed() {
  const { t, locale, setPreference, changeError } = useI18n();
  const expectedPageRef = useRef<string | null>(null);
  const notes = useNotePages(false, {
    embedded: true,
    locale,
    onMissing: (id) => {
      if (expectedPageRef.current === id) postToNative({ type: "missing", id });
    },
  });
  const { active, activeId, loading, select, deactivate, prefetchPages } = notes;
  const [pageId, setPageId] = useState<string | null>(null);
  // /note-embed?proposal=<id>：アプリの提案カードから開くキャンバス提案の改前・改後プレビュー専用モード。
  const [proposalPreviewId, setProposalPreviewId] = useState<string | null>(null);
  // アプリが一時的に一覧・チャットへ戻っている間（close() 後）は、編集画面の DOM を外してキャッシュだけ保つ。
  const [idle, setIdle] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  useIdlePreloadLazyDialogs({ enabled: !proposalPreviewId });
  // AI アシスタントは、アプリが URL（&model=&reasoning=）または openPage で渡したモデルと推論強度を使う。
  // 渡されていない・今の一覧にないときは /app と同じく、このブラウザ（WebView）で最後に選んだもの、それもなければサーバーの標準。
  const { defaultModel, getModelOption, options } = useModels();
  const [model, setModel] = useState(defaultModel);
  const [reasoning, setReasoning] = useState<string>(() => getModelOption(defaultModel).defaultReasoning);
  const optionsRef = useRef(options);
  const modelRef = useRef(model);
  const activeRef = useRef(active);
  // 開いたページの読み込みが終わってから動かす（ページの種類で動かし方が違う）。
  const revealRef = useRef<{ pageId: string; target: string } | null>(null);
  // アプリへ openPage を送った直後の移動先（枠など）。古いアプリが openPage に reveal を載せて返さなくても引き継ぐ。
  const pendingOutgoingRevealRef = useRef<{ pageId: string; target: string; expires: number } | null>(null);
  const initialLoadedRef = useRef(false);
  const backupErrorRef = useRef(notes.backupError);
  // 最後の flush で、ホワイトボードなどのエディターが変更を渡し切れたか（アップロードが終わらない画像が残ると false）。
  const canvasHanded = useRef(true);
  const flushPendingRef = useRef(0);
  const afterFlushRef = useRef<(() => void) | null>(null);
  const sent = useRef({ readyId: "", meta: "", state: "", goneId: "" });
  // openPage のたびに進める。閉じてすぐ同じページを開き直すと idle・activeId などが前の描画と同じ値に戻り、
  // ready を送る effect が走らない（アプリはその ready を待って以降のメッセージを捨て続ける）ので、依存に入れて必ず走らせる。
  const [openToken, setOpenToken] = useState(0);
  // 最新の openPage の番号（同期で進める）。openPage より前の描画の effect が後から走っても、前のページを ready として送り直したり
  // expectedPageRef を前のページへ戻したりしない（戻すと新しいページの missing と URL の書き換えが止まる）。
  const openTokenRef = useRef(0);
  // openPage で切り替えた先。URL の書き換えは描画の後（閉じたシートの history.back の予約が済んでから）に行う。
  const urlPageRef = useRef<string | null>(null);
  // 前のページ宛ての検索結果への移動（DOM の監視・預かり）を、切り替え・閉じる時に止める。
  const revealAbortRef = useRef<AbortController | null>(null);
  // アプリの検索欄から始めたページ内検索（開いているページごとに 1 つ）。
  const findRef = useRef<FindRef>(null);
  // iOS App Store 5.1.2(i)：ページ内の AI 機能呼び出し前にネイティブの同意シートへ接続する状態。
  const aiConsentRef = useRef<boolean>(false);
  const aiConsentWaitersRef = useRef<Array<(granted: boolean) => void>>([]);

  useEffect(() => {
    if (!nativeCanRequestAiConsent()) return;
    aiConsentRef.current = readNativeAiConsent() ?? false;
    const waitersList = aiConsentWaitersRef.current;
    const requestConsent = (): Promise<boolean> => {
      if (aiConsentRef.current) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const shouldPost = waitersList.length === 0;
        waitersList.push(resolve);
        if (shouldPost && !postToNative({ type: "requestAiConsent" })) {
          const waiters = waitersList.splice(0);
          for (const done of waiters) done(false);
        }
      });
    };
    const unregister = registerNativeAiConsentHandler(requestConsent);
    const originalFetch = window.fetch.bind(window);
    const guardedFetch: typeof window.fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let shouldGate = false;
      try {
        const resolved = new URL(rawUrl, window.location.href);
        if (resolved.origin === window.location.origin && isThirdPartyAiApiPath(resolved.pathname)) {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          shouldGate = method === "POST";
        }
      } catch {
        shouldGate = false;
      }
      if (shouldGate && !aiConsentRef.current) {
        const allowed = await requestConsent();
        if (!allowed) throw new DOMException("AI consent declined", "AbortError");
      }
      return originalFetch(input, init);
    };
    window.fetch = guardedFetch;
    return () => {
      unregister();
      if (window.fetch === guardedFetch) window.fetch = originalFetch;
      const waiters = waitersList.splice(0);
      for (const done of waiters) done(false);
    };
  }, []);

  useEffect(() => {
    optionsRef.current = options;
    modelRef.current = model;
    activeRef.current = active;
    backupErrorRef.current = notes.backupError;
  }, [options, model, active, notes.backupError]);

  // アプリが渡したモデルと推論強度にそろえる。渡されていない・今の一覧にないときは変えない。
  const applyModel = useCallback((nextModel: string | null, nextReasoning: string | null) => {
    if (!nextModel && !nextReasoning) return;
    const params = new URLSearchParams();
    if (nextModel) params.set("model", nextModel);
    if (nextReasoning) params.set("reasoning", nextReasoning);
    const resolved = resolveModelPreference(readEmbedModelPreference(params), optionsRef.current);
    if (!resolved) return;
    modelRef.current = resolved.model;
    setModel(resolved.model);
    setReasoning(resolved.reasoning);
  }, []);

  // スライド生成の材料に開いているノートがあれば、要求の前に入力中の内容を保存する。
  const flushSlidesSource = useCallback(async (pageIds: string[]) => {
    const queue = activeRef.current;
    if (!queue || !pageIds.includes(queue.pageId)) return true;
    const handed = await flushCanvasEditors(pageIds);
    const saved = await queue.flush();
    return handed && saved;
  }, []);

  // ページは静的に配るので、初回に開くノート（または提案プレビュー）は表示後に URL から読む（2 ページ目以降は openPage で切り替える）。
  // ノートのエディターは表示言語の BlockNote 辞書が届くまで描画を待つ。開いてから取りに行かないよう、ここで先に読む。
  useEffect(() => {
    void loadBlockNoteDictionary(locale).catch(() => {});
  }, [locale]);

  useEffect(() => {
    if (initialLoadedRef.current) return;
    initialLoadedRef.current = true;
    const params = new URL(window.location.href).searchParams;
    const proposal = params.get("proposal");
    if (proposal && REVEAL_TARGET.test(proposal)) {
      queueMicrotask(() => setProposalPreviewId(proposal));
      return;
    }
    const id = params.get("page");
    // エディター本体（JS チャンク）はページ本文の取得と並行して読み始める。種類はアプリが kind= で渡す（古いアプリは渡さない：
    // いちばん多いノートを読む）。温めただけ（warm=1）のときも、最初にページを開く前にノートのエディターを用意しておく。
    const kind = params.get("kind");
    if (id || params.get("warm") === "1") preloadPageEditor(isPageKind(kind) ? kind : "note", locale);
    const restored = resolveModelPreference(readEmbedModelPreference(params), options)
      ?? resolveModelPreference(readModelPreference(), options);
    queueMicrotask(() => {
      if (restored) { setModel(restored.model); setReasoning(restored.reasoning); }
      setPageId(id);
      if (!id && params.get("warm") === "1") setIdle(true);
    });
    if (!id) {
      if (params.get("warm") !== "1") postToNative({ type: "missing" });
      return;
    }
    expectedPageRef.current = id;
    // reveal：検索の結果から開いたとき、一致したブロック（ノート）・要素（ホワイトボード）まで動かす。
    const reveal = params.get("reveal");
    // 読み込みの前に預けておく（読み込み後の描画で下の effect が受け取る）。
    if (reveal && REVEAL_TARGET.test(reveal)) revealRef.current = { pageId: id, target: reveal };
    void select(id, "none", { keepCurrent: false }).then((opened) => {
      if (!opened && expectedPageRef.current === id) postToNative({ type: "missing", id });
    });
  }, [select, options, locale]);

  // AI ボタンのアイコンは、アプリの設定で選んだものに合わせる（アプリが渡さないときは変えない）。開いている間の変更は
  // window.notefableEmbed.appIcon で届く。
  useEffect(() => {
    const icon = readNativeAppIcon();
    if (icon !== undefined) saveAppIcon(icon);
    const nativeLocale = readNativeLanguage();
    if (nativeLocale) void setPreference(nativeLocale);
    const urlTheme = parseThemePreference(new URL(window.location.href).searchParams.get("theme"));
    const nativeTheme = readNativeTheme() ?? urlTheme;
    if (nativeTheme) saveThemePreference(nativeTheme);
  }, [setPreference]);

  // アプリから呼ぶ window.notefableEmbed。flush は開いているノートの未保存の編集を送り切る。
  // pageUpdated（アプリのチャットで編集案を適用した）は既定のまま notefable:page-updated を出し、useNotePages が /app と同じく扱う。
  useEffect(() => installEmbedApi(createEmbedApi({
    language: (next) => setPreference(next),
    // ホワイトボードなどのエディターがまだ渡していない変更（描き終わり待ち・画像のアップロード中）を先に渡してもらってから送る。
    // 待っても終わらないアップロードが残ったら false（アプリは編集画面を閉じずに知らせる）。
    flush: async () => {
      // native-bridge.ts の flush は例外時も必ず post({ type: "flushed", ... }) を呼ぶため、解除は post 側で行う。
      flushPendingRef.current += 1;
      const handed = await flushCanvasEditors(activeRef.current?.pageId);
      canvasHanded.current = handed;
      const saved = await (activeRef.current?.flush() ?? true);
      const current = activeRef.current;
      // フラッシュで version が進んだ直後は、flushed より先に最新の meta(version) を届けて、直後の重命名等が古い版を送らないようにする。
      if (handed && saved && current && sent.current.readyId === current.pageId) {
        const snap = current.readCurrent();
        const meta = pageMeta({ title: snap.content.title, icon: snap.content.icon ?? null });
        const metaKey = JSON.stringify({ ...meta, version: snap.version });
        if (sent.current.meta !== metaKey) {
          sent.current.meta = metaKey;
          postToNative({ type: "meta", ...meta, version: snap.version });
        }
      }
      return handed && saved;
    },
    // 衝突ではなく一時的な失敗（オフライン・サーバーエラー）で、下書きを localStorage に退避できているときだけ。/app と同じく離れても後で送り直せる。
    // ホワイトボードの画像がまだアップロード中（下書きにも入っていない）なら、離れると失うので「残っている」とは言わない。
    draftKept: () => canvasHanded.current && activeRef.current?.readCurrent().status === "error" && !backupErrorRef.current,
    openHistory: () => { if (activeRef.current) setHistoryOpen(true); },
    // アプリの頂欄・サイドバーから開いているページのアイコンを変える（自動保存キューに乗せる）。
    pageIcon: (icon, expectedId) => {
      const queue = activeRef.current;
      if (!queue) return false;
      const snap = queue.readCurrent();
      if (snap.gone || pageSettingsOf(snap.page).locked) return false;
      if (expectedId && queue.pageId !== expectedId) return false;
      const activeKind = queue.kind;
      if (isCanvasKind(activeKind) && !pageKindFeatures(activeKind).editor) return false;
      if (icon !== snap.content.icon) queue.edit({ ...snap.content, icon });
      return true;
    },
    // すでに開いているページの検索結果：開き直さずに一致した場所まで動かす。
    reveal: (target) => {
      const queue = activeRef.current;
      if (!queue) return;
      if (queue.kind === "whiteboard") requestWhiteboardReveal(queue.pageId, target);
      else revealBlock(revealAbortRef, target);
    },
    // 常駐 WebView の中で別ページ（または以前開いたページ）へ即座に切り替える。履歴は積まない（canGoBack を汚さない）。
    openPage: ({ id, reveal, model: nextModel, reasoning: nextReasoning }) => {
      cancelReveals(revealAbortRef);
      closeFind(findRef);
      cancelNativeExports();
      setHistoryOpen(false);
      // 「画成図」とスライド生成の窓は隠すだけ（要求と結果は残り、同じ入口でもう一度選ぶと開き直す）。
      closeDiagramDialog();
      hideSlidesWizard();
      hideAiGenerate();
      hidePptxImport();
      sent.current = { readyId: "", meta: "", state: "", goneId: "" };
      afterFlushRef.current = null;
      expectedPageRef.current = id;
      urlPageRef.current = id;
      openTokenRef.current += 1;
      setOpenToken(openTokenRef.current);
      const outgoing = pendingOutgoingRevealRef.current;
      pendingOutgoingRevealRef.current = null;
      const effectiveReveal = reveal ?? (outgoing && outgoing.pageId === id && outgoing.expires >= Date.now() ? outgoing.target : null);
      revealRef.current = effectiveReveal ? { pageId: id, target: effectiveReveal } : null;
      applyModel(nextModel, nextReasoning);
      setIdle(false);
      setPageId(id);
      void select(id, "none", { keepCurrent: false }).then((opened) => {
        if (!opened && expectedPageRef.current === id) postToNative({ type: "missing", id });
      });
    },
    // アプリの一覧に出ている、次に開きそうなページの先読み。
    prefetch: (entries) => { void prefetchPages(entries); },
    // 一覧・チャットへ戻るとき：エディター DOM を外してキャッシュだけ残す。
    close: () => {
      cancelReveals(revealAbortRef);
      closeFind(findRef);
      cancelNativeExports();
      setHistoryOpen(false);
      closeDiagramDialog();
      hideSlidesWizard();
      hideAiGenerate();
      hidePptxImport();
      revealRef.current = null;
      pendingOutgoingRevealRef.current = null;
      expectedPageRef.current = null;
      urlPageRef.current = null;
      sent.current = { readyId: "", meta: "", state: "", goneId: "" };
      afterFlushRef.current = null;
      setIdle(true);
      setPageId(null);
      deactivate();
    },
    // スライド生成の窓。開いているページはそのまま（窓はその上に重なる）。「戻る」は一番上の面を閉じ、何もなければ false。
    slidesWizard: (command) => {
      if (command.action === "back") return slidesWizardBack();
      applyModel(command.model, command.reasoning);
      openSlidesWizard({ entry: command.source, model: modelRef.current });
      return true;
    },
    pptxImport: (command) => {
      if (command.action === "back") return pptxImportBack();
      openPptxImport({ groupId: command.groupId, parentId: command.parentId });
      return true;
    },
    // ページ内検索：アプリの検索欄から。結果は find の消息で返す（探し方は各エディターが登録している。page-find.ts）。
    find: (command) => {
      if (command.action === "close") { closeFind(findRef); return true; }
      const id = activeRef.current?.pageId;
      if (!id) return false;
      if (command.action === "search") {
        if (findRef.current?.pageId !== id) {
          closeFind(findRef);
          findRef.current = { pageId: id, session: new PageFindSession(id, (state) => postToNative({ type: "find", ...state })) };
        }
        findRef.current.session.setQuery(command.query);
        return true;
      }
      if (findRef.current?.pageId !== id) return false;
      findRef.current.session.step(command.action === "next" ? 1 : -1);
      return true;
    },
    aiGenerate: (command) => {
      if (command.action === "back") return aiGenerateBack();
      applyModel(command.model, command.reasoning);
      openAiGenerate({
        kind: command.kind,
        groupId: command.groupId,
        parentId: command.parentId,
        prompt: command.prompt,
        autoStart: command.autoStart,
        model: modelRef.current,
      });
      return true;
    },
    aiConsent: (granted) => {
      aiConsentRef.current = granted;
      const waiters = aiConsentWaitersRef.current.splice(0);
      for (const done of waiters) done(granted);
    },
    post: (message) => {
      postToNative(message);
      if (message.type === "flushed") {
        flushPendingRef.current = Math.max(0, flushPendingRef.current - 1);
        if (flushPendingRef.current === 0) {
          const pending = afterFlushRef.current;
          afterFlushRef.current = null;
          pending?.();
        }
      }
    },
  })), [applyModel, deactivate, prefetchPages, select, setPreference]);

  const kind = active?.kind ?? "note";

  useEffect(() => {
    const request = revealRef.current;
    if (idle || !request || !active || activeId !== request.pageId || loading) return;
    revealRef.current = null;
    if (kind === "whiteboard") requestWhiteboardReveal(request.pageId, request.target);
    else revealBlock(revealAbortRef, request.target);
  }, [idle, active, activeId, loading, kind, openToken]);

  // openPage で切り替えた先を URL に書く。閉じた履歴ダイアログ・AI パネル（useBackToClose）の後始末は同じ描画の
  // effect の片付けで history.back を予約するので、その後に走るここから afterSheetHistory に渡せば、戻った後に書き換えられる。
  useEffect(() => {
    const id = urlPageRef.current;
    if (!id || idle || pageId !== id) return;
    urlPageRef.current = null;
    afterSheetHistory(() => {
      if (expectedPageRef.current !== id) return;
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("page", id);
        url.searchParams.delete("reveal");
        url.searchParams.delete("warm");
        window.history.replaceState(window.history.state, "", url);
      } catch { /* URL 更新できなくても表示切り替えは続ける。 */ }
    });
  }, [idle, pageId, openToken]);

  const retry = async () => {
    if (!pageId) return;
    const opened = await select(pageId, "none", { keepCurrent: false });
    if (!opened && expectedPageRef.current === pageId) postToNative({ type: "missing", id: pageId });
  };

  if (proposalPreviewId) {
    return <ProposalEmbedPreview proposalId={proposalPreviewId} />;
  }

  const page = idle ? <main className="notion-workspace flex h-dvh" /> : (
    <main className="notion-workspace flex h-dvh">
      <section className="notion-page">
        <div className="flex min-h-0 flex-1 flex-col">
          {changeError && <div role="alert" className="language-menu-error">
            {t(changeError)} <button type="button" className="notion-button" onClick={() => void setPreference(readNativeLanguage() ?? locale)}>{t("Try again")}</button>
          </div>}
          <NotesWorkspace notes={{ ...notes, load: retry }} listMode={false} embedded model={model} reasoning={reasoning}
            onOpen={noop} onCreate={noop} onWorkspaceChange={noop}
            onNativeOpenReveal={(id, target) => { pendingOutgoingRevealRef.current = { pageId: id, target, expires: Date.now() + 15_000 }; }} />
        </div>
      </section>
      {historyOpen && active && activeId && (
        <LazyNoteHistoryDialog key={activeId} noteId={activeId} getVersion={() => active.readCurrent().version} flush={async () => { if (!(await flushCanvasEditors(activeId))) return false; return active.flush(); }}
          onRestored={() => setHistoryOpen(false)} onClose={() => setHistoryOpen(false)} onLazyDismiss={() => setHistoryOpen(false)} />
      )}
      {/* AI パネルの「画成図」の窓。「Open whiteboard」はアプリにページを開いてもらう（WebView の中では移動しない）。 */}
      <DrawDiagramHost embedded />
    </main>
  );

  return <>
    <NoteEmbedNativeSync
      idle={idle}
      active={active}
      activeId={activeId}
      loading={loading}
      openToken={openToken}
      openTokenRef={openTokenRef}
      expectedPageRef={expectedPageRef}
      activeRef={activeRef}
      sentRef={sent}
      flushPendingRef={flushPendingRef}
      afterFlushRef={afterFlushRef}
    />
    {page}
    {/* ページの有無で作り直されないよう、いつも同じ位置に置く（窓の open / closed の知らせと入力中の内容を保つ）。 */}
    <SlidesWizardHost embedded flush={flushSlidesSource} />
    <AiGenerateHost embedded flush={flushSlidesSource} />
    <PptxImportHost embedded />
  </>;
}
