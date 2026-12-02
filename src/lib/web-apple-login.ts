import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { optionalEnv } from "@/lib/env";

export const WEB_APPLE_COOKIE = "notefable_web_apple_auth";
export const WEB_APPLE_MAX_AGE = 600;
export const APPLE_AUTHORIZE_URL = "https://appleid.apple.com/auth/authorize";

export type WebAppleChallenge = {
  state: string;
  nonce: string;
  returnTo: string;
  deviceId: string | null;
  timestamp: number;
};

function sign(encoded: string) {
  const secret = optionalEnv("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET is not configured.");
  return createHmac("sha256", secret).update(`web-apple-auth:${encoded}`).digest("base64url");
}

export function sanitizeReturnTo(value: string | null | undefined): string {
  if (!value || value.length > 1024 || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    const parsed = new URL(value, "https://notefable.local");
    return parsed.origin === "https://notefable.local" ? value : "/";
  } catch {
    return "/";
  }
}

export function createWebAppleChallenge(options: { returnTo: string; deviceId: string | null; now?: number }) {
  const state = randomBytes(18).toString("base64url");
  const nonce = randomBytes(18).toString("base64url");
  const payload: WebAppleChallenge = {
    state,
    nonce,
    returnTo: sanitizeReturnTo(options.returnTo),
    deviceId: options.deviceId,
    timestamp: options.now ?? Date.now(),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return { state, nonce, cookieValue: `${encoded}.${sign(encoded)}` };
}

export function readWebAppleChallenge(cookieValue: string | undefined, now = Date.now()): WebAppleChallenge | null {
  const [encoded, signature, ...rest] = (cookieValue ?? "").split(".");
  if (!encoded || !signature || rest.length) return null;

  const expected = Buffer.from(sign(encoded));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      typeof parsed.state !== "string" || !parsed.state
      || typeof parsed.nonce !== "string" || !parsed.nonce
      || typeof parsed.returnTo !== "string"
      || (parsed.deviceId !== null && typeof parsed.deviceId !== "string")
      || typeof parsed.timestamp !== "number" || !Number.isFinite(parsed.timestamp)
    ) {
      return null;
    }
    const age = now - parsed.timestamp;
    if (age < -60_000 || age > WEB_APPLE_MAX_AGE * 1000) return null;
    return {
      state: parsed.state,
      nonce: parsed.nonce,
      returnTo: sanitizeReturnTo(parsed.returnTo),
      deviceId: parsed.deviceId,
      timestamp: parsed.timestamp,
    };
  } catch {
    return null;
  }
}

export function matchesChallengeState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseAppleUserName(rawUser: string | null | undefined): string | null {
  if (!rawUser || rawUser.length > 4096) return null;
  try {
    const parsed = JSON.parse(rawUser) as { name?: { firstName?: unknown; lastName?: unknown } };
    const first = typeof parsed?.name?.firstName === "string" ? parsed.name.firstName.trim() : "";
    const last = typeof parsed?.name?.lastName === "string" ? parsed.name.lastName.trim() : "";
    const combined = [first, last].filter(Boolean).join(" ").slice(0, 100);
    return combined || null;
  } catch {
    return null;
  }
}

export function buildAppleAuthorizeUrl(options: { clientId: string; redirectUri: string; state: string; nonce: string }) {
  const url = new URL(APPLE_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("response_mode", "form_post");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("scope", "name email");
  url.searchParams.set("state", options.state);
  url.searchParams.set("nonce", options.nonce);
  return url;
}

export function withAppleAuthError(returnTo: string): string {
  const safe = sanitizeReturnTo(returnTo);
  const url = new URL(safe, "https://notefable.local");
  url.searchParams.set("apple_auth_error", "failed");
  return `${url.pathname}${url.search}`;
}
