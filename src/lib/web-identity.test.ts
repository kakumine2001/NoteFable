import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeAuthRedirectPending,
  getIdentityRevision,
  hasEstablishedIdentity,
  IDENTITY_CHANGE_STORAGE_KEY,
  markAuthRedirectPending,
  markIdentityEstablished,
  notifyOtherTabsIdentityChanged,
  resetWebIdentityForTests,
  subscribeCrossTabIdentityChange,
  subscribeIdentityReady,
} from "./web-identity";

function installFakeDom() {
  const cookieWrites: string[] = [];
  const fakeDocument = {
    get cookie() {
      return "";
    },
    set cookie(raw: string) {
      cookieWrites.push(raw);
    },
  };
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    addEventListener: (type: string, cb: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (event: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (event: Event) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event);
      return true;
    },
  };
  const localMap = new Map<string, string>();
  const sessionMap = new Map<string, string>();
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => localMap.get(k) ?? null,
    setItem: (k: string, v: string) => { localMap.set(k, v); },
    removeItem: (k: string) => { localMap.delete(k); },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => sessionMap.get(k) ?? null,
    setItem: (k: string, v: string) => { sessionMap.set(k, v); },
    removeItem: (k: string) => { sessionMap.delete(k); },
  });
  return { fakeWindow, cookieWrites, localMap, sessionMap };
}

describe("web-identity", () => {
  beforeEach(() => {
    resetWebIdentityForTests();
  });

  afterEach(() => {
    resetWebIdentityForTests();
    vi.unstubAllGlobals();
  });

  it("tracks established identity strictly in memory without writing any cookie", () => {
    const { cookieWrites } = installFakeDom();
    const readySpy = vi.fn();
    const unsub = subscribeIdentityReady(readySpy);

    expect(hasEstablishedIdentity()).toBe(false);

    const rev = getIdentityRevision();
    markIdentityEstablished(rev);
    expect(hasEstablishedIdentity()).toBe(true);
    expect(readySpy).toHaveBeenCalledTimes(1);
    expect(cookieWrites).toEqual([]);

    // Repeated call is idempotent.
    markIdentityEstablished(rev);
    expect(readySpy).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("broadcasts cross-tab auth changes via localStorage, clears established state on storage events, and rejects stale revisions", () => {
    const { fakeWindow, localMap } = installFakeDom();
    const onCrossTab = vi.fn();
    const onReady = vi.fn();
    const unsubChange = subscribeCrossTabIdentityChange(onCrossTab);
    const unsubReady = subscribeIdentityReady(onReady);

    const revBefore = getIdentityRevision();
    markIdentityEstablished(revBefore);
    onReady.mockClear();

    // notifyOtherTabsIdentityChanged writes localStorage without invoking same-tab listeners.
    notifyOtherTabsIdentityChanged();
    expect(onCrossTab).not.toHaveBeenCalled();
    expect(localMap.has(IDENTITY_CHANGE_STORAGE_KEY)).toBe(true);

    // Unrelated storage key does nothing.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: "other-key" }));
    expect(onCrossTab).not.toHaveBeenCalled();

    // Cross-tab storage event clears in-memory flag, bumps revision, and notifies listeners.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(onCrossTab).toHaveBeenCalledTimes(1);
    expect(hasEstablishedIdentity()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);

    // A stale response started before the cross-tab auth change cannot write established back.
    markIdentityEstablished(revBefore);
    expect(hasEstablishedIdentity()).toBe(false);

    // A fresh request started after the event can establish identity again.
    markIdentityEstablished(getIdentityRevision());
    expect(hasEstablishedIdentity()).toBe(true);

    unsubChange();
    unsubReady();
  });

  it("tracks one-shot OAuth redirect pending flag in sessionStorage", () => {
    installFakeDom();
    expect(consumeAuthRedirectPending()).toBe(false);
    markAuthRedirectPending();
    expect(consumeAuthRedirectPending()).toBe(true);
    expect(consumeAuthRedirectPending()).toBe(false);
  });
});
