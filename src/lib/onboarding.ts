const SEEN_KEY = "notefable:onboarding-seen";
export const ONBOARDING_STEP_COUNT = 3;
export const OPEN_ONBOARDING_EVENT = "notefable:open-onboarding";

export function readOnboardingSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeOnboardingSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // The app still suppresses repeat opens for this visit.
  }
}

type OnboardingInput = {
  alreadySeen: boolean;
  sessionsLoaded: boolean;
  sessionsError: boolean;
  sessionCount: number;
  notesLoaded: boolean;
  notesError: boolean;
  noteCount: number;
  hasActiveSession: boolean;
  hasActivePage: boolean;
  hasDraft: boolean;
  hasOpenOverlay: boolean;
  hasInitialUrlTarget: boolean;
};

export function resolveOnboardingAutoAction(input: OnboardingInput) {
  if (input.alreadySeen) return "skip";
  if (!input.sessionsLoaded || input.sessionsError || !input.notesLoaded || input.notesError) return "wait";
  if (input.sessionCount > 0 || input.noteCount > 0) return "mark_seen";
  if (input.hasActiveSession || input.hasActivePage || input.hasDraft || input.hasOpenOverlay || input.hasInitialUrlTarget) return "skip";
  return "show";
}

export function clampOnboardingStep(step: number): number {
  return Math.max(0, Math.min(ONBOARDING_STEP_COUNT - 1, Math.trunc(step) || 0));
}

export function nextOnboardingStep(step: number): number {
  return clampOnboardingStep(step + 1);
}

export function prevOnboardingStep(step: number): number {
  return clampOnboardingStep(step - 1);
}
