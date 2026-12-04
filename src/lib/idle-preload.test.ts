import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isDataSaverConnection,
  isTouchPrimaryDevice,
  planTouchEditorWarmupKinds,
  scheduleIdleTask,
  scheduleStaggeredIdleTasks,
} from "./idle-preload";

describe("idle-preload helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("detects data-saver, slow 2g, and offline connections", () => {
    expect(isDataSaverConnection(undefined)).toBe(false);
    expect(isDataSaverConnection({ onLine: true, connection: { saveData: false, effectiveType: "4g" } })).toBe(false);
    expect(isDataSaverConnection({ onLine: true, connection: { saveData: true, effectiveType: "4g" } })).toBe(true);
    expect(isDataSaverConnection({ onLine: true, connection: { effectiveType: "2g" } })).toBe(true);
    expect(isDataSaverConnection({ onLine: true, connection: { effectiveType: "slow-2g" } })).toBe(true);
    expect(isDataSaverConnection({ onLine: false, connection: { effectiveType: "4g" } })).toBe(true);
  });

  it("detects touch-primary devices via matchMedia", () => {
    expect(isTouchPrimaryDevice(undefined)).toBe(false);
    expect(isTouchPrimaryDevice({ matchMedia: () => ({ matches: true }) })).toBe(true);
    expect(isTouchPrimaryDevice({ matchMedia: () => ({ matches: false }) })).toBe(false);
  });

  it("waits for first paint (rAF), post-paint delay, and requestIdleCallback before running idle work", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const idleCallbacks: (() => void)[] = [];
    vi.stubGlobal("navigator", { onLine: true, connection: { saveData: false, effectiveType: "4g" } });
    vi.stubGlobal("window", {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }),
      cancelAnimationFrame: vi.fn(),
      requestIdleCallback: vi.fn((cb: () => void) => {
        idleCallbacks.push(cb);
        return idleCallbacks.length;
      }),
      cancelIdleCallback: vi.fn(),
    });

    const task = vi.fn();
    scheduleIdleTask(task, { delayMs: 250, timeoutMs: 3000 });

    // Nothing runs synchronously or before first paint.
    vi.advanceTimersByTime(1000);
    expect(task).not.toHaveBeenCalled();
    expect(rafCallbacks).toHaveLength(1);

    // First paint completes -> waits delayMs before asking for idle slice.
    rafCallbacks.shift()!(16);
    vi.advanceTimersByTime(200);
    expect(idleCallbacks).toHaveLength(0);
    expect(task).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);
    expect(idleCallbacks).toHaveLength(1);
    expect(task).not.toHaveBeenCalled();

    // Idle callback fires -> task executes.
    idleCallbacks.shift()!();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("falls back to timer when requestIdleCallback is unavailable and supports cancellation", () => {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("window", {});

    const ran = vi.fn();
    scheduleIdleTask(ran, { delayMs: 100, fallbackDelayMs: 500 });
    vi.advanceTimersByTime(599);
    expect(ran).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ran).toHaveBeenCalledTimes(1);

    const cancelled = vi.fn();
    const cancel = scheduleIdleTask(cancelled, { delayMs: 100, fallbackDelayMs: 500 });
    vi.advanceTimersByTime(200);
    cancel();
    vi.advanceTimersByTime(2000);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("skips idle work when data-saver is enabled initially or toggled before execution", () => {
    const connection = { saveData: true, effectiveType: "4g" };
    vi.stubGlobal("navigator", { onLine: true, connection });
    vi.stubGlobal("window", {});

    const skippedImmediately = vi.fn();
    scheduleIdleTask(skippedImmediately, { delayMs: 0, fallbackDelayMs: 50 });
    vi.advanceTimersByTime(500);
    expect(skippedImmediately).not.toHaveBeenCalled();

    // Start with normal connection, then switch to saveData before idle fires.
    connection.saveData = false;
    const skippedLater = vi.fn();
    scheduleIdleTask(skippedLater, { delayMs: 100, fallbackDelayMs: 200 });
    vi.advanceTimersByTime(50);
    connection.saveData = true;
    vi.advanceTimersByTime(1000);
    expect(skippedLater).not.toHaveBeenCalled();
  });

  it("staggers multiple idle tasks and stops cleanly when cancelled", () => {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("window", {});

    const order: string[] = [];
    const cancel = scheduleStaggeredIdleTasks(
      [
        () => order.push("first"),
        () => order.push("second"),
        () => order.push("third"),
      ],
      { delayMs: 100, staggerMs: 400, fallbackDelayMs: 100 },
    );

    vi.advanceTimersByTime(199);
    expect(order).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(order).toEqual(["first"]);

    vi.advanceTimersByTime(499);
    expect(order).toEqual(["first"]);
    vi.advanceTimersByTime(1);
    expect(order).toEqual(["first", "second"]);

    cancel();
    vi.advanceTimersByTime(2000);
    expect(order).toEqual(["first", "second"]);
  });

  it("plans touch editor warmup kinds by recency, filter, and empty fallback", () => {
    expect(planTouchEditorWarmupKinds([])).toEqual(["note"]);
    expect(
      planTouchEditorWarmupKinds([
        { kind: "note", updatedAt: "2026-12-01T00:00:00.000Z" },
        { kind: "note", updatedAt: "2026-12-02T00:00:00.000Z" },
      ]),
    ).toEqual(["note"]);
    expect(
      planTouchEditorWarmupKinds([
        { kind: "note", updatedAt: "2026-12-01T00:00:00.000Z" },
        { kind: "slides", updatedAt: "2026-12-03T00:00:00.000Z" },
        { kind: "whiteboard", updatedAt: "2026-12-02T00:00:00.000Z" },
        { kind: "slides", updatedAt: "2026-11-30T00:00:00.000Z" },
      ]),
    ).toEqual(["slides", "whiteboard", "note"]);
    expect(
      planTouchEditorWarmupKinds(
        [{ kind: "note", updatedAt: "2026-12-01T00:00:00.000Z" }],
        "whiteboard",
      ),
    ).toEqual(["whiteboard"]);
  });
});
