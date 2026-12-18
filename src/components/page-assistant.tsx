"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { AppIcon } from "@/components/app-icon";
import { useI18n } from "@/components/i18n-provider";
import type { PageAssistantPanelProps, QuickAction } from "@/components/page-assistant-panel";
import { preloadAssistantMarkdown } from "@/lib/assistant-markdown-loader";
// ページ添付の小窓を後から読んでも /note-embed の CSS の順番を変えない。
import "@/components/chat-project-settings.css";
import "@/components/note-assistant.css";
import { selectionKey } from "@/lib/canvas-selection-state";
import { normalizeQuote } from "@/lib/chat-quote";
import { deriveTurnCharacterState, type CharacterState } from "@/lib/characters";
import { anchorAncestors, anchorFabPosition, clampFabPosition, FAB_DRAG_THRESHOLD, loadFabPosition, panelPlacement, saveFabPosition, type FabPosition } from "@/lib/fab-position";
import { msg } from "@/lib/i18n/translate";
import { isDataSaverConnection, scheduleIdleTask } from "@/lib/idle-preload";
import { createLazyModule, createLazyUi, LazyFrameFallback, type LazyUiFallbackMode } from "@/lib/lazy-ui";
import { setAiPanelOpen } from "@/lib/note-edit-bridge";
import { isSelectionId, MAX_SELECTION_IDS, type PageSelection } from "@/lib/page-ai/types";
import type { PageKind } from "@/lib/page-kinds";
import { hasPendingDraft, peekPendingDraftSelection } from "@/lib/pending-draft";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useDocumentHidden } from "@/lib/use-document-hidden";
import { useMediaQuery } from "@/lib/use-media-query";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";

// ページの AI アシスタントの「殻」：丸いボタン（位置・ドラッグ・選択数のバッジ・ぴょこっと動く合図）、開閉、端末の「戻る」、
// アプリの編集バーへの開閉の知らせ（setAiPanelOpen）だけを最初の読み込みに置く。
// パネルの中身（会話の読み込み・生成・添付・頼み事・回答の表示など）は page-assistant-panel.tsx にあり、
// 初めて開くとき（または先読み）に読み込む（docs/architecture/notes-flow.md）。

// パネルの見出しと丸いボタンの名前（種類ごと）。
const PANEL_TITLE: Record<PageKind, string> = {
  note: msg("Ask AI about this note"),
  whiteboard: msg("Ask AI about this whiteboard"),
  slides: msg("Ask AI about this slide deck"),
};

// 固定配置（position: fixed）の基準になる画面の大きさ。window.innerWidth と違い、スクロールバーの幅を含まない。rem は 1rem の px（ボタンとパネルの大きさは CSS で rem 指定なので、ブラウザーの文字サイズ設定に合わせる）。
const viewportSize = () => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight, rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 });

// 読み込み中の枠に渡す分（本体は受け取っても使わない）。
type PanelShellProps = PageAssistantPanelProps & {
  // 読み込み中・失敗の枠を画面に出したとき。本体へ差し替えるとき、出てくる動きを繰り返さないために使う。
  onFallbackShown: () => void;
};

// 先読みと実際に開くときで、必ず同じ import() 式を使う（1 つのチャンクにまとまる。lazy-dialogs.ts と同じ方針）。
const pageAssistantPanel = createLazyModule(() => import("@/components/page-assistant-panel"));

export function preloadPageAssistantPanel() {
  preloadAssistantMarkdown();
  return pageAssistantPanel.preload();
}

// 本体を先読みしたうえで、このページの会話一覧と直近の会話の発言を先読みする（控えは page-assistant-cache.ts、本体のチャンクの中）。
// 省データ設定・低速回線・オフラインでは本体の先読みが見送られ、会話も読まない。shouldWarm が false を返したら読まない
// （本体がもう載っている・分割表示で隠れている・ページを離れた）。
function warmPageAssistant(pageId: string, shouldWarm: () => boolean, embedded: boolean) {
  const revision = getIdentityRevision();
  void preloadPageAssistantPanel().then((mod) => {
    if (mod && shouldWarm() && (embedded || isIdentityCurrent(revision))) mod.prefetchPageAssistant(pageId);
  });
}

// 未読み込みの間は、パネル・シートと同じ枠の中に共通の「読み込み中」「失敗（ページを再読み込み）」を出す。
// 枠を閉じる手段（閉じるボタン・背景・Esc・戻る・下へ引く）は、読み込み済みのパネルと同じ。
function PanelFallbackFrame({ mode, phone, panelStyle, title, onClose, onShown }: {
  mode: LazyUiFallbackMode;
  phone: boolean;
  panelStyle: CSSProperties | undefined;
  title: string;
  onClose: () => void;
  onShown: () => void;
}) {
  const { t } = useI18n();
  const { attach, bind } = useSwipeDismiss<HTMLDivElement>({ axis: "y", direction: 1, onDismiss: onClose });
  useLayoutEffect(() => { onShown(); }, [onShown]);
  const frame = (
    <div ref={attach} className={`note-ai-panel ${phone ? "is-sheet" : ""}`} style={panelStyle} role="dialog" aria-modal={phone || undefined} aria-label={t(title)}
      // PC の Esc（スマホは「戻る」と同じく useBackToClose が閉じる）。読み込み済みのパネルでは入力欄の Esc で閉じる。
      onKeyDown={(event) => {
        if (event.key !== "Escape" || phone || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onClose();
      }}>
      {phone && <div className="sheet-grip" {...bind}><div className="model-sheet-grab" aria-hidden="true" /></div>}
      {/* スマホではフォーカスを動かさない（読み込み済みのパネルと同じく、開いただけでキーボードや読み上げの位置を奪わない）。 */}
      <LazyFrameFallback mode={mode} onDismiss={onClose} autoFocus={!phone} />
    </div>
  );
  if (!phone) return frame;
  return createPortal(
    <div className="model-sheet-root note-ai-root">
      <button type="button" className="model-sheet-backdrop" aria-label={t("Close")} onClick={onClose} />
      {frame}
    </div>,
    document.body,
  );
}

const LazyPageAssistantPanel = createLazyUi(
  pageAssistantPanel,
  (mod): ComponentType<PanelShellProps> => mod.PageAssistantPanel,
  {
    kind: "frame",
    renderFallback: (mode, props) => (props.open && !props.hidden
      ? <PanelFallbackFrame mode={mode} phone={props.phone} panelStyle={props.panelStyle} title={props.panelTitle} onClose={props.onClose} onShown={props.onFallbackShown} />
      : null),
  },
);

// ページ（ノート・ホワイトボード・スライド）を開いたまま使う AI アシスタント（AI 操控底座の AI パネル。docs/architecture/notes-flow.md）。
// 丸いボタン（初めは右下。好きな場所へドラッグでき、位置はこのブラウザに覚える）で開き、頼んだ内容は「編集案」として出る。
// ページは、編集案の Apply を押すまで変わらない（チャットと同じ仕組み）。「自動適用」を入れると、編集案はすぐ適用され、カードから元に戻せる。
// 入力欄はチャットと同じ機能を持つ：「＋」メニュー（ファイル・写真、ノートの添付）とモデル選択。画像の作成だけは置かない（ページの編集には使わない）。
// ホワイトボード・スライドのエディターは、選んだ要素・スライドを selection（文字と ID）で渡す。
export function PageAssistant({ pageId: noteId, pageKind = "note", pageTitle, pageLocked = false, model, reasoning, onModelChange, onReasoningChange, flush, embedded = false, selection = null, onClearSelection, openSignal = 0, hidden = false, quickActions, selectionActions, anchor = null, onGenerateImage, onOpen }: {
  pageId: string;
  pageKind?: PageKind;
  pageTitle: string;
  pageLocked?: boolean;
  model: string;
  reasoning: string;
  // モデルと推論強度を変える（チャットの選択と共通）。渡されないとき（Android アプリの /note-embed）は選択欄を出さない。
  onModelChange?: (model: string) => void;
  onReasoningChange?: (reasoning: string) => void;
  // 頼む前に、入力中の内容を保存する（AI が最新の版を読めるように）。保存できなければ false。
  flush: () => Promise<boolean>;
  // Android アプリの /note-embed。アプリ内ではウェブの決済（Stripe）に誘導しない（Google Play のルール）。
  embedded?: boolean;
  // エディターで選んだ範囲（ノートの書式ツールバー「Ask AI」の文字、ホワイトボード・スライドの要素・スライド）。
  selection?: PageSelection | null;
  onClearSelection?: (sent?: PageSelection | null) => void;
  // 増えるたびにパネルを開いて入力欄へフォーカスする。
  openSignal?: number;
  // 分割表示（チャットと並べて表示）時は右下の丸いボタンを隠す。
  hidden?: boolean;
  // エディターごとの頼み事のボタン（省略すると種類ごとの既定）。
  quickActions?: readonly QuickAction[];
  selectionActions?: readonly QuickAction[];
  // エディターが用意したボタンの置き場所（CanvasEditorProps.aiSlot の目印）。動かしていないボタンはここに重ねる。
  anchor?: HTMLElement | null;
  // 「＋」メニューからページの画像生成ダイアログを開く（編集できるときだけ渡す）。
  onGenerateImage?: () => void;
  // 右下のボタンでパネルを開いたとき（キャンバスのエディターが、外した選択を添付し直す）。
  onOpen?: () => void;
}) {
  const { t, dir } = useI18n();
  const panelTitle = PANEL_TITLE[pageKind];
  // エディターが渡した文字も、ノートの「Ask AI」と同じく整えて長さを抑える（normalizeQuote）。
  const selectionText = selection?.text ? normalizeQuote(selection.text) : "";
  // サーバーが受け付ける形にそろえる（重複・空・長すぎる ID を外し、上限の数まで）。上限を超えた選択でも送れなくならない。
  const liveSelectionIds = [...new Set((selection?.ids ?? []).filter(isSelectionId))].slice(0, MAX_SELECTION_IDS);
  // 上限で断られてログイン後に WebView / 画面を再作成した場合に復元した選区 ID（文字なし図形や矢印の対象を失わないため）。
  // 戻すのはパネルの本体（預けた下書きの取り出し）。丸いボタンのバッジにも出るので、ここで持つ。
  const [restoredSelectionIds, setRestoredSelectionIds] = useState<string[]>([]);
  const selectionIds = liveSelectionIds.length ? liveSelectionIds : restoredSelectionIds;
  const hasSelection = Boolean(selectionText || selectionIds.length);
  // キャンバスで新しく要素を選び直したら、以前の下書き復元で持っていた選区 ID は破棄する。
  const liveSelectionCount = liveSelectionIds.length;
  useEffect(() => {
    if (liveSelectionCount > 0) queueMicrotask(() => setRestoredSelectionIds([]));
  }, [liveSelectionCount]);
  const [open, setOpen] = useState(false);
  // 一度開いたら、このページの間はパネルの本体を載せたままにする（閉じて開き直しても、入力中の文・生成中の回答・下書きがそのまま）。
  const [latched, setLatched] = useState(false);
  // この開き方で、読み込み中・失敗の枠を出したか（本体へ差し替えるときに、出てくる動きを繰り返さない）。
  const [revealed, setRevealed] = useState(false);
  // 丸いボタンの要素。分割表示から戻ると別の要素になるので、本体（Chats から戻ったときの合わせ直し）には今の要素を渡す。
  const [fabElement, setFabElement] = useState<HTMLButtonElement | null>(null);
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  const pill = pageKind === "note" && !phone && !embedded && !anchor;
  const [hovered, setHovered] = useState(false);
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
  const openPanel = () => {
    setOpen(true);
    setLatched(true);
    onOpen?.();
  };
  const close = useCallback(() => {
    // PC で、パネルの中（入力欄・閉じるボタンなど）にフォーカスがあるまま閉じたら（Esc・閉じるボタン）、丸いボタンへ戻す。
    // そのままだとフォーカスが行き場を失ってページの先頭（body）に落ち、キーボードで使う人が迷子になる。
    // スマホではフォーカスを動かさない（開くときと同じ。読み上げや画面キーボードの位置を奪わない）。
    const active = document.activeElement;
    if (!phone && active instanceof HTMLElement && active.closest(".note-ai-panel")) fabElement?.focus({ preventScroll: true });
    setOpen(false);
    setRevealed(false);
  }, [phone, fabElement]);
  useEffect(() => {
    if (!pill || hidden || !fabElement) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || event.altKey
        || (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== "j") return;
      if (document.querySelector('dialog[open], [aria-modal="true"]') || !fabElement.getClientRects().length) return;
      event.preventDefault();
      fabElement.click();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [pill, hidden, fabElement, mac]);
  const markRevealed = useCallback(() => setRevealed(true), []);
  // 「Ask AI」で範囲が渡されたら（openSignal が増えたら）、パネルを開く（入力欄へのフォーカスと履歴一覧を閉じるのは本体）。
  // 分割表示で隠れている間の合図は開かずに読み捨てる。
  const [seenOpenSignal, setSeenOpenSignal] = useState(openSignal);
  if (openSignal !== seenOpenSignal) {
    setSeenOpenSignal(openSignal);
    if (openSignal > 0 && !hidden) {
      setOpen(true);
      setLatched(true);
    }
  }

  // 丸いボタンの AI キャラクターの様子。パネルの本体が載っている間は本体が知らせる（考え中・返答中・入力中など）。
  // 載る前は会話も入力も無いので、待機（タブが隠れていれば hidden）のまま。
  const [bodyCharacterState, setBodyCharacterState] = useState<CharacterState | null>(null);
  const docHidden = useDocumentHidden();
  const noteCharacterState = bodyCharacterState ?? deriveTurnCharacterState({ isBusy: false, hasOutput: false, outcome: null, isTyping: false, hidden: docHidden });

  // 本体を先読みしない回線でも、未読の下書きに付いた選択数だけはボタンに出す。
  const [pendingCount, setPendingCount] = useState(0);
  const badgeCount = hasSelection ? selectionIds.length || 1 : bodyCharacterState === null ? pendingCount : 0;
  // 上限の案内からログインして戻ってきたとき、このノートで送れなかった本文が預けてあれば、開く前でも本体を載せる。
  // 本体が今までどおり入力欄へ戻し、離れるときはまた預ける（取り出す前に本体の読み込みが失敗しても、本文は預けたまま残る）。
  // 分割表示で隠れている間は取り出さない（見えない入力欄に入れると、預けた本文が失われる）。
  // 省データ・低速回線・オフラインの間は載せない（先読みと同じ理由：失敗した読み込みは同じページでは取り直せない）。
  // つながったら見直す。開けばその場で読み込み、本体が取り出す。
  useEffect(() => {
    if (hidden || latched) return;
    const check = () => {
      const scope = `note:${noteId}`;
      if (!hasPendingDraft(scope)) {
        queueMicrotask(() => setPendingCount(0));
        return;
      }
      const ids = peekPendingDraftSelection(scope).filter(isSelectionId);
      const load = !isDataSaverConnection();
      queueMicrotask(() => {
        setPendingCount(Math.min(ids.length, MAX_SELECTION_IDS));
        if (load) setLatched(true);
      });
    };
    check();
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [noteId, hidden, latched]);

  // 丸いボタンの位置。null は動かしていない（エディターの置き場所があればそこ、なければ CSS の既定位置＝右下）。
  const [fabPosition, setFabPosition] = useState<FabPosition | null>(() => (typeof window === "undefined" ? null : loadFabPosition()));
  // 測った置き場所は、測った目印と組で持つ（目印が外れた・替わったら、測り直すまで使わない）。
  const [anchorMeasure, setAnchorMeasure] = useState<{ element: HTMLElement; position: FabPosition | null } | null>(null);
  const anchorPosition = anchor && anchorMeasure?.element === anchor ? anchorMeasure.position : null;
  const [viewport, setViewport] = useState(() => (typeof window === "undefined" ? { width: 0, height: 0, rem: 16 } : viewportSize()));
  const [dragging, setDragging] = useState(false);
  // last は、このドラッグで最後に置いた位置（まだ動かしていなければ null）。
  const drag = useRef<{ pointerId: number; startX: number; startY: number; right: number; bottom: number; last: FabPosition | null } | null>(null);
  // ドラッグを終えた直後のクリックでは開閉しない。
  const skipClick = useRef(false);
  // CSS の .note-ai-fab と同じ大きさ（3.25rem、スマホは 3.5rem）。
  const fabSize = (phone ? 3.5 : 3.25) * viewport.rem;
  // 画面が小さくなっても、ボタンは必ず画面の中に置く。動かした位置が、エディターの置き場所より優先。
  const placed = fabPosition ?? anchorPosition;
  const fabWidth = pill ? 16.5 * viewport.rem : fabSize;
  const fab = placed && clampFabPosition(placed, fabWidth, viewport.width, viewport.height, fabSize);
  // エディターの置き場所にいる間は、エディターの重なり順に合わせる（エディターのシート・メニューの下になる）。
  const anchored = !fabPosition && !!anchorPosition;

  // エディターの置き場所を測り直す。目印の親たち（置き場所を含む面）の大きさが変わったとき
  // （メモ欄の開閉、サイドバーの開閉、隠れていたワークスペースが表示されたときなど）と、画面の大きさが変わったとき。
  useEffect(() => {
    if (!anchor) return;
    const measure = () => {
      const { width, height } = viewportSize();
      setAnchorMeasure({ element: anchor, position: anchorFabPosition(anchor.getBoundingClientRect(), width, height) });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    for (const element of anchorAncestors<Element>(anchor, document.body)) observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [anchor]);

  useEffect(() => {
    const onResize = () => setViewport(viewportSize());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // パネルの本体を先読みする：エディターを開いて手が空いたとき 1 回、ボタンに触れそうなとき、選んだ範囲ができたとき（「Ask NoteFable」が出る）。
  // 手が空いたときと、PC でボタンにポインターを乗せた・フォーカスしたときは、このページの会話一覧と直近の会話も先読みする
  // （初めて開いたとき、すぐ見せる。送り先は開いたときにサーバーが確かめる）。本体がもう載っている・分割表示で隠れている間は読まない。
  // 省データ設定・低速回線（2G）・オフラインでは先読みしない（createLazyModule / scheduleIdleTask が見送る）。開くときは読み込む。
  const warmGuardRef = useRef({ latched, hidden, mounted: false });
  useEffect(() => {
    warmGuardRef.current.latched = latched;
    warmGuardRef.current.hidden = hidden;
  }, [latched, hidden]);
  useEffect(() => {
    const guard = warmGuardRef.current;
    guard.mounted = true;
    return () => { guard.mounted = false; };
  }, []);
  const shouldWarmConversation = useCallback(() => {
    const guard = warmGuardRef.current;
    return guard.mounted && !guard.latched && !guard.hidden;
  }, []);
  useEffect(() => {
    let cancelSchedule: (() => void) | null = null;
    const start = () => {
      cancelSchedule = scheduleIdleTask(() => { warmPageAssistant(noteId, shouldWarmConversation, embedded); }, { delayMs: 2000, timeoutMs: 6000, fallbackDelayMs: 1500 });
    };
    if (document.readyState === "complete") {
      start();
      return () => { cancelSchedule?.(); };
    }
    window.addEventListener("load", start, { once: true });
    return () => {
      window.removeEventListener("load", start);
      cancelSchedule?.();
    };
  }, [embedded, noteId, shouldWarmConversation]);
  useEffect(() => {
    if (hasSelection && !hidden) void preloadPageAssistantPanel();
  }, [hasSelection, hidden]);

  function onFabPointerDown(event: PointerEvent<HTMLButtonElement>) {
    void preloadPageAssistantPanel();
    skipClick.current = false;
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const { width, height } = viewportSize();
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, right: width - rect.right, bottom: height - rect.bottom, last: null };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  // 押した位置からの動きを、そのままボタンの位置にする。小さな動きは「押した」とみなして動かさない。
  function onFabPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.last && Math.hypot(dx, dy) < FAB_DRAG_THRESHOLD) return;
    const { width, height } = viewportSize();
    state.last = clampFabPosition({ right: state.right - dx, bottom: state.bottom - dy }, event.currentTarget.offsetWidth, width, height, event.currentTarget.offsetHeight);
    setDragging(true);
    setFabPosition(state.last);
  }

  // 指を離したとき、またはブラウザーが操作を取り消したとき。取り消しのイベントは座標を持たないことがあるので、最後に置いた位置を覚える。
  function onFabPointerEnd(event: PointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (!state.last) return;
    saveFabPosition(state.last);
    // 直後に届くクリックだけを無視する（タッチではクリックが届かないので、次の操作まで残さない）。
    skipClick.current = true;
    window.setTimeout(() => { skipClick.current = false; });
  }

  const [perked, setPerked] = useState(false);
  const lastPerkSelectionKeyRef = useRef("");
  const perkTimerRef = useRef(0);
  const activeSelectionKey = selectionKey(selection);
  useEffect(() => {
    if (!activeSelectionKey) {
      lastPerkSelectionKeyRef.current = "";
      queueMicrotask(() => setPerked(false));
      return;
    }
    if (activeSelectionKey !== lastPerkSelectionKeyRef.current) {
      lastPerkSelectionKeyRef.current = activeSelectionKey;
      if (!open && !hidden && hasSelection) {
        window.clearTimeout(perkTimerRef.current);
        queueMicrotask(() => setPerked(true));
        perkTimerRef.current = window.setTimeout(() => setPerked(false), 520);
      }
    }
  }, [activeSelectionKey, open, hidden, hasSelection]);
  useEffect(() => () => window.clearTimeout(perkTimerRef.current), []);

  // PC では、動かしたボタンのそばにパネルを開く。動かしていなければ CSS の既定位置（右下）のまま。
  const panelWidth = Math.min(31 * viewport.rem, viewport.width - 2.5 * viewport.rem);
  const panelStyle = fab && !phone ? panelPlacement(fab, fabSize, panelWidth, viewport.width, viewport.height) : undefined;
  // 広い画面の白板スタイルパネル（終了側 12px + 幅 244px）と AI パネルが水平方向に重なるか。
  // ユーザーが AI ボタンを反対側へドラッグした場合は重ならないので、スタイルパネルを隠さない。
  const aiPanelCoversEnd = !phone && (
    !panelStyle
      ? true
      : dir === "rtl"
        ? viewport.width - panelStyle.right - panelWidth < 268
        : panelStyle.right < 268
  );
  // アプリの編集バーや白板の右側スタイルパネルに、AI パネルの開閉と終了側の重なりを知らせる（src/lib/note-edit-bridge.ts）。
  // 本体の読み込み中も、開いた時点で知らせる。
  useEffect(() => {
    setAiPanelOpen(open && !hidden, aiPanelCoversEnd);
    return () => setAiPanelOpen(false);
  }, [open, hidden, aiPanelCoversEnd]);

  // スマホではシートとして開き、端末の「戻る」で閉じられるようにする（本体の読み込み中・失敗中も同じ 1 件）。
  useBackToClose(open && phone && !hidden, close);


  const panelProps: PanelShellProps = {
    pageId: noteId, pageKind, pageTitle, pageLocked, model, reasoning, onModelChange, onReasoningChange, flush, embedded,
    selection, onClearSelection, openSignal, hidden, quickActions, selectionActions, onGenerateImage,
    open, onClose: close, phone, panelStyle, panelTitle, fabElement, skipEnterMotion: revealed,
    selectionText, selectionIds, hasSelection, setRestoredSelectionIds,
    onCharacterStateChange: setBodyCharacterState,
    onFallbackShown: markRevealed,
  };

  return (
    <>
      {!hidden && (
        <button ref={setFabElement} type="button" className={`note-ai-fab ${pill ? "is-pill" : ""} ${open ? "is-open" : ""} ${!open && badgeCount > 0 ? "has-selection" : ""} ${perked && !open ? "is-perked" : ""} ${dragging ? "is-dragging" : ""} ${anchored ? "is-anchored" : ""}`}
          style={fab ? { left: "auto", right: fab.right, bottom: fab.bottom } : undefined}
          onPointerEnter={(event) => { if (event.pointerType !== "touch") {
            setHovered(true);
            warmPageAssistant(noteId, shouldWarmConversation, embedded);
          } }}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => { warmPageAssistant(noteId, shouldWarmConversation, embedded); }}
          onPointerDown={onFabPointerDown} onPointerMove={onFabPointerMove} onPointerUp={onFabPointerEnd} onPointerCancel={onFabPointerEnd}
          onClick={() => {
            if (skipClick.current) { skipClick.current = false; return; }
            if (open) close();
            else openPanel();
          }}
          aria-keyshortcuts={pill ? (mac ? "Meta+J" : "Control+J") : undefined}
          aria-label={t(panelTitle)} aria-expanded={open} title={t("Ask NoteFable")}>
          <AppIcon size={pill ? 44 : phone ? 40 : 38}
            state={open ? "idle" : hovered && !dragging && noteCharacterState === "idle" ? "responding" : noteCharacterState}
            animated={!open} layout="fab" />
          {pill && <>
            <span className="note-ai-fab-label">{t("Ask NoteFable")}</span>
            <kbd dir="ltr" aria-hidden="true">{mac ? "⌘ J" : "Ctrl J"}</kbd>
          </>}
          {!open && badgeCount > 0 && (
            <span className="note-ai-fab-badge" aria-hidden="true">
              {badgeCount}
            </span>
          )}
        </button>
      )}
      {/* 開いたことのあるページだけ、パネルの本体を載せる（閉じている間・分割表示で隠れている間は本体が何も描かない）。 */}
      {(open || latched) && <LazyPageAssistantPanel {...panelProps} />}
    </>
  );
}
