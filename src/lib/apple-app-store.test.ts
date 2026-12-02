import {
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
  decodeAppleTransactionId,
  encodeAppleTransactionId,
  prepareApplePurchase,
  refreshAppleBillingOwner,
  releaseApplePurchase,
  syncAppleNotification,
  syncApplePurchase,
} from "@/lib/apple-app-store";
import { subscriptionAction } from "@/lib/subscription-state";
import { usageTier } from "@/lib/usage-limits";

const mockUsers = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
}));

const mockAppleLocks = vi.hoisted(() => ({
  withAppleBillingLocks: vi.fn(),
}));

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
  const verifierArgs: Array<{ environment: string; appAppleId: number | undefined }> = [];
  return { byEnv, verifierArgs };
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
    constructor(_roots: Buffer[], _online: boolean, environment: "Production" | "Sandbox", _bundleId: string, appAppleId?: number) {
      this.env = environment;
      mockAppleLib.verifierArgs.push({ environment, appAppleId });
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
  withAppleBillingLocks: (storedId: string, userId: string, run: (tx: { user: typeof mockUsers }, previousUserId: string | null) => Promise<unknown>) =>
    mockAppleLocks.withAppleBillingLocks(storedId, userId, run),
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
  const txPayload = {
    productId: PRODUCT_ID,
    originalTransactionId: originalId,
    appAccountToken: token,
    purchaseDate: pastStart,
    expiresDate: futureEnd,
  };
  return txPayload;
}

describe("App Store entitlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppleLocks.withAppleBillingLocks.mockImplementation(
      async (_storedId: string, _userId: string, run: (tx: { user: typeof mockUsers }, previousUserId: string | null) => Promise<unknown>) =>
        run({ user: mockUsers }, null),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("encodes and decodes Production and Sandbox transaction IDs without collision", () => {
    expect(encodeAppleTransactionId("10000001", Environment.PRODUCTION)).toBe("10000001");
    expect(encodeAppleTransactionId("10000001", Environment.SANDBOX)).toBe("sandbox:10000001");
    expect(decodeAppleTransactionId("10000001")).toEqual({ originalId: "10000001", environment: Environment.PRODUCTION });
    expect(decodeAppleTransactionId("sandbox:10000001")).toEqual({ originalId: "10000001", environment: Environment.SANDBOX });
  });

  it("verifies a Production purchase without touching Sandbox and stores the raw transaction ID", async () => {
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
        applePurchaseHoldUntil: null,
      });

    const res = await claimApplePurchase("user-1", "jws-prod");
    expect(res).toBe("subscribed");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).toHaveBeenCalledWith("10000001");
    expect(mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).not.toHaveBeenCalled();
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-1" },
      data: expect.objectContaining({
        subscriptionProvider: "apple",
        appleOriginalTransactionId: "10000001",
        plan: "PRO",
      }),
    }));
  });

  it("falls back to Sandbox on INVALID_ENVIRONMENT and stores a sandbox-prefixed transaction ID", async () => {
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
        subscriptionProvider: null,
        subscriptionStatus: null,
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: null,
        applePurchaseHoldUntil: null,
      });

    const res = await claimApplePurchase("user-1", "jws-sandbox");
    expect(res).toBe("subscribed");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000001");
    expect(mockAppleLocks.withAppleBillingLocks).toHaveBeenCalledWith("sandbox:20000001", "user-1", expect.any(Function));
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-1" },
      data: expect.objectContaining({
        subscriptionProvider: "apple",
        appleOriginalTransactionId: "sandbox:20000001",
        plan: "PRO",
      }),
    }));
  });

  it("does not fall back to Sandbox for non-environment verification failures", async () => {
    stubAppleEnv();
    for (const status of [VerificationStatus.INVALID_CERTIFICATE, VerificationStatus.RETRYABLE_VERIFICATION_FAILURE]) {
      mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockRejectedValueOnce(new VerificationException(status));
      await expect(claimApplePurchase("user-1", "jws-bad")).rejects.toThrow(VerificationException);
      expect(mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction).not.toHaveBeenCalled();
    }
  });

  it("rejects an originalTransactionId that already starts with the sandbox prefix", async () => {
    stubAppleEnv();
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValueOnce({
      productId: PRODUCT_ID,
      originalTransactionId: "sandbox:999",
      appAccountToken: ACCOUNT_TOKEN,
    });
    expect(await claimApplePurchase("user-1", "jws-injected")).toBe("not-yours");
    expect(mockUsers.findUnique).not.toHaveBeenCalled();
  });

  it("syncs Sandbox notifications without appAccountToken using the sandbox-prefixed stored ID", async () => {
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
        subscriptionProvider: "apple",
        subscriptionStatus: "active",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: "sandbox:20000002",
        applePurchaseHoldUntil: null,
      });

    await syncAppleNotification("signed-payload", true);
    expect(mockUsers.findUnique).toHaveBeenNthCalledWith(1, {
      where: { appleOriginalTransactionId: "sandbox:20000002" },
      select: { id: true, appleAppAccountToken: true },
    });
    expect(mockAppleLib.byEnv.Production.verifyAndDecodeNotification).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000002");
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-2" },
      data: expect.objectContaining({ appleOriginalTransactionId: "sandbox:20000002", plan: "PRO" }),
    }));
  });

  it("refreshes a stored Sandbox subscription directly against Sandbox without calling Production", async () => {
    stubAppleEnv();
    const txPayload = setupSubscriptionApi("Sandbox", "20000003");
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction.mockResolvedValueOnce(txPayload);
    mockUsers.findUnique.mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN });

    const expiredOwner = {
      id: "user-3",
      subscriptionProvider: "apple",
      subscriptionStatus: "active",
      stripeSubscriptionId: null,
      googlePurchaseToken: null,
      appleOriginalTransactionId: "sandbox:20000003",
      subscriptionPeriodEnd: new Date(Date.now() - 10_000),
    };
    const refreshed = await refreshAppleBillingOwner({ user: mockUsers } as never, expiredOwner);
    expect(refreshed.subscriptionStatus).toBe("active");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).not.toHaveBeenCalled();
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000003");
    expect(mockUsers.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-3" },
      data: expect.objectContaining({ appleOriginalTransactionId: "sandbox:20000003" }),
    }));
  });

  it("routes syncApplePurchase to Sandbox for sandbox-prefixed IDs and Production for raw IDs", async () => {
    stubAppleEnv();
    const sbTx = setupSubscriptionApi("Sandbox", "20000004");
    mockAppleLib.byEnv.Sandbox.verifyAndDecodeTransaction.mockResolvedValueOnce(sbTx);
    mockUsers.findUnique
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-4",
        subscriptionProvider: "apple",
        subscriptionStatus: "active",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: "sandbox:20000004",
        applePurchaseHoldUntil: null,
      });

    await syncApplePurchase({
      id: "user-4",
      appleAppAccountToken: ACCOUNT_TOKEN,
      appleOriginalTransactionId: "sandbox:20000004",
      subscriptionProvider: "apple",
      subscriptionStatus: "active",
      subscriptionPeriodEnd: new Date(futureEnd),
    });
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).toHaveBeenCalledWith("20000004");
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const prodTx = setupSubscriptionApi("Production", "10000004");
    mockAppleLib.byEnv.Production.verifyAndDecodeTransaction.mockResolvedValueOnce(prodTx);
    mockUsers.findUnique
      .mockResolvedValueOnce({ appleAppAccountToken: ACCOUNT_TOKEN })
      .mockResolvedValueOnce({
        id: "user-5",
        subscriptionProvider: "apple",
        subscriptionStatus: "active",
        stripeSubscriptionId: null,
        googlePurchaseToken: null,
        appleOriginalTransactionId: "10000004",
        applePurchaseHoldUntil: null,
      });

    await syncApplePurchase({
      id: "user-5",
      appleAppAccountToken: ACCOUNT_TOKEN,
      appleOriginalTransactionId: "10000004",
      subscriptionProvider: "apple",
      subscriptionStatus: "active",
      subscriptionPeriodEnd: new Date(futureEnd),
    });
    expect(mockAppleLib.byEnv.Production.getAllSubscriptionStatuses).toHaveBeenCalledWith("10000004");
    expect(mockAppleLib.byEnv.Sandbox.getAllSubscriptionStatuses).not.toHaveBeenCalled();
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

  it("limits Apple-backed Pro to the verified period if notifications are delayed", () => {
    const user = { plan: "PRO", googleSub: null, appleSub: "sub", subscriptionProvider: "apple", subscriptionPeriodEnd: end };
    expect(usageTier(user, end.getTime() - 1)).toBe("pro");
    expect(usageTier(user, end.getTime())).toBe("member");
    expect(usageTier({ ...user, subscriptionProvider: "stripe" }, end.getTime())).toBe("pro");
  });

  it("ignores an Apple expiration while another provider owns the active subscription", () => {
    const owner = { id: "owner", subscriptionProvider: "stripe", subscriptionStatus: "active", stripeSubscriptionId: "stripe", googlePurchaseToken: null };
    const update = { provider: "apple" as const, appleOriginalTransactionId: "apple", status: "canceled", periodStart: null, periodEnd: end, cancelAt: null };
    expect(subscriptionAction(owner, update)).toBe("stale");
    expect(subscriptionAction(owner, { ...update, status: "active" })).toBe("duplicate");
  });
});
