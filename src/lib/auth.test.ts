import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  session: { updateMany: vi.fn() },
  chatProject: { updateMany: vi.fn() },
  notePage: { updateMany: vi.fn() },
  noteRevision: { updateMany: vi.fn() },
  noteProposal: { updateMany: vi.fn() },
  noteCoverAsset: { updateMany: vi.fn() },
  user: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  },
}));
const cookieStore = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
const session = vi.hoisted(() => ({ value: null as unknown, configured: true, emailConfigured: true, authCalls: vi.fn() }));
vi.mock("@/lib/apple-identity-config", () => ({ isAppleLoginConfigured: () => true }));
const deleted = vi.hoisted(() => ({ isDeletedLogin: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("next/headers", () => ({ cookies: async () => cookieStore }));
vi.mock("@/lib/deleted-accounts", () => deleted);
vi.mock("@/lib/google-auth", () => ({
  isGoogleLoginConfigured: () => session.configured,
  isEmailLoginConfigured: () => session.emailConfigured,
  isAccountLoginConfigured: () => session.configured || session.emailConfigured,
  verifiedAccountSession: async () => {
    session.authCalls();
    return session.value;
  },
  auth: async () => {
    session.authCalls();
    return session.value;
  },
}));

import { findAccountForDeletion, getOrCreateUser, resolveAccountSession as readAccount } from "@/lib/auth";
const resolveAccountSession = () => readAccount(new Request("http://localhost/api/account"));

const google = { user: { id: "g-1", email: "a@example.com", name: "A", image: null } };

function signedCookie(deviceId: string) {
  const sig = createHmac("sha256", "test-secret").update(deviceId).digest("base64url");
  return { value: `${deviceId}.${sig}` };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("getOrCreateUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.COOKIE_SECRET = "test-secret";
    cookieStore.get.mockReturnValue(undefined);
    session.value = null;
    session.configured = true;
    session.emailConfigured = true;
    prismaMock.user.upsert.mockResolvedValue({ id: "device-user", googleSub: null });
    prismaMock.user.create.mockResolvedValue({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(false);
  });

  it("does not re-create a deleted Google account from a session issued before the deletion", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { ...google, signedInAt: 100 };
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(true);
    const user = await getOrCreateUser();
    expect(deleted.isDeletedLogin).toHaveBeenCalledWith({ kind: "google", sub: "g-1" }, 100);
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("does not re-create a deleted email account from an old session", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { loginEmail: "B@Example.com" };
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(true);
    const user = await getOrCreateUser();
    expect(deleted.isDeletedLogin).toHaveBeenCalledWith({ kind: "email", email: "b@example.com" }, null);
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("does not let a pre-deletion session into an account that was re-created later", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { ...google, signedInAt: 100 };
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ id: "recreated", email: "a@example.com", name: "A", image: null })
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(true);
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
  });

  it("does not let a pre-deletion email session into a re-created account", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { loginEmail: "b@example.com" };
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ id: "recreated", verifiedEmail: "b@example.com" })
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(true);
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
  });

  it("resolves an Apple session against its stable subject with parallel deletion check", async () => {
    session.value = { appleSub: "apple-user", signedInAt: 100 };
    const userDeferred = deferred<unknown>();
    const deletedDeferred = deferred<boolean>();
    prismaMock.user.findUnique.mockReturnValueOnce(userDeferred.promise);
    deleted.isDeletedLogin.mockReturnValueOnce(deletedDeferred.promise);

    const pending = getOrCreateUser();
    // Both queries must be dispatched in parallel before either deferred resolves.
    await vi.waitFor(() => {
      expect(prismaMock.user.findUnique).toHaveBeenCalledWith({ where: { appleSub: "apple-user" } });
      expect(deleted.isDeletedLogin).toHaveBeenCalledWith({ kind: "apple", sub: "apple-user" }, 100);
    });

    userDeferred.resolve({ id: "apple-owner", appleSub: "apple-user" });
    deletedDeferred.resolve(false);
    expect((await pending).id).toBe("apple-owner");
  });

  it("does not expose an Apple-linked device row after sign-out", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-apple"));
    prismaMock.user.findUnique.mockResolvedValue({ id: "apple-owner", googleSub: null, appleSub: "apple-user" });
    prismaMock.user.create.mockResolvedValue({ id: "new-device", googleSub: null, verifiedEmail: null, appleSub: null });
    expect((await getOrCreateUser()).id).toBe("new-device");
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
    expect(cookieStore.set).toHaveBeenCalled();
  });

  it("does not re-create or enter a deleted Apple account from a session cookie, even if re-created later", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { appleSub: "apple-user", signedInAt: 100 };
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ id: "recreated-apple", appleSub: "apple-user" })
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    deleted.isDeletedLogin.mockResolvedValue(true);
    expect((await getOrCreateUser()).id).toBe("device-user");
    expect(deleted.isDeletedLogin).toHaveBeenCalledWith({ kind: "apple", sub: "apple-user" }, 100);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("rejects an Apple session cookie issued at or before appleRevokedAt", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    session.value = { appleSub: "apple-user", signedInAt: 100 };
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ id: "apple-owner", appleSub: "apple-user", appleRevokedAt: new Date(100_000) })
      .mockResolvedValueOnce({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    expect((await getOrCreateUser()).id).toBe("device-user");
  });

  it("uses findUnique fast path without upsert for an existing anonymous device cookie", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-1"));
    prismaMock.user.findUnique.mockResolvedValue({ id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null });
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { deviceId: "dev-1" } });
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("creates a fresh anonymous row directly when no device cookie exists", async () => {
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
    expect(cookieStore.set).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.create).toHaveBeenCalledExactlyOnceWith({ data: { deviceId: expect.any(String) } });
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it("handles concurrent first creation for an existing device cookie via P2002 fallback", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-race"));
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "winner-anon", googleSub: null, verifiedEmail: null, appleSub: null });
    prismaMock.user.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));

    const user = await getOrCreateUser();
    expect(user.id).toBe("winner-anon");
    expect(prismaMock.user.create).toHaveBeenCalledExactlyOnceWith({ data: { deviceId: "dev-race" } });
    expect(prismaMock.user.findUnique).toHaveBeenCalledTimes(2);
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it("rotates to a fresh anonymous user if the concurrent P2002 winner is already linked to an account", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-race"));
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "linked-winner", googleSub: "g-1", verifiedEmail: null, appleSub: null });
    prismaMock.user.create
      .mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
      .mockResolvedValueOnce({ id: "fresh-anon", googleSub: null, verifiedEmail: null, appleSub: null });

    const user = await getOrCreateUser();
    expect(user.id).toBe("fresh-anon");
    expect(cookieStore.set).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.create).toHaveBeenCalledTimes(2);
  });

  it("uses the device user when Google login is not configured", async () => {
    session.configured = false;
    session.emailConfigured = false;
    session.value = google;
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
  });

  it("returns the existing account user on another device", async () => {
    session.value = google;
    prismaMock.user.findUnique.mockResolvedValue({
      id: "account-user", email: "a@example.com", name: "A", image: null,
    });
    const user = await getOrCreateUser();
    expect(user.id).toBe("account-user");
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
  });

  it("claims the current device data on the first Google login", async () => {
    session.value = google;
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ id: "device-user", googleSub: "g-1" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null },
      data: expect.objectContaining({ googleSub: "g-1" }),
    });
  });

  it("creates a new user when the device already belongs to another Google account", async () => {
    session.value = google;
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.user.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.user.create.mockResolvedValue({ id: "new-user" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("new-user");
    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ googleSub: "g-1" }),
    });
  });

  it("does not expose a Google-linked device row after sign-out", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-google"));
    prismaMock.user.findUnique.mockResolvedValue({ id: "linked-user", googleSub: "g-1", verifiedEmail: null, appleSub: null });
    prismaMock.user.create.mockResolvedValue({ id: "fresh-anonymous", googleSub: null, verifiedEmail: null, appleSub: null });
    const user = await getOrCreateUser();
    expect(user.id).toBe("fresh-anonymous");
    expect(cookieStore.set).toHaveBeenCalled();
    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: { deviceId: expect.any(String) },
    });
  });

  it("returns the winning row when a concurrent first login hits the unique key", async () => {
    session.value = google;
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "winner" });
    prismaMock.user.updateMany.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    const user = await getOrCreateUser();
    expect(user.id).toBe("winner");
  });

  it("records Google's verified email so an email sign-in finds the same user", async () => {
    session.value = { ...google, googleEmailVerified: true };
    prismaMock.user.findUnique.mockResolvedValueOnce({
      id: "account-user", googleSub: "g-1", verifiedEmail: null, email: "a@example.com", name: "A", image: null,
    });
    prismaMock.user.update.mockResolvedValue({ id: "account-user" });
    await getOrCreateUser();
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: "account-user" },
      data: expect.objectContaining({ verifiedEmail: "a@example.com" }),
    });
  });

  it("does not record an unverified Google email", async () => {
    session.value = { ...google, googleEmailVerified: false };
    prismaMock.user.findUnique.mockResolvedValueOnce({
      id: "account-user", googleSub: "g-1", verifiedEmail: null, email: "a@example.com", name: "A", image: null,
    });
    await getOrCreateUser();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("links a first Google login to the user who signed in by email with the same verified address", async () => {
    session.value = { ...google, googleEmailVerified: true };
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "email-user", googleSub: null, verifiedEmail: "a@example.com" });
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ id: "email-user", googleSub: "g-1" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("email-user");
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "email-user", googleSub: null },
      data: expect.objectContaining({ googleSub: "g-1" }),
    });
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it("never links an unverified Google email to an email user", async () => {
    session.value = { ...google, googleEmailVerified: false };
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ id: "device-user" });
    await getOrCreateUser();
    expect(prismaMock.user.findUnique).not.toHaveBeenCalledWith({ where: { verifiedEmail: "a@example.com" } });
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null },
      data: expect.not.objectContaining({ verifiedEmail: expect.anything() }),
    });
  });

  it("an email sign-in returns the user who already has that address", async () => {
    session.value = { loginEmail: "A@Example.com" };
    prismaMock.user.findUnique.mockResolvedValue({ id: "google-user", googleSub: "g-1", verifiedEmail: "a@example.com" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("google-user");
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith({ where: { verifiedEmail: "a@example.com" } });
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it("a first email sign-in claims the current device data", async () => {
    session.value = { loginEmail: "a@example.com" };
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ id: "device-user", verifiedEmail: "a@example.com" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null },
      data: { verifiedEmail: "a@example.com", email: "a@example.com" },
    });
  });

  it("ignores an email session when email sign-in is turned off", async () => {
    session.emailConfigured = false;
    session.value = { loginEmail: "a@example.com" };
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
  });

  it("does not expose an email-linked device row after sign-out", async () => {
    cookieStore.get.mockReturnValue(signedCookie("dev-email"));
    prismaMock.user.findUnique.mockResolvedValue({ id: "linked-user", googleSub: null, verifiedEmail: "a@example.com", appleSub: null });
    prismaMock.user.create.mockResolvedValue({ id: "fresh-anonymous", googleSub: null, verifiedEmail: null, appleSub: null });
    const user = await getOrCreateUser();
    expect(user.id).toBe("fresh-anonymous");
  });

  it("signs in a Google account whose verified email belongs to another Google user, without taking the email", async () => {
    session.value = { ...google, googleEmailVerified: true };
    prismaMock.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "other", googleSub: "g-old", verifiedEmail: "a@example.com" });
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ id: "device-user", googleSub: "g-1" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("device-user");
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "device-user", googleSub: null, verifiedEmail: null, appleSub: null },
      data: expect.not.objectContaining({ verifiedEmail: expect.anything() }),
    });
  });
  it("keeps the Google user separate when an email-only user already holds the address", async () => {
    session.value = { ...google, googleEmailVerified: true };
    prismaMock.user.findUnique.mockResolvedValueOnce({
      id: "google-user", googleSub: "g-1", verifiedEmail: null, email: "a@example.com", name: "A", image: null,
    });
    prismaMock.user.update
      .mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
      .mockResolvedValueOnce({ id: "google-user" });
    const user = await getOrCreateUser();
    expect(user.id).toBe("google-user");
    expect(prismaMock.user.update).toHaveBeenLastCalledWith({
      where: { id: "google-user" },
      data: { email: "a@example.com", name: "A", image: null },
    });
  });
});

describe("findAccountForDeletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.configured = true;
    session.emailConfigured = true;
    deleted.isDeletedLogin.mockResolvedValue(false);
  });

  it.each([
    [google, { googleSub: "g-1" }],
    [{ loginEmail: "A@Example.com" }, { verifiedEmail: "a@example.com" }],
    [{ appleSub: "apple-1" }, { appleSub: "apple-1" }],
  ])("only looks up an existing account for %o, without claiming device data or syncing a new profile", async (login, where) => {
    session.value = login;
    const row = { id: "current", ...where };
    prismaMock.user.findUnique.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    expect(await findAccountForDeletion()).toEqual(row);
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(await findAccountForDeletion()).toBeNull();
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
    expect(prismaMock.user.create).not.toHaveBeenCalled();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("checks the deletion mark after picking the target, even if the same email was registered again", async () => {
    session.value = { loginEmail: "a@example.com", signedInAt: 100 };
    const lookup = deferred<unknown>();
    prismaMock.user.findUnique.mockReturnValueOnce(lookup.promise);
    const pending = findAccountForDeletion();
    await vi.waitFor(() => expect(prismaMock.user.findUnique).toHaveBeenCalledOnce());
    expect(deleted.isDeletedLogin).not.toHaveBeenCalled();
    deleted.isDeletedLogin.mockResolvedValueOnce(true);
    lookup.resolve({ id: "recreated", verifiedEmail: "a@example.com" });
    expect(await pending).toBeNull();
    expect(deleted.isDeletedLogin).toHaveBeenCalledWith(expect.objectContaining({ kind: "email", email: "a@example.com" }), 100);
  });

  it("refuses a revoked Apple session and a signed-out request", async () => {
    session.value = { appleSub: "apple-1", signedInAt: 100 };
    prismaMock.user.findUnique.mockResolvedValueOnce({ appleSub: "apple-1", appleRevokedAt: new Date(100_000) });
    expect(await findAccountForDeletion()).toBeNull();
    session.value = null;
    expect(await findAccountForDeletion()).toBeNull();
    expect(prismaMock.user.findUnique).toHaveBeenCalledTimes(1);
  });
});

describe("resolveAccountSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.COOKIE_SECRET = "test-secret";
    cookieStore.get.mockReturnValue(undefined);
    session.value = null;
    session.configured = true;
    session.emailConfigured = true;
    deleted.isDeletedLogin.mockResolvedValue(false);
  });

  it("distinguishes an unavailable session reader from a verified guest for the account endpoint", async () => {
    session.authCalls.mockImplementationOnce(() => { throw new Error("session temporarily unavailable"); });
    await expect(resolveAccountSession()).rejects.toThrow("session temporarily unavailable");
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("parses Auth.js JWT once and resolves an Apple session with a single parallel DB check", async () => {
    session.value = { appleSub: "apple-1", signedInAt: 200 };
    const appleRow = { id: "u-apple", appleSub: "apple-1", googleSub: null, verifiedEmail: null, name: "Taro", email: "taro@privaterelay.appleid.com", appleRevokedAt: null };
    prismaMock.user.findUnique.mockResolvedValue(appleRow);

    const resolved = await resolveAccountSession();
    expect(resolved).toEqual({
      status: "signed_in",
      profile: { name: "Taro", email: "taro@privaterelay.appleid.com", image: null, appleProfile: true },
      user: appleRow,
    });
    expect(session.authCalls).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { appleSub: "apple-1" } });
    expect(deleted.isDeletedLogin).toHaveBeenCalledExactlyOnceWith({ kind: "apple", sub: "apple-1" }, 200);
  });

  it("returns signed_out for a deleted or revoked Apple session without touching anonymousUser", async () => {
    session.value = { appleSub: "apple-1", signedInAt: 100 };
    prismaMock.user.findUnique.mockResolvedValue({ id: "u-apple", appleSub: "apple-1", name: "Taro", email: null });
    deleted.isDeletedLogin.mockResolvedValueOnce(true);
    expect(await resolveAccountSession()).toEqual({ status: "signed_out" });
    expect(prismaMock.user.create).not.toHaveBeenCalled();

    prismaMock.user.findUnique.mockResolvedValueOnce({ id: "u-apple", appleSub: "apple-1", appleRevokedAt: new Date(150_000) });
    expect(await resolveAccountSession()).toEqual({ status: "signed_out" });
  });

  it("parses Auth.js JWT once for Google and returns deleted without creating an anonymous user", async () => {
    session.value = { ...google, signedInAt: 100 };
    prismaMock.user.findUnique.mockResolvedValue(null);
    deleted.isDeletedLogin.mockResolvedValue(true);

    expect(await resolveAccountSession()).toEqual({ status: "deleted" });
    expect(session.authCalls).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it("keeps the Google JWT profile with user: null when the database read fails", async () => {
    session.value = { ...google, signedInAt: 100 };
    prismaMock.user.findUnique.mockRejectedValue(new Error("db down"));

    expect(await resolveAccountSession()).toEqual({
      status: "signed_in",
      profile: { name: "A", email: "a@example.com", image: null },
      user: null,
    });
    expect(session.authCalls).toHaveBeenCalledTimes(1);
  });
});
