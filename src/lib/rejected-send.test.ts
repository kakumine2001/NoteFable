import { describe, expect, it } from "vitest";
import { RejectedSendError, sendErrorFrom, shouldRestoreSend } from "./rejected-send";
import { UsageLimitError } from "./usage-plans";

describe("failed sends", () => {
  const limit = { code: "usage_limit", error: "limit", tier: "guest", kind: "chat" };
  it.each([false, undefined])("preserves a guest prompt from both server versions (%s)", (turnStored) => {
    const error = sendErrorFrom(429, turnStored === undefined ? limit : { ...limit, turnStored }, "fallback");
    expect(error).toBeInstanceOf(UsageLimitError);
    expect(shouldRestoreSend(error)).toBe(true);
  });
  it.each([true, null, "false"])("keeps the failed bubble if the send may have been stored (%s)", (turnStored) => {
    expect(shouldRestoreSend(sendErrorFrom(429, { ...limit, turnStored }, "fallback"))).toBe(false);
  });
  it("distinguishes a missing session from a missing attached page", () => {
    const error = sendErrorFrom(404, { turnStored: false, code: "session_not_found" }, "fallback");
    expect(error).toBeInstanceOf(RejectedSendError);
    expect(error).toMatchObject({ sessionGone: true, message: "fallback" });
    expect(sendErrorFrom(404, { turnStored: false, error: "Page not found." }, "fallback")).toMatchObject({ sessionGone: false });
  });
  it("restores only an explicit rejection on validation or server errors", () => {
    for (const status of [400, 403, 500]) {
      expect(shouldRestoreSend(sendErrorFrom(status, { turnStored: false }, "failed"))).toBe(true);
      expect(shouldRestoreSend(sendErrorFrom(status, {}, "failed"))).toBe(false);
    }
    expect(shouldRestoreSend(new TypeError("network"))).toBe(false);
  });
});
