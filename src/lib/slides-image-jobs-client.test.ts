import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SLIDE_THEME_IDS } from "./slides/theme-ids";
import { SLIDE_THEMES } from "./slides/themes";

const PAGE_ID = "cslides000000000000000001";
const TASKS = [
  { slideId: "s1", elementId: "img1", slideTitle: "Intro", prompt: "Clean sunrise illustration" },
  { slideId: "s2", elementId: "img2", slideTitle: "Summary", prompt: "Minimal mountain illustration" },
];

describe("slides theme IDs sync", () => {
  it("matches SLIDE_THEMES exactly so ai-wizard validation never drifts", () => {
    expect(SLIDE_THEMES.map((theme) => theme.id)).toEqual([...SLIDE_THEME_IDS]);
  });
});

describe("slides-image-jobs on-use loader", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("@/lib/slides-image-jobs");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("starts once for duplicate calls, surfaces load failure via the existing error path, and retries cleanly on a later attempt", async () => {
    let loadCount = 0;
    const startMock = vi.fn();
    const resumeMock = vi.fn<(id: string) => Promise<void>>(async () => {});
    const stopMock = vi.fn();
    const resetMock = vi.fn();
    const listeners = new Set<() => void>();
    let working = false;

    vi.doMock("@/lib/slides-image-jobs", () => {
      loadCount += 1;
      if (loadCount === 1) {
        throw new Error("ChunkLoadError: slides-image-jobs failed");
      }
      return {
        getSlideImageJob: (id: string | null | undefined) => (id === PAGE_ID && working ? {
          pageId: PAGE_ID, status: "working", total: 2, completed: 0, remaining: 2, currentSlideTitle: "Intro",
        } : null),
        isSlideImageJobWorking: (id: string | null | undefined) => id === PAGE_ID && working,
        isAnySlideImageJobWorking: () => working,
        startSlideImageJob: (...args: unknown[]) => {
          working = true;
          startMock(...args);
          listeners.forEach((fn) => fn());
        },
        resumeSlideImageJob: async (id: string) => {
          working = true;
          await resumeMock(id);
          listeners.forEach((fn) => fn());
        },
        stopSlideImageJob: stopMock,
        resetSlideImageJobs: () => {
          working = false;
          resetMock();
          listeners.forEach((fn) => fn());
        },
        subscribeSlideImageJobs: (fn: () => void) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      };
    });

    const client = await import("./slides-image-jobs-client");
    const onChange = vi.fn();
    const unsub = client.subscribeSlideImageJobsOnUse(onChange);

    // 1 回目の呼び出し：即座に working 扱いとなり、二重呼び出しは無視される（started once）。
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    expect(client.isSlideImageJobWorkingOnUse(PAGE_ID)).toBe(true);
    expect(client.isAnySlideImageJobWorkingOnUse()).toBe(true);

    // 初回 import 失敗 → 既存のエラー状態（status: "error", 同じ文言, remaining > 0）に入り、失敗を記憶しない。
    await vi.waitFor(() => {
      expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("error");
    });
    expect(loadCount).toBe(1);
    expect(client.getSlideImageJobOnUse(PAGE_ID)).toMatchObject({
      pageId: PAGE_ID,
      status: "error",
      total: 2,
      completed: 0,
      remaining: 2,
      error: "Could not create the image. Try again.",
    });
    expect(client.isSlideImageJobWorkingOnUse(PAGE_ID)).toBe(false);
    expect(startMock).not.toHaveBeenCalled();

    // 2 回目（Resume）で再度 import を試み、成功して本体へ引き継ぐ。
    await client.resumeSlideImageJobOnUse(PAGE_ID);
    expect(loadCount).toBe(2);
    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(resumeMock).toHaveBeenCalledWith(PAGE_ID);
    expect(client.isSlideImageJobWorkingOnUse(PAGE_ID)).toBe(true);
    expect(onChange).toHaveBeenCalled();

    // すでに動作中のページへの startSlideImageJobOnUse は再実行されない。
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    expect(startMock).not.toHaveBeenCalled();

    client.resetSlideImageJobsOnUse();
    expect(resetMock).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("starts the loaded runtime once when initial import succeeds and cancels cleanly if stopped before import resolves", async () => {
    const startMock = vi.fn();
    let resolveMod: ((value: Record<string, unknown>) => void) | null = null;

    vi.doMock("@/lib/slides-image-jobs", () => new Promise<Record<string, unknown>>((resolve) => {
      resolveMod = resolve;
    }));

    const client = await import("./slides-image-jobs-client");
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("working");
    await vi.waitFor(() => { expect(resolveMod).not.toBeNull(); });

    // 読み込み完了前に停止した場合は、読み込み完了後に startSlideImageJob を呼ばない。
    client.stopSlideImageJobOnUse(PAGE_ID);
    expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("stopped");

    resolveMod!({
      getSlideImageJob: () => null,
      isSlideImageJobWorking: () => false,
      isAnySlideImageJobWorking: () => false,
      startSlideImageJob: startMock,
      resumeSlideImageJob: async () => {},
      stopSlideImageJob: () => {},
      resetSlideImageJobs: () => {},
      subscribeSlideImageJobs: () => () => {},
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(startMock).not.toHaveBeenCalled();

    // 停止したあと新しく開始すれば 1 回だけ呼ばれる。
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    await vi.waitFor(() => {
      expect(startMock).toHaveBeenCalledTimes(1);
    });
    expect(startMock).toHaveBeenCalledWith(PAGE_ID, TASKS);
  });

  it("prefers the live runtime job over a stale pending import error once slides-image-jobs registers directly", async () => {
    vi.doMock("@/lib/slides-image-jobs", () => {
      throw new Error("ChunkLoadError: transient");
    });

    const client = await import("./slides-image-jobs-client");
    client.startSlideImageJobOnUse(PAGE_ID, TASKS);
    await vi.waitFor(() => {
      expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("error");
    });

    // 例: スライドエディターを開いて slides-image-jobs.ts が直接登録され、そこで再開された場合。
    const listeners = new Set<() => void>();
    let liveJob: {
      pageId: string; status: "working" | "done"; total: number; completed: number; remaining: number; currentSlideTitle: string | null;
    } | null = null;
    client.registerSlideImageJobsRuntime({
      getSlideImageJob: (id) => (id === PAGE_ID ? liveJob : null),
      isSlideImageJobWorking: (id) => id === PAGE_ID && liveJob?.status === "working",
      isAnySlideImageJobWorking: () => liveJob?.status === "working",
      startSlideImageJob: () => {},
      resumeSlideImageJob: async () => {},
      stopSlideImageJob: () => {},
      resetSlideImageJobs: () => { liveJob = null; },
      subscribeSlideImageJobs: (fn) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
    });

    // エディター側で再開が起きるまでは直前の失敗表示を保ち、再開が起きたらライブ状態へ切り替わる。
    expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("error");
    liveJob = { pageId: PAGE_ID, status: "working", total: 2, completed: 1, remaining: 1, currentSlideTitle: "Summary" };
    listeners.forEach((fn) => fn());
    expect(client.getSlideImageJobOnUse(PAGE_ID)).toMatchObject({ status: "working", completed: 1, remaining: 1 });
    expect(client.isSlideImageJobWorkingOnUse(PAGE_ID)).toBe(true);
    expect(client.isAnySlideImageJobWorkingOnUse()).toBe(true);
  });

  it("asks to reload the page when the image job code fails to download, on start and on Resume", async () => {
    const client = await import("./slides-image-jobs-client");
    // Turbopack の実行時がチャンクをダウンロードできなかったときと同じ形の Error。実行時は失敗を覚えたままにするので、やり直しても同じ。
    const loader = vi.fn(() => Promise.reject(Object.assign(new Error("Failed to load chunk /_next/static/chunks/jobs.js"), { name: "ChunkLoadError" })));
    client.setSlideImageJobsLoaderForTests(loader);
    try {
      client.startSlideImageJobOnUse(PAGE_ID, TASKS);
      await vi.waitFor(() => {
        expect(client.getSlideImageJobOnUse(PAGE_ID)?.status).toBe("error");
      });
      expect(client.getSlideImageJobOnUse(PAGE_ID)).toMatchObject({
        status: "error",
        remaining: 2,
        error: "Check your connection, then reload the page.",
      });
      await client.resumeSlideImageJobOnUse(PAGE_ID);
      expect(loader).toHaveBeenCalledTimes(2);
      expect(client.getSlideImageJobOnUse(PAGE_ID)).toMatchObject({
        status: "error",
        error: "Check your connection, then reload the page.",
      });
    } finally {
      client.setSlideImageJobsLoaderForTests();
    }
  });
});
