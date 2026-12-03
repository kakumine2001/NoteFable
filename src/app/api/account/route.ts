import { after, NextResponse, type NextRequest } from "next/server";
import { appleStoreProduct } from "@/lib/apple-app-store";
import { isAppleLoginConfigured, isWebAppleLoginConfigured } from "@/lib/apple-identity-config";
import { lockAppleIdentity, revokeAppleLogin } from "@/lib/native-apple-login";
import { deleteAccount } from "@/lib/account-deletion";
import { cancelCustomerBilling, isBillingConfigured, isTrialEligible } from "@/lib/billing";
import { PRO_TRIAL_DAYS } from "@/lib/usage-plans";
import { cancelPlayRenewal } from "@/lib/google-play-billing";
import { withUserBillingLock } from "@/lib/subscription-state";
import { currentAccountProfile, getOrCreateUser, isAccountUser, resolveAccountSession } from "@/lib/auth";
import { isSameOrigin, isSecureRequest } from "@/lib/native-google-login";
import { optionalEnv } from "@/lib/env";
import { isAccountLoginConfigured, isEmailLoginConfigured, isGoogleLoginConfigured } from "@/lib/google-auth";
import { prisma } from "@/lib/prisma";
import { discardStoredFiles } from "@/lib/stored-files";
import { parseProfilePatch, toAccountUser } from "@/lib/user-profile";
import { msg } from "@/lib/i18n/translate";

// サイドバーのアカウント / プロフィール表示用。どのログインも未設定ならボタン自体を出さない。
// google / email はそれぞれのログイン方法が使えるか（使えない方のボタンは出さない）。
export async function GET() {
  if (!isAccountLoginConfigured()) {
    return NextResponse.json({ configured: false, user: null });
  }
  const methods = {
    google: isGoogleLoginConfigured(),
    email: isEmailLoginConfigured(),
    apple: isAppleLoginConfigured(),
    appleWeb: isWebAppleLoginConfigured(),
    appStoreBilling: Boolean(appleStoreProduct()),
  };
  const configured = methods.google || methods.email || methods.appleWeb;

  try {
    const account = await resolveAccountSession();
    // googleClientId は公開しても問題ない値（ログイン画面の URL にも含まれる）。Android アプリの端末側ログインが使う。
    const googleClientId = methods.google ? (optionalEnv("AUTH_GOOGLE_ID") ?? null) : null;
    if (account.status === "signed_out") return NextResponse.json({ configured, ...methods, user: null, googleClientId });
    // billing: 有料プランの申し込みが使えるか（Stripe が設定済み）。
    const billing = isBillingConfigured();
    // 削除したアカウントの古いログイン Cookie（deleted-accounts.ts）はログインしていない表示にする。
    if (account.status === "deleted") return NextResponse.json({ configured, ...methods, user: null, googleClientId, billing });

    const { profile, user: row } = account;
    // 念のためアカウントに紐付いていない行はログイン表示にしない。
    if (row && !isAccountUser(row)) return NextResponse.json({ configured, ...methods, user: null, googleClientId, billing });
    // An absent locale is unknown; null is a known Auto preference.
    const user = toAccountUser({ displayName: row?.displayName ?? null, avatarIcon: row?.avatarIcon ?? null, avatarImage: row?.avatarImage ?? null, locale: row ? row.locale : undefined }, profile);
    // trialDays: 無料の試用を出せる日数（初めての申し込みだけ。出せない・行を読めなかったときは 0）。
    const trialDays = billing && row && isTrialEligible(row) ? PRO_TRIAL_DAYS : 0;
    return NextResponse.json({ configured: true, ...methods, user, googleClientId, billing, trialDays });
  } catch {
    return NextResponse.json({ configured: false, user: null });
  }
}

// 表示名・絵文字アイコン・表示言語を変える。Google にログインしている本人だけ。null で Google の名前・写真に戻す。
export async function PATCH(request: Request) {
  if (!isAccountLoginConfigured()) {
    return NextResponse.json({ error: msg("Sign-in is not enabled.") }, { status: 404 });
  }

  let google;
  try {
    google = await currentAccountProfile();
  } catch {
    google = null;
  }
  if (!google) {
    return NextResponse.json({ error: msg("Sign in to edit your profile.") }, { status: 401 });
  }

  const parsed = parseProfilePatch(await request.json().catch(() => null));
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const row = await getOrCreateUser();
  // 念のためアカウントに紐付いた行だけを更新する（匿名の行は変えない）。
  if (!isAccountUser(row)) {
    return NextResponse.json({ error: msg("Sign in to edit your profile.") }, { status: 401 });
  }

  // アイコン（絵文字）を選ぶ・Google の表示に戻すときは、アップロードした写真を外す（写真かアイコンのどちらか一方）。
  const replacesPhoto = "avatarIcon" in parsed.data;
  let updated;
  if (replacesPhoto) {
    // 読んだときの写真のままの場合だけ外す。別のタブが同時に新しい写真をアップロードしていたら、そちらを消さない。
    const result = await prisma.user.updateMany({
      where: { id: row.id, avatarImage: row.avatarImage },
      data: { ...parsed.data, avatarImage: null },
    });
    if (!result.count) {
      return NextResponse.json({ error: msg("Your profile changed somewhere else. Try again.") }, { status: 409 });
    }
    updated = await prisma.user.findUniqueOrThrow({ where: { id: row.id } });
    if (row.avatarImage) await discardStoredFiles([row.avatarImage]);
  } else {
    updated = await prisma.user.update({ where: { id: row.id }, data: parsed.data });
  }
  return NextResponse.json({ user: toAccountUser(updated, google) });
}

// アカウントを完全に削除する（設定の「アカウントを削除」、Google Play のアカウント削除要件）。ログインしている本人だけ。
// 消した後はログインと端末の Cookie も消す。残すと、次のリクエストで同じ Google / メールの空のアカウントがすぐ作り直される。
// ネイティブアプリの要求は Origin を付けないので通す（isSameOrigin）。
export async function DELETE(request: NextRequest) {
  if (!isAccountLoginConfigured()) {
    return NextResponse.json({ error: msg("Sign-in is not enabled.") }, { status: 404 });
  }
  if (!isSameOrigin(request.headers.get("origin"), request.headers.get("host"))) {
    return NextResponse.json({ error: msg("Forbidden.") }, { status: 403 });
  }

  const google = await currentAccountProfile().catch(() => null);
  if (!google) {
    return NextResponse.json({ error: msg("Sign in to delete your account.") }, { status: 401 });
  }
  const row = await getOrCreateUser();
  if (!isAccountUser(row)) {
    return NextResponse.json({ error: msg("Sign in to delete your account.") }, { status: 401 });
  }

  // 課金を止めてから行を消す。止められなければ削除しない（行が消えると課金だけが続く）。
  // Stripe は続いている購読と開いたままの決済画面、Google Play は自動更新（期限までは Google 側で有効なまま）。
  // 利用者のロックの中で、行を読み直して止め、そのまま消す（待っていた申し込みが、消える前の行で決済画面を作らないように）。
  let deleted;
  try {
    deleted = await withUserBillingLock(row.id, async (tx) => {
      const appleSub = row.appleSub;
      if (appleSub) await lockAppleIdentity(tx, appleSub);
      const billing = await tx.user.findUnique({ where: { id: row.id }, select: { stripeCustomerId: true, googlePurchaseToken: true, appleSub: true, appleRefreshToken: true } });
      if (billing?.stripeCustomerId || billing?.googlePurchaseToken) {
        try {
          await cancelCustomerBilling(billing.stripeCustomerId);
          await cancelPlayRenewal(billing.googlePurchaseToken);
        } catch (error) {
          console.error("Failed to cancel subscription before deleting account", error instanceof Error ? error.message : error);
          return null;
        }
      }
      if (billing?.appleSub && billing.appleRefreshToken) {
        try {
          await revokeAppleLogin(billing.appleSub, billing.appleRefreshToken);
        } catch (error) {
          // Deleting the person's NoteFable data remains available during an Apple outage.
          console.warn("Apple sign-in authorization could not be revoked", error instanceof Error ? error.name : "unknown");
        }
      }
      return deleteAccount({ ...row, appleSub: billing?.appleSub ?? row.appleSub }, tx);
    });
  } catch (error) {
    console.error("Failed to delete account", error instanceof Error ? error.message : error);
    throw error;
  }
  if (!deleted) return NextResponse.json({ error: msg("Could not cancel your subscription. Please try again.") }, { status: 502 });
  const { cleanup } = deleted;
  // ファイルは応答のあとに消す（多いと時間がかかり、行を消したのに応答が届かないと画面が失敗と表示するため）。
  after(async () => {
    const failed = await cleanup();
    if (failed.length) console.error(`Account ${row.id} deleted; could not remove stored files: ${failed.join(", ")}`);
  });

  // ログイン Cookie を消す。端末の Cookie（notefable_device）は残す: 別の匿名の行を指していることがあり、
  // 消すとその端末のログイン前のデータに戻れなくなる。消したアカウントの行を指していれば、次の要求で新しい匿名の行になる。
  const response = NextResponse.json({ deleted: true });
  const secure = isSecureRequest(request);
  for (const { name } of request.cookies.getAll()) {
    if (/^(__Secure-|__Host-)?authjs\./.test(name)) {
      response.cookies.set(name, "", { httpOnly: true, secure: secure || name.startsWith("__"), path: "/", maxAge: 0 });
    }
  }
  return response;
}
