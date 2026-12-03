import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAppleAuthorizeUrl,
  createWebAppleChallenge,
  matchesChallengeState,
  parseAppleUserName,
  readWebAppleChallenge,
  sanitizeReturnTo,
  WEB_APPLE_MAX_AGE,
  withAppleAuthError,
} from "@/lib/web-apple-login";

describe("web-apple-login helpers", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "test-auth-secret-for-web-apple");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sanitizes returnTo to prevent open redirects", () => {
    expect(sanitizeReturnTo("/")).toBe("/");
    expect(sanitizeReturnTo("/app?c=123")).toBe("/app?c=123");
    expect(sanitizeReturnTo(null)).toBe("/");
    expect(sanitizeReturnTo("")).toBe("/");
    expect(sanitizeReturnTo("https://evil.com")).toBe("/");
    expect(sanitizeReturnTo("//evil.com/path")).toBe("/");
    expect(sanitizeReturnTo("/\\evil.com")).toBe("/");
    expect(sanitizeReturnTo("/app\r\nSet-Cookie: a=b")).toBe("/");
    expect(sanitizeReturnTo(`/${"a".repeat(1025)}`)).toBe("/");
  });

  it("creates, reads, and expires signed web Apple challenges", () => {
    const now = 1_700_000_000_000;
    const { state, nonce, cookieValue } = createWebAppleChallenge({
      returnTo: "/app?c=abc",
      deviceId: "dev-123",
      now,
    });
    expect(readWebAppleChallenge(cookieValue, now + 5_000)).toEqual({
      state,
      nonce,
      returnTo: "/app?c=abc",
      deviceId: "dev-123",
      timestamp: now,
    });
    expect(matchesChallengeState(state, state)).toBe(true);
    expect(matchesChallengeState(state, `${state}x`)).toBe(false);
    // Tampered signature
    expect(readWebAppleChallenge(`${cookieValue}a`, now + 5_000)).toBeNull();
    // Expired
    expect(readWebAppleChallenge(cookieValue, now + (WEB_APPLE_MAX_AGE + 1) * 1000)).toBeNull();
  });

  it("parses first-time Apple user JSON name safely", () => {
    expect(parseAppleUserName(JSON.stringify({ name: { firstName: "Mine", lastName: "Kaku" } }))).toBe("Mine Kaku");
    expect(parseAppleUserName(JSON.stringify({ name: { firstName: "  Mine  " } }))).toBe("Mine");
    expect(parseAppleUserName(JSON.stringify({ name: {} }))).toBeNull();
    expect(parseAppleUserName("not-json")).toBeNull();
    expect(parseAppleUserName(null)).toBeNull();
  });

  it("builds Apple authorize URL with form_post and appends error query safely", () => {
    const url = buildAppleAuthorizeUrl({
      clientId: "com.kakumine.notefable.web",
      redirectUri: "https://app.notefable.com/api/auth/apple/callback",
      state: "st-1",
      nonce: "nc-1",
    });
    expect(url.origin).toBe("https://appleid.apple.com");
    expect(url.pathname).toBe("/auth/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("response_mode")).toBe("form_post");
    expect(url.searchParams.get("scope")).toBe("name email");
    expect(url.searchParams.get("client_id")).toBe("com.kakumine.notefable.web");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.notefable.com/api/auth/apple/callback");
    expect(withAppleAuthError("/app?c=1")).toBe("/app?c=1&apple_auth_error=failed");
    expect(withAppleAuthError("//evil.com")).toBe("/?apple_auth_error=failed");
  });
});
