import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebAppleChallenge, WEB_APPLE_COOKIE } from "@/lib/web-apple-login";

const mocks = vi.hoisted(() => ({
  clientId: vi.fn<() => string | null>(() => "com.kakumine.notefable.web"),
  exchangeAppleCode: vi.fn(),
  saveAppleAccount: vi.fn(),
  encodeSessionCookie: vi.fn(),
  attachSessionCookie: vi.fn(),
}));

vi.mock("@/lib/apple-identity-config", () => ({ appleWebClientId: mocks.clientId }));
vi.mock("@/lib/native-apple-login", () => ({
  exchangeAppleCode: mocks.exchangeAppleCode,
  saveAppleAccount: mocks.saveAppleAccount,
}));
vi.mock("@/lib/native-google-login", () => ({
  encodeSessionCookie: mocks.encodeSessionCookie,
  attachSessionCookie: mocks.attachSessionCookie,
  isSecureRequest: () => true,
}));

import { POST } from "./route";

function postCallback(fields: Record<string, string>, cookieValue?: string) {
  const body = new URLSearchParams(fields);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookieValue) headers.cookie = `${WEB_APPLE_COOKIE}=${cookieValue}`;
  return new NextRequest("https://app.notefable.com/api/auth/apple/callback", {
    method: "POST",
    headers,
    body: body.toString(),
  });
}

describe("POST /api/auth/apple/callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SECRET", "test-auth-secret-for-callback");
    mocks.clientId.mockReturnValue("com.kakumine.notefable.web");
    mocks.encodeSessionCookie.mockResolvedValue({ name: "__Secure-authjs.session-token", value: "jwt-val", maxAge: 3600 });
    mocks.attachSessionCookie.mockImplementation((_req, res) => res);
    mocks.saveAppleAccount.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("redirects with error and clears cookie when state mismatches", async () => {
    const { cookieValue } = createWebAppleChallenge({ returnTo: "/app", deviceId: "dev-1" });
    const res = await POST(postCallback({ state: "wrong-state", code: "abc" }, cookieValue));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://app.notefable.com/?apple_auth_error=failed");
    expect(res.cookies.get(WEB_APPLE_COOKIE)?.value).toBe("");
    expect(mocks.exchangeAppleCode).not.toHaveBeenCalled();
  });

  it("redirects cleanly to returnTo without error when user cancels", async () => {
    const { state, cookieValue } = createWebAppleChallenge({ returnTo: "/app?c=42", deviceId: "dev-1" });
    const res = await POST(postCallback({ state, error: "user_cancelled_authorize" }, cookieValue));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://app.notefable.com/app?c=42");
    expect(mocks.exchangeAppleCode).not.toHaveBeenCalled();
  });

  it("exchanges code with web Services ID, preserves anonymous deviceId, and attaches session cookie", async () => {
    const now = Date.now();
    const { state, nonce, cookieValue } = createWebAppleChallenge({ returnTo: "/app?c=9", deviceId: "dev-9", now });
    const identity = {
      appleSub: "apple-sub-1",
      appleRefreshToken: "enc-refresh",
      name: "Mine Kaku",
      email: "mine@example.com",
      appleAuthorizedAt: new Date(now + 1000),
    };
    mocks.exchangeAppleCode.mockResolvedValueOnce(identity);

    const res = await POST(
      postCallback(
        {
          state,
          code: "apple-auth-code",
          user: JSON.stringify({ name: { firstName: "Mine", lastName: "Kaku" } }),
        },
        cookieValue,
      ),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://app.notefable.com/app?c=9");
    expect(mocks.exchangeAppleCode).toHaveBeenCalledWith("apple-auth-code", nonce, "Mine Kaku", {
      clientId: "com.kakumine.notefable.web",
      redirectUri: "https://app.notefable.com/api/auth/apple/callback",
    });
    expect(mocks.saveAppleAccount).toHaveBeenCalledWith(identity, now, "dev-9");
    expect(mocks.attachSessionCookie).toHaveBeenCalledOnce();
  });
});
