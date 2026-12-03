import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountIdentityKey,
  clearIdentityEstablished,
  consumeAuthRedirectPending,
  hasEstablishedIdentity,
  IDENTITY_CHANGE_STORAGE_KEY,
  IDENTITY_READY_COOKIE,
  markAuthRedirectPending,
  markIdentityEstablished,
  notifyIdentityChanged,
  resetWebIdentityForTests,
  subscribeIdentityChange,
  subscribeIdentityReady,
} from "./web-identity";

function installFakeDom({ protocol = "https:", initialCookie = "" } = {}) {
  const cookies = new Map<string, string>();
  if (initialCookie) {
    for (const part of initialCookie.split("; ")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies.set(part.slice(0, idx), part.slice(idx + 1));
    }
  }
  const cookieWrites: string[] = [];
  const fakeDocument = {
    get cookie() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(raw: string) {
      cookieWrites.push(raw);
      const [pair, ...attrs] = raw.split("; ");
      const idx = pair.indexOf("=");
      if (idx <= 0) return;
      const name = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (attrs.some((a) => a.toLowerCase() === "max-age=0")) cookies.delete(name);
      else cookies.set(name, value);
    },
  };
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    location: { protocol },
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

  it("tracks established identity via memory and host-only cookie, and clears it on sign-out", () => {
    const { cookieWrites } = installFakeDom();
    const readySpy = vi.fn();
    const unsub = subscribeIdentityReady(readySpy);

    expect(hasEstablishedIdentity()).toBe(false);

    markIdentityEstablished();
    expect(hasEstablishedIdentity()).toBe(true);
    expect(readySpy).toHaveBeenCalledTimes(1);
    expect(cookieWrites.at(-1)).toContain(`${IDENTITY_READY_COOKIE}=1`);
    expect(cookieWrites.at(-1)).toContain("Secure");
    expect(cookieWrites.at(-1)).not.toContain("Domain=");

    clearIdentityEstablished();
    expect(hasEstablishedIdentity()).toBe(false);
    expect(readySpy).toHaveBeenCalledTimes(2);
    expect(cookieWrites.at(-1)).toContain("Max-Age=0");
    unsub();
  });

  it("recognizes returning visitors from the existing identity-ready cookie", () => {
    installFakeDom({ initialCookie: `other=foo; ${IDENTITY_READY_COOKIE}=1` });
    expect(hasEstablishedIdentity()).toBe(true);
  });

  it("broadcasts identity changes locally and reacts to cross-tab storage events", () => {
    const { fakeWindow, localMap } = installFakeDom();
    const onChange = vi.fn();
    const onReady = vi.fn();
    const unsubChange = subscribeIdentityChange(onChange);
    const unsubReady = subscribeIdentityReady(onReady);

    markIdentityEstablished();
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
    const unrelated = Object.assign(new Event("storage"), { key: "other-key" });
    fakeWindow.dispatchEvent(unrelated);
    expect(onChange).toHaveBeenCalledTimes(2);

    // Cross-tab auth change drops in-memory established flag and notifies subscribers.
    clearIdentityEstablished();
    markIdentityEstablished();
    // Simulate another tab having cleared the cookie before firing storage event.
    document.cookie = `${IDENTITY_READY_COOKIE}=; Path=/; Max-Age=0`;
    onReady.mockClear();
    const authEvent = Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY });
    fakeWindow.dispatchEvent(authEvent);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ reloading: false });
    expect(hasEstablishedIdentity()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);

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
