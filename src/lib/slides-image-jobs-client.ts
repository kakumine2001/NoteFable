import { CHUNK_LOAD_FAILED_MESSAGE, isChunkLoadError } from "@/lib/chunk-load-error";
import { msg } from "@/lib/i18n/translate";
import type { PendingSlideImageTask } from "@/lib/slides/ai-images";
import type { UsageTier } from "@/lib/usage-plans";

// AI スライド生成の逐页配図（slides-image-jobs.ts）を、実際に配図が必要なときだけ動的 import するための軽量窓口。
// 初期バンドルへ slides/model・slides/rich-text・slides/ai-images を引き込まずに、
// ホスト（isSlidesWizardBusy / isAiGenerateBusy）とダイアログ（進捗・停止・再開・エラー表示）から共通で参照できる。

export type SlideImageJobStatus = "working" | "stopped" | "done" | "error";

export type SlideImageJob = {
  pageId: string;
  status: SlideImageJobStatus;
  total: number;
  completed: number;
  remaining: number;
  currentSlideTitle: string | null;
  // 停止ボタンが押され、進行中の 1 枚の保存完了を待って停止する途中。
  stopping?: boolean;
  error?: string;
  usageLimit?: { tier: UsageTier; kind: "image"; message: string };
  storageLimit?: { tier: UsageTier; used: number; limit: number; message: string };
};

export type SlideImageJobsRuntime = {
  getSlideImageJob: (pageId: string | null | undefined) => SlideImageJob | null;
  isSlideImageJobWorking: (pageId: string | null | undefined) => boolean;
  isAnySlideImageJobWorking: () => boolean;
  startSlideImageJob: (pageId: string, tasks: PendingSlideImageTask[]) => void;
  resumeSlideImageJob: (pageId: string) => Promise<void>;
  stopSlideImageJob: (pageId: string) => void;
  resetSlideImageJobs: () => void;
  subscribeSlideImageJobs: (listener: () => void) => () => void;
};

type PendingRun = {
  stopRequested: boolean;
  generation: number;
};

const SLIDE_IMAGE_FAILED = msg("Could not create the image. Try again.");

// 画像ジョブのコードをダウンロードできなかったときは、同じページでやり直しても読めないので再読み込みを勧める。
function loadFailedMessage(error: unknown) {
  return isChunkLoadError(error) ? CHUNK_LOAD_FAILED_MESSAGE : SLIDE_IMAGE_FAILED;
}

let runtime: SlideImageJobsRuntime | null = null;
let unsubRuntime: (() => void) | null = null;
let inflight: Promise<SlideImageJobsRuntime> | null = null;
let generation = 0;

const pendingRuns = new Map<string, PendingRun>();
const pendingJobs = new Map<string, SlideImageJob>();
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

export function registerSlideImageJobsRuntime(rt: SlideImageJobsRuntime) {
  if (runtime === rt) return;
  unsubRuntime?.();
  runtime = rt;
  for (const pageId of pendingJobs.keys()) {
    if (!pendingRuns.has(pageId) && rt.getSlideImageJob(pageId)) pendingJobs.delete(pageId);
  }
  unsubRuntime = rt.subscribeSlideImageJobs(() => {
    for (const pageId of pendingJobs.keys()) {
      if (!pendingRuns.has(pageId) && rt.getSlideImageJob(pageId)) pendingJobs.delete(pageId);
    }
    emit();
  });
}

type SlideImageJobsModule = typeof import("@/lib/slides-image-jobs");
const defaultImportSlideImageJobs = (): Promise<SlideImageJobsModule> => import("@/lib/slides-image-jobs");
let importSlideImageJobs: () => Promise<SlideImageJobsModule> = defaultImportSlideImageJobs;

// テスト用: 動的読み込みの差し替え（vi.doMock の factory が投げたエラーは vitest が包み直すので、実行時の ChunkLoadError を再現できない）。
export function setSlideImageJobsLoaderForTests(loader?: () => Promise<SlideImageJobsModule>) {
  importSlideImageJobs = loader ?? defaultImportSlideImageJobs;
}

function loadSlideImageJobsRuntime(): Promise<SlideImageJobsRuntime> {
  if (runtime) return Promise.resolve(runtime);
  if (inflight) return inflight;
  const promise = importSlideImageJobs().then(
    (mod) => {
      const resolved: SlideImageJobsRuntime = runtime ?? {
        getSlideImageJob: mod.getSlideImageJob,
        isSlideImageJobWorking: mod.isSlideImageJobWorking,
        isAnySlideImageJobWorking: mod.isAnySlideImageJobWorking,
        startSlideImageJob: mod.startSlideImageJob,
        resumeSlideImageJob: mod.resumeSlideImageJob,
        stopSlideImageJob: mod.stopSlideImageJob,
        resetSlideImageJobs: mod.resetSlideImageJobs,
        subscribeSlideImageJobs: mod.subscribeSlideImageJobs,
      };
      registerSlideImageJobsRuntime(resolved);
      if (inflight === promise) inflight = null;
      return resolved;
    },
    (error) => {
      if (inflight === promise) inflight = null;
      throw error;
    },
  );
  inflight = promise;
  return promise;
}

// スライド本体生成の開始時（generateImages がオン）に裏で先読みする。失敗は静かに流し、記憶しない。
export function preloadSlideImageJobs(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (runtime) return Promise.resolve();
  return loadSlideImageJobsRuntime().then(() => undefined, () => undefined);
}

export function parseSlideImageTasks(value: unknown): PendingSlideImageTask[] {
  if (!Array.isArray(value)) return [];
  const tasks: PendingSlideImageTask[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.slideId !== "string" || !candidate.slideId) continue;
    if (typeof candidate.elementId !== "string" || !candidate.elementId) continue;
    if (typeof candidate.prompt !== "string" || !candidate.prompt.trim()) continue;
    tasks.push({
      slideId: candidate.slideId,
      elementId: candidate.elementId,
      slideTitle: typeof candidate.slideTitle === "string" ? candidate.slideTitle : "",
      prompt: candidate.prompt.trim(),
    });
  }
  return tasks;
}

export function subscribeSlideImageJobsOnUse(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSlideImageJobOnUse(pageId: string | null | undefined): SlideImageJob | null {
  if (!pageId) return null;
  if (pendingRuns.has(pageId)) return pendingJobs.get(pageId) ?? null;
  return runtime?.getSlideImageJob(pageId) ?? pendingJobs.get(pageId) ?? null;
}

export function isSlideImageJobWorkingOnUse(pageId: string | null | undefined): boolean {
  if (!pageId) return false;
  if (pendingRuns.has(pageId)) return pendingJobs.get(pageId)?.status === "working";
  const live = runtime?.getSlideImageJob(pageId);
  if (live) return live.status === "working";
  return pendingJobs.get(pageId)?.status === "working";
}

export function isAnySlideImageJobWorkingOnUse(): boolean {
  if (runtime?.isAnySlideImageJobWorking()) return true;
  for (const [pageId, job] of pendingJobs.entries()) {
    if (job.status !== "working") continue;
    if (pendingRuns.has(pageId) || !runtime?.getSlideImageJob(pageId)) return true;
  }
  return false;
}

export function startSlideImageJobOnUse(pageId: string, tasks: PendingSlideImageTask[]) {
  if (!tasks.length) return;
  if (pendingRuns.has(pageId) || runtime?.isSlideImageJobWorking(pageId)) return;
  if (runtime) {
    pendingJobs.delete(pageId);
    runtime.startSlideImageJob(pageId, tasks);
    return;
  }

  const run: PendingRun = { stopRequested: false, generation };
  pendingRuns.set(pageId, run);
  pendingJobs.set(pageId, {
    pageId,
    status: "working",
    total: tasks.length,
    completed: 0,
    remaining: tasks.length,
    currentSlideTitle: tasks[0].slideTitle || null,
  });
  emit();

  void loadSlideImageJobsRuntime().then(
    (rt) => {
      if (run.generation !== generation || pendingRuns.get(pageId) !== run) return;
      pendingRuns.delete(pageId);
      if (run.stopRequested) return;
      pendingJobs.delete(pageId);
      rt.startSlideImageJob(pageId, tasks);
    },
    (error) => {
      if (run.generation !== generation || pendingRuns.get(pageId) !== run) return;
      pendingRuns.delete(pageId);
      if (run.stopRequested) return;
      pendingJobs.set(pageId, {
        pageId,
        status: "error",
        total: tasks.length,
        completed: 0,
        remaining: tasks.length,
        currentSlideTitle: null,
        error: loadFailedMessage(error),
      });
      emit();
    },
  );
}

export async function resumeSlideImageJobOnUse(pageId: string): Promise<void> {
  if (pendingRuns.has(pageId) || runtime?.isSlideImageJobWorking(pageId)) return;
  if (runtime) {
    pendingJobs.delete(pageId);
    await runtime.resumeSlideImageJob(pageId);
    return;
  }

  const previous = pendingJobs.get(pageId);
  const run: PendingRun = { stopRequested: false, generation };
  pendingRuns.set(pageId, run);
  pendingJobs.set(pageId, {
    pageId,
    status: "working",
    total: previous?.total ?? 0,
    completed: previous?.completed ?? 0,
    remaining: previous?.remaining ?? 0,
    currentSlideTitle: null,
  });
  emit();

  let rt: SlideImageJobsRuntime;
  try {
    rt = await loadSlideImageJobsRuntime();
  } catch (error) {
    if (run.generation !== generation || pendingRuns.get(pageId) !== run) return;
    pendingRuns.delete(pageId);
    if (run.stopRequested) return;
    pendingJobs.set(pageId, {
      pageId,
      status: "error",
      total: previous?.total ?? 0,
      completed: previous?.completed ?? 0,
      remaining: previous?.remaining ?? 0,
      currentSlideTitle: null,
      error: loadFailedMessage(error),
    });
    emit();
    return;
  }

  if (run.generation !== generation || pendingRuns.get(pageId) !== run) return;
  pendingRuns.delete(pageId);
  if (run.stopRequested) return;
  pendingJobs.delete(pageId);
  await rt.resumeSlideImageJob(pageId);
}

export function stopSlideImageJobOnUse(pageId: string) {
  const run = pendingRuns.get(pageId);
  if (run) {
    run.stopRequested = true;
    pendingRuns.delete(pageId);
    const current = pendingJobs.get(pageId);
    if (current) {
      pendingJobs.set(pageId, {
        ...current,
        status: "stopped",
        stopping: false,
        currentSlideTitle: null,
      });
      emit();
    }
    return;
  }
  runtime?.stopSlideImageJob(pageId);
}

export function resetSlideImageJobsOnUse() {
  generation += 1;
  pendingRuns.clear();
  pendingJobs.clear();
  runtime?.resetSlideImageJobs();
  emit();
}
