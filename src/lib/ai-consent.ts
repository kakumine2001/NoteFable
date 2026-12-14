import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { msg } from "@/lib/i18n/translate";

// Apple App Store Review Guideline 5.1.2(i): explicit opt-out signal sent by iOS before the user
// consents to third-party AI data sharing (or after revoking consent in Settings).
// - Native HTTP requests carry `X-NoteFable-AI-Consent: denied`.
// - Embedded WebView (/note-embed) carries cookie `notefable_ai_consent=denied`.
// When either is present, third-party AI routes return 403 and semantic-search OpenAI embeddings are skipped.
export const AI_CONSENT_HEADER = "x-notefable-ai-consent";
export const AI_CONSENT_COOKIE = "notefable_ai_consent";
export const AI_CONSENT_DENIED = "denied";
export const AI_CONSENT_REQUIRED_CODE = "ai_consent_required";

export function isThirdPartyAiOptedOutCookieHeader(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(";").some((part) => {
    const index = part.indexOf("=");
    if (index <= 0) return false;
    return part.slice(0, index).trim() === AI_CONSENT_COOKIE && part.slice(index + 1).trim() === AI_CONSENT_DENIED;
  });
}

export function isThirdPartyAiOptedOutRequest(request: Pick<Request, "headers">): boolean {
  if (request.headers.get(AI_CONSENT_HEADER) === AI_CONSENT_DENIED) return true;
  return isThirdPartyAiOptedOutCookieHeader(request.headers.get("cookie"));
}

/**
 * Checks the current Next.js request scope for an explicit third-party AI opt-out header or cookie.
 * Safe to call outside a request context (tests, CLI scripts) where it returns false.
 */
export async function isThirdPartyAiOptedOut(): Promise<boolean> {
  try {
    const reqHeaders = await headers();
    if (reqHeaders.get(AI_CONSENT_HEADER) === AI_CONSENT_DENIED) return true;
    if (isThirdPartyAiOptedOutCookieHeader(reqHeaders.get("cookie"))) return true;
  } catch {
    // Outside request context (tests or scripts).
  }
  try {
    const reqCookies = await cookies();
    if (reqCookies.get(AI_CONSENT_COOKIE)?.value === AI_CONSENT_DENIED) return true;
  } catch {
    // Outside request context.
  }
  return false;
}

export function aiConsentRequiredResponse(): NextResponse {
  return NextResponse.json(
    {
      error: msg("Allow third-party AI data sharing in Settings to use AI features."),
      code: AI_CONSENT_REQUIRED_CODE,
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}
