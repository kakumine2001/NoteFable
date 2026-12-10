import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAccountLocaleDelegate, resetDirectLocaleChain, saveLocaleIfSignedIn, takeDirectLocaleChain } from "./account-locale-save";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("account-locale-save (standalone without account-store)", () => {
  beforeEach(() => {
    registerAccountLocaleDelegate(null);
    resetDirectLocaleChain();
  });

  afterEach(() => {
    registerAccountLocaleDelegate(null);
    resetDirectLocaleChain();
    vi.unstubAllGlobals();
  });

  it("serializes direct PATCH /api/account calls without loading account-store", async () => {
    const calls: unknown[] = [];
    const gates: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      await new Promise<void>((resolve) => gates.push(resolve));
      return new Response("{}", { status: 200 });
    }));

    const first = saveLocaleIfSignedIn("ja");
    const second = saveLocaleIfSignedIn("auto");
    await tick();
    expect(calls).toEqual([{ locale: "ja" }]);

    gates.shift()?.();
    await expect(first).resolves.toBe("");
    await tick();
    expect(calls).toEqual([{ locale: "ja" }, { locale: null }]);

    gates.shift()?.();
    await expect(second).resolves.toBe("");
  });

  it("ignores 401/404 and returns an error message on server or network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: "Save rejected" }, { status: 500 }))
      .mockRejectedValueOnce(new Error("offline")));

    await expect(saveLocaleIfSignedIn("ja")).resolves.toBe("");
    await expect(saveLocaleIfSignedIn("ja")).resolves.toBe("");
    await expect(saveLocaleIfSignedIn("ja")).resolves.toBe("Save rejected");
    await expect(saveLocaleIfSignedIn("ja")).resolves.toBe("Could not save.");
  });

  it("hands off an in-flight direct chain when account-store initializes later", async () => {
    let release!: () => void;
    vi.stubGlobal("fetch", vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return new Response("{}", { status: 200 });
    }));

    const pending = saveLocaleIfSignedIn("ja");
    const handoff = takeDirectLocaleChain();
    let settledAfter = false;
    void handoff.then(() => { settledAfter = true; });
    await tick();
    expect(settledAfter).toBe(false);

    release();
    await pending;
    await handoff;
    expect(settledAfter).toBe(true);
  });
});
