import Stripe from "stripe";
import { optionalEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { resolveSubscription } from "@/lib/subscription-conflict";
import { PRO_TRIAL_DAYS } from "@/lib/usage-plans";
import { applePurchasePending, isProStatus, readOwner, withUserBillingLock, writeSubscription, type BillingTx, type SubscriptionOwner } from "@/lib/subscription-state";

export { isProStatus };

// 月額の有料プラン（PRO）のウェブでの購読。Stripe Checkout で申し込み、Customer Portal で解約・支払い方法の変更をする。
// 購読の状態は Webhook（/api/billing/webhook）と決済後の確認で Stripe から写す。Webhook の中身は使わず、毎回 Stripe から取り直す。
// 1 人の利用者についての処理は withUserBillingLock で 1 つずつ行う。詳しくは docs/architecture/billing.md。

// PRO として扱う状態は subscription-state.ts。past_due は Stripe が支払いを再試行している間
// （再試行が尽きたら購読を取り消す設定にしておく。docs/architecture/billing.md の「配置」）。
// もう課金されない状態。これ以外（incomplete、unpaid、paused も含む）は、アカウント削除のときに止める。
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);

// 申し込み・管理の画面を出すか。価格まで揃っているときだけ。
export function isBillingConfigured() {
  return Boolean(optionalEnv("STRIPE_SECRET_KEY") && optionalEnv("STRIPE_PRICE_ID") && optionalEnv("STRIPE_WEBHOOK_SECRET"));
}

// Webhook を受けるか、続いている購読を管理画面（Customer Portal）で扱えるか。新規の申し込みを止める（価格を外す）間も、
// 続いている購読の知らせは受け続け、利用者は解約できる（利用規約で解約方法を約束している）。
export function isWebhookConfigured() {
  return Boolean(optionalEnv("STRIPE_SECRET_KEY") && optionalEnv("STRIPE_WEBHOOK_SECRET"));
}

let client: Stripe | null = null;
export function stripe() {
  const key = optionalEnv("STRIPE_SECRET_KEY");
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured.");
  client ??= new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000 });
  return client;
}

// 無料の試用を出せるか: どちらの購入元でも、購読したことが無い利用者だけ（subscriptionStatus は一度でも購読すると残る）。
// Stripe の過去の購読は申し込みのときにもう一度確かめる。Google Play は Play 側でも 1 アカウント 1 回に限る。
export function isTrialEligible(user: { subscriptionStatus: string | null }) {
  return !user.subscriptionStatus;
}

// 申し込みの前に、まだ課金の続く購読（どちらの購入元でも）があったときに投げる（画面には「すでに Pro」と返す）。
export class AlreadySubscribedError extends Error {}
export class ApplePurchasePendingError extends Error {}
// 申し込みを待っている間にアカウントが削除された。
export class AccountGoneError extends Error {}

type CustomerUser = { id: string; stripeCustomerId: string | null; verifiedEmail?: string | null; email?: string | null };

// 利用者の Stripe の顧客。なければ作る（ロックの中で呼ぶので 1 人に 1 つ。作成には冪等キーも付ける）。
async function ensureCustomer(tx: BillingTx, user: CustomerUser) {
  if (user.stripeCustomerId) return user.stripeCustomerId;
  const customer = await stripe().customers.create(
    { email: user.verifiedEmail ?? user.email ?? undefined, metadata: { userId: user.id } },
    { idempotencyKey: `notefable-customer-${user.id}` },
  );
  await tx.user.update({ where: { id: user.id }, data: { stripeCustomerId: customer.id } });
  return customer.id;
}

// 購読の請求期間。新しい API では期間は購読の品目（items）に付く。
function subscriptionPeriod(subscription: Stripe.Subscription) {
  const item = subscription.items.data[0];
  return {
    start: item ? new Date(item.current_period_start * 1000) : null,
    end: item ? new Date(item.current_period_end * 1000) : null,
  };
}

// 解約が予約されていれば、その日時（cancel_at、または期間の終わりで解約するなら期間の終わり）。
function scheduledEnd(subscription: Stripe.Subscription, periodEnd: Date | null) {
  if (subscription.cancel_at) return new Date(subscription.cancel_at * 1000);
  return subscription.cancel_at_period_end ? periodEnd : null;
}

function customerIdOf(subscription: Stripe.Subscription) {
  return typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
}

function verifyStripeSubscription(subscription: Stripe.Subscription, userId: string, customer: string, id: string) {
  if (!id || subscription.id !== id || customerIdOf(subscription) !== customer ||
      (subscription.metadata?.userId && subscription.metadata.userId !== userId) ||
      (!isProStatus(subscription.status) && !["canceled", "incomplete", "incomplete_expired", "unpaid", "paused"].includes(subscription.status))) {
    throw new Error("Could not verify the current Stripe subscription.");
  }
}

// 利用者のロック内で記録済みの Stripe 購読を確かめる。
// 同じロック内で取得した一覧にあれば、その結果を使える。
export async function currentStripeSubscription(owner: SubscriptionOwner, listed?: Stripe.Subscription) {
  const { stripeCustomerId, stripeSubscriptionId } = owner;
  if (!stripeCustomerId || !stripeSubscriptionId) throw new Error("Missing Stripe subscription binding.");
  const current = listed ?? await stripe().subscriptions.retrieve(stripeSubscriptionId);
  verifyStripeSubscription(current, owner.id, stripeCustomerId, stripeSubscriptionId);
  return current;
}

function stripeUpdate(subscription: Stripe.Subscription) {
  const period = subscriptionPeriod(subscription);
  return {
    provider: "stripe" as const,
    stripeSubscriptionId: subscription.id,
    status: subscription.status,
    periodStart: period.start,
    periodEnd: period.end,
    cancelAt: scheduledEnd(subscription, period.end),
  };
}

// ロック内で取り直した購読（Webhook なら通知された 1 件、更新なら顧客の一覧）を持ち主の行に写す。
async function applySubscription(tx: BillingTx, userId: string, customer: string, subscriptions: Stripe.Subscription[], notifiedId?: string) {
  const snapshot = await readOwner(tx, { stripeCustomerId: customer });
  if (!snapshot) return null;
  if (snapshot.id !== userId) throw new Error("Could not verify Stripe customer ownership.");
  const currentId = snapshot.subscriptionProvider === "stripe" ? snapshot.stripeSubscriptionId : null;
  const recorded = subscriptions.find((sub) => sub.id === currentId);
  const subscription = subscriptions.find((sub) => isProStatus(sub.status)) ?? recorded ?? subscriptions[0];
  if (!subscription) return snapshot.id;
  verifyStripeSubscription(subscription, userId, customer, notifiedId ?? subscription.id);

  // Apple の購入予約で止めた場合は、まだ行に購読が無い。返金の再試行は行の状態に依存させない。
  if (ENDED_STATUSES.has(subscription.status) && subscription.metadata?.[DUPLICATE_MARK] === "1") {
    await refundDuplicate(subscription);
    if (currentId !== subscription.id) return snapshot.id;
  }

  const update = stripeUpdate(subscription);
  const owner = { ...snapshot, stripeCustomerId: customer };
  const { action, current } = await resolveSubscription(tx, owner, update, recorded);
  if (action === "duplicate" || (isProStatus(update.status) && owner.stripeSubscriptionId !== subscription.id && applePurchasePending(owner))) {
    await stopDuplicate(subscription);
    if (current) await writeSubscription(tx, owner, stripeUpdate(current));
    return owner.id;
  }
  if (action === "write") {
    // 取り消しが失敗したあと、こちらが唯一の購読になった。次の通常の請求を重複扱いしない。
    if (!ENDED_STATUSES.has(subscription.status) && subscription.metadata?.[DUPLICATE_MARK] === "1") {
      await stripe().subscriptions.update(subscription.id, { metadata: { [DUPLICATE_MARK]: "" } });
    }
    await writeSubscription(tx, owner, update);
  }
  return owner.id;
}

// Webhook から: Stripe の購読を取り直して写す。持ち主は顧客 ID で探す（顧客は申し込みのときに行へ書いてから作る）。
// 持ち主の行が無い（アカウントを削除した）のに課金が続く NoteFable の購読は、その場で止める。
export async function syncSubscription(subscriptionId: string) {
  const first = await stripe().subscriptions.retrieve(subscriptionId);
  const customer = customerIdOf(first);
  const owner = await prisma.user.findUnique({ where: { stripeCustomerId: customer }, select: { id: true } });
  if (!owner) {
    if (first.metadata?.userId && !ENDED_STATUSES.has(first.status)) await cancelSubscription(first.id);
    return null;
  }
  // ロックを取ってから取り直す（待っている間に状態が変わっていても、最新の状態を書く）。
  return withUserBillingLock(owner.id, async (tx) => applySubscription(tx, owner.id, customer, [await stripe().subscriptions.retrieve(subscriptionId)], subscriptionId));
}

// 状態を変える前に全ページを読む（open の決済画面は閉じると一覧から消える）。
async function stripePages<T extends { id: string }>(list: (cursor: { starting_after?: string }) => Promise<Stripe.ApiList<T>>) {
  const items: T[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await list(after ? { starting_after: after } : {});
    items.push(...page.data);
    if (!page.has_more) return items;
    const last = page.data.at(-1)?.id;
    if (!last || last === after) throw new Error("Could not advance Stripe pagination.");
    after = last;
  }
}

function customerSubscriptions(customer: string) {
  return stripePages((cursor) => stripe().subscriptions.list({ customer, status: "all", limit: 100, ...cursor }));
}

// 決済から戻ったときなど、Webhook を待たずに顧客の購読を取り直す。
export async function refreshCustomer(user: { id: string; stripeCustomerId: string | null }) {
  const customer = user.stripeCustomerId;
  if (!customer) return;
  await withUserBillingLock(user.id, async (tx) => {
    await applySubscription(tx, user.id, customer, await customerSubscriptions(customer));
  });
}

// 開いたままの決済画面を閉じる（あとから支払われて、2 つ目の購読ができないように）。
// 閉じられなかったら、その画面がもう開いていない（支払われた・期限切れ）ことを確かめ、まだ開いていれば失敗にする。
async function expireOpenCheckouts(customer: string) {
  const sessions = await stripePages((cursor) => stripe().checkout.sessions.list({ customer, status: "open", limit: 100, ...cursor }));
  for (const session of sessions) {
    try {
      await stripe().checkout.sessions.expire(session.id);
    } catch (error) {
      const current = await stripe().checkout.sessions.retrieve(session.id).catch(() => null);
      if (!current || current.status === "open") throw error;
    }
  }
}

// StoreKit を開く前に、まだ支払えるウェブ Checkout を止めて実際の購読を確かめる。呼び出し元が利用者のロックを保持する。
export async function blockApplePurchaseForStripe(tx: BillingTx, userId: string, customer: string) {
  await expireOpenCheckouts(customer);
  const live = (await customerSubscriptions(customer)).filter((subscription) => !ENDED_STATUSES.has(subscription.status));
  if (!live.length) return false;
  await applySubscription(tx, userId, customer, live);
  return true;
}

// 申し込み。ロックの中で行を読み直し、すでに PRO なら断る。前に開いた決済画面を先に閉じてから
// Stripe の購読を確かめる（閉じる間に支払われた画面の購読も見つかる）。課金の続く購読がなければ新しい決済画面を 1 つだけ作る。
export async function createCheckoutUrl(userId: string, origin: string) {
  // 断るときも、見つけた購読を写した書き込みはコミットしてから投げる（ロックの中で投げると巻き戻る）。
  const result = await withUserBillingLock(userId, async (tx): Promise<{ url: string } | { conflict: true }> => {
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, stripeCustomerId: true, verifiedEmail: true, email: true, subscriptionStatus: true, applePurchaseHoldUntil: true },
    });
    if (!row) throw new AccountGoneError();
    if (applePurchasePending(row)) throw new ApplePurchasePendingError();
    if (isProStatus(row.subscriptionStatus)) return { conflict: true };
    const customer = await ensureCustomer(tx, row);
    await expireOpenCheckouts(customer);
    const past = await customerSubscriptions(customer);
    const live = past.filter((subscription) => !ENDED_STATUSES.has(subscription.status));
    if (live.length) {
      await applySubscription(tx, userId, customer, live);
      return { conflict: true };
    }
    // 無料の試用は初めての申し込みだけ（行にも Stripe にも、過去の購読が無い）。支払い方法は決済画面で登録する。
    const trial = isTrialEligible(row) && !past.length;
    const session = await stripe().checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: userId,
      line_items: [{ price: optionalEnv("STRIPE_PRICE_ID"), quantity: 1 }],
      subscription_data: {
        metadata: { userId },
        ...(trial ? { trial_period_days: PRO_TRIAL_DAYS, trial_settings: { end_behavior: { missing_payment_method: "cancel" as const } } } : {}),
      },
      allow_promotion_codes: true,
      locale: "auto",
      success_url: `${origin}/app?billing=success`,
      cancel_url: `${origin}/app?billing=cancel`,
    });
    if (!session.url) throw new Error("Stripe did not return a checkout URL.");
    return { url: session.url };
  });
  if ("conflict" in result) throw new AlreadySubscribedError();
  return result.url;
}

export async function createPortalUrl(customer: string, origin: string) {
  await ensurePortalCancelsAtPeriodEnd();
  const session = await stripe().billingPortal.sessions.create({ customer, return_url: `${origin}/app?billing=portal` });
  return session.url;
}

// 解約は請求期間の終わり（利用規約 3 節と特商法表記で、支払い済みの期間は使えると約束している）。
// Stripe のメールの「購読を管理」リンクもダッシュボードの既定の構成を使うので、自前の構成は作らず既定の構成を直す。
// 直すのは解約の設定だけで、ほかの項目（規約のリンク、メールアドレスの変更など）はダッシュボードの設定のまま。
// proration_behavior は即時解約でしか使えない値（create_prorations）が残っていると mode の変更が拒まれるので、一緒に none にする。
export const PORTAL_CANCEL = { enabled: true, mode: "at_period_end", proration_behavior: "none" } as const;
const PORTAL_CHECK_INTERVAL_MS = 10 * 60_000;
const PORTAL_RETRY_AFTER_MS = 60_000;
// 確認はおまけの仕事なので、Stripe が遅いときに管理画面を待たせない。
const PORTAL_CHECK_REQUEST = { timeout: 5_000, maxNetworkRetries: 0 };
let portalCheckedAt = 0;

// インスタンスごとに 10 分に一度、既定の構成を確かめる。確かめられなくても管理画面は開き（解約の手段をなくさない）、1 分後にやり直す。
async function ensurePortalCancelsAtPeriodEnd() {
  if (Date.now() - portalCheckedAt < PORTAL_CHECK_INTERVAL_MS) return;
  try {
    const { data } = await stripe().billingPortal.configurations.list({ is_default: true, limit: 1 }, PORTAL_CHECK_REQUEST);
    const config = data[0];
    const cancel = config?.features.subscription_cancel;
    if (config && (!cancel?.enabled || cancel.mode !== PORTAL_CANCEL.mode)) {
      await stripe().billingPortal.configurations.update(config.id, { features: { subscription_cancel: PORTAL_CANCEL } }, PORTAL_CHECK_REQUEST);
    }
    portalCheckedAt = Date.now();
  } catch (error) {
    portalCheckedAt = Date.now() - PORTAL_CHECK_INTERVAL_MS + PORTAL_RETRY_AFTER_MS;
    console.warn("Could not check the Customer Portal cancellation setting", error instanceof Error ? error.message : error);
  }
}

const DUPLICATE_MARK = "notefable_duplicate";

// 別の購読が PRO の間にできた 2 つ目の Stripe の購読（例: 開いたままの決済画面が、Play で買ったあとに支払われた）。
// 印を付けてから取り消し、支払われた請求を返金する（二重に払わせない）。印があるので、返金に失敗しても Webhook の再送でやり直せる。
async function stopDuplicate(subscription: Stripe.Subscription) {
  await stripe().subscriptions.update(subscription.id, { metadata: { [DUPLICATE_MARK]: "1" } });
  await cancelSubscription(subscription.id);
  await refundDuplicate(subscription);
}

// 返金は請求の支払いごとに冪等キーを付ける（知らせが重なっても 1 回）。
async function refundDuplicate(subscription: Stripe.Subscription) {
  const invoice = typeof subscription.latest_invoice === "string" ? subscription.latest_invoice : subscription.latest_invoice?.id;
  if (!invoice) return;
  const payments = await stripePages((cursor) => stripe().invoicePayments.list({ invoice, limit: 10, ...cursor }));
  for (const payment of payments) {
    if (payment.status !== "paid") continue;
    const target = payment.payment.payment_intent
      ? { payment_intent: typeof payment.payment.payment_intent === "string" ? payment.payment.payment_intent : payment.payment.payment_intent.id }
      : payment.payment.charge
        ? { charge: typeof payment.payment.charge === "string" ? payment.payment.charge : payment.payment.charge.id }
        : null;
    if (!target) continue;
    await stripe().refunds.create({ ...target, reason: "duplicate", metadata: { subscription: subscription.id } }, { idempotencyKey: `notefable-duplicate-refund-${payment.id}` });
  }
}

async function cancelSubscription(id: string) {
  try {
    await stripe().subscriptions.cancel(id);
  } catch (error) {
    // すでに無い・終わっている購読は止めなくてよい。
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing") return;
    const current = await stripe().subscriptions.retrieve(id).catch(() => null);
    if (current && ENDED_STATUSES.has(current.status)) return;
    throw error;
  }
}

// アカウントを削除する前に、顧客の課金をすべて止める: 開いたままの決済画面を閉じ、課金の続く購読
// （行にまだ写っていないもの・重複も含む）を取り消す。行が消えたあとは Webhook で持ち主を探せないため。
// 最後に Stripe の顧客（メールアドレスと userId）も消す。請求書と支払いの記録は Stripe 側に残る（法定の保存）。
// 呼び出し側は、この利用者の withUserBillingLock の中で、止めてから行を消すまでを行う（申し込みと重ならないように）。
export async function cancelCustomerBilling(customer: string | null) {
  if (!customer) return;
  try {
    await expireOpenCheckouts(customer);
    for (const subscription of await customerSubscriptions(customer)) {
      if (!ENDED_STATUSES.has(subscription.status)) await cancelSubscription(subscription.id);
    }
  } catch (error) {
    // 削除の再試行で顧客がすでに無いときだけ。カーソル等の resource_missing は処理を中断する。
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing" && error.param === "customer") return;
    throw error;
  }
  try {
    await stripe().customers.del(customer);
  } catch (error) {
    // すでに消えている顧客はそれでよい。
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing") return;
    throw error;
  }
}
