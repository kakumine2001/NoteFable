import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(), list: vi.fn(), cancel: vi.fn(), customersCreate: vi.fn(), customersDel: vi.fn(),
  sessionsList: vi.fn(), sessionsExpire: vi.fn(), sessionsCreate: vi.fn(), sessionsRetrieve: vi.fn(), invoicePayments: vi.fn(), refund: vi.fn(), subUpdate: vi.fn(),
  findUnique: vi.fn(), update: vi.fn(), locks: [] as string[], playStatus: vi.fn(),
}));
vi.mock("@/lib/google-play-billing", () => ({ currentPlayStatus: mocks.playStatus }));
vi.mock("stripe", async (load) => {
  const actual = await load<typeof import("stripe")>();
  class FakeStripe {
    subscriptions = { retrieve: mocks.retrieve, list: mocks.list, cancel: mocks.cancel, update: mocks.subUpdate };
    customers = { create: mocks.customersCreate, del: mocks.customersDel };
    invoicePayments = { list: mocks.invoicePayments };
    refunds = { create: mocks.refund };
    checkout = { sessions: { list: mocks.sessionsList, expire: mocks.sessionsExpire, create: mocks.sessionsCreate, retrieve: mocks.sessionsRetrieve } };
    static errors = actual.default.errors;
  }
  return { default: FakeStripe };
});
vi.mock("@/lib/prisma", () => {
  const user = { findUnique: mocks.findUnique, update: mocks.update };
  return {
    prisma: {
      user,
      // withUserBillingLock: ロックの鍵を記録して、同じ user を持つ tx で実行する。
      $transaction: async (work: (tx: unknown) => unknown) => work({ user, $executeRaw: (query: { values: unknown[] }) => { mocks.locks.push(String(query.values[0])); } }),
    },
  };
});
import { AccountGoneError, AlreadySubscribedError, cancelCustomerBilling, createCheckoutUrl, isBillingConfigured, isTrialEligible, isWebhookConfigured, refreshCustomer, syncSubscription } from "./billing";

function subscription(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, status, customer: "cus_1", cancel_at_period_end: false, cancel_at: null, metadata: { userId: "u1" },
    items: { data: [{ current_period_start: 1_763_600_000, current_period_end: 1_766_200_000 }] },
    ...extra,
  };
}

const owner = (extra: Record<string, unknown> = {}) => ({
  id: "u1", subscriptionProvider: null, subscriptionStatus: null, stripeCustomerId: "cus_1", stripeSubscriptionId: null, googlePurchaseToken: null, ...extra,
});
const LOCK = "notefable-billing:user:u1";

describe("billing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockReset();
    mocks.subUpdate.mockReset();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    vi.stubEnv("STRIPE_PRICE_ID", "price_x");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_x");
    mocks.update.mockResolvedValue({});
    mocks.sessionsList.mockResolvedValue({ data: [] });
    mocks.sessionsExpire.mockResolvedValue({});
    mocks.customersDel.mockResolvedValue({ id: "cus_1", deleted: true });
    mocks.locks.length = 0;
  });

  it("offers sign-ups only with a price, but keeps the webhook on without one", () => {
    expect(isBillingConfigured()).toBe(true);
    vi.stubEnv("STRIPE_PRICE_ID", "");
    expect(isBillingConfigured()).toBe(false);
    expect(isWebhookConfigured()).toBe(true);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect(isWebhookConfigured()).toBe(false);
  });

  it("turns Pro on for an active subscription under the user's lock, re-reading it after locking", async () => {
    mocks.retrieve.mockResolvedValue(subscription("sub_1", "active"));
    mocks.findUnique.mockResolvedValueOnce({ id: "u1" }).mockResolvedValueOnce(owner());
    await expect(syncSubscription("sub_1")).resolves.toBe("u1");
    expect(mocks.findUnique.mock.calls[0][0].where).toEqual({ stripeCustomerId: "cus_1" });
    expect(mocks.retrieve).toHaveBeenCalledTimes(2);
    expect(mocks.locks).toEqual([LOCK]);
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: {
        subscriptionProvider: "stripe", stripeSubscriptionId: "sub_1", subscriptionStatus: "active", plan: "PRO", subscriptionCancelAt: null,
        subscriptionPeriodStart: new Date(1_763_600_000_000), subscriptionPeriodEnd: new Date(1_766_200_000_000),
      },
    });
  });

  it("keeps Pro through payment retries and a scheduled cancellation, then turns it off", async () => {
    const current = owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_1", subscriptionStatus: "active" });
    mocks.findUnique.mockResolvedValue(current);
    const run = async (sub: ReturnType<typeof subscription>) => {
      mocks.retrieve.mockResolvedValue(sub);
      await syncSubscription("sub_1");
      return mocks.update.mock.lastCall![0].data;
    };
    expect(await run(subscription("sub_1", "past_due"))).toMatchObject({ plan: "PRO", subscriptionStatus: "past_due" });
    expect(await run(subscription("sub_1", "active", { cancel_at_period_end: true }))).toMatchObject({ plan: "PRO", subscriptionCancelAt: new Date(1_766_200_000_000) });
    // cancel_at があればその日時（期間の終わりと違うことがある）。
    expect(await run(subscription("sub_1", "active", { cancel_at: 1_765_000_000 }))).toMatchObject({ subscriptionCancelAt: new Date(1_765_000_000_000) });
    expect(await run(subscription("sub_1", "canceled"))).toMatchObject({ plan: "FREE", subscriptionStatus: "canceled" });
  });

  it("ignores a late notice about an old subscription and stops a duplicate one while another is Pro", async () => {
    mocks.findUnique.mockResolvedValue(owner({ subscriptionProvider: "google", googlePurchaseToken: "tok", subscriptionStatus: "active" }));
    mocks.playStatus.mockResolvedValue("active");
    mocks.retrieve.mockResolvedValue(subscription("sub_old", "canceled"));
    await syncSubscription("sub_old");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.playStatus).not.toHaveBeenCalled();
    // 2 つ目の購読は取り消して、支払われた請求を返金する（冪等キー付き）。
    mocks.retrieve.mockResolvedValue(subscription("sub_dup", "active", { latest_invoice: "in_1" }));
    mocks.cancel.mockResolvedValue({});
    mocks.invoicePayments.mockResolvedValue({ data: [
      { id: "inpay_1", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_1" } },
      { id: "inpay_2", status: "open", payment: { type: "payment_intent", payment_intent: "pi_2" } },
    ] });
    mocks.refund.mockResolvedValue({});
    await syncSubscription("sub_dup");
    expect(mocks.playStatus).toHaveBeenCalledOnce();
    expect(mocks.cancel).toHaveBeenCalledWith("sub_dup");
    // 取り消す前に印を付ける（返金に失敗しても、再送で印を見てやり直せる）。
    expect(mocks.subUpdate).toHaveBeenCalledWith("sub_dup", { metadata: { notefable_duplicate: "1" } });
    expect(mocks.subUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancel.mock.invocationCallOrder[0]);
    expect(mocks.invoicePayments).toHaveBeenCalledWith({ invoice: "in_1", limit: 10 });
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith(
      { payment_intent: "pi_1", reason: "duplicate", metadata: { subscription: "sub_dup" } }, { idempotencyKey: "notefable-duplicate-refund-inpay_1" });
    expect(mocks.update).not.toHaveBeenCalled();

    // 返金が前回失敗していた（取り消し済み・印付き）: 再送で返金だけやり直す。
    mocks.refund.mockClear();
    mocks.cancel.mockClear();
    mocks.retrieve.mockResolvedValue(subscription("sub_dup", "canceled", { latest_invoice: "in_1", metadata: { userId: "u1", notefable_duplicate: "1" } }));
    await syncSubscription("sub_dup");
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.refund).toHaveBeenCalledOnce();
    expect(mocks.playStatus).toHaveBeenCalledOnce();
  });

  it("defers a new Stripe subscription until its owner's Play purchase can be checked under lock", async () => {
    const row = owner({ subscriptionProvider: "google", googlePurchaseToken: "tok", subscriptionStatus: "active" });
    mocks.findUnique.mockResolvedValue(row);
    mocks.retrieve.mockResolvedValue(subscription("sub_new", "active"));
    mocks.playStatus.mockRejectedValueOnce(new Error("Play offline")).mockResolvedValueOnce("canceled");
    await expect(syncSubscription("sub_new")).rejects.toThrow("Play offline");
    expect(mocks.playStatus).toHaveBeenCalledWith(row);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.subUpdate).not.toHaveBeenCalled();
    await syncSubscription("sub_new");
    expect(mocks.locks).toEqual([LOCK, LOCK]);
    expect(mocks.update.mock.lastCall![0].data).toMatchObject({ plan: "PRO", stripeSubscriptionId: "sub_new" });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("clears a failed cancellation's mark before keeping that subscription and never refunds its renewal", async () => {
    const row = owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "old", subscriptionStatus: "active" });
    const old = subscription("old", "active");
    const next = { ...subscription("new", "active"), latest_invoice: "initial" };
    mocks.findUnique.mockImplementation(async () => ({ ...row }));
    mocks.update.mockImplementation(async ({ data }) => Object.assign(row, data));
    mocks.retrieve.mockImplementation(async (id) => structuredClone(id === "new" ? next : old));
    mocks.subUpdate.mockImplementation(async (_id, { metadata }) => Object.assign(next.metadata, metadata));
    mocks.cancel.mockRejectedValueOnce(new Error("cancel offline"));
    await expect(syncSubscription("new")).rejects.toThrow("cancel offline");
    expect(next.metadata).toMatchObject({ notefable_duplicate: "1" });
    old.status = "canceled";
    mocks.subUpdate.mockRejectedValueOnce(new Error("update offline"));
    await expect(syncSubscription("new")).rejects.toThrow("update offline");
    expect(mocks.update).not.toHaveBeenCalled();
    await syncSubscription("new");
    expect(mocks.subUpdate).toHaveBeenLastCalledWith("new", { metadata: { notefable_duplicate: "" } });
    expect(row).toMatchObject({ plan: "PRO", stripeSubscriptionId: "new" });
    next.latest_invoice = "renewal";
    await syncSubscription("new");
    next.status = "canceled";
    await syncSubscription("new");
    expect(row).toMatchObject({ plan: "FREE", stripeSubscriptionId: "new" });
    expect(mocks.invoicePayments).not.toHaveBeenCalled();
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("retries a failed refund for a confirmed duplicate without stopping the subscription twice", async () => {
    const row = owner({ subscriptionProvider: "google", googlePurchaseToken: "tok", subscriptionStatus: "active" });
    const duplicate = subscription("dup", "active", { latest_invoice: "in_dup" });
    mocks.findUnique.mockResolvedValue(row);
    mocks.playStatus.mockResolvedValueOnce("past_due");
    mocks.retrieve.mockImplementation(async () => structuredClone(duplicate));
    mocks.subUpdate.mockImplementationOnce(async (_id, { metadata }) => Object.assign(duplicate.metadata, metadata));
    mocks.cancel.mockImplementationOnce(async () => { duplicate.status = "canceled"; });
    mocks.invoicePayments.mockResolvedValue({ data: [{ id: "paid", status: "paid", payment: { payment_intent: "pi_dup" } }] });
    mocks.refund.mockRejectedValueOnce(new Error("refund offline")).mockResolvedValueOnce({});
    await expect(syncSubscription("dup")).rejects.toThrow("refund offline");
    await syncSubscription("dup");
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("dup");
    expect(mocks.playStatus).toHaveBeenCalledOnce();
    expect(mocks.refund).toHaveBeenCalledTimes(2);
    expect(mocks.refund.mock.calls[1]).toEqual(mocks.refund.mock.calls[0]);
    expect(mocks.refund.mock.calls[1][1]).toEqual({ idempotencyKey: "notefable-duplicate-refund-paid" });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("cancels a live NoteFable subscription whose account is gone, and leaves other customers alone", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.retrieve.mockResolvedValueOnce(subscription("sub_1", "active"));
    await expect(syncSubscription("sub_1")).resolves.toBeNull();
    expect(mocks.cancel).toHaveBeenCalledWith("sub_1");
    mocks.cancel.mockClear();
    mocks.retrieve.mockResolvedValueOnce(subscription("sub_2", "active", { metadata: {} }));
    await syncSubscription("sub_2");
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(["active", "canceled"])("keeps the sole live subscription even if the old one is still %s locally", async (subscriptionStatus) => {
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_new", "active")], has_more: true })
      .mockResolvedValueOnce({ data: [subscription("sub_old", "canceled")], has_more: false });
    mocks.findUnique.mockResolvedValue(owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus }));
    await refreshCustomer({ id: "u1", stripeCustomerId: "cus_1" });
    expect(mocks.locks).toEqual([LOCK]);
    expect(mocks.list.mock.calls[1][0]).toMatchObject({ customer: "cus_1", status: "all", starting_after: "sub_new" });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.subUpdate).not.toHaveBeenCalled();
    expect(mocks.update.mock.calls[0][0].data).toMatchObject({ stripeSubscriptionId: "sub_new", plan: "PRO" });
  });

  it("checks the recorded subscription under lock when the new webhook beats the old cancellation", async () => {
    const row = owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus: "active" });
    mocks.findUnique.mockResolvedValue(row);
    mocks.update.mockImplementationOnce(async ({ data }) => Object.assign(row, data));
    mocks.retrieve.mockImplementation(async (id: string) => subscription(id, id === "sub_old" ? "canceled" : "active"));
    await syncSubscription("sub_new");
    expect(mocks.retrieve.mock.calls).toEqual([["sub_new"], ["sub_new"], ["sub_old"]]);
    await syncSubscription("sub_old");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(row).toMatchObject({ stripeSubscriptionId: "sub_new", plan: "PRO" });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it.each(["offline", "wrong customer"])("does not cancel either subscription when verification fails (%s)", async (reason) => {
    mocks.findUnique.mockResolvedValue(owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus: "active" }));
    mocks.retrieve.mockImplementation(async (id: string) => {
      if (id === "sub_new") return subscription(id, "active");
      if (reason === "offline") throw new Error("offline");
      return subscription(id, "active", { customer: "other" });
    });
    await expect(syncSubscription("sub_new")).rejects.toThrow(reason === "offline" ? "offline" : "Could not verify");
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.subUpdate).not.toHaveBeenCalled();
  });

  it("rechecks an in-flight webhook after a concurrent refresh records the replacement", async () => {
    const row = owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus: "active" });
    mocks.findUnique.mockResolvedValue(row);
    mocks.update.mockImplementationOnce(async ({ data }) => Object.assign(row, data));
    const lookup = Promise.withResolvers<ReturnType<typeof subscription>>();
    const ended = subscription("sub_old", "canceled");
    mocks.retrieve.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(ended);
    const delayed = syncSubscription("sub_old");
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_new", "active"), ended] });
    await refreshCustomer({ id: "u1", stripeCustomerId: "cus_1" });
    lookup.resolve(subscription("sub_old", "active"));
    await delayed;
    expect(mocks.locks).toEqual([LOCK, LOCK]);
    expect(mocks.retrieve).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(row).toMatchObject({ stripeSubscriptionId: "sub_new", plan: "PRO" });
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("keeps the recorded subscription when both really are Pro, including a concurrent recovery", async () => {
    mocks.findUnique.mockResolvedValue(owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus: "unpaid" }));
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_new", "active"), subscription("sub_old", "past_due")] });
    await refreshCustomer({ id: "u1", stripeCustomerId: "cus_1" });
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("sub_new");
    expect(mocks.update.mock.lastCall![0].data).toMatchObject({ stripeSubscriptionId: "sub_old", subscriptionStatus: "past_due", plan: "PRO" });
  });

  it("refreshes the recorded inactive status even with a newer abandoned checkout", async () => {
    mocks.findUnique.mockResolvedValue(owner({ subscriptionProvider: "stripe", stripeSubscriptionId: "sub_old", subscriptionStatus: "active" }));
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_other", "incomplete_expired"), subscription("sub_old", "canceled")] });
    await refreshCustomer({ id: "u1", stripeCustomerId: "cus_1" });
    expect(mocks.update.mock.lastCall![0].data).toMatchObject({ stripeSubscriptionId: "sub_old", plan: "FREE" });
  });

  it("retries marked duplicate refunds across all payment pages even before a first subscription was recorded", async () => {
    mocks.findUnique.mockResolvedValue(owner({ applePurchaseHoldUntil: new Date(Date.now() + 60_000) }));
    mocks.retrieve.mockResolvedValue(subscription("sub_dup", "canceled", {
      latest_invoice: "in_1", metadata: { userId: "u1", notefable_duplicate: "1" },
    }));
    mocks.invoicePayments.mockResolvedValueOnce({ data: [{ id: "first", status: "open" }], has_more: true })
      .mockResolvedValueOnce({ data: [{ id: "second", status: "paid", payment: { payment_intent: "pi_2" } }] });
    await syncSubscription("sub_dup");
    expect(mocks.invoicePayments.mock.calls[1][0]).toMatchObject({ invoice: "in_1", starting_after: "first" });
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ payment_intent: "pi_2" }), { idempotencyKey: "notefable-duplicate-refund-second" });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("closes every checkout and refuses a new one for a subscription beyond the first page", async () => {
    mocks.findUnique.mockResolvedValue(owner({ stripeCustomerId: "cus_1" }));
    mocks.sessionsList.mockResolvedValueOnce({ data: [{ id: "cs_1" }], has_more: true })
      .mockResolvedValueOnce({ data: [{ id: "cs_2" }] });
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_1", "canceled")], has_more: true })
      .mockResolvedValueOnce({ data: [subscription("sub_2", "active")] });
    await expect(createCheckoutUrl("u1", "https://example.com")).rejects.toBeInstanceOf(AlreadySubscribedError);
    expect(mocks.sessionsList.mock.calls[1][0]).toMatchObject({ customer: "cus_1", status: "open", starting_after: "cs_1" });
    expect(mocks.sessionsExpire.mock.calls).toEqual([["cs_1"], ["cs_2"]]);
    expect(mocks.sessionsExpire.mock.invocationCallOrder[1]).toBeLessThan(mocks.list.mock.invocationCallOrder[0]);
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();
    expect(mocks.update.mock.lastCall![0].data).toMatchObject({ stripeSubscriptionId: "sub_2", plan: "PRO" });
  });

  it("opens one checkout per user: closes old pages first, then refuses when Stripe already has a live subscription", async () => {
    mocks.findUnique.mockResolvedValue({ ...owner(), stripeCustomerId: "cus_1", verifiedEmail: "a@example.com", email: null });
    mocks.sessionsList.mockResolvedValue({ data: [{ id: "cs_old" }] });
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_1", "incomplete")] });
    await expect(createCheckoutUrl("u1", "https://notefable.com")).rejects.toBeInstanceOf(AlreadySubscribedError);
    // 見つけた購読は、断る前に（ロックのトランザクションが終わる前に投げずに）行へ写している。
    expect(mocks.update.mock.calls[0][0].data).toMatchObject({ stripeSubscriptionId: "sub_1", subscriptionStatus: "incomplete" });
    expect(mocks.sessionsExpire.mock.invocationCallOrder[0]).toBeLessThan(mocks.list.mock.invocationCallOrder[0]);
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();

    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_0", "canceled")] });
    mocks.sessionsCreate.mockResolvedValueOnce({ url: "https://checkout.stripe.com/x" });
    await expect(createCheckoutUrl("u1", "https://notefable.com")).resolves.toBe("https://checkout.stripe.com/x");
    expect(mocks.locks).toEqual([LOCK, LOCK]);
    expect(mocks.sessionsCreate.mock.calls[0][0]).toMatchObject({
      mode: "subscription", customer: "cus_1", line_items: [{ price: "price_x", quantity: 1 }],
      success_url: "https://notefable.com/app?billing=success", subscription_data: { metadata: { userId: "u1" } },
    });
    // 過去に購読があった利用者には、無料の試用を付けない。
    expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data).not.toHaveProperty("trial_period_days");

    // 行に購読の記録が無くても、Stripe に過去の購読があれば付けない。
    mocks.sessionsCreate.mockClear();
    mocks.findUnique.mockResolvedValue({ ...owner(), stripeCustomerId: "cus_1" });
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_0", "canceled")] });
    mocks.sessionsCreate.mockResolvedValueOnce({ url: "https://checkout.stripe.com/z" });
    await createCheckoutUrl("u1", "https://notefable.com");
    expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data).not.toHaveProperty("trial_period_days");
    expect(isTrialEligible({ subscriptionStatus: null })).toBe(true);
    expect(isTrialEligible({ subscriptionStatus: "canceled" })).toBe(false);
  });

  it("refuses checkout when the row is already Pro or was deleted meanwhile, and creates the customer once", async () => {
    mocks.findUnique.mockResolvedValueOnce({ ...owner({ subscriptionStatus: "active" }), stripeCustomerId: "cus_1" });
    await expect(createCheckoutUrl("u1", "https://x")).rejects.toBeInstanceOf(AlreadySubscribedError);
    mocks.findUnique.mockResolvedValueOnce(null);
    await expect(createCheckoutUrl("u1", "https://x")).rejects.toBeInstanceOf(AccountGoneError);

    mocks.findUnique.mockResolvedValue({ ...owner(), stripeCustomerId: null, verifiedEmail: "a@example.com", email: null });
    mocks.customersCreate.mockResolvedValue({ id: "cus_new" });
    mocks.list.mockResolvedValue({ data: [] });
    mocks.sessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/y" });
    await createCheckoutUrl("u1", "https://x");
    // 初めての申し込みには無料の試用を付ける（支払い方法が無いまま終わったら取り消す）。
    expect(mocks.sessionsCreate.mock.calls[0][0].subscription_data).toMatchObject({
      trial_period_days: 30, trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
    });
    expect(mocks.customersCreate).toHaveBeenCalledWith({ email: "a@example.com", metadata: { userId: "u1" } }, { idempotencyKey: "notefable-customer-u1" });
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { stripeCustomerId: "cus_new" } });
  });

  it("stops every live subscription and open checkout before account deletion", async () => {
    mocks.sessionsList.mockResolvedValue({ data: [{ id: "cs_open" }] });
    mocks.list.mockResolvedValue({ data: [
      subscription("sub_live", "active"), subscription("sub_unpaid", "unpaid"), subscription("sub_done", "canceled"),
    ] });
    mocks.cancel.mockResolvedValue({});
    await cancelCustomerBilling("cus_1");
    expect(mocks.sessionsExpire).toHaveBeenCalledWith("cs_open");
    expect(mocks.cancel.mock.calls).toEqual([["sub_live"], ["sub_unpaid"]]);
    expect(mocks.customersDel).toHaveBeenCalledWith("cus_1");
    expect(mocks.customersDel.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.cancel.mock.invocationCallOrder[1]);
  });

  it("deletes the Stripe customer last, accepts one that is already gone, and fails otherwise", async () => {
    mocks.list.mockResolvedValue({ data: [] });
    const { default: Stripe } = await import("stripe");
    mocks.customersDel.mockRejectedValueOnce(new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", message: "No such customer" }));
    await expect(cancelCustomerBilling("cus_1")).resolves.toBeUndefined();
    mocks.customersDel.mockRejectedValueOnce(new Error("stripe down"));
    await expect(cancelCustomerBilling("cus_1")).rejects.toThrow("stripe down");
  });

  it("accepts an already deleted customer on either list but fails on a missing cursor", async () => {
    const { default: Stripe } = await import("stripe");
    const missing = (param: string) => new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", param });
    mocks.sessionsList.mockRejectedValueOnce(missing("customer"));
    await expect(cancelCustomerBilling("cus_1")).resolves.toBeUndefined();
    mocks.list.mockRejectedValueOnce(missing("customer"));
    await expect(cancelCustomerBilling("cus_1")).resolves.toBeUndefined();
    mocks.list.mockRejectedValueOnce(missing("starting_after"));
    await expect(cancelCustomerBilling("cus_1")).rejects.toMatchObject({ param: "starting_after" });
    expect(mocks.customersDel).not.toHaveBeenCalled();
  });

  it("aborts deletion before mutating an incomplete subscription list", async () => {
    mocks.list.mockResolvedValueOnce({ data: [subscription("sub_1", "active")], has_more: true })
      .mockRejectedValueOnce(new Error("page unavailable"));
    await expect(cancelCustomerBilling("cus_1")).rejects.toThrow("page unavailable");
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.customersDel).not.toHaveBeenCalled();
  });

  it("treats a subscription that ended meanwhile as cancelled, and fails when one is still live", async () => {
    mocks.list.mockResolvedValue({ data: [subscription("sub_1", "active")] });
    mocks.cancel.mockRejectedValueOnce(new Error("network"));
    mocks.retrieve.mockResolvedValueOnce(subscription("sub_1", "canceled"));
    await expect(cancelCustomerBilling("cus_1")).resolves.toBeUndefined();

    mocks.cancel.mockRejectedValueOnce(new Error("network"));
    mocks.retrieve.mockResolvedValueOnce(subscription("sub_1", "active"));
    await expect(cancelCustomerBilling("cus_1")).rejects.toThrow("network");

    mocks.list.mockClear();
    await cancelCustomerBilling(null);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("aborts when an open checkout page cannot be closed, but not when it was paid or expired meanwhile", async () => {
    mocks.list.mockResolvedValue({ data: [] });
    mocks.sessionsList.mockResolvedValue({ data: [{ id: "cs_1" }] });
    mocks.sessionsExpire.mockRejectedValue(new Error("stripe down"));
    mocks.sessionsRetrieve.mockResolvedValueOnce({ id: "cs_1", status: "open" });
    await expect(cancelCustomerBilling("cus_1")).rejects.toThrow("stripe down");
    mocks.sessionsRetrieve.mockResolvedValueOnce({ id: "cs_1", status: "complete" });
    await expect(cancelCustomerBilling("cus_1")).resolves.toBeUndefined();
  });
});
