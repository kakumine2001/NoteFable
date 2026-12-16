import { describe, expect, it, vi } from "vitest";
import type { Account, Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { authCallbacks, verifiedAccountSession } from "@/lib/google-auth";

// next-auth 本体は vitest の Node ESM 解決で読み込めないため、コールバックだけを検証する。
const sessionAction = vi.hoisted(() => vi.fn());
vi.mock("next-auth", () => ({
  default: () => ({ handlers: { GET: sessionAction }, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock("next-auth/providers/google", () => ({ default: {} }));

const google = { provider: "google", providerAccountId: "109876543210" } as Account;

it("does not interpret an Auth.js error as a guest or reuse the incoming request path", async () => {
  const request = new Request("https://app.example.test/api/account?q=1", { headers: { cookie: "demo=one" } });
  sessionAction.mockResolvedValueOnce(Response.json({ message: "configuration error" }, { status: 500 }));
  await expect(verifiedAccountSession(request)).rejects.toThrow("Session lookup failed");
  expect(sessionAction.mock.calls[0][0].url).toBe("https://app.example.test/api/auth/session");
  expect(sessionAction.mock.calls[0][0].headers.get("cookie")).toBe("demo=one");
  sessionAction.mockResolvedValueOnce(Response.json(null));
  expect(await verifiedAccountSession(request)).toBeNull();
});

it("reads the secure session when TLS terminates at the proxy", async () => {
  const cookie = "__Secure-authjs.session-token.0=sample";
  const request = new Request("http://app.example.test/api/account", { headers: { cookie, "x-forwarded-proto": "https" } });
  sessionAction.mockResolvedValueOnce(Response.json({ user: { id: "verified" } }));
  expect(await verifiedAccountSession(request)).toEqual({ user: { id: "verified" } });
  const forwarded = sessionAction.mock.lastCall![0] as Request;
  expect(forwarded.url).toBe("https://app.example.test/api/auth/session");
  expect(forwarded.headers.get("cookie")).toBe(cookie);
});

describe("authCallbacks", () => {
  it("stores the Google account id on sign-in, not the per-login token.sub", () => {
    const token = authCallbacks.jwt({ token: { sub: "random-per-login" } as JWT, account: google });
    expect(token.googleSub).toBe("109876543210");
  });

  it("keeps the stored id on later requests", () => {
    const token = authCallbacks.jwt({ token: { googleSub: "109876543210" } as JWT, account: null });
    expect(token.googleSub).toBe("109876543210");
  });

  it("preserves the original sign-in millisecond across token refresh and session reads", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_798_000_000_123);
    try {
      const token = authCallbacks.jwt({ token: {}, account: google });
      clock.mockReturnValue(1_798_000_000_989);
      const refreshed = authCallbacks.jwt({ token, account: null });
      const session = authCallbacks.session({ token: refreshed, session: { user: { id: "" } } as Session });
      expect(session.signedInAt).toBe(1_798_000_000.123);
    } finally {
      clock.mockRestore();
    }
  });

  it("exposes the Google account id as session.user?.id", () => {
    const session = authCallbacks.session({
      session: { user: { id: "", email: "a@example.com" } } as Session,
      token: { sub: "random-per-login", googleSub: "109876543210" } as JWT,
    });
    expect(session.user?.id).toBe("109876543210");
  });

  it("does not use token.sub when no Google id is stored", () => {
    const session = authCallbacks.session({
      session: { user: { id: "" } } as Session,
      token: { sub: "random-per-login" } as JWT,
    });
    expect(session.user?.id).toBe("");
  });
});
