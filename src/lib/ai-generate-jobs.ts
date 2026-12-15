import {
  cleanPromptText,
  MAX_AI_PROMPT_CHARS,
  type AiGenerateKind,
} from "@/lib/ai-generate";
import {
  aiGeneratePlacementKey,
  hasGenerationContent,
  newAiGenerateDraft,
  parseAiGenerateDraft,
  readAiGenerateDraft,
  removeAiGenerateDraft,
  writeAiGenerateDraft,
  type AiGenerateDraft,
  type AiGeneratePlacement,
  type AiGenerateStage,
} from "@/lib/ai-generate-draft";
import { UNSAVED_NOTE } from "@/lib/draw-diagram-jobs";
import { msg } from "@/lib/i18n/translate";
import { nativeCanShowAiGenerate, postToNative, type AiGenerateFallback } from "@/lib/native-bridge";
import { safeSlice } from "@/lib/page-ai/clip";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import { savePendingDraft, takePendingDraft } from "@/lib/pending-draft";
import {
  oneLine,
  parseOptions,
  parseOutline,
  parseSource,
  type SlidesOptions,
  type SlidesSource,
} from "@/lib/slides/ai-wizard";
import {
  isAnySlideImageJobWorkingOnUse as isAnySlideImageJobWorking,
  isSlideImageJobWorkingOnUse as isSlideImageJobWorking,
  parseSlideImageTasks,
  preloadSlideImageJobs,
  resetSlideImageJobsOnUse as resetSlideImageJobs,
  startSlideImageJobOnUse as startSlideImageJob,
  subscribeSlideImageJobsOnUse as subscribeSlideImageJobs,
} from "@/lib/slides-image-jobs-client";
import type { WizardNote } from "@/lib/slides-wizard-draft";
import type { SlidesFlush } from "@/lib/slides-wizard-jobs";
import { usageLimitErrorFrom, type UsageTier } from "@/lib/usage-plans";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";
import type { NotePageSummary } from "@/types/notes";

// 統合「AI で生成」パネル（ノート・ホワイトボード・スライド）の画面外状態と要求。
// パネルを閉じても裏で生成を続け、完了したら "notefable:page-created" と native pagesChanged を送る。
// スライド生成は既存の /api/pages/slides/outline と /api/pages/slides/deck、slides-image-jobs.ts をそのまま使う。

export type AiGenerateJob =
  | { state: "idle" }
  | { state: "working"; stage: AiGenerateStage }
  | { state: "done"; kind: AiGenerateKind; page: NotePageSummary; partial: boolean }
  | { state: "error"; stage: AiGenerateStage; message: string; status: number; limit?: { tier: UsageTier } };

export type AiGenerateView =
  | { key: string; phase: "loading" | "failed" }
  | { key: string; phase: "ready"; placement: AiGeneratePlacement; draft: AiGenerateDraft; job: AiGenerateJob; picker: boolean };

export const AI_GENERATE_NOTE_FAILED = msg("Could not generate the note. Try again.");
export const AI_GENERATE_WHITEBOARD_FAILED = msg("Could not generate the whiteboard. Try again.");
export const AI_GENERATE_SLIDES_FAILED = msg("Could not generate slides. Try again.");
export const AI_GENERATE_LIMIT_DRAFT_SCOPE = "ai-generate-panel";

const SCOPE_URL = "/api/pages/generate";
const SERVER_REASONS = new Set([400, 404, 409, 413, 422, 429]);

type Session = {
  placement: AiGeneratePlacement;
  draft: AiGenerateDraft;
  job: AiGenerateJob;
  awaitingOpenId?: string;
  limit?: { persistent: boolean; guest: boolean };
  backup?: string;
  promotedBackup?: string;
  waiting?: { draft: AiGenerateDraft; awaitingOpenId?: string; backup?: string };
};

type ShownState = {
  key: string;
  placement: AiGeneratePlacement;
  initialKind: AiGenerateKind | null;
  initialPrompt: string | null;
  autoStart: boolean;
  openId?: string;
  fallback?: AiGenerateFallback;
  model: string;
  picker: boolean;
  failed: boolean;
};

const sessions = new Map<string, Session>();
let scope: string | null = null;
let signedIn = false;
let scopeRequest = 0;
let shown: ShownState | null = null;
let view: AiGenerateView | null = null;
let generation = 0;
// ダイアログ本体のチャンク読み込み中・読み込み失敗中は、ネイティブの「戻る」で下書きの段階を戻さずそのまま閉じる。
let loadingUi = false;
const listeners = new Set<() => void>();

export function setAiGenerateLoadingUi(active: boolean) {
  loadingUi = active;
}

function emit() {
  if (!shown) {
    view = null;
  } else {
    const session = sessions.get(shown.key);
    view = session
      ? { key: shown.key, phase: "ready", placement: session.placement, draft: session.draft, job: session.job, picker: shown.picker }
      : { key: shown.key, phase: shown.failed ? "failed" : "loading" };
  }
  listeners.forEach((listener) => listener());
}

export function subscribeAiGenerate(listener: () => void) {
  listeners.add(listener);
  const stopImages = subscribeSlideImageJobs(listener);
  return () => {
    listeners.delete(listener);
    stopImages();
  };
}

export function getAiGenerate(): AiGenerateView | null {
  return view;
}

export function isAiGenerateBusy(): boolean {
  return [...sessions.values()].some((session) => session.job.state === "working") || isAnySlideImageJobWorking();
}

function applyInitialToSession(session: Session, target: ShownState, preserveRecoveredKind = false) {
  if (session.job.state === "working") return;
  if (session.job.state === "done" && !target.initialPrompt
    && target.initialKind === session.job.kind && isSlideImageJobWorking(session.job.page.id)) return;
  let changed = false;
  if (session.job.state === "done" && (target.initialPrompt || target.initialKind)) {
    // 前の生成が完了したあと、新しい内容または別種別で開かれた場合は新しい下書きへ切り替える。
    session.draft = newAiGenerateDraft(target.initialKind ?? session.draft.kind);
    session.job = { state: "idle" };
    changed = true;
  }
  if (target.initialKind && !preserveRecoveredKind && session.draft.kind !== target.initialKind) {
    session.draft = { ...session.draft, kind: target.initialKind };
    if (session.job.state === "error") session.job = { state: "idle" };
    changed = true;
  }
  if (target.initialPrompt !== null) {
    const trimmed = safeSlice(target.initialPrompt, MAX_AI_PROMPT_CHARS);
    if (trimmed && trimmed !== session.draft.prompt) {
      session.draft = {
        ...session.draft,
        prompt: trimmed,
        slidesStep: "compose",
        slidesOutline: null,
        slidesPartial: undefined,
      };
      if (session.job.state === "error") session.job = { state: "idle" };
      changed = true;
    }
  }
  if (changed) persist(target.key, session);
}

function isRestoredEntry(draft: AiGenerateDraft, target: ShownState) {
  const prompt = cleanPromptText(safeSlice(target.initialPrompt ?? "", MAX_AI_PROMPT_CHARS));
  if (!prompt) return target.autoStart;
  const kind = target.initialKind ?? draft.kind;
  const normalize = kind === "slides" && !draft.notes.length ? oneLine : cleanPromptText;
  if (kind === draft.kind && normalize(prompt) === normalize(draft.prompt)) return true;

  // 送信後に本文や種類を編集しても、再試行用のキーには元の要求が残っている。
  const { request } = draft;
  if (!request || kind !== (request.stage.startsWith("slides-") ? "slides" : request.stage)) return false;
  try {
    const { prompt: sent, source } = JSON.parse(request.key);
    return source?.type === "topic" ? source.topic === oneLine(prompt) : (sent ?? source?.instructions) === prompt;
  } catch {
    return true;
  }
}

const waitingKey = (key: string) => `waiting:${key}`;

function showSession(session: Session, target: ShownState, preserveRecoveredKind = false) {
  const restored = session.job.state !== "done" && isRestoredEntry(session.draft, target);
  const unfinished = session.job.state !== "done" && Boolean(session.draft.request || session.draft.slidesOutline);
  if ((session.job.state === "working" || (unfinished && session.waiting)) && target.initialPrompt && !restored) {
    // A second input at this destination must not inherit the running job's
    // receipt or submit behind the user's back. Keep it separate until ready.
    const previous = session.waiting;
    const draft = previous && isRestoredEntry(previous.draft, target)
      ? previous.draft
      : { ...newAiGenerateDraft(target.initialKind ?? session.draft.kind), prompt: safeSlice(target.initialPrompt, MAX_AI_PROMPT_CHARS) };
    session.waiting = { draft, awaitingOpenId: target.openId };
    if (scope) {
      session.waiting.backup = writeAiGenerateDraft(scope, waitingKey(target.key), draft);
      if (session.waiting.backup) acknowledgeOpening(session.waiting);
    }
    shown = { ...target, initialKind: null, initialPrompt: null, fallback: undefined, autoStart: false };
    emit();
    return;
  }
  session.awaitingOpenId = target.openId;
  if (!restored) applyInitialToSession(session, target, preserveRecoveredKind || (unfinished && !target.initialPrompt));
  // 'Open' confirms presentation only. Retire the phone's backup only once
  // there is a durable draft, or a completed page that must not be replayed.
  if (session.awaitingOpenId) {
    if (session.job.state === "done") acknowledgeOpening(session);
    else persist(target.key, session);
  }
  const opened = { ...target, initialKind: null, initialPrompt: null, fallback: undefined, autoStart: false };
  shown = opened;
  const { draft } = session;
  emit();
  // 入口からの新しい入力だけを一度送る。保存済みの参考ノートやアウトラインはパネルで確認する。
  if (target.autoStart && !restored && shown === opened && session.draft === draft
    && session.job.state === "idle" && !draft.notes.length
    && (draft.kind !== "slides" || !draft.slidesOutline) && canSubmitAiGenerate(draft)) {
    void submitAiGenerate();
  }
}

const limitSlot = (owner: string, key: string) => `${AI_GENERATE_LIMIT_DRAFT_SCOPE}:${owner}:${key}`;
const guestSlot = (key: string) => `${AI_GENERATE_LIMIT_DRAFT_SCOPE}:guest-owner:${key}`;

function readLimitBackup(owner: string, key: string, from: string) {
  try {
    const raw = takePendingDraft(limitSlot(from, key));
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (saved.owner !== from || saved.key !== key) return null;
    if (owner !== from && (!signedIn || saved.guest !== true)) return null;
    const draft = parseAiGenerateDraft(JSON.stringify(saved.draft));
    return draft ? { draft, persistent: saved.persistent === true, guest: saved.guest === true && !signedIn } : null;
  } catch { return null; }
}

function restoreLimitDraft(owner: string, key: string) {
  const same = readLimitBackup(owner, key, owner);
  const from = signedIn ? takePendingDraft(guestSlot(key)) : "";
  if (!from || from === owner) return same;
  const guest = readLimitBackup(owner, key, from);
  return guest && (!same || guest.draft.updatedAt >= same.draft.updatedAt) ? guest : same;
}

function discardLimitBackup(session: Session) {
  if (!session.limit || !scope) return;
  const key = aiGeneratePlacementKey(session.placement);
  takePendingDraft(limitSlot(scope, key));
  if (session.limit.guest) takePendingDraft(guestSlot(key));
  delete session.limit;
}

function backUpLimit(session: Session) {
  if (!scope || !session.limit) return;
  const key = aiGeneratePlacementKey(session.placement);
  const { persistent, guest } = session.limit;
  const draft = { ...session.draft, updatedAt: Date.now() };
  savePendingDraft(limitSlot(scope, key), JSON.stringify({ owner: scope, key, persistent, guest, draft }), { persistent });
  // The handoff is a pointer only. A different guest cannot consume it and
  // a signed-in user's private draft is never eligible for transfer.
  if (guest) savePendingDraft(guestSlot(key), scope, { persistent });
}

export function saveAiGenerateLimitDraft(draft: AiGenerateDraft, persistent = false) {
  const session = current()?.session;
  if (!session?.limit || draft !== session.draft) return;
  session.limit.persistent ||= persistent;
  backUpLimit(session);
}

async function loadScope() {
  const token = ++scopeRequest;
  const started = generation;
  let next: string | null = null;
  let nextSignedIn = false;
  try {
    const response = await fetch(SCOPE_URL, { cache: "no-store" });
    const data: unknown = await response.json().catch(() => null);
    const value = data && typeof data === "object" ? (data as { scope?: unknown }).scope : null;
    if (response.ok && typeof value === "string" && value) {
      next = value;
      nextSignedIn = (data as { signedIn?: unknown }).signedIn === true;
    }
  } catch {
    next = null;
  }
  if (started !== generation || token !== scopeRequest || !shown) return;
  if (!next) {
    if (!sessions.has(shown.key)) {
      shown = { ...shown, failed: true, autoStart: false };
      emit();
    }
    return;
  }
  if (scope !== null && scope !== next) {
    sessions.clear();
  }
  scope = next;
  signedIn = nextSignedIn;
  if (!sessions.has(shown.key)) {
    const limit = restoreLimitDraft(next, shown.key);
    const limitDraft = limit?.draft;
    const waiting = readAiGenerateDraft(next, waitingKey(shown.key));
    const record = readAiGenerateDraft(next, shown.key);
    const saved = record?.draft;
    // 上限に達した後の編集をログイン用の古い控えで上書きしない。
    const first = limitDraft && (!saved || limitDraft.updatedAt >= saved.updatedAt) ? limitDraft : saved;
    // An unacknowledged request or an outline is still the active task. Its
    // retry ID and review step survive a reload independently of later input.
    const unfinished = Boolean(first?.request || first?.slidesOutline);
    const prior = unfinished ? first : waiting?.draft ?? first;
    const recovered = prior ?? newAiGenerateDraft(shown.fallback?.kind ?? shown.initialKind ?? "note");
    if (shown.fallback && !hasGenerationContent(recovered)) {
      recovered.kind = shown.fallback.kind ?? recovered.kind;
      recovered.prompt = safeSlice(shown.fallback.prompt ?? "", MAX_AI_PROMPT_CHARS);
    }
    const session: Session = { placement: shown.placement, draft: recovered, job: { state: "idle" }, backup: record?.raw };
    sessions.set(shown.key, session);
    if (waiting && unfinished) session.waiting = { draft: waiting.draft, backup: waiting.raw };
    else if (waiting) session.promotedBackup = waiting.raw;
    if (limit && prior === first) session.limit = { persistent: limit.persistent, guest: limit.guest };
    if (waiting || limit) persist(shown.key, session);
    showSession(session, shown, Boolean(limitDraft && !shown.initialPrompt));
  }
}

function dismissFinished(key: string) {
  const session = sessions.get(key);
  if (session?.job.state === "done") {
    if (!isSlideImageJobWorking(session.job.page.id)) sessions.delete(key);
  } else if (session?.job.state === "error") {
    session.job = { state: "idle" };
  }
}

export function openAiGenerate({
  kind = null,
  groupId = null,
  parentId = null,
  prompt = null,
  autoStart = false,
  openId,
  fallback,
  model = "",
}: {
  kind?: AiGenerateKind | null;
  groupId?: string | null;
  parentId?: string | null;
  prompt?: string | null;
  autoStart?: boolean;
  openId?: string;
  fallback?: AiGenerateFallback;
  model?: string;
} = {}) {
  const placement: AiGeneratePlacement = { groupId: groupId ?? null, parentId: parentId ?? null };
  const key = aiGeneratePlacementKey(placement);
  if (shown && shown.key !== key) dismissFinished(shown.key);
  const nextShown: ShownState = {
    key,
    placement,
    initialKind: fallback ? null : kind,
    initialPrompt: !fallback && prompt?.trim() ? prompt : null,
    autoStart: !fallback && Boolean(autoStart),
    openId,
    fallback,
    model,
    picker: false,
    failed: false,
  };
  shown = nextShown;
  const session = sessions.get(key);
  if (session) {
    session.placement = placement;
    showSession(session, nextShown);
  } else {
    emit();
  }
  void loadScope();
}

export function retryAiGenerateLoad() {
  if (!shown?.failed) return;
  shown = { ...shown, failed: false };
  emit();
  void loadScope();
}

export function closeAiGenerate(): boolean {
  if (!shown) return false;
  dismissFinished(shown.key);
  shown = null;
  emit();
  return true;
}

export function hideAiGenerate(): boolean {
  if (!shown) return false;
  shown = null;
  emit();
  return true;
}

export function setAiGeneratePicker(open: boolean) {
  if (!shown || shown.picker === open) return;
  shown = { ...shown, picker: open };
  emit();
}

export function aiGenerateBack(): boolean {
  if (!shown) return false;
  if (loadingUi) return closeAiGenerate();
  if (shown.picker) {
    setAiGeneratePicker(false);
    return true;
  }
  const open = current();
  if (open && open.session.job.state !== "working" && open.session.draft.kind === "slides" && open.session.draft.slidesStep === "outline") {
    updateAiGenerateDraft((draft) => ({ ...draft, slidesStep: "compose" }));
    return true;
  }
  return closeAiGenerate();
}

function acknowledgeOpening(session: { awaitingOpenId?: string }) {
  const openId = session.awaitingOpenId;
  if (openId && postToNative({ type: "aiGenerateReady", openId })) session.awaitingOpenId = undefined;
}

function persist(key: string, session: Session) {
  const backup = scope ? writeAiGenerateDraft(scope, key, session.draft) : undefined;
  if (scope && backup) {
    session.backup = backup;
    removeAiGenerateDraft(scope, waitingKey(key), session.promotedBackup);
    delete session.promotedBackup;
    acknowledgeOpening(session);
  }
  // ログイン前に編集した本文や種類を、WebView 再作成用の控えにも反映する。
  if (session.limit) backUpLimit(session);
}

function current() {
  const session = shown ? sessions.get(shown.key) : undefined;
  return shown && session ? { key: shown.key, session } : null;
}

function promoteWaitingDraft(key: string, session: Session): boolean {
  if (!session.waiting) return false;
  const { draft, backup, awaitingOpenId } = session.waiting;
  const next: Session = { draft, promotedBackup: backup, awaitingOpenId, placement: session.placement, job: { state: "idle" } };
  delete session.waiting;
  sessions.set(key, next);
  persist(key, next);
  return true;
}

function retireDraft(key: string, session: Session) {
  acknowledgeOpening(session);
  discardLimitBackup(session);
  if (scope) {
    removeAiGenerateDraft(scope, key, session.backup);
    removeAiGenerateDraft(scope, waitingKey(key), session.promotedBackup);
    delete session.backup;
    delete session.promotedBackup;
  }
}

export function updateAiGenerateDraft(change: (draft: AiGenerateDraft) => AiGenerateDraft) {
  const open = current();
  if (!open || open.session.job.state === "working" || open.session.job.state === "done") return;
  open.session.draft = change(open.session.draft);
  if (open.session.job.state === "error") open.session.job = { state: "idle" };
  persist(open.key, open.session);
  emit();
}

export function syncAiGenerateNotes(pages: WizardNote[]) {
  const open = current();
  if (!open || open.session.job.state === "working") return;
  const byId = new Map(pages.map((page) => [page.id, page]));
  const notes = open.session.draft.notes.flatMap((note) => {
    const page = byId.get(note.id);
    return page ? [{ id: page.id, title: page.title, icon: page.icon }] : [];
  });
  if (JSON.stringify(notes) === JSON.stringify(open.session.draft.notes)) return;
  open.session.draft = { ...open.session.draft, notes };
  persist(open.key, open.session);
  emit();
}

export function startOverAiGenerate() {
  const open = current();
  if (!open || open.session.job.state === "working") return;
  retireDraft(open.key, open.session);
  if (!promoteWaitingDraft(open.key, open.session)) {
    open.session.draft = newAiGenerateDraft(open.session.draft.kind);
    open.session.job = { state: "idle" };
  }
  if (shown) shown = { ...shown, picker: false };
  emit();
}

export function dismissAiGenerateError() {
  const open = current();
  if (open?.session.job.state !== "error") return;
  open.session.job = { state: "idle" };
  emit();
}

function slidesSourceFrom(draft: AiGenerateDraft): SlidesSource | null {
  const cleaned = cleanPromptText(draft.prompt);
  if (draft.notes.length > 0) {
    return parseSource({
      type: "notes",
      pageIds: draft.notes.map((note) => note.id),
      ...(cleaned ? { instructions: cleaned } : {}),
    });
  }
  return parseSource({ type: "topic", topic: cleaned });
}

function slidesOptionsFrom(draft: AiGenerateDraft): SlidesOptions | null {
  return parseOptions({ ...draft.slidesOptions, language: draft.language });
}

export function canSubmitAiGenerate(draft: AiGenerateDraft): boolean {
  const cleaned = cleanPromptText(draft.prompt);
  if (cleaned.length > MAX_AI_PROMPT_CHARS) return false;
  if (draft.kind === "slides") {
    const source = slidesSourceFrom(draft);
    const options = slidesOptionsFrom(draft);
    if (!source || !options) return false;
    if (draft.slidesStep === "outline") return parseOutline(draft.slidesOutline) !== null;
    return true;
  }
  return Boolean(cleaned || draft.notes.length > 0);
}

export function canSubmitSlidesOutline(draft: AiGenerateDraft): boolean {
  return slidesSourceFrom(draft) !== null && slidesOptionsFrom(draft) !== null;
}

export function canSubmitSlidesDeck(draft: AiGenerateDraft): boolean {
  return canSubmitSlidesOutline(draft) && parseOutline(draft.slidesOutline) !== null;
}

function failedMessageFor(stage: AiGenerateStage): string {
  if (stage === "note") return AI_GENERATE_NOTE_FAILED;
  if (stage === "whiteboard") return AI_GENERATE_WHITEBOARD_FAILED;
  return AI_GENERATE_SLIDES_FAILED;
}

export async function submitAiGenerate({
  flush,
  fresh = false,
  stageOverride,
  embedded = false,
}: {
  flush?: SlidesFlush;
  fresh?: boolean;
  stageOverride?: "slides-outline" | "slides-deck";
  embedded?: boolean;
} = {}) {
  const open = current();
  if (!open || !shown) return;
  const { key, session } = open;
  if (session.job.state === "working" || session.job.state === "done") return;

  const { draft, placement } = session;
  const model = shown.model;
  const stage: AiGenerateStage = stageOverride
    ?? (draft.kind === "note"
      ? "note"
      : draft.kind === "whiteboard"
        ? "whiteboard"
        : draft.slidesStep === "outline"
          ? "slides-deck"
          : "slides-outline");

  let url = "/api/pages/generate";
  let payload: Record<string, unknown> | null = null;
  const noteIds = draft.notes.map((note) => note.id);

  if (stage === "note" || stage === "whiteboard") {
    const cleaned = cleanPromptText(draft.prompt);
    if ((!cleaned && !noteIds.length) || cleaned.length > MAX_AI_PROMPT_CHARS) return;
    payload = {
      kind: stage,
      prompt: cleaned,
      ...(noteIds.length ? { noteIds } : {}),
      language: draft.language,
      ...(stage === "note" ? { noteStyle: draft.noteStyle } : {}),
      ...(placement.parentId ? { parentId: placement.parentId } : placement.groupId ? { groupId: placement.groupId } : {}),
      ...(model ? { model } : {}),
    };
  } else if (stage === "slides-outline") {
    const source = slidesSourceFrom(draft);
    const options = slidesOptionsFrom(draft);
    if (!source || !options) return;
    url = "/api/pages/slides/outline";
    payload = { source, options, ...(model ? { model } : {}) };
  } else {
    const source = slidesSourceFrom(draft);
    const options = slidesOptionsFrom(draft);
    const outline = parseOutline(draft.slidesOutline);
    if (!source || !options || !outline) return;
    url = "/api/pages/slides/deck";
    payload = {
      source,
      options,
      outline,
      ...(placement.parentId ? { parentId: placement.parentId } : placement.groupId ? { groupId: placement.groupId } : {}),
      ...(model ? { model } : {}),
    };
  }

  if (!payload) return;

  const started = generation;
  const identityRev = getIdentityRevision();
  const live = () => started === generation && sessions.get(key) === session && (embedded || isIdentityCurrent(identityRev));
  if (!live()) return;
  const finish = (job: AiGenerateJob) => {
    session.job = job;
    if (job.state === "done") promoteWaitingDraft(key, session);
    emit();
  };
  const fail = (message: string, status: number, tier?: UsageTier) => {
    if (tier) {
      session.limit = { persistent: embedded || nativeCanShowAiGenerate(), guest: tier === "guest" && !signedIn };
      backUpLimit(session);
    }
    finish({ state: "error", stage, message, status, ...(tier ? { limit: { tier } } : {}) });
  };

  shown = { ...shown, picker: false };
  finish({ state: "working", stage });

  if (noteIds.length > 0 && flush) {
    let saved = false;
    try {
      saved = await flush(noteIds);
    } catch {
      saved = false;
    }
    if (!live()) return;
    if (!saved) {
      fail(UNSAVED_NOTE, 0);
      return;
    }
  }

  const bodyKey = JSON.stringify(payload);
  const previous = session.draft.request;
  const clientRequestId = !fresh && previous?.stage === stage && previous.key === bodyKey
    ? previous.clientRequestId
    : crypto.randomUUID();
  session.draft = { ...session.draft, request: { stage, clientRequestId, key: bodyKey } };
  persist(key, session);

  if (stage === "slides-deck" && draft.slidesOptions.generateImages) void preloadSlideImageJobs();

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, clientRequestId }),
      });
    } finally {
      if (stage !== "slides-outline" && live()) markWorkspacePageListMutated();
    }
    const data: unknown = await response.json().catch(() => null);
    if (!live()) return;
    const result = data && typeof data === "object" ? (data as Record<string, unknown>) : {};

    if (response.ok && stage === "slides-outline") {
      const outline = parseOutline(result.outline);
      if (outline) {
        discardLimitBackup(session);
        const next: AiGenerateDraft = {
          ...session.draft,
          slidesStep: "outline",
          slidesOutline: outline,
          slidesPartial: result.partial === true,
        };
        delete next.request;
        session.draft = next;
        persist(key, session);
        finish({ state: "idle" });
        return;
      }
    } else if (response.ok) {
      const page = result.page as NotePageSummary | undefined;
      if (typeof page?.id === "string") {
        retireDraft(key, session);
        const doneKind: AiGenerateKind = stage === "note" ? "note" : stage === "whiteboard" ? "whiteboard" : "slides";
        if (stage === "slides-deck") {
          const imageTasks = parseSlideImageTasks(result.imageTasks);
          if (imageTasks.length) startSlideImageJob(page.id, imageTasks);
        }
        finish({ state: "done", kind: doneKind, page, partial: result.partial === true });
        window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: page }));
        postToNative({ type: "pagesChanged" });
        return;
      }
    }

    if (response.status === 404) {
      delete session.draft.request;
      persist(key, session);
    }
    const fallback = failedMessageFor(stage);
    const message = SERVER_REASONS.has(response.status) && typeof result.error === "string" && result.error
      ? result.error
      : fallback;
    fail(message, response.status, usageLimitErrorFrom(response.status, result)?.tier);
  } catch {
    if (live()) fail(failedMessageFor(stage), 0);
  }
}

export function resetAiGenerate() {
  generation += 1;
  sessions.clear();
  signedIn = false;
  scope = null;
  shown = null;
  loadingUi = false;
  resetSlideImageJobs();
  emit();
}
