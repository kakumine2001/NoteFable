import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotePageSummary } from "@/types/notes";
import {
  announcePageListChanged,
  mergeRevalidatedPages,
  PAGE_LIST_SYNC_TIMING,
  PageListRevalidator,
  resetPageListSyncForTests,
  subscribeRemotePageListChanges,
  type PageListRevalidateOutcome,
} from "./page-list-sync";

function row(id: string, overrides: Partial<NotePageSummary> = {}): NotePageSummary {
  return {
    id,
    kind: "note",
    title: id.toUpperCase(),
    icon: null,
    version: 1,
    groupId: null,
    projectId: null,
    parentId: null,
    position: 0,
    favoritedAt: null,
    createdAt: `2026-12-0${id.length}T00:00:00.000Z`,
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const byId = (pages: NotePageSummary[]) => new Map(pages.map((page) => [page.id, page]));
const none = () => false;

describe("mergeRevalidatedPages", () => {
  it("adds pages created elsewhere, applies renames and drops pages trashed elsewhere", () => {
    const a = row("a", { position: 0 });
    const b = row("b", { position: 1 });
    const current = [a, b];
    const merged = mergeRevalidatedPages(byId(current), current, [
      row("a", { position: 0, title: "Renamed", version: 2 }),
      row("c", { position: 2, title: "Made in tab B" }),
    ], none);
    expect(merged.map((page) => [page.id, page.title])).toEqual([["a", "Renamed"], ["c", "Made in tab B"]]);
  });

  it("returns the same list when the server agrees, so nothing re-renders or is written again", () => {
    const current = [row("a"), row("b", { position: 1 })];
    expect(mergeRevalidatedPages(byId(current), current, current.map((page) => ({ ...page })), none)).toBe(current);
  });

  it("keeps rows this tab changed, added or removed while the list was being read", () => {
    const a = row("a", { position: 0 });
    const b = row("b", { position: 1 });
    const c = row("c", { position: 2 });
    const before = byId([a, b, c]);
    // While reading: renamed a, trashed b, created d.
    const renamedA = { ...a, title: "Local rename", version: 2 };
    const d = row("d", { position: 3, title: "Created here" });
    const current = [renamedA, c, d];
    const merged = mergeRevalidatedPages(before, current, [
      row("a", { position: 0, title: "Old server title" }),
      row("b", { position: 1 }),
      row("c", { position: 2 }),
    ], none);
    expect(merged.map((page) => page.id)).toEqual(["a", "c", "d"]);
    expect(merged[0]).toBe(renamedA);
    expect(merged[2]).toBe(d);
  });

  it("keeps the open page and unsaved edits as they are, but follows moves made elsewhere", () => {
    const open = row("open", { title: "Typed title", version: 3, position: 0 });
    const gone = row("gone", { title: "Still open here", position: 1 });
    const current = [open, gone];
    const keepLocal = (id: string) => id === "open" || id === "gone";
    const merged = mergeRevalidatedPages(byId(current), current, [
      row("open", { title: "Server title", version: 4, position: 5, projectId: "p1", groupId: "p1", favoritedAt: "2026-12-02T00:00:00.000Z" }),
    ], keepLocal);
    expect(merged.map((page) => page.id)).toEqual(["gone", "open"]);
    const kept = merged.find((page) => page.id === "open")!;
    expect(kept).toMatchObject({ title: "Typed title", version: 3, favoritedAt: null, position: 5, projectId: "p1", groupId: "p1" });
    // Trashed in another tab while open here: the row stays until the page is left.
    expect(merged.find((page) => page.id === "gone")).toBe(gone);
  });

  it("does not take an older server row over a newer saved row", () => {
    const saved = row("a", { title: "Saved v5", version: 5 });
    const current = [saved];
    const merged = mergeRevalidatedPages(byId(current), current, [row("a", { title: "Old v4", version: 4 })], none);
    expect(merged).toBe(current);
  });
});

describe("PageListRevalidator", () => {
  let now = 0;
  let visible = true;
  let focused = true;
  let canRun = true;
  let runs = 0;
  let outcome: PageListRevalidateOutcome = "ok";
  let pendingRun: { resolve: (value: PageListRevalidateOutcome) => void } | null = null;
  let holdRuns = false;

  function make() {
    return new PageListRevalidator({
      run: () => {
        runs += 1;
        if (!holdRuns) return Promise.resolve(outcome);
        return new Promise<PageListRevalidateOutcome>((resolve) => { pendingRun = { resolve }; });
      },
      canRun: () => canRun,
      env: { now: () => now, isVisible: () => visible, hasFocus: () => focused },
    });
  }

  async function advance(ms: number) {
    now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    now = 100_000;
    visible = true;
    focused = true;
    canRun = true;
    runs = 0;
    outcome = "ok";
    pendingRun = null;
    holdRuns = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads once for a burst of changes from other tabs", async () => {
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    revalidator.remoteChanged();
    await advance(50);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    await advance(20_000);
    expect(runs).toBe(1);
  });

  it("waits while the tab is hidden and reads once when it comes back", async () => {
    const revalidator = make();
    revalidator.readStarted();
    visible = false;
    revalidator.remoteChanged();
    revalidator.remoteChanged();
    await advance(60_000);
    expect(runs).toBe(0);
    visible = true;
    revalidator.foreground();
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
  });

  it("reads on coming back only when the last read is old enough, without a change notice", async () => {
    const revalidator = make();
    revalidator.readStarted();
    await advance(1000);
    revalidator.foreground();
    await advance(1000);
    expect(runs).toBe(0);
    await advance(PAGE_LIST_SYNC_TIMING.foregroundMaxAgeMs);
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
  });

  it("reads when the list is shown again unless it was just read", async () => {
    const revalidator = make();
    revalidator.readStarted();
    revalidator.activated();
    await advance(1000);
    expect(runs).toBe(0);
    await advance(PAGE_LIST_SYNC_TIMING.activateMaxAgeMs);
    revalidator.activated();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
  });

  it("spaces reads 1.5 s apart in the focused tab and 10 s apart in a visible but unfocused window", async () => {
    const revalidator = make();
    revalidator.readStarted();
    await advance(20_000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(2);

    focused = false;
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(2);
    await advance(PAGE_LIST_SYNC_TIMING.backgroundIntervalMs);
    expect(runs).toBe(3);
    // Coming to the window brings a pending read forward.
    revalidator.remoteChanged();
    await advance(1000);
    focused = true;
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(4);
  });

  it("reads again after a change notice that arrived during a read", async () => {
    holdRuns = true;
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    revalidator.remoteChanged();
    await advance(5000);
    expect(runs).toBe(1);
    pendingRun!.resolve("ok");
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(2);
    pendingRun!.resolve("ok");
    await advance(30_000);
    expect(runs).toBe(2);
  });

  it("retries a failed read twice, then waits for the next trigger", async () => {
    outcome = "failed";
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    expect(runs).toBe(2);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(3);
    await advance(120_000);
    expect(runs).toBe(3);
    outcome = "ok";
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(4);
  });

  it("gives a later, independent failure its own two retries", async () => {
    outcome = "failed";
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    // First failure cycle: one read and two retries, then it waits.
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(3);
    await advance(60_000);
    expect(runs).toBe(3);
    // A new notice from another tab starts a fresh cycle with the same bound.
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(4);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    expect(runs).toBe(5);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(6);
    await advance(120_000);
    expect(runs).toBe(6);
    // So does coming back online.
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(9);
    await advance(120_000);
    expect(runs).toBe(9);
  });

  it("folds triggers that arrive during a retry wait or a read into the current cycle", async () => {
    outcome = "failed";
    holdRuns = true;
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    // A notice while the read is in flight joins it.
    revalidator.remoteChanged();
    pendingRun!.resolve("failed");
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    // A notice while waiting to retry only brings the retry forward; it does not refill the budget.
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(2);
    pendingRun!.resolve("failed");
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(3);
    pendingRun!.resolve("failed");
    await advance(120_000);
    expect(runs).toBe(3);
  });

  it("does not retry a cancelled or outdated read", async () => {
    outcome = "skipped";
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    await advance(120_000);
    expect(runs).toBe(1);
  });

  it("retries a caller's own failed read (a cold start) twice, and stops once a read succeeds", async () => {
    const revalidator = make();
    revalidator.readStarted();
    outcome = "failed";
    revalidator.readSettled("failed");
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0] - 1);
    expect(runs).toBe(0);
    await advance(1);
    expect(runs).toBe(1);
    outcome = "ok";
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(2);
    await advance(120_000);
    expect(runs).toBe(2);
    // A caller's later failure starts its own cycle.
    revalidator.readStarted();
    outcome = "failed";
    revalidator.readSettled("failed");
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(4);
    await advance(120_000);
    expect(runs).toBe(4);
  });

  it("does not retry while hidden, and a later return starts a fresh bounded cycle", async () => {
    outcome = "failed";
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
    visible = false;
    await advance(120_000);
    expect(runs).toBe(1);
    visible = true;
    revalidator.foreground();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    await advance(PAGE_LIST_SYNC_TIMING.failureRetryMs[1]);
    expect(runs).toBe(4);
    await advance(120_000);
    expect(runs).toBe(4);
  });

  it("keeps the notice while it cannot read, and catches up when the first load settles", async () => {
    canRun = false;
    const revalidator = make();
    revalidator.remoteChanged();
    await advance(5000);
    expect(runs).toBe(0);
    // A first load that started after the notice already covers it.
    revalidator.readStarted();
    canRun = true;
    revalidator.readSettled();
    await advance(5000);
    expect(runs).toBe(0);
    // A notice during that load is read after it.
    canRun = false;
    revalidator.readStarted();
    revalidator.remoteChanged();
    canRun = true;
    revalidator.readSettled();
    await advance(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(runs).toBe(1);
  });

  it("stops waiting when detached and resumes when attached again", async () => {
    const revalidator = make();
    revalidator.readStarted();
    await advance(5000);
    revalidator.remoteChanged();
    revalidator.detach();
    await advance(5000);
    expect(runs).toBe(0);
    revalidator.attach();
    await advance(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(runs).toBe(1);
  });
});

describe("page list change notices between tabs", () => {
  afterEach(() => {
    resetPageListSyncForTests();
    vi.unstubAllGlobals();
  });

  it("tells other tabs about a change and hears theirs, never its own", async () => {
    vi.stubGlobal("window", {});
    const otherTab = new BroadcastChannel("notefable:page-list:v1");
    const heardByOtherTab = vi.fn();
    otherTab.onmessage = (event) => heardByOtherTab(event.data);
    const heardHere = vi.fn();
    const off = subscribeRemotePageListChanges(heardHere);
    try {
      announcePageListChanged();
      await vi.waitFor(() => expect(heardByOtherTab).toHaveBeenCalledWith({ type: "page-list-changed" }));
      otherTab.postMessage({ type: "page-list-changed" });
      otherTab.postMessage({ type: "something-else" });
      await vi.waitFor(() => expect(heardHere).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heardHere).toHaveBeenCalledTimes(1);
      off();
      otherTab.postMessage({ type: "page-list-changed" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heardHere).toHaveBeenCalledTimes(1);
    } finally {
      otherTab.close();
    }
  });

  it("does nothing outside a browser", () => {
    expect(() => announcePageListChanged()).not.toThrow();
    const off = subscribeRemotePageListChanges(() => {});
    off();
  });
});
