import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampOnboardingStep,
  nextOnboardingStep,
  ONBOARDING_STEP_COUNT,
  prevOnboardingStep,
  readOnboardingSeen,
  resolveOnboardingAutoAction,
  writeOnboardingSeen,
} from "./onboarding";

const empty = {
  alreadySeen: false,
  sessionsLoaded: true,
  sessionsError: false,
  sessionCount: 0,
  notesLoaded: true,
  notesError: false,
  noteCount: 0,
  hasActiveSession: false,
  hasActivePage: false,
  hasDraft: false,
  hasOpenOverlay: false,
  hasInitialUrlTarget: false,
};

describe("automatic quick guide", () => {
  it("shows on a fresh, confirmed empty visit regardless of referrer", () => {
    expect(resolveOnboardingAutoAction(empty)).toBe("show");
  });

  it("skips a seen guide before loading or counting anything", () => {
    expect(resolveOnboardingAutoAction({ ...empty, alreadySeen: true, notesLoaded: false })).toBe("skip");
    expect(resolveOnboardingAutoAction({ ...empty, alreadySeen: true, sessionCount: 1 })).toBe("skip");
  });

  it.each([
    { sessionsLoaded: false },
    { sessionsError: true },
    { notesLoaded: false },
    { notesError: true },
  ])("waits for successful reads even with cached rows %o", (state) => {
    expect(resolveOnboardingAutoAction({ ...empty, ...state })).toBe("wait");
    expect(resolveOnboardingAutoAction({ ...empty, ...state, noteCount: 2, hasDraft: true })).toBe("wait");
  });

  it.each([{ sessionCount: 1 }, { noteCount: 1 }, { sessionCount: 2, noteCount: 3 }])(
    "remembers existing users even on a deep link %o", (counts) => {
      expect(resolveOnboardingAutoAction({ ...empty, ...counts, hasInitialUrlTarget: true })).toBe("mark_seen");
    },
  );

  it.each(["hasActiveSession", "hasActivePage", "hasDraft", "hasOpenOverlay", "hasInitialUrlTarget"] as const)(
    "does not interrupt or mark seen for %s", (key) => {
      expect(resolveOnboardingAutoAction({ ...empty, [key]: true })).toBe("skip");
    },
  );
});

describe("quick guide storage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("only recognizes the exact marker and writes it to this browser", () => {
    const getItem = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce("true").mockReturnValueOnce("1");
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem, setItem });
    expect(readOnboardingSeen()).toBe(false);
    expect(readOnboardingSeen()).toBe(false);
    writeOnboardingSeen();
    expect(setItem).toHaveBeenCalledWith("notefable:onboarding-seen", "1");
    expect(readOnboardingSeen()).toBe(true);
    expect(getItem).toHaveBeenCalledWith("notefable:onboarding-seen");
  });

  it("tolerates blocked storage and quota errors", () => {
    const fail = () => { throw new Error("storage blocked"); };
    vi.stubGlobal("localStorage", { getItem: fail, setItem: fail });
    expect(readOnboardingSeen()).toBe(false);
    expect(writeOnboardingSeen).not.toThrow();
  });

  it("works without browser storage", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(readOnboardingSeen()).toBe(false);
    expect(writeOnboardingSeen).not.toThrow();
  });
});

describe("quick guide paging", () => {
  it.each([[-1, 0], [0, 0], [1.9, 1], [2, 2], [3, 2], [Infinity, 2], [NaN, 0]])(
    "clamps %s to %s", (step, expected) => expect(clampOnboardingStep(step)).toBe(expected),
  );

  it("stays on the first and last step at the ends", () => {
    expect(ONBOARDING_STEP_COUNT).toBe(3);
    expect([0, 1, 2].map(nextOnboardingStep)).toEqual([1, 2, 2]);
    expect([0, 1, 2].map(prevOnboardingStep)).toEqual([0, 0, 1]);
  });
});
