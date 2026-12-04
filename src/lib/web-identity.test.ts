import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountIdentityKey,
  clearIdentityEstablished,
  consumeAuthRedirectPending,
  getIdentityRevision,
  hasEstablishedIdentity,
  IDENTITY_CHANGE_STORAGE_KEY,
  markAuthRedirectPending,
  markIdentityEstablished,
  notifyIdentityChanged,
  resetWebIdentityForTests,
  subscribeIdentityChange,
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

    // Repeated call is idempotent and does not re-notify.
    markIdentityEstablished(rev);
    expect(readySpy).toHaveBeenCalledTimes(1);

    clearIdentityEstablished();
    expect(hasEstablishedIdentity()).toBe(false);
    expect(readySpy).toHaveBeenCalledTimes(2);
    expect(cookieWrites).toEqual([]);

    // A stale response started before clearIdentityEstablished() cannot re-mark identity established.
    markIdentityEstablished(rev);
    expect(hasEstablishedIdentity()).toBe(false);
    expect(readySpy).toHaveBeenCalledTimes(2);
    unsub();
  });

  it("rejects stale markIdentityEstablished after a cross-tab storage auth event and notifies ready/change subscribers", () => {
    const { fakeWindow, localMap } = installFakeDom();
    const onChange = vi.fn();
    const onReady = vi.fn();
    const unsubChange = subscribeIdentityChange(onChange);
    const unsubReady = subscribeIdentityReady(onReady);

    const revBefore = getIdentityRevision();
    markIdentityEstablished(revBefore);
    onReady.mockClear();

    notifyIdentityChanged();
    expect(onChange).toHaveBeenLastCalledWith({ reloading: false });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(localMap.has(IDENTITY_CHANGE_STORAGE_KEY)).toBe(true);

    notifyIdentityChanged({ reloading: true });
    expect(onChange).toHaveBeenLastCalledWith({ reloading: true });
    expect(onChange).toHaveBeenCalledTimes(2);

    const prevToken = localMap.get(IDENTITY_CHANGE_STORAGE_KEY);
    notifyIdentityChanged({ crossTabOnly: true });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(localMap.get(IDENTITY_CHANGE_STORAGE_KEY)).not.toBe(prevToken);

    // Unrelated storage key does nothing.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: "other-key" }));
    expect(onChange).toHaveBeenCalledTimes(2);

    // Cross-tab auth change synchronously clears in-memory flag, bumps revision, and notifies subscribers.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ reloading: false });
    expect(hasEstablishedIdentity()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);

    // A slow in-flight /api/sessions started before the cross-tab sign-out cannot write established back.
    markIdentityEstablished(revBefore);
    expect(hasEstablishedIdentity()).toBe(false);

    // A new request started after the reset succeeds and establishes identity again.
    markIdentityEstablished(getIdentityRevision());
    expect(hasEstablishedIdentity()).toBe(true);

    unsubChange();
    unsubReady();
  });

  it("binds cross-tab storage listener even when only subscribeIdentityReady is used", () => {
    const { fakeWindow } = installFakeDom();
    const onReady = vi.fn();
    const unsub = subscribeIdentityReady(onReady);

    markIdentityEstablished(getIdentityRevision());
    onReady.mockClear();

    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(hasEstablishedIdentity()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("tracks one-shot OAuth redirect pending flag in sessionStorage", () => {
    installFakeDom();
    expect(consumeAuthRedirectPending()).toBe(false);
    markAuthRedirectPending();
    expect(consumeAuthRedirectPending()).toBe(true);
    expect(consumeAuthRedirectPending()).toBe(false);
  });

  it("derives stable account identity keys across profile edits and distinct keys across accounts", () => {
    expect(accountIdentityKey(null)).toBeNull();
    expect(accountIdentityKey({ user: null })).toBe("anonymous");
    expect(accountIdentityKey({ user: { email: "a@example.com", googleName: "Alice" } }))
      .toBe("user:account:a@example.com");
    expect(accountIdentityKey({ user: { email: "b@example.com", googleName: "Bob" } }))
      .not.toBe(accountIdentityKey({ user: { email: "a@example.com", googleName: "Alice" } }));
    expect(accountIdentityKey({ user: { appleProfile: true, email: null, googleName: null } }))
      .toBe("user:apple:");
  });
});
