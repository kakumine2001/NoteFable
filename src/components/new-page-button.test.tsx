import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const preloadPageEditor = vi.hoisted(() => vi.fn());
const hooks = vi.hoisted(() => ({ states: [] as unknown[] }));

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useEffect: vi.fn(),
    useId: () => "new-page-test-id",
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => [
      hooks.states.length ? hooks.states.shift() : (typeof initial === "function" ? (initial as () => unknown)() : initial),
      vi.fn(),
    ],
  };
});

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ t: (key: string) => key, tag: "en-US", locale: "ja" }),
}));

vi.mock("@/components/answer-actions", () => ({
  AnswerMenu: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/lib/preload-editor", () => ({
  preloadPageEditor,
}));

import { NewPageButton } from "./new-page-button";
import { NewPageButtons } from "./notes-home";

type AnyElement = ReactElement<Record<string, unknown>>;

function collectButtons(node: ReactNode): AnyElement[] {
  const found: AnyElement[] = [];
  const visit = (item: ReactNode) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) { item.forEach(visit); return; }
    const el = item as AnyElement;
    if (el.type === "button") found.push(el);
    visit(el.props?.children as ReactNode);
  };
  visit(node);
  return found;
}

describe("editor preload gating on NewPageButton and NewPageButtons", () => {
  beforeEach(() => {
    hooks.states = [];
    preloadPageEditor.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("skips focus and hover editor preloads on data-saver connections and skips focus preloads on touch devices", () => {
    const anchor = { left: 0, right: 40, top: 0, bottom: 40 } as DOMRect;
    const renderMenuItems = () => {
      hooks.states = [{ anchor, trigger: {} as HTMLButtonElement, focusLast: false }];
      const tree = NewPageButton({
        kinds: ["note", "whiteboard", "slides"],
        busy: false,
        onCreate: vi.fn(),
        className: "test-btn",
        label: "New",
        menuLabel: "New page",
        children: "New",
      });
      return collectButtons(tree).filter((b) => b.props.role === "menuitem");
    };

    // 1. Desktop with normal connection -> focus & mouse hover preload.
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("navigator", { onLine: true, connection: { saveData: false, effectiveType: "4g" } });
    const desktopItems = renderMenuItems();
    (desktopItems[0].props.onFocus as () => void)();
    (desktopItems[1].props.onPointerEnter as (e: { pointerType: string }) => void)({ pointerType: "mouse" });
    expect(preloadPageEditor).toHaveBeenCalledWith("note");
    expect(preloadPageEditor).toHaveBeenCalledWith("whiteboard");

    // 2. Touch device (normal connection) -> auto-focus on menu open does NOT eagerly preload.
    preloadPageEditor.mockClear();
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    const touchItems = renderMenuItems();
    (touchItems[0].props.onFocus as () => void)();
    (touchItems[0].props.onPointerEnter as (e: { pointerType: string }) => void)({ pointerType: "touch" });
    expect(preloadPageEditor).not.toHaveBeenCalled();

    // 3. Desktop with Data Saver ON -> neither focus nor hover preloads (both NewPageButton and NewPageButtons).
    preloadPageEditor.mockClear();
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("navigator", { onLine: true, connection: { saveData: true, effectiveType: "4g" } });
    const saverItems = renderMenuItems();
    (saverItems[0].props.onFocus as () => void)();
    (saverItems[0].props.onPointerEnter as (e: { pointerType: string }) => void)({ pointerType: "mouse" });

    const deckButtons = collectButtons(NewPageButtons({ kinds: ["note", "whiteboard"], busy: false, onCreate: vi.fn() }));
    (deckButtons[0].props.onFocus as () => void)();
    (deckButtons[1].props.onPointerEnter as (e: { pointerType: string }) => void)({ pointerType: "mouse" });

    const singleButtons = collectButtons(NewPageButtons({ kinds: ["note"], deck: false, busy: false, onCreate: vi.fn() }));
    (singleButtons[0].props.onFocus as () => void)();
    (singleButtons[0].props.onPointerEnter as (e: { pointerType: string }) => void)({ pointerType: "mouse" });

    expect(preloadPageEditor).not.toHaveBeenCalled();
  });
});
