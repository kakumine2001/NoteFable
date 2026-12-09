import { describe, expect, it, vi } from "vitest";
import { composerHasDraft, createComposerTextStore } from "./composer-text-store";

describe("createComposerTextStore", () => {
  it("keeps the text and applies functional updates to the latest value", () => {
    const store = createComposerTextStore();
    expect(store.get()).toBe("");
    store.set("Hello");
    store.set((current) => `${current} world`);
    store.set((current) => `${current}!`);
    expect(store.get()).toBe("Hello world!");
  });

  it("notifies only when the text or focus actually changes", () => {
    const store = createComposerTextStore("draft");
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set("draft");
    store.set((current) => current);
    store.setFocused(false);
    expect(listener).not.toHaveBeenCalled();
    store.set("draft 2");
    store.setFocused(true);
    store.setFocused(true);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.isFocused()).toBe(true);
    unsubscribe();
    store.set("after");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("treats whitespace-only text as no draft", () => {
    const store = createComposerTextStore();
    expect(composerHasDraft(store)).toBe(false);
    store.set(" \n\t ");
    expect(composerHasDraft(store)).toBe(false);
    store.set(" a ");
    expect(composerHasDraft(store)).toBe(true);
  });

  it("lets a listener unsubscribe while being notified", () => {
    const store = createComposerTextStore();
    const calls: string[] = [];
    const unsubscribeFirst = store.subscribe(() => {
      calls.push("first");
      unsubscribeFirst();
    });
    store.subscribe(() => calls.push("second"));
    store.set("a");
    store.set("b");
    expect(calls).toEqual(["first", "second", "second"]);
  });
});
