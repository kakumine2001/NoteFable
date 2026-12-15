import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountSnapshot, resetAccountStore, saveProfile } from "@/lib/account-store";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import { AccountButton } from "./account-button";

const effects = vi.hoisted(() => ({
  signOut: vi.fn(), forgetLocale: vi.fn(), setPreference: vi.fn(), forgetIcon: vi.fn(), setIconAccount: vi.fn(),
  profile: vi.fn<(props: { onSave: (edit: { displayName: string }) => void; onUpload: (photo: Blob) => Promise<string> }) => void>(),
}));
vi.mock("next-auth/react", () => ({ signOut: effects.signOut }));
vi.mock("@/components/i18n-provider", () => ({
  forgetLocaleChoice: effects.forgetLocale,
  useI18n: () => ({ t: (key: string) => key, preference: "auto", locale: "en", setPreference: effects.setPreference }),
}));
vi.mock("@/components/sign-in-button", () => ({ SignInButton: () => null }));
vi.mock("@/components/user-avatar", () => ({ UserAvatar: () => null }));
vi.mock("@/lib/lazy-dialogs", async () => ({
  LazySettingsDialog: (await import("@/components/settings-dialog")).SettingsDialog, SETTINGS_INTENT_HANDLERS: {},
}));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: () => {}, afterSheetHistory: () => {} }));
vi.mock("@/components/language-menu", () => ({ LanguageMenuPanel: () => null, useLanguageMenuAnchor: () => ({}) }));
vi.mock("@/components/app-icon-settings", () => ({ AppIconSettings: () => null }));
vi.mock("@/components/theme-settings", () => ({ ThemeSettings: () => null }));
vi.mock("@/components/plan-settings", () => ({ PlanSettings: () => null }));
vi.mock("@/components/profile-settings", () => ({ ProfileSettings: effects.profile }));
vi.mock("@/lib/app-icon-sync", () => ({ forgetAccountAppIcon: effects.forgetIcon, setAppIconAccount: effects.setIconAccount }));
vi.mock("@/lib/workspace-page-list", () => ({ markWorkspacePageListMutated: vi.fn() }));

async function click(text: string) {
  const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === text);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

describe("account actions across tabs", () => {
  let root: Root;
  let active: string;
  let userId: string | undefined;
  let save: ReturnType<typeof deferred>;
  const remove = vi.fn<(init: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.resetAllMocks();
    const dom = parseHTML("<!doctype html><html><body><div id='container'></div></body></html>");
    Object.defineProperty(dom.window, "location", {
      value: { hostname: "example.test", href: "https://example.test/app", origin: "https://example.test", replace: vi.fn() },
      configurable: true,
    });
    Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: false }), configurable: true });
    Object.assign(dom.window.HTMLElement.prototype, { showModal(this: HTMLElement) { this.setAttribute("open", ""); } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    root = createRoot(document.querySelector("#container")!);

    active = "A";
    userId = "opaque-A";
    save = deferred();
    remove.mockResolvedValue(Response.json({ error: "Account changed" }, { status: 409 }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const user = {
        name: active, email: "same@example.test", googleName: active, image: null, icon: null,
        avatarUrl: null, displayName: null, locale: null,
      };
      if (url === "/api/custom-instructions") return Response.json({ instructions: "" });
      if (url !== "/api/account") throw new Error("Unexpected request");
      if (init?.method === "PATCH") {
        await save.wait;
        return Response.json({ user: { ...user, displayName: "edited" } });
      }
      if (init?.method === "DELETE") return remove(init);
      return Response.json({ configured: true, user, userId });
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetAccountStore();
    resetWebIdentityForTests();
    vi.unstubAllGlobals();
  });

  async function openAccount() {
    await act(async () => root.render(<AccountButton />));
    await act(async () => document.querySelector<HTMLButtonElement>(".profile-row")!.click());
    await click("Account");
  }

  async function switchAccount() {
    active = "B";
    userId = "opaque-B";
    await act(async () => {
      window.dispatchEvent(Object.assign(new window.Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    });
    expect(getAccountSnapshot().account?.user?.name).toBe("B");
    expect(document.querySelector("dialog")).toBeNull();
  }

  it.each(["Delete permanently", "Sign out"])("cancels %s when another tab switches accounts during a save", async (action) => {
    await openAccount();
    if (action === "Delete permanently") await click("Delete account");
    await act(async () => { void saveProfile({ displayName: "edited" }); });
    await click(action);
    expect(remove).not.toHaveBeenCalled();
    expect(effects.signOut).not.toHaveBeenCalled();

    await switchAccount();
    await act(async () => save.release());
    expect(remove).not.toHaveBeenCalled();
    expect(effects.signOut).not.toHaveBeenCalled();
    expect(effects.forgetLocale).not.toHaveBeenCalled();
    expect(effects.setIconAccount).not.toHaveBeenCalled();
  });

  it("never saves a late name or cropped photo from the previous account's dialog", async () => {
    await openAccount();
    const [oldProfile] = effects.profile.mock.calls.at(-1)!;
    await switchAccount();
    vi.mocked(fetch).mockClear();
    save.release();
    await act(async () => {
      oldProfile.onSave({ displayName: "A" });
      await oldProfile.onUpload(new Blob(["old photo"]));
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("deletes only with the confirmed opaque key after profile edits and handles a conflict without signing out", async () => {
    await openAccount();
    await click("Delete account");
    await act(async () => { void saveProfile({ displayName: "edited" }); });
    await click("Delete permanently");
    expect(remove).not.toHaveBeenCalled();
    await act(async () => save.release());
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedUserId: "opaque-A" }),
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Account changed");
    expect(effects.forgetLocale).not.toHaveBeenCalled();
    expect(effects.forgetIcon).not.toHaveBeenCalled();
    expect(window.location.replace).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "   "])("refuses deletion without an account key (%j) and leaves the dialog usable", async (missing) => {
    userId = missing;
    await openAccount();
    await click("Delete account");
    await click("Delete permanently");
    expect(remove).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Could not delete your account. Please try again.");
    await click("Cancel");
    await click("Sign out");
    expect(effects.signOut).toHaveBeenCalledTimes(1);
  });

  it("ignores a late successful deletion response once another account is active", async () => {
    const response = deferred();
    remove.mockImplementationOnce(async () => { await response.wait; return Response.json({ deleted: true }); });
    await openAccount();
    await click("Delete account");
    await click("Delete permanently");
    expect(remove).toHaveBeenCalledTimes(1);
    await switchAccount();
    await act(async () => response.release());
    expect(effects.forgetLocale).not.toHaveBeenCalled();
    expect(effects.forgetIcon).not.toHaveBeenCalled();
    expect(window.location.replace).not.toHaveBeenCalled();
  });

  it("cleans up and redirects when deletion succeeds for the same account", async () => {
    remove.mockResolvedValueOnce(Response.json({ deleted: true }));
    await openAccount();
    await click("Delete account");
    await click("Delete permanently");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(effects.forgetLocale).toHaveBeenCalledTimes(1);
    expect(effects.forgetIcon).toHaveBeenCalledTimes(1);
    expect(window.location.replace).toHaveBeenCalledTimes(1);
  });

  it("does not restore the old locale or icon account after a late sign-out failure", async () => {
    const response = deferred();
    effects.signOut.mockImplementationOnce(async () => { await response.wait; throw new Error("offline"); });
    await openAccount();
    await click("Sign out");
    expect(effects.signOut).toHaveBeenCalledTimes(1);
    await switchAccount();
    await act(async () => response.release());
    expect(effects.setPreference).not.toHaveBeenCalled();
    expect(effects.setIconAccount.mock.calls).toEqual([[false]]);
  });
});
