import { NextResponse, type NextRequest } from "next/server";
import { appleWebClientId } from "@/lib/apple-identity-config";
import { exchangeAppleCode, saveAppleAccount } from "@/lib/native-apple-login";
import { attachSessionCookie, encodeSessionCookie, isSecureRequest } from "@/lib/native-google-login";
import {
  matchesChallengeState,
  parseAppleUserName,
  readWebAppleChallenge,
  WEB_APPLE_COOKIE,
  withAppleAuthError,
} from "@/lib/web-apple-login";

export function GET(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/", request.url), 302);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  const secure = isSecureRequest(request);
  const clear = (response: NextResponse) => {
    response.headers.set("Cache-Control", "no-store");
    response.cookies.set(WEB_APPLE_COOKIE, "", {
      httpOnly: true,
      secure,
      sameSite: secure ? "none" : "lax",
      path: "/api/auth/apple/callback",
      maxAge: 0,
    });
    return response;
  };
  const redirect = (path: string) => clear(NextResponse.redirect(new URL(path, request.url), 303));

  const clientId = appleWebClientId();
  if (!clientId) return redirect(withAppleAuthError("/"));

  const challenge = readWebAppleChallenge(request.cookies.get(WEB_APPLE_COOKIE)?.value);
  const form = await request.formData().catch(() => null);
  const field = (name: string) => {
    const value = form?.get(name);
    return typeof value === "string" ? value : null;
  };

  const state = field("state");
  const error = field("error");
  const code = field("code");
  const user = field("user");

  if (!challenge || !state || !matchesChallengeState(challenge.state, state)) {
    return redirect(withAppleAuthError("/"));
  }
  if (error === "user_cancelled_authorize") {
    return redirect(challenge.returnTo);
  }
  if (error || !code || code.length > 4096) {
    return redirect(withAppleAuthError(challenge.returnTo));
  }

  try {
    const redirectUri = `${new URL(request.url).origin}/api/auth/apple/callback`;
    const identity = await exchangeAppleCode(code, challenge.nonce, parseAppleUserName(user), { clientId, redirectUri });
    if (!identity) return redirect(withAppleAuthError(challenge.returnTo));
    const cookie = await encodeSessionCookie(
      { appleSub: identity.appleSub, signedInAt: Math.max(challenge.timestamp, identity.appleAuthorizedAt.getTime()) / 1000 },
      secure,
    );
    if (!(await saveAppleAccount(identity, challenge.timestamp, challenge.deviceId))) {
      return redirect(withAppleAuthError(challenge.returnTo));
    }
    return attachSessionCookie(request, redirect(challenge.returnTo), cookie, secure);
  } catch {
    return redirect(withAppleAuthError(challenge.returnTo));
  }
}
