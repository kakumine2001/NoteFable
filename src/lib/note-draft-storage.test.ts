import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftEntries, NoteDraftStorage, storedDraft } from "./note-draft-storage";
import { draftFingerprint } from "./leave-page-save";

function memory() {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, raw: string) => { map.set(key, raw); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memory());
  vi.stubGlobal("sessionStorage", memory());
});
afterEach(() => vi.unstubAllGlobals());

describe.each(["notefable:page-draft:v1:n1", "notefable:canvas-draft:v1:n1"])("competing drafts for %s", (primary) => {
  it("keeps a conflicting backup through another tab's subsequent edits and saves", () => {
    const first = new NoteDraftStorage(primary);
    const other = new NoteDraftStorage(primary);
    first.write("v1");
    first.clear();
    other.write("conflicted draft");
    first.write("v2");
    first.write("v2 plus");
    expect(storedDraft(primary)).toBe("v2 plus");
    expect(first.fingerprint()).toBe(draftFingerprint("v2 plus"));
    first.clear();
    vi.stubGlobal("sessionStorage", memory());
    expect(storedDraft(primary)).toBe("conflicted draft");
    new NoteDraftStorage(primary, draftEntries(primary).next().value).clear();
    expect(storedDraft(primary)).toBeNull();
  });

  it("recovers the second draft when the original tab's reply arrives and the second tab is closed", () => {
    const a = new NoteDraftStorage(primary);
    const b = new NoteDraftStorage(primary);
    a.write("sent");
    b.write("not sent");
    a.clear();
    vi.stubGlobal("sessionStorage", undefined);
    expect(storedDraft(primary)).toBe("not sent");
    const recovered = new NoteDraftStorage(primary, draftEntries(primary).next().value);
    recovered.write("continued");
    expect(storedDraft(primary)).toBe("continued");
    recovered.clear();
    expect(localStorage.length).toBe(0);
  });

  it("never cleans another writer's replacement, even after another edit", () => {
    localStorage.setItem(primary, "from earlier");
    const a = new NoteDraftStorage(primary, draftEntries(primary).next().value);
    localStorage.setItem(primary, "from elsewhere");
    a.clear();
    expect(storedDraft(primary)).toBe("from elsewhere");
    a.write("another");
    localStorage.setItem(primary + "0", "other page");
    expect(storedDraft(primary)).toBe("another");
    a.clear();
    expect(storedDraft(primary)).toBe("from elsewhere");
    expect(localStorage.getItem(primary + "0")).toBe("other page");
  });

  it("distinguishes an unbacked send from its superseded disk copy", () => {
    const slot = new NoteDraftStorage(primary);
    const previous = JSON.stringify({ title: "Older edit" });
    slot.write(previous);
    const newer = { title: "Current" };
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("Full"); });
    expect(() => slot.write(JSON.stringify(newer))).toThrow("Full");
    expect(slot.leaveFingerprints(newer)).toEqual({
      draftFingerprint: draftFingerprint(JSON.stringify(newer)),
      supersededFingerprint: draftFingerprint(previous),
    });
    slot.write(JSON.stringify(newer));
    expect(slot.leaveFingerprints(newer)).toEqual({ draftFingerprint: draftFingerprint(JSON.stringify(newer)) });
  });
});
