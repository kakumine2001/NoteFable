import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(), refresh: vi.fn(), findUnique: vi.fn(), usage: vi.fn(), storage: vi.fn(), maintain: vi.fn(),
}));
vi.mock("@/app/api/billing/account", () => ({ signedInUser: mocks.user }));
vi.mock("@/lib/billing", () => ({
  isBillingConfigured: () => false, isWebhookConfigured: () => true, isTrialEligible: () => false, refreshCustomer: mocks.refresh,
}));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/usage-limits", () => ({ usageSummary: mocks.usage }));
vi.mock("@/lib/stored-files", () => ({ scheduleStorageMaintenance: mocks.maintain, storageSummary: mocks.storage }));
vi.mock("@/lib/google-play-billing", () => ({ isGooglePlayConfigured: () => false, googlePlayProduct: () => "pro" }));
vi.mock("@/lib/apple-app-store", () => ({ appleStoreProduct: () => null }));
import { GET } from "./route";

const user = { id: "u1", plan: "PRO", subscriptionProvider: "stripe", subscriptionStatus: "active", stripeCustomerId: "cus_1" };
const request = () => new Request("https://example.com/api/billing?refresh=1");

describe("GET /api/billing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue(user);
    mocks.refresh.mockResolvedValue(undefined);
    mocks.usage.mockResolvedValue({ tier: "pro", usage: {} });
    mocks.storage.mockResolvedValue({ used: 1, limit: 2 });
  });

  it("refreshes Portal changes even while new Stripe signups are disabled", async () => {
    const subscriptionCancelAt = new Date("2027-01-01T00:00:00Z");
    mocks.findUnique.mockResolvedValue({ ...user, subscriptionCancelAt });
    const response = await GET(request());
    expect(mocks.refresh).toHaveBeenCalledWith(user);
    expect(await response.json()).toMatchObject({
      billing: false, canManage: true, plan: "pro", subscription: { cancelAt: subscriptionCancelAt.toISOString() },
    });
  });

  it("does not reuse the signed-in profile if it disappeared during refresh", async () => {
    mocks.findUnique.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect(mocks.usage).not.toHaveBeenCalled();
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.maintain).not.toHaveBeenCalled();
  });
});
