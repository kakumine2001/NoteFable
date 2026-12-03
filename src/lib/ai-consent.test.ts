import { describe, expect, it } from "vitest";
import {
  AI_CONSENT_COOKIE,
  AI_CONSENT_DENIED,
  AI_CONSENT_HEADER,
  AI_CONSENT_REQUIRED_CODE,
  aiConsentRequiredResponse,
  isThirdPartyAiOptedOutCookieHeader,
  isThirdPartyAiOptedOutRequest,
} from "@/lib/ai-consent";

describe("third-party AI consent opt-out", () => {
  it("detects explicit header opt-out", () => {
    const denied = new Request("https://app.notefable.com/api/chat", {
      method: "POST",
      headers: { [AI_CONSENT_HEADER]: AI_CONSENT_DENIED },
    });
    const allowed = new Request("https://app.notefable.com/api/chat", { method: "POST" });
    const other = new Request("https://app.notefable.com/api/chat", {
      method: "POST",
      headers: { [AI_CONSENT_HEADER]: "granted" },
    });
    expect(isThirdPartyAiOptedOutRequest(denied)).toBe(true);
    expect(isThirdPartyAiOptedOutRequest(allowed)).toBe(false);
    expect(isThirdPartyAiOptedOutRequest(other)).toBe(false);
  });

  it("detects explicit cookie opt-out alongside other cookies", () => {
    expect(isThirdPartyAiOptedOutCookieHeader(`notefable_device=abc; ${AI_CONSENT_COOKIE}=${AI_CONSENT_DENIED}; foo=bar`)).toBe(true);
    expect(isThirdPartyAiOptedOutCookieHeader(`${AI_CONSENT_COOKIE}=granted`)).toBe(false);
    expect(isThirdPartyAiOptedOutCookieHeader(`other_${AI_CONSENT_COOKIE}=${AI_CONSENT_DENIED}`)).toBe(false);
    expect(isThirdPartyAiOptedOutCookieHeader(null)).toBe(false);

    const request = new Request("https://app.notefable.com/api/chat", {
      method: "POST",
      headers: { cookie: `notefable_device=xyz; ${AI_CONSENT_COOKIE}=${AI_CONSENT_DENIED}` },
    });
    expect(isThirdPartyAiOptedOutRequest(request)).toBe(true);
  });

  it("returns 403 with ai_consent_required code and no-store cache header", async () => {
    const response = aiConsentRequiredResponse();
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "Allow third-party AI data sharing in Settings to use AI features.",
      code: AI_CONSENT_REQUIRED_CODE,
    });
  });
});
