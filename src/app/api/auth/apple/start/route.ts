import { NextResponse, type NextRequest } from "next/server";
import { appleWebClientId } from "@/lib/apple-identity-config";
import { readAnonymousDeviceId } from "@/lib/auth";
import { msg } from "@/lib/i18n/translate";
import { isSecureRequest } from "@/lib/native-google-login";
import {
  buildAppleAuthorizeUrl,
  createWebAppleChallenge,
  sanitizeReturnTo,
  WEB_APPLE_COOKIE,
  WEB_APPLE_MAX_AGE,
} from "@/lib/web-apple-login";

export async function GET(request: NextRequest) {
  const clientId = appleWebClientId();
  if (!clientId) return NextResponse.json({ error: msg("Sign-in is not enabled.") }, { status: 404 });

  const returnTo = sanitizeReturnTo(request.nextUrl.searchParams.get("returnTo"));
  const deviceId = await readAnonymousDeviceId();
  const { state, nonce, cookieValue } = createWebAppleChallenge({ returnTo, deviceId });
  const redirectUri = `${new URL(request.url).origin}/api/auth/apple/callback`;
  const secure = isSecureRequest(request);

  const response = NextResponse.redirect(
    buildAppleAuthorizeUrl({ clientId, redirectUri, state, nonce }),
    302,
  );
  response.headers.set("Cache-Control", "no-store");
  response.cookies.set(WEB_APPLE_COOKIE, cookieValue, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    path: "/api/auth/apple/callback",
    maxAge: WEB_APPLE_MAX_AGE,
  });
  return response;
}
