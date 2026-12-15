import type Stripe from "stripe";
import { isAppleSubscriptionProvider, isProStatus, subscriptionAction, type BillingTx, type SubscriptionOwner, type SubscriptionUpdate } from "@/lib/subscription-state";

// 利用者のロック内で、重複扱いする前に記録済みの購読の帰属と現状を確かめる。
// 通知の順番や保存済みの期限だけでは、更新・失効・返金を判断できない。
// 必要な購入元の照会だけを読み込む。照会に失敗したら判定を中断し、通知の再送に任せる。
export async function resolveSubscription(
  tx: BillingTx, owner: SubscriptionOwner, update: SubscriptionUpdate, listed?: Stripe.Subscription,
): Promise<{ action: ReturnType<typeof subscriptionAction>; current?: Stripe.Subscription }> {
  const action = subscriptionAction(owner, update);
  if (update.provider === "apple_sandbox") return { action };

  if (isAppleSubscriptionProvider(owner.subscriptionProvider)) {
    if (update.provider === "apple" && action !== "duplicate") return { action };
    const { refreshAppleBillingOwner } = await import("@/lib/apple-app-store");
    const refreshed = await refreshAppleBillingOwner(tx, owner, action === "duplicate");
    return { action: subscriptionAction(refreshed, update) };
  }

  // 同じ顧客の Stripe 購読の入れ替えでは、保留から復帰した購読も一覧から拾う。
  const replacingStripe = update.provider === "stripe" && owner.subscriptionProvider === "stripe"
    && owner.stripeSubscriptionId && owner.stripeSubscriptionId !== update.stripeSubscriptionId && isProStatus(update.status);
  if (action !== "duplicate" && !replacingStripe) return { action };

  if (owner.subscriptionProvider === "stripe") {
    const { currentStripeSubscription } = await import("@/lib/billing");
    const current = await currentStripeSubscription(owner, listed);
    return { action: isProStatus(current.status) ? "duplicate" : "write", current };
  }
  if (owner.subscriptionProvider === "google") {
    const { currentPlayStatus } = await import("@/lib/google-play-billing");
    return { action: isProStatus(await currentPlayStatus(owner)) ? "duplicate" : "write" };
  }
  throw new Error("Unknown subscription provider.");
}
