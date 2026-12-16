import NextAuth from "next-auth";
import { NextRequest } from "next/server";
import type { Account, Profile, Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import Google from "next-auth/providers/google";
import { isAuthoritativeGoogleEmail } from "@/lib/email-address";
import { optionalEnv } from "@/lib/env";
import { isAppleLoginConfigured } from "@/lib/apple-identity-config";
import { loginTimestamp } from "@/lib/login-time";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/cookie-names";

// Google ログインに必要な環境変数がそろっているか。未設定でも匿名利用はそのまま動かす。
export function isGoogleLoginConfigured() {
  return Boolean(
    optionalEnv("AUTH_SECRET") && optionalEnv("AUTH_GOOGLE_ID") && optionalEnv("AUTH_GOOGLE_SECRET"),
  );
}

// メールの確認コードでのログインに必要な設定。本番は送信サービスの鍵と差出人が要る。開発中は鍵が無くてもコードをサーバーのログに出す。
export function isEmailLoginConfigured() {
  if (!optionalEnv("AUTH_SECRET")) return false;
  if (optionalEnv("RESEND_API_KEY") && optionalEnv("EMAIL_FROM")) return true;
  return process.env.NODE_ENV !== "production";
}

// どちらかのログインが使えるか。ログイン Cookie（Auth.js の JWT）を読むかどうかはこれで決める。
export function isAccountLoginConfigured() {
  return isGoogleLoginConfigured() || isEmailLoginConfigured() || isAppleLoginConfigured();
}

declare module "next-auth" {
  interface Session {
    // メールの確認コードでログインしたときのアドレス（小文字）。Google ログインでは undefined。
    loginEmail?: string;
    appleSub?: string;
    // Google のアドレスが Gmail / Workspace の確認済みアドレスか。そのときだけ、同じアドレスのメールログインの利用者とまとめる。
    googleEmailVerified?: boolean;
    // ログイン Cookie を発行した時刻（秒、loginTimestamp）。削除したアカウントの古い Cookie を見分ける（deleted-accounts.ts）。
    signedInAt?: number;
  }
}

// token.sub は DB adapter が無いとログインのたびに作り直される値なので、利用者の特定には使えない。
// Google のアカウント ID（providerAccountId）を別のキーに保存し、これを DB の googleSub と対応させる。
export const authCallbacks = {
  jwt({ token, account, profile }: { token: JWT; account?: Account | null; profile?: Profile }) {
    if (account?.provider === "google" && account.providerAccountId) {
      token.googleSub = account.providerAccountId;
      // Gmail / Workspace の確認済みアドレスだけ（email-address.ts の isAuthoritativeGoogleEmail）。
      token.googleEmailVerified = isAuthoritativeGoogleEmail(profile?.email, profile?.email_verified, profile?.hd);
      token.signedInAt = loginTimestamp();
    }
    return token;
  },
  session({ session, token }: { session: Session; token: JWT }) {
    if (typeof token.signedInAt === "number") session.signedInAt = token.signedInAt;
    if (session.user && typeof token.googleSub === "string") {
      session.user.id = token.googleSub;
      session.googleEmailVerified = token.googleEmailVerified === true;
    } else if (typeof token.appleSub === "string") {
      session.appleSub = token.appleSub;
    } else if (typeof token.loginEmail === "string") {
      session.loginEmail = token.loginEmail;
    }
    return session;
  },
};

// セッションは JWT Cookie に持たせる。利用者データは User 側に保存するので DB adapter は使わない。
export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [Google],
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE_SECONDS },
  trustHost: true,
  callbacks: authCallbacks,
});

// auth() maps both a failed Auth.js request and a signed-out user to
// null. Account verification needs the status before clients clear a
// session. Run the same session handler in-process, with only its cookie.
export async function verifiedAccountSession(request: Request): Promise<Session | null> {
  const url = new URL("/api/auth/session", request.url);
  // The native login routes also use the public scheme when TLS terminates upstream.
  if (request.headers.get("x-forwarded-proto") === "https") url.protocol = "https:";
  const sessionRequest = new NextRequest(url, {
    headers: { cookie: request.headers.get("cookie") ?? "" },
  });
  const response = await handlers.GET(sessionRequest);
  if (!response.ok) throw new Error("Session lookup failed");
  return response.json();
}
