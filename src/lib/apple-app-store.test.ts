import {
  APIError,
  APIException,
  AutoRenewStatus,
  Environment,
  Status,
  VerificationException,
  VerificationStatus,
} from "@apple/app-store-server-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applePlanStatus,
  claimApplePurchase,
  prepareApplePurchase,
  refreshAppleBillingOwner,
  releaseApplePurchase,
  syncAppleNotification,
  syncApplePurchase,
} from "@/lib/apple-app-store";
import { subscriptionAction } from "@/lib/subscription-state";
import { resolveSubscription } from "@/lib/subscription-conflict";
import { usageTier } from "@/lib/usage-limits";

const mockUsers = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
}));

const mockAppleLocks = vi.hoisted(() => ({
  withAppleBillingLocks: vi.fn(),
}));

const otherProviders = vi.hoisted(() => ({ stripe: vi.fn(), play: vi.fn() }));
vi.mock("@/lib/billing", () => ({ currentStripeSubscription: otherProviders.stripe }));
vi.mock("@/lib/google-play-billing", () => ({ currentPlayStatus: otherProviders.play }));

const mockAppleLib = vi.hoisted(() => {
  const byEnv = {
    Production: {
      getAllSubscriptionStatuses: vi.fn(),
      verifyAndDecodeTransaction: vi.fn(),
      verifyAndDecodeRenewalInfo: vi.fn(),
      verifyAndDecodeNotification: vi.fn(),
    },
    Sandbox: {
      getAllSubscriptionStatuses: vi.fn(),
      verifyAndDecodeTransaction: vi.fn(),
      verifyAndDecodeRenewalInfo: vi.fn(),
      verifyAndDecodeNotification: vi.fn(),
    },
  };
  return { byEnv };
});

vi.mock("@apple/app-store-server-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@apple/app-store-server-library")>();
  class MockAppStoreServerAPIClient {
    private env: "Production" | "Sandbox";
    constructor(_key: string, _keyId: string, _issuerId: string, _bundleId: string, environment: "Production" | "Sandbox") {
      this.env = environment;
    }
    getAllSubscriptionStatuses(originalId: string) {
      return mockAppleLib.byEnv[this.env].getAllSubscriptionStatuses(originalId);
    }
  }
  class MockSignedDataVerifier {
    private env: "Production" | "Sandbox";
    constructor(_roots: Buffer[], _online: boolean, environment: "Production" | "Sandbox") {
      this.env = environment;
    }
    verifyAndDecodeTransaction(jws: string) {
      return mockAppleLib.byEnv[this.env].verifyAndDecodeTransaction(jws);
    }
    verifyAndDecodeRenewalInfo(jws: string) {
      return mockAppleLib.byEnv[this.env].verifyAndDecodeRenewalInfo(jws);
    }
    verifyAndDecodeNotification(jws: string) {
      return mockAppleLib.byEnv[this.env].verifyAndDecodeNotification(jws);
    }
  }
  return {
    ...actual,
    AppStoreServerAPIClient: MockAppStoreServerAPIClient,
    SignedDataVerifier: MockSignedDataVerifier,
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: { user: mockUsers }, databaseSchema: "public" }));

vi.mock("@/lib/subscription-state", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/subscription-state")>(),
  withUserBillingLock: async (_id: string, run: (tx: { user: typeof mockUsers }) => Promise<unknown>) => run({ user: mockUsers }),
  withAppleBillingLocks: (
    originalId: string,
    environment: "Production" | "Sandbox",
    userId: string,
    run: (tx: { user: typeof mockUsers }, previousUserId: string | null) => Promise<unknown>,
  ) => mockAppleLocks.withAppleBillingLocks(originalId, environment, userId, run),
}));

const PRODUCT_ID = "com.kakumine.notefable.pro.monthly";
const ACCOUNT_TOKEN = "be5a8eb3-eed9-43bf-b63a-f719539a6c09";
const end = new Date("2026-12-01T00:00:00Z");
const futureEnd = Date.now() + 30 * 24 * 60 * 60 * 1000;
const pastStart = Date.now() - 60 * 1000;

function stubAppleEnv() {
  vi.stubEnv("APP_STORE_PRODUCT_ID", PRODUCT_ID);
  vi.stubEnv("APP_STORE_APP_ID", "6838566116");
  vi.stubEnv("APP_STORE_IAP_ISSUER_ID", "issuer-id");
  vi.stubEnv("APP_STORE_IAP_KEY_ID", "key-id");
  vi.stubEnv("APP_STORE_IAP_KEY_P8_B64", Buffer.from("fake-key").toString("base64"));
  vi.stubEnv("APP_STORE_ROOT_CA_G3_B64", Buffer.from("fake-root").toString("base64"));
}

function setupSubscriptionApi(env: "Production" | "Sandbox", originalId: string, token = ACCOUNT_TOKEN) {
  mockAppleLib.byEnv[env].getAllSubscriptionStatuses.mockResolvedValue({
    data: [{
      lastTransactions: [{
        originalTransactionId: originalId,
        status: Status.ACTIVE,
        signedTransactionInfo: `signed-tx-${env}-${originalId}`,
        signedRenewalInfo: `signed-renewal-${env}-${originalId}`,
      }],
    }],
  });
  mockAppleLib.byEnv[env].verifyAndDecodeRenewalInfo.mockResolvedValue({
    originalTransactionId: originalId,
    autoRenewStatus: AutoRenewStatus.ON,
  });
  return {
    productId: PRODUCT_ID,
    originalTransactionId: originalId,
    appAccountToken: token,
    purchaseDate: pastStart,
    expiresDate: futureEnd,
  };
}

describe("App Store entitlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppleLocks.withAppleBillingLocks.mockImplementation(
      async (
        _originalId: string,
        _environment: "Production" | "Sandbox",
        _userId: string,
        run: (tx: { user: typeof mockUsers }, previousUserId: string | null) => Promise<unknown>,
      ) => run({ user: mockUsers }, null),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("verifies a Production purchase without touching Sandbox and stores appleOriginalTransactionId", async () => {
    stubAppleEnv();
    const txPayload = setupSubscriptionApi("Production", "10000001");
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValue(txPayload);
    mockUsers.findUnique
      .mockResolvedValueOnce({ id: "user-1", appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-1",
        subscriptionProvider: null,
        subscriptionStatus: null,
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: null,
        appleSandboxOriginalTransactionId: null,
        applePurchaseHoldUntil: null,
      });

    const res = await claimApplePurchase("user-1", "jws-prod");
    expect(res).toBe("subscribed");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).toHaveBeenCalledWith("10000001");
    expect(mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction).not.toHaveBeenCalled();
    expect(mockAppleLocks.withAppleBillingLocks).toHaveBeenCalledWith("10000001", Environment.PRODUCTION, "user-1", expect.any(Function));
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-1" },
      data: expect.objectContaining({
        subscriptionProvider: "apple",
        appleOriginalTransactionId: "10000001",
        plan: "PRO",
      }),
    }));
  });

  it("falls back to Sandbox on INVALID_ENVIRONMENT and preserves any lapsed Production binding", async () => {
    stubAppleEnv();
    const txPayload = setupSubscriptionApi("Sandbox", "20000001");
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockRejectedValueOnce(
      new VerificationException(VerificationStatus.INVALID_ENVIRONMENT),
    );
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction.mockResolvedValue(txPayload);
    mockUsers.findUnique
      .mockResolvedValueOnce({ id: "user-1", appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-1",
        subscriptionProvider: "apple",
        subscriptionStatus: "canceled",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: "10000099",
        appleSandboxOriginalTransactionId: null,
        applePurchaseHoldUntil: null,
      });

    const res = await claimApplePurchase("user-1", "jws-sandbox");
    expect(res).toBe("subscribed");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000001");
    expect(mockAppleLocks.withAppleBillingLocks).toHaveBeenCalledWith("20000001", Environment.SANDBOX, "user-1", expect.any(Function));
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-1" },
      data: expect.objectContaining({
        subscriptionProvider: "apple_sandbox",
        appleSandboxOriginalTransactionId: "20000001",
        plan: "PRO",
      }),
    }));
    // Must not overwrite the lapsed Production appleOriginalTransactionId
    expect(mockUsers.update.mock.calls[0][0].data).not.toHaveProperty("appleOriginalTransactionId");
  });

  it("does not fall back to Sandbox for non-environment verification failures", async () => {
    stubAppleEnv();
    for (const status of [VerificationStatus.INVALID_CERTIFICATE, VerificationStatus.RETRYABLE_VERIFICATION_FAILURE]) {
      mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockRejectedValueOnce(new VerificationException(status));
      await expect(claimApplePurchase("user-1", "jws-bad")).rejects.toThrow(VerificationException);
      expect(mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction).not.toHaveBeenCalled();
    }
  });

  it("lets real Stripe, Google Play, and Production Apple subscriptions supersede active Sandbox Pro", () => {
    const sandboxOwner = {
      id: "owner",
      subscriptionProvider: "apple_sandbox",
      subscriptionStatus: "active",
      stripeSubscriptionId: null,
      googlePurchaseToken: null,
      appleOriginalTransactionId: null,
      appleSandboxOriginalTransactionId: "20000001",
    };
    const base = { status: "active", periodStart: null, periodEnd: end, cancelAt: null };
    expect(subscriptionAction(sandboxOwner, { ...base, provider: "stripe", stripeSubscriptionId: "sub_1" })).toBe("write");
    expect(subscriptionAction(sandboxOwner, { ...base, provider: "google", googlePurchaseToken: "tok_1" })).toBe("write");
    expect(subscriptionAction(sandboxOwner, { ...base, provider: "apple", appleOriginalTransactionId: "10000001" })).toBe("write");
    // Another sandbox subscription is still a duplicate, and sandbox never supersedes real Pro
    expect(subscriptionAction(sandboxOwner, { ...base, provider: "apple_sandbox", appleSandboxOriginalTransactionId: "20000002" })).toBe("duplicate");
    const realOwner = { ...sandboxOwner, subscriptionProvider: "stripe", stripeSubscriptionId: "sub_1" };
    expect(subscriptionAction(realOwner, { ...base, provider: "apple_sandbox", appleSandboxOriginalTransactionId: "20000001" })).toBe("duplicate");
  });

  it.each(["stripe", "google"])("rechecks a stale %s entitlement before accepting a Production purchase", async (provider) => {
    stubAppleEnv();
    const payload = setupSubscriptionApi("Production", "new");
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValue(payload);
    const user = { id: "user", appleAppAccountToken: ACCOUNT_TOKEN, subscriptionProvider: provider, subscriptionStatus: "active" };
    mockUsers.findUnique.mockResolvedValue(user);
    otherProviders.stripe.mockResolvedValue({ status: "canceled" });
    otherProviders.play.mockResolvedValue("canceled");
    await expect(claimApplePurchase("user", "signed")).resolves.toBe("subscribed");
    expect(provider === "stripe" ? otherProviders.stripe : otherProviders.play).toHaveBeenCalledOnce();
    expect(mockUsers.update.mock.lastCall![0].data).toMatchObject({ plan: "PRO", subscriptionProvider: "apple", appleOriginalTransactionId: "new" });
  });

  it("checks even unexpired Production purchases before treating a real purchase as a duplicate", async () => {
    stubAppleEnv();
    const payload = setupSubscriptionApi("Production", "old");
    const api = mockAppleLib.byEnv.Production;
    const tx = { user: mockUsers } as never;
    const owner = {
      id: "user", subscriptionProvider: "apple", subscriptionStatus: "active", subscriptionPeriodEnd: new Date(futureEnd),
      appleOriginalTransactionId: "old", stripeSubscriptionId: null, googlePurchaseToken: null,
    };
    const update = { provider: "google" as const, googlePurchaseToken: "new", status: "active", periodStart: null, periodEnd: end, cancelAt: null };
    mockUsers.findUnique.mockResolvedValue({ appleAppAccountToken: ACCOUNT_TOKEN });
    api.getAllSubscriptionStatuses.mockRejectedValueOnce(new Error("offline"));
    await expect(resolveSubscription(tx, owner, update)).rejects.toThrow("offline");
    api.getAllSubscriptionStatuses.mockResolvedValueOnce({ data: [{ lastTransactions: [{
      originalTransactionId: "old", signedTransactionInfo: "tx", signedRenewalInfo: "renewal", status: 999,
    }] }] });
    await expect(resolveSubscription(tx, owner, update)).rejects.toThrow("status is not available");
    api.verifyAndDecodeTransaction.mockResolvedValueOnce({ ...payload, appAccountToken: "other" });
    await expect(resolveSubscription(tx, owner, update)).rejects.toThrow("Could not reconcile");
    expect(mockUsers.update).not.toHaveBeenCalled();
    api.verifyAndDecodeTransaction.mockResolvedValueOnce(payload).mockResolvedValueOnce({ ...payload, revocationDate: Date.now() });
    await expect(resolveSubscription(tx, owner, update)).resolves.toMatchObject({ action: "duplicate" });
    await expect(resolveSubscription(tx, owner, update)).resolves.toMatchObject({ action: "write" });
  });

  it("syncs Sandbox notifications without appAccountToken using appleSandboxOriginalTransactionId", async () => {
    stubAppleEnv();
    const txPayload = setupSubscriptionApi("Sandbox", "20000002");
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeNotification.mockResolvedValueOnce({
      data: { signedTransactionInfo: "signed-tx-notif" },
    });
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction
      .mockResolvedValueOnce({ productId: PRODUCT_ID, originalTransactionId: "20000002" })
      .mockResolvedValueOnce(txPayload);
    mockUsers.findUnique
      .mockResolvedValueOnce({ id: "user-2", appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-2",
        subscriptionProvider: "apple_sandbox",
        subscriptionStatus: "active",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: null,
        appleSandboxOriginalTransactionId: "20000002",
        applePurchaseHoldUntil: null,
      });

    await syncAppleNotification("signed-payload", true);
    expect(mockUsers.findUnique).toHaveBeenNthCalledWith(1, {
      where: { appleSandboxOriginalTransactionId: "20000002" },
      select: { id: true, appleAppAccountToken: true },
    });
    expect(mockAppleLib.byEnv.Production.verifyAndDecodeNotification).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000002");
  });

  it("reconciles a legacy sandbox transaction stored in appleOriginalTransactionId on Production 404", async () => {
    stubAppleEnv();
    const txPayload = setupSubscriptionApi("Sandbox", "20000003");
    mockAppleLib.byEnv.Production.getAllSubscriptionStatuses.mockRejectedValueOnce(
      new APIException(404, APIError.TRANSACTION_ID_NOT_FOUND, "not found"),
    );
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction.mockResolvedValueOnce(txPayload);
    mockUsers.findUnique
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce(null);

    const legacyOwner = {
      id: "user-3",
      subscriptionProvider: "apple",
      subscriptionStatus: "active",
      stripeSubscriptionId: null,
      googlePurchaseToken: null,
      appleOriginalTransactionId: "20000003",
      appleSandboxOriginalTransactionId: null,
      subscriptionPeriodEnd: new Date(Date.now() - 10_000),
    };
    const refreshed = await refreshAppleBillingOwner({ user: mockUsers } as never, legacyOwner);
    expect(refreshed.subscriptionProvider).toBe("apple_sandbox");
    expect(refreshed.subscriptionStatus).toBe("active");
    expect(mockUsers.update).toHaveBeenNthCalledWith(1, {
      where: { id: "user-3" },
      data: { appleOriginalTransactionId: null },
    });
    expect(mockUsers.update).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { id: "user-3" },
      data: expect.objectContaining({
        subscriptionProvider: "apple_sandbox",
        appleSandboxOriginalTransactionId: "20000003",
        plan: "PRO",
      }),
    }));
  });

  it("routes syncApplePurchase directly to Sandbox for appleSandboxOriginalTransactionId", async () => {
    stubAppleEnv();
    const sbTx = setupSubscriptionApi("Sandbox", "20000004");
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction.mockResolvedValueOnce(sbTx);
    mockUsers.findUnique
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-4",
        subscriptionProvider: "apple_sandbox",
        subscriptionStatus: "active",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: null,
        appleSandboxOriginalTransactionId: "20000004",
        applePurchaseHoldUntil: null,
      });

    await syncApplePurchase({
      id: "user-4",
      appleAppAccountToken: ACCOUNT_TOKEN,
      appleOriginalTransactionId: null,
      appleSandboxOriginalTransactionId: "20000004",
      subscriptionProvider: "apple_sandbox",
      subscriptionStatus: "active",
      subscriptionPeriodEnd: new Date(futureEnd),
    });
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000004");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).not.toHaveBeenCalled();
  });

  it("cancels an expired Sandbox subscription instead of blocking paid billing when Sandbox lookup fails", async () => {
    stubAppleEnv();
    mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses.mockRejectedValueOnce(
      new APIException(404, APIError.TRANSACTION_ID_NOT_FOUND, "cleared sandbox history"),
    );
    mockUsers.findUnique.mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN });

    const expiredSandbox = {
      id: "user-6",
      subscriptionProvider: "apple_sandbox",
      subscriptionStatus: "active",
      stripeSubscriptionId: null,
      googlePurchaseToken: null,
      appleOriginalTransactionId: null,
      appleSandboxOriginalTransactionId: "20000006",
      subscriptionPeriodEnd: new Date(Date.now() - 10_000),
    };
    const refreshed = await refreshAppleBillingOwner({ user: mockUsers } as never, expiredSandbox);
    expect(refreshed.subscriptionStatus).toBe("canceled");
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-6" },
      data: expect.objectContaining({
        subscriptionProvider: "apple_sandbox",
        appleSandboxOriginalTransactionId: "20000006",
        subscriptionStatus: "canceled",
        plan: "FREE",
      }),
    }));
  });

  it("clears applePurchaseHoldUntil when claimApplePurchase returns not-yours", async () => {
    stubAppleEnv();
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValueOnce({
      productId: PRODUCT_ID,
      originalTransactionId: "20000009",
      appAccountToken: ACCOUNT_TOKEN,
    });
    mockUsers.findUnique.mockResolvedValueOnce({ id: "other-user", appleAppAccountToken: ACCOUNT_TOKEN });

    expect(await claimApplePurchase("requesting-user", "jws-other")).toBe("not-yours");
    expect(mockUsers.updateMany).toHaveBeenCalledWith({
      where: { id: "requesting-user", applePurchaseHoldUntil: { not: null } },
      data: { applePurchaseHoldUntil: null },
    });
  });

  it("clears applePurchaseHoldUntil when claimApplePurchase returns inactive", async () => {
    stubAppleEnv();
    const expiredTx = {
      productId: PRODUCT_ID,
      originalTransactionId: "20000010",
      appAccountToken: ACCOUNT_TOKEN,
      purchaseDate: pastStart - 60_000,
      expiresDate: pastStart,
    };
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValue(expiredTx);
    mockAppleLib.byEnv.Production.getAllSubscriptionStatuses.mockResolvedValueOnce({
      data: [{
        lastTransactions: [{
          originalTransactionId: "20000010",
          status: Status.EXPIRED,
          signedTransactionInfo: "signed-tx-expired",
          signedRenewalInfo: "signed-renewal-expired",
        }],
      }],
    });
    mockAppleLib.byEnv.Production.verifyAndDecodeRenewalInfo.mockResolvedValueOnce({
      originalTransactionId: "20000010",
      autoRenewStatus: AutoRenewStatus.OFF,
    });
    mockUsers.findUnique
      .mockResolvedValueOnce({ id: "user-7", appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-7",
        subscriptionProvider: null,
        subscriptionStatus: null,
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: null,
        appleSandboxOriginalTransactionId: null,
        applePurchaseHoldUntil: new Date(futureEnd),
      });

    expect(await claimApplePurchase("user-7", "jws-expired")).toBe("inactive");
    expect(mockUsers.updateMany).toHaveBeenCalledWith({
      where: { id: "user-7", applePurchaseHoldUntil: { not: null } },
      data: { applePurchaseHoldUntil: null },
    });
  });

  it.each(["Production", "Sandbox"] as const)("transfers a %s original ID only for an active resubscription", async (env) => {
    stubAppleEnv();
    const field = env === "Production" ? "appleOriginalTransactionId" : "appleSandboxOriginalTransactionId";
    const provider = env === "Production" ? "apple" : "apple_sandbox";
    const txn = setupSubscriptionApi(env, "A");
    for (const active of [false, true]) {
      if (env === "Sandbox") {
        mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockRejectedValueOnce(new VerificationException(VerificationStatus.INVALID_ENVIRONMENT));
      }
      mockAppleLib.byEnv[env].verifyAndDecodeTransaction.mockResolvedValue(active ? txn : { ...txn, expiresDate: Date.now() - 1 });
      mockAppleLocks.withAppleBillingLocks.mockImplementationOnce(async (_id, _env, _userId, work) => work({ user: mockUsers }, "old"));
      mockUsers.findUnique
        .mockResolvedValueOnce({ id: "new", appleAppAccountToken: ACCOUNT_TOKEN })
        .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
        .mockResolvedValueOnce({ id: "new", subscriptionProvider: null, subscriptionStatus: null, [field]: null });
      if (active) mockUsers.findUnique.mockResolvedValueOnce({ id: "old", subscriptionProvider: provider, [field]: "A" });
      expect(await claimApplePurchase("new", "jws")).toBe(active ? "subscribed" : "inactive");
      if (!active) expect(mockUsers.update).not.toHaveBeenCalled();
    }
    expect(mockUsers.update).toHaveBeenNthCalledWith(1, { where: { id: "old" }, data: expect.objectContaining({ [field]: null, plan: "FREE" }) });
    expect(mockUsers.update).toHaveBeenNthCalledWith(2, { where: { id: "new" }, data: expect.objectContaining({ [field]: "A", plan: "PRO" }) });
  });

  it("reserves one Apple checkout and only releases the matching reservation", async () => {
    mockUsers.findUnique.mockResolvedValueOnce({ plan: "FREE", appleAppAccountToken: ACCOUNT_TOKEN });
    const prepared = await prepareApplePurchase("owner", async () => false);
    expect(prepared).toEqual({ token: ACCOUNT_TOKEN, reservation: expect.any(String) });
    if (!prepared || !("reservation" in prepared) || !prepared.reservation) throw new Error("Missing reservation");
    const reservation = new Date(prepared.reservation);
    expect(reservation.getTime()).toBeGreaterThan(Date.now() + 24 * 60 * 60 * 1000);
    mockUsers.findUnique.mockResolvedValueOnce({ plan: "FREE", appleAppAccountToken: ACCOUNT_TOKEN, applePurchaseHoldUntil: reservation });
    expect(await prepareApplePurchase("owner", async () => false)).toEqual({ pending: true });
    await releaseApplePurchase("owner", reservation);
    expect(mockUsers.updateMany).toHaveBeenCalledWith({
      where: { id: "owner", applePurchaseHoldUntil: reservation },
      data: { applePurchaseHoldUntil: null },
    });
  });

  it("gives access during a paid or grace period, but not after expiry", () => {
    expect(applePlanStatus(Status.ACTIVE, end, end.getTime() - 1)).toBe("active");
    expect(applePlanStatus(Status.BILLING_GRACE_PERIOD, end, end.getTime() - 1)).toBe("past_due");
    expect(applePlanStatus(Status.BILLING_RETRY, end, end.getTime() - 1)).toBe("canceled");
    expect(applePlanStatus(Status.REVOKED, end, end.getTime() - 1)).toBe("canceled");
    expect(applePlanStatus(Status.ACTIVE, end, end.getTime())).toBe("canceled");
  });

  it("limits Apple-backed Pro (Production and Sandbox) to the verified period if notifications are delayed", () => {
    const user = { plan: "PRO", googleSub: null, appleSub: "sub", subscriptionProvider: "apple", subscriptionPeriodEnd: end };
    expect(usageTier(user, end.getTime() - 1)).toBe("pro");
    expect(usageTier(user, end.getTime())).toBe("member");
    expect(usageTier({ ...user, subscriptionProvider: "apple_sandbox" }, end.getTime() - 1)).toBe("pro");
    expect(usageTier({ ...user, subscriptionProvider: "apple_sandbox" }, end.getTime())).toBe("member");
    expect(usageTier({ ...user, subscriptionProvider: "stripe" }, end.getTime())).toBe("pro");
  });

  it("ignores an Apple expiration while another provider owns the active subscription", () => {
    const owner = { id: "owner", subscriptionProvider: "stripe", subscriptionStatus: "active", stripeSubscriptionId: "stripe", googlePurchaseToken: null };
    const update = { provider: "apple" as const, appleOriginalTransactionId: "apple", status: "canceled", periodStart: null, periodEnd: end, cancelAt: null };
    expect(subscriptionAction(owner, update)).toBe("stale");
    expect(subscriptionAction(owner, { ...update, status: "active" })).toBe("duplicate");
  });
});
