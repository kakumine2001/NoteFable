import { describe, expect, it } from "vitest";
import {
  COMPACT_ORDER,
  REGULAR_ORDER,
  TOOLBAR_METRICS,
  toolbarWidth,
  whiteboardToolbarLayout,
} from "@/lib/whiteboard/toolbar-fit";

describe("whiteboardToolbarLayout", () => {
  it("keeps Equation out of both toolbar layouts and their overflow lists at every width", () => {
    expect(REGULAR_ORDER).not.toContain("equation");
    expect(COMPACT_ORDER).not.toContain("equation");
    for (let width = 320; width <= 1440; width++) {
      for (const hasAiSlot of [true, false]) {
        const { visible, folded } = whiteboardToolbarLayout(width, hasAiSlot);
        expect([...visible, ...folded]).not.toContain("equation");
      }
    }
  });

  it("fits within available width across narrow phone viewports without clipping More tools", () => {
    for (const width of [320, 360, 390, 430, 540, 639]) {
      for (const hasAiSlot of [true, false]) {
        const layout = whiteboardToolbarLayout(width, hasAiSlot);
        const room = width - TOOLBAR_METRICS.compactInset - (hasAiSlot ? TOOLBAR_METRICS.compactAiReserve : TOOLBAR_METRICS.compactInset);
        expect(layout.compact).toBe(true);
        expect(layout.tight).toBe(false);
        expect(layout.dividerBefore).toBe(-1);
        expect(toolbarWidth(layout.visible, true)).toBeLessThanOrEqual(room);
        // Every tool in COMPACT_ORDER appears in either visible or folded, with no duplicates or omissions.
        const combined = [...layout.visible, ...layout.folded];
        expect(combined).toHaveLength(COMPACT_ORDER.length);
        expect(new Set(combined)).toEqual(new Set(COMPACT_ORDER));
        // Visible and folded each preserve COMPACT_ORDER.
        expect(layout.visible).toEqual(COMPACT_ORDER.filter((id) => layout.visible.includes(id)));
        expect(layout.folded).toEqual(COMPACT_ORDER.filter((id) => layout.folded.includes(id)));
      }
    }
  });

  it("keeps core drawing tools visible at 360/390/430 with AI slot", () => {
    const at360 = whiteboardToolbarLayout(360, true);
    expect(at360.visible).toEqual(["hand", "select", "pen", "eraser", "text"]);
    expect(at360.folded).toContain("shapes");

    const at390 = whiteboardToolbarLayout(390, true);
    expect(at390.visible).toEqual(["hand", "select", "pen", "eraser", "shapes", "text"]);
    expect(at390.folded).toContain("sticky");

    const at430 = whiteboardToolbarLayout(430, true);
    expect(at430.visible).toEqual(["hand", "select", "pen", "highlighter", "eraser", "shapes", "text"]);
    expect(at430.folded).toContain("sticky");
  });

  it("uses tight alignment on medium screens when full toolbar would reach the AI slot", () => {
    const at700 = whiteboardToolbarLayout(700, true);
    expect(at700.compact).toBe(false);
    expect(at700.tight).toBe(true);
    expect(toolbarWidth(at700.visible, false)).toBeLessThanOrEqual(
      700 - TOOLBAR_METRICS.aiReserve - TOOLBAR_METRICS.regularInset,
    );
    expect(at700.dividerBefore).toBeGreaterThan(0);
  });

  it("shows every tool centered on wide desktop screens", () => {
    const at1440 = whiteboardToolbarLayout(1440, true);
    expect(at1440.compact).toBe(false);
    expect(at1440.tight).toBe(false);
    expect(at1440.visible).toEqual([...REGULAR_ORDER]);
    expect(at1440.folded).toEqual([]);
    expect(at1440.dividerBefore).toBe(6);

    const at1440Pill = whiteboardToolbarLayout(1440, true, true);
    expect(at1440Pill.compact).toBe(false);
    expect(at1440Pill.tight).toBe(false);
    expect(at1440Pill.visible).toEqual([...REGULAR_ORDER]);
  });

  it("reserves room for the desktop pill AI launcher without overlapping the toolbar", () => {
    const at1000 = whiteboardToolbarLayout(1000, true, true);
    expect(at1000.compact).toBe(false);
    expect(at1000.tight).toBe(true);
    expect(toolbarWidth(at1000.visible, false)).toBeLessThanOrEqual(
      1000 - TOOLBAR_METRICS.pillAiReserve - TOOLBAR_METRICS.regularInset,
    );

    const at540 = whiteboardToolbarLayout(540, true, true);
    expect(at540.compact).toBe(true);
    expect(at540.tight).toBe(false);
    expect(toolbarWidth(at540.visible, true)).toBeLessThanOrEqual(
      540 - TOOLBAR_METRICS.compactInset - TOOLBAR_METRICS.compactPillAiReserve,
    );
  });
});
