import { describe, expect, it } from "vitest";
import { EMPTY_EDIT_STATE, normalizeEditLink, parseEditBarInset, parseEditCommand, sameEditState, siblingMoveTarget, dispatchEditCommand, registerEditTarget } from "@/lib/note-edit-bridge";

describe("parseEditCommand", () => {
  it("accepts known commands as objects or JSON", () => {
    expect(parseEditCommand({ action: "mark", mark: "bold" })).toEqual({ action: "mark", mark: "bold" });
    expect(parseEditCommand('{"action":"undo"}')).toEqual({ action: "undo" });
    expect(parseEditCommand({ action: "turnInto", key: "heading_2" })).toEqual({ action: "turnInto", key: "heading_2" });
    expect(parseEditCommand({ action: "link", url: " https://a.example " })).toEqual({ action: "link", url: "https://a.example" });
    expect(parseEditCommand({ action: "color", kind: "background", color: "yellow" })).toEqual({ action: "color", kind: "background", color: "yellow" });
    expect(parseEditCommand({ action: "blocks", op: "moveUp" })).toEqual({ action: "blocks", op: "moveUp" });
  });
  it("rejects unknown or malformed commands", () => {
    for (const bad of [null, 3, "{", { action: "eval" }, { action: "mark", mark: "blink" }, { action: "insert", key: "a b" },
      { action: "color", kind: "border", color: "red" }, { action: "color", kind: "text", color: "#fff" }, { action: "blocks", op: "explode" },
      { action: "link", url: "x".repeat(2001) }, { action: "link" }]) {
      expect(parseEditCommand(bad)).toBeNull();
    }
  });
  it("drops extra fields", () => {
    expect(parseEditCommand({ action: "undo", extra: 1 })).toEqual({ action: "undo" });
  });
});

describe("normalizeEditLink", () => {
  it("adds https and keeps http, https and mailto", () => {
    expect(normalizeEditLink("example.com/a")).toBe("https://example.com/a");
    expect(normalizeEditLink("http://example.com")).toBe("http://example.com/");
    expect(normalizeEditLink("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(normalizeEditLink("example.com:8080/docs")).toBe("https://example.com:8080/docs");
    expect(normalizeEditLink("localhost:3000")).toBe("https://localhost:3000/");
    expect(normalizeEditLink("ftp://example.com")).toBeNull();
  });
  it("rejects scripts and empty input", () => {
    expect(normalizeEditLink("javascript:alert(1)")).toBeNull();
    expect(normalizeEditLink("data:text/html,x")).toBeNull();
    expect(normalizeEditLink("  ")).toBeNull();
  });
});

describe("sameEditState", () => {
  it("compares every field including marks", () => {
    expect(sameEditState(EMPTY_EDIT_STATE, { ...EMPTY_EDIT_STATE })).toBe(true);
    expect(sameEditState(EMPTY_EDIT_STATE, { ...EMPTY_EDIT_STATE, marks: ["bold"] })).toBe(false);
    expect(sameEditState({ ...EMPTY_EDIT_STATE, marks: ["bold"] }, { ...EMPTY_EDIT_STATE, marks: ["italic"] })).toBe(false);
    expect(sameEditState(EMPTY_EDIT_STATE, { ...EMPTY_EDIT_STATE, context: "caret" })).toBe(false);
    expect(sameEditState(EMPTY_EDIT_STATE, { ...EMPTY_EDIT_STATE, canUndo: true })).toBe(false);
  });
});

describe("parseEditBarInset", () => {
  it("rounds, clamps and rejects bad values", () => {
    expect(parseEditBarInset(56.4)).toBe(56);
    expect(parseEditBarInset("60")).toBe(60);
    expect(parseEditBarInset(9999)).toBe(400);
    expect(parseEditBarInset(-1)).toBeNull();
    expect(parseEditBarInset("x")).toBeNull();
  });
});

describe("siblingMoveTarget", () => {
  type Node = { id: string; children: Node[] };
  const block = (id: string, children: Node[] = []): Node => ({ id, children });
  const doc = [block("a"), block("b", [block("b1"), block("b2")]), block("c"), block("d")];
  it("moves a run among its siblings", () => {
    expect(siblingMoveTarget(doc, ["b"], "up")).toEqual({ referenceId: "a", placement: "before" });
    expect(siblingMoveTarget(doc, ["b", "c"], "down")).toEqual({ referenceId: "d", placement: "after" });
    expect(siblingMoveTarget(doc, ["b2"], "up")).toEqual({ referenceId: "b1", placement: "before" });
  });
  it("returns null at the edges, for gaps and for unknown ids", () => {
    expect(siblingMoveTarget(doc, ["a"], "up")).toBeNull();
    expect(siblingMoveTarget(doc, ["d"], "down")).toBeNull();
    expect(siblingMoveTarget(doc, ["a", "c"], "down")).toBeNull();
    expect(siblingMoveTarget(doc, ["b1", "c"], "down")).toBeNull();
    expect(siblingMoveTarget(doc, ["zz"], "up")).toBeNull();
    expect(siblingMoveTarget(doc, [], "up")).toBeNull();
  });
});

describe("edit target registry", () => {
  it("delivers to the registered target only while registered", () => {
    const seen: string[] = [];
    expect(dispatchEditCommand({ action: "undo" })).toBe(false);
    const off = registerEditTarget((command) => seen.push(command.action));
    expect(dispatchEditCommand({ action: "redo" })).toBe(true);
    off();
    expect(dispatchEditCommand({ action: "undo" })).toBe(false);
    expect(seen).toEqual(["redo"]);
  });
});

describe("edit bar inset store", () => {
  it("notifies subscribers only on change", async () => {
    const { currentEditBarInset, setEditBarInset, subscribeEditBarInset } = await import("@/lib/note-edit-bridge");
    const seen: number[] = [];
    const off = subscribeEditBarInset((inset) => seen.push(inset));
    setEditBarInset(60);
    setEditBarInset(60);
    setEditBarInset(0);
    off();
    setEditBarInset(30);
    expect(seen).toEqual([60, 0]);
    expect(currentEditBarInset()).toBe(30);
    setEditBarInset(0);
  });
});

describe("ai panel state", () => {
  it("tracks open and end-side overlap state and dispatches only on transitions", async () => {
    const { AI_PANEL_EVENT, isAiPanelCoveringEnd, isAiPanelOpen, setAiPanelOpen } = await import("@/lib/note-edit-bridge");
    const events: string[] = [];
    const prevWindow = globalThis.window;
    globalThis.window = {
      dispatchEvent: (event: Event) => { events.push(event.type); return true; },
    } as unknown as Window & typeof globalThis;
    try {
      setAiPanelOpen(false);
      expect(isAiPanelOpen()).toBe(false);
      expect(isAiPanelCoveringEnd()).toBe(false);
      setAiPanelOpen(true);
      setAiPanelOpen(true, true);
      expect(isAiPanelOpen()).toBe(true);
      expect(isAiPanelCoveringEnd()).toBe(true);
      setAiPanelOpen(true, false);
      expect(isAiPanelOpen()).toBe(true);
      expect(isAiPanelCoveringEnd()).toBe(false);
      setAiPanelOpen(false, true);
      expect(isAiPanelOpen()).toBe(false);
      expect(isAiPanelCoveringEnd()).toBe(false);
      expect(events).toEqual([AI_PANEL_EVENT, AI_PANEL_EVENT, AI_PANEL_EVENT]);
    } finally {
      setAiPanelOpen(false);
      globalThis.window = prevWindow;
    }
  });
});
