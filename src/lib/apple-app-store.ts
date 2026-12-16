import { randomUUID } from "node:crypto";
import {
  APIError, APIException, AppStoreServerAPIClient, AutoRenewStatus, Environment, SignedDataVerifier, Status,
  VerificationException, VerificationStatus, type JWSTransactionDecodedPayload,
} from "@apple/app-store-server-library";
import { IOS_BUNDLE_ID } from "@/lib/apple-identity-config";
import { optionalEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { resolveSubscription } from "@/lib/subscription-conflict";
import {
  applePurchasePending, isAppleSubscriptionProvider, isProStatus, readOwner,
  withAppleBillingLocks, withUserBillingLock, writeSubscription, type BillingTx, type SubscriptionOwner, type SubscriptionUpdate,
} from "@/lib/subscription-state";

export const APPLE_MANAGE_URL = "https://apps.apple.com/account/subscriptions";

function config() {
  const product = optionalEnv("APP_STORE_PRODUCT_ID");
  const appleId = Number(optionalEnv("APP_STORE_APP_ID"));
  const issuerId = optionalEnv("APP_STORE_IAP_ISSUER_ID");
  const keyId = optionalEnv("APP_STORE_IAP_KEY_ID");
  const key = optionalEnv("APP_STORE_IAP_KEY_P8_B64");
  const root = optionalEnv("APP_STORE_ROOT_CA_G3_B64");
  if (!product || !Number.isSafeInteger(appleId) || appleId <= 0 || !issuerId || !keyId || !key || !root) return null;
  return { product, appleId, issuerId, keyId, key, root };
}

export function appleStoreProduct() {
  return config()?.product ?? null;
}

type StoreEnvironment = Environment.PRODUCTION | Environment.SANDBOX;

function isAppleNotFound(error: unknown) {
  return error instanceof APIException && (
    error.apiError === APIError.ORIGINAL_TRANSACTION_ID_NOT_FOUND
    || error.apiError === APIError.TRANSACTION_ID_NOT_FOUND
    || error.apiError === APIError.APP_NOT_FOUND
  );
}

const cache = new Map<StoreEnvironment, { configKey: string; client: AppStoreServerAPIClient; verifier: SignedDataVerifier }>();

function store(environment: StoreEnvironment) {
  const settings = config();
  if (!settings) throw new Error("App Store billing is not configured.");
  const configKey = JSON.stringify(settings);
  let cached = cache.get(environment);
  if (!cached || cached.configKey !== configKey) {
    cached = {
      configKey,
      client: new AppStoreServerAPIClient(
        Buffer.from(settings.key, "base64").toString("utf8"),
        settings.keyId, settings.issuerId, IOS_BUNDLE_ID, environment,
      ),
      verifier: new SignedDataVerifier(
        [Buffer.from(settings.root, "base64")],
        true,
        environment,
        IOS_BUNDLE_ID,
        environment === Environment.PRODUCTION ? settings.appleId : undefined,
      ),
    };
    cache.set(environment, cached);
  }
  return { ...cached, product: settings.product };
}

export function isInvalidAppleSignature(error: unknown) {
  return error instanceof VerificationException && error.status !== VerificationStatus.RETRYABLE_VERIFICATION_FAILURE;
}

export function applePlanStatus(status: number | undefined, periodEnd: Date, now = Date.now()) {
  if (status === Status.REVOKED) return "canceled";
  if (!Number.isFinite(periodEnd.getTime()) || periodEnd.getTime() <= now) return "canceled";
  if (status === Status.ACTIVE) return "active";
  if (status === Status.BILLING_GRACE_PERIOD) return "past_due";
  return "canceled";
}

type OtherBilling = {
  id: string;
  stripeCustomerId: string | null;
  googlePurchaseToken: string | null;
  subscriptionProvider: string | null;
  subscriptionStatus: string | null;
};
type CheckOtherBilling = (tx: BillingTx, user: OtherBilling) => Promise<boolean>;

export async function prepareApplePurchase(userId: string, checkOtherBilling: CheckOtherBilling) {
  return withUserBillingLock(userId, async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, plan: true, appleAppAccountToken: true, stripeCustomerId: true, googlePurchaseToken: true, subscriptionProvider: true, subscriptionStatus: true, applePurchaseHoldUntil: true } });
    if (!user || user.plan === "PRO") return null;
    if (applePurchasePending(user)) return { pending: true } as const;
    if (await checkOtherBilling(tx, user)) return null;
    const token = user.appleAppAccountToken ?? randomUUID();
    // Ask to Buy may complete after the app closes. Reserve slightly longer than its 24-hour approval window.
    const holdUntil = new Date(Date.now() + 25 * 60 * 60 * 1000);
    await tx.user.update({ where: { id: userId }, data: { appleAppAccountToken: token, applePurchaseHoldUntil: holdUntil } });
    return { token, reservation: holdUntil.toISOString() };
  });
}

export async function releaseApplePurchase(userId: string, reservation: Date) {
  await withUserBillingLock(userId, async (tx) => {
    await tx.user.updateMany({
      where: { id: userId, applePurchaseHoldUntil: reservation },
      data: { applePurchaseHoldUntil: null },
    });
  });
}

async function currentSubscription(originalId: string, token: string, environment: StoreEnvironment, knownBinding: boolean) {
  const { client, verifier, product } = store(environment);
  const result = await client.getAllSubscriptionStatuses(originalId);
  const item = result.data?.flatMap((group) => group.lastTransactions ?? [])
    .find((row) => row.originalTransactionId === originalId);
  if (!item?.signedTransactionInfo || !item.signedRenewalInfo || typeof item.status !== "number" || !Object.values(Status).includes(item.status)) {
    throw new Error("App Store subscription status is not available yet.");
  }
  const [transaction, renewal] = await Promise.all([
    verifier.verifyAndDecodeTransaction(item.signedTransactionInfo),
    verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo),
  ]);
  const reportedToken = transaction.appAccountToken?.toLowerCase();
  if (transaction.productId !== product || transaction.originalTransactionId !== originalId ||
      renewal.originalTransactionId !== originalId || !transaction.purchaseDate || !transaction.expiresDate) return null;
  if (reportedToken ? reportedToken !== token : !knownBinding) return "different-account" as const;
  const graceEnd = item.status === Status.BILLING_GRACE_PERIOD ? renewal.gracePeriodExpiresDate : undefined;
  const periodEnd = new Date(graceEnd ?? transaction.expiresDate);
  const status = transaction.revocationDate ? "canceled" : applePlanStatus(item.status, periodEnd);
  const resolvedStatus = status === "active" && transaction.offerDiscountType === "FREE_TRIAL" ? "trialing" : status;
  const base = {
    status: resolvedStatus,
    periodStart: new Date(transaction.purchaseDate),
    periodEnd,
    cancelAt: renewal.autoRenewStatus === AutoRenewStatus.OFF ? periodEnd : null,
  };
  return environment === Environment.SANDBOX
    ? { ...base, provider: "apple_sandbox" as const, appleSandboxOriginalTransactionId: originalId }
    : { ...base, provider: "apple" as const, appleOriginalTransactionId: originalId };
}

type ApplePurchaseResult = "subscribed" | "inactive" | "conflict" | "not-yours";

async function sync(userId: string, token: string, originalId: string, environment: StoreEnvironment): Promise<ApplePurchaseResult> {
  return withAppleBillingLocks(originalId, environment, userId, async (tx, previousUserId) => {
    const row = await tx.user.findUnique({ where: { id: userId }, select: { appleAppAccountToken: true } });
    if (token !== row?.appleAppAccountToken) return "not-yours";
    const owner = await readOwner(tx, { id: userId });
    if (!owner) return "not-yours";
    const isSandbox = environment === Environment.SANDBOX;
    const knownBinding = isSandbox
      ? owner.appleSandboxOriginalTransactionId === originalId
      : owner.appleOriginalTransactionId === originalId;
    const update = await currentSubscription(originalId, token, environment, knownBinding);
    if (!update || update === "different-account") return "not-yours";
    // Only a live resubscription transfers the unique original ID from another account.
    if (previousUserId && !isProStatus(update.status)) return "inactive";
    const isLegacySandbox = isSandbox
      && owner.subscriptionProvider === "apple"
      && owner.appleOriginalTransactionId === originalId
      && !owner.appleSandboxOriginalTransactionId;
    const arbitrationOwner = isLegacySandbox
      ? { ...owner, subscriptionProvider: "apple_sandbox", appleSandboxOriginalTransactionId: originalId }
      : owner;
    const { action } = await resolveSubscription(tx, arbitrationOwner, update);
    const canRecordBinding = action === "write" || (action === "duplicate" && !isSandbox && !owner.appleOriginalTransactionId && owner.subscriptionProvider !== "apple");
    if (previousUserId && canRecordBinding) {
      const previous = await readOwner(tx, { id: previousUserId });
      if (isSandbox && previous?.appleSandboxOriginalTransactionId === originalId) {
        await tx.user.update({
          where: { id: previousUserId },
          data: {
            appleSandboxOriginalTransactionId: null,
            ...(previous.subscriptionProvider === "apple_sandbox" ? {
              plan: "FREE", subscriptionStatus: "canceled", subscriptionPeriodStart: null,
              subscriptionPeriodEnd: null, subscriptionCancelAt: null,
            } : {}),
          },
        });
      } else if (!isSandbox && previous?.appleOriginalTransactionId === originalId) {
        await tx.user.update({
          where: { id: previousUserId },
          data: {
            appleOriginalTransactionId: null,
            ...(previous.subscriptionProvider === "apple" ? {
              plan: "FREE", subscriptionStatus: "canceled", subscriptionPeriodStart: null,
              subscriptionPeriodEnd: null, subscriptionCancelAt: null,
            } : {}),
          },
        });
      }
    }
    if (isProStatus(update.status) && owner.applePurchaseHoldUntil) {
      await tx.user.update({ where: { id: userId }, data: { applePurchaseHoldUntil: null } });
    }
    if (action === "duplicate") {
      // Apple charges cannot be cancelled from the server. Keep verified Production purchases visible so users can manage them.
      if (!isSandbox && owner.subscriptionProvider !== "apple" && !owner.appleOriginalTransactionId) {
        await tx.user.update({ where: { id: userId }, data: { appleOriginalTransactionId: originalId } });
      }
      return "conflict";
    }
    if (action === "write") {
      await writeSubscription(tx, owner, update);
      if (isSandbox && owner.appleOriginalTransactionId === originalId) {
        await tx.user.update({ where: { id: userId }, data: { appleOriginalTransactionId: null } });
      }
    }
    return isProStatus(update.status) ? "subscribed" : "inactive";
  });
}

async function syncTransaction(transaction: JWSTransactionDecodedPayload, environment: StoreEnvironment, userId?: string) {
  const token = transaction.appAccountToken?.toLowerCase();
  const originalId = transaction.originalTransactionId;
  if (!originalId || transaction.productId !== appleStoreProduct()) return "not-yours";
  let owner: { id: string; appleAppAccountToken: string | null } | null = null;
  if (token) {
    owner = await prisma.user.findUnique({ where: { appleAppAccountToken: token }, select: { id: true, appleAppAccountToken: true } });
  } else if (environment === Environment.SANDBOX) {
    owner = await prisma.user.findUnique({ where: { appleSandboxOriginalTransactionId: originalId }, select: { id: true, appleAppAccountToken: true } })
      ?? await prisma.user.findUnique({ where: { appleOriginalTransactionId: originalId }, select: { id: true, appleAppAccountToken: true } });
  } else {
    owner = await prisma.user.findUnique({ where: { appleOriginalTransactionId: originalId }, select: { id: true, appleAppAccountToken: true } });
  }
  if (!owner?.appleAppAccountToken || (userId && userId !== owner.id)) return "not-yours";
  return sync(owner.id, owner.appleAppAccountToken, originalId, environment);
}

async function verifyTransaction(jws: string): Promise<{ transaction: JWSTransactionDecodedPayload; environment: StoreEnvironment }> {
  try {
    return {
      transaction: await store(Environment.PRODUCTION).verifier.verifyAndDecodeTransaction(jws),
      environment: Environment.PRODUCTION,
    };
  } catch (error) {
    if (error instanceof VerificationException && error.status === VerificationStatus.INVALID_ENVIRONMENT) {
      return {
        transaction: await store(Environment.SANDBOX).verifier.verifyAndDecodeTransaction(jws),
        environment: Environment.SANDBOX,
      };
    }
    throw error;
  }
}

async function clearApplePurchaseHold(userId: string) {
  await withUserBillingLock(userId, async (tx) => {
    await tx.user.updateMany({
      where: { id: userId, applePurchaseHoldUntil: { not: null } },
      data: { applePurchaseHoldUntil: null },
    });
  });
}

export async function claimApplePurchase(userId: string, jws: string) {
  const { transaction, environment } = await verifyTransaction(jws);
  const result = await syncTransaction(transaction, environment, userId);
  if (result !== "subscribed") await clearApplePurchaseHold(userId);
  return result;
}

export async function syncAppleNotification(signedPayload: string, sandbox: boolean) {
  const environment = sandbox ? Environment.SANDBOX : Environment.PRODUCTION;
  const { verifier } = store(environment);
  const notification = await verifier.verifyAndDecodeNotification(signedPayload);
  if (!notification.data?.signedTransactionInfo) return;
  await syncTransaction(await verifier.verifyAndDecodeTransaction(notification.data.signedTransactionInfo), environment);
}

export type AppleBillingOwner = {
  id: string;
  appleAppAccountToken: string | null;
  appleOriginalTransactionId: string | null;
  appleSandboxOriginalTransactionId?: string | null;
  subscriptionProvider?: string | null;
  subscriptionStatus?: string | null;
  subscriptionPeriodEnd?: Date | null;
};

function activeAppleBinding(
  user: Pick<AppleBillingOwner, "appleOriginalTransactionId" | "appleSandboxOriginalTransactionId" | "subscriptionProvider">,
): { originalId: string; environment: StoreEnvironment } | null {
  if (user.subscriptionProvider === "apple_sandbox" && user.appleSandboxOriginalTransactionId) {
    return { originalId: user.appleSandboxOriginalTransactionId, environment: Environment.SANDBOX };
  }
  if (user.appleOriginalTransactionId) {
    return { originalId: user.appleOriginalTransactionId, environment: Environment.PRODUCTION };
  }
  if (user.appleSandboxOriginalTransactionId) {
    return { originalId: user.appleSandboxOriginalTransactionId, environment: Environment.SANDBOX };
  }
  return null;
}

export function appleStatusNeedsRefresh(
  user: Pick<AppleBillingOwner, "appleOriginalTransactionId" | "appleSandboxOriginalTransactionId" | "subscriptionProvider" | "subscriptionStatus" | "subscriptionPeriodEnd">,
) {
  return Boolean(
    activeAppleBinding(user)
    && isAppleSubscriptionProvider(user.subscriptionProvider)
    && isProStatus(user.subscriptionStatus)
    && (user.subscriptionPeriodEnd?.getTime() ?? 0) <= Date.now(),
  );
}

export async function refreshAppleBillingOwner(tx: BillingTx, owner: SubscriptionOwner, verifyForConflict = false) {
  // 返金・取り消しを伴う重複判定では、期間内でも返金や失効の通知が遅れている可能性がある。
  const verifyProduction = verifyForConflict && owner.subscriptionProvider === "apple" && isProStatus(owner.subscriptionStatus);
  if (verifyProduction && !owner.appleOriginalTransactionId) throw new Error("Missing App Store subscription binding.");
  const user = { ...owner, appleOriginalTransactionId: owner.appleOriginalTransactionId ?? null };
  const binding = activeAppleBinding(user);
  if (!binding || (!verifyProduction && !appleStatusNeedsRefresh(user))) return owner;
  const row = await tx.user.findUnique({ where: { id: owner.id }, select: { appleAppAccountToken: true } });
  if (!row?.appleAppAccountToken) {
    if (verifyProduction) throw new Error("Missing App Store account token.");
    return owner;
  }

  let update: SubscriptionUpdate | "different-account" | null;
  let migratedLegacySandbox = false;
  try {
    update = await currentSubscription(binding.originalId, row.appleAppAccountToken, binding.environment, true);
  } catch (error) {
    if (binding.environment === Environment.SANDBOX) {
      // Never block real paid billing (Stripe / Google Play) when an expired Sandbox lookup fails.
      update = {
        provider: "apple_sandbox" as const,
        appleSandboxOriginalTransactionId: binding.originalId,
        status: "canceled",
        periodStart: null,
        periodEnd: null,
        cancelAt: null,
      };
    } else if (isAppleNotFound(error)) {
      const legacy = await currentSubscription(binding.originalId, row.appleAppAccountToken, Environment.SANDBOX, false);
      if (!legacy || legacy === "different-account") throw error;
      const clash = await tx.user.findUnique({ where: { appleSandboxOriginalTransactionId: binding.originalId }, select: { id: true } });
      if (clash && clash.id !== owner.id) throw error;
      update = legacy;
      migratedLegacySandbox = true;
    } else {
      throw error;
    }
  }
  if (!update || (verifyProduction && update === "different-account")) throw new Error("Could not reconcile the App Store subscription.");
  const resolved = update === "different-account"
    ? (binding.environment === Environment.SANDBOX
      ? { provider: "apple_sandbox" as const, appleSandboxOriginalTransactionId: binding.originalId, status: "canceled", periodStart: null, periodEnd: null, cancelAt: null }
      : { provider: "apple" as const, appleOriginalTransactionId: binding.originalId, status: "canceled", periodStart: null, periodEnd: null, cancelAt: null })
    : update;
  if (migratedLegacySandbox) {
    await tx.user.update({ where: { id: owner.id }, data: { appleOriginalTransactionId: null } });
  }
  await writeSubscription(tx, owner, resolved);
  return {
    ...owner,
    subscriptionProvider: resolved.provider,
    subscriptionStatus: resolved.status,
    subscriptionPeriodStart: resolved.periodStart,
    subscriptionPeriodEnd: resolved.periodEnd,
    ...(migratedLegacySandbox ? { appleOriginalTransactionId: null, appleSandboxOriginalTransactionId: binding.originalId } : {}),
  };
}

export async function syncApplePurchase(user: AppleBillingOwner) {
  if (!user.appleAppAccountToken) return;
  if (appleStatusNeedsRefresh(user)) {
    await withUserBillingLock(user.id, async (tx) => {
      const owner = await readOwner(tx, { id: user.id });
      if (owner) await refreshAppleBillingOwner(tx, owner);
    });
    if (user.subscriptionProvider === "apple_sandbox" && user.appleOriginalTransactionId) {
      await sync(user.id, user.appleAppAccountToken, user.appleOriginalTransactionId, Environment.PRODUCTION);
    }
    return;
  }
  if (user.appleOriginalTransactionId) {
    try {
      await sync(user.id, user.appleAppAccountToken, user.appleOriginalTransactionId, Environment.PRODUCTION);
    } catch (error) {
      if (!user.appleSandboxOriginalTransactionId && isAppleNotFound(error)) {
        await sync(user.id, user.appleAppAccountToken, user.appleOriginalTransactionId, Environment.SANDBOX);
      } else {
        throw error;
      }
    }
  }
  if (user.appleSandboxOriginalTransactionId) {
    await sync(user.id, user.appleAppAccountToken, user.appleSandboxOriginalTransactionId, Environment.SANDBOX);
  }
}
