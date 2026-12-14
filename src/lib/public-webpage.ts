import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { optionalEnv } from "@/lib/env";
import { splitHosts } from "@/lib/hosts";
import { readLimitedBody } from "@/lib/note-upload";

export const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract";
const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_LINK_LENGTH = 4096;

class PageError extends Error {}
const blocked = () => new PageError("Only public web pages on standard HTTP(S) ports can be read.");

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  // Azure platform address and IPv6 outside global unicast (including transition networks).
  if (ip.kind() === "ipv4") return ip.toString() !== "168.63.129.16";
  return ip.match(ipaddr.parse("2000::"), 3) && !ip.match(ipaddr.parse("2001::"), 23)
    && !ip.match(ipaddr.parse("3fff::"), 20);
}

export function checkDestination(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password
      || url.href.length > MAX_LINK_LENGTH || (isIP(host) ? !publicAddress(host)
        : !host.includes(".") || /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion|test|invalid)$/.test(host))) {
    throw blocked();
  }
}

// The provider receives the URL, including its query. Reject common credentials
// and private actions before either DNS lookup or disclosure to a third party.
function checkPublicLink(url: URL) {
  checkDestination(url);
  // Rules below use only ASCII. Keep literal % and legacy Japanese encodings intact.
  const decodeAscii = (s: string) => s.replace(/%[0-7][0-9a-f]/gi, (byte) => decodeURIComponent(byte));
  const path = decodeAscii(url.pathname).replace(/[\\/]+/g, "/");
  const hosts = splitHosts();
  const host = url.hostname.replace(/\.+$/, "");
  const privateParam = /(?:^|[?&;/])(?:[\w.-]*(?:token|signature|password|secret|credential|api[_-]?key)|key|sig|pwd|pass|code|auth|authorization|session(?:[_-]?id)?|jwt|sso|access[_-]?key|policy|share[_-]?key)=/i;
  const ownSite = /(?:^|\.)notefable\.com$/.test(host) || host === hosts?.siteHost;
  const internal = /^\/(?:(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?(?:app|note-embed)|c|api|s)(?:\/|$)/i.test(path)
    || ["chat", "message", "view", "page", "share"].some((key) => url.searchParams.has(key));
  if (host === "app.notefable.com" || host === hosts?.appHost || (ownSite && internal) ||
      /\/(?:login|signin|sign-in|oauth2?|auth|reset-password|password-reset|magic-link|unsubscribe|invites?|verify-email|access-token|resetpassword)(?:\/|$)/i.test(path) ||
      privateParam.test(decodeAscii(url.search)) || privateParam.test(path)) {
    throw blocked();
  }
}

async function verifyHost(url: URL, signal: AbortSignal) {
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return;
  // DNS lookup doesn't accept an AbortSignal. Never start extraction after cancellation.
  const canceled = Promise.withResolvers<never>();
  const stopped = () => canceled.reject(signal.reason);
  signal.addEventListener("abort", stopped, { once: true });
  try {
    const addresses = await Promise.race([lookup(url.hostname, { all: true }), canceled.promise]);
    if (!addresses.length || !addresses.every(({ address }) => publicAddress(address))) throw blocked();
  } finally {
    signal.removeEventListener("abort", stopped);
  }
}

export type PageRead = { text: string } | { error: string };

const unavailable = "Web page reading is unavailable. Do not retry.";
const unreadable = "No readable page content was found. The site may require sign-in or block access.";

function extractText(data: unknown) {
  const results = (data as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length !== 1 || typeof results[0]?.raw_content !== "string") return "";
  const text = (results[0].raw_content as string).replace(/(?![\t\n\r])\p{Cc}/gu, "").trim();
  // A provider success can still contain only a loading screen or challenge.
  if (text.length < 100 && /(?:^|\n)(?:login|sign in|ログイン|登录|登入)\s*$/i.test(text)) return "";
  if (!/[\p{L}\p{N}]/u.test(text) || (text.length < 500 &&
      /(?:^loading[. …]*$|^just a moment|enable javascript to (?:run|continue)|verify (?:that )?you are human|sign in to continue|^access denied\b)/i.test(text))) return "";
  return text;
}

export async function readPublicPage(link: string, stop: AbortSignal): Promise<PageRead> {
  const key = optionalEnv("TAVILY_API_KEY");
  if (!key) return { error: unavailable };
  const signal = AbortSignal.any([stop, AbortSignal.timeout(12_000)]);
  try {
    signal.throwIfAborted();
    const url = new URL(link);
    url.hash = "";
    checkPublicLink(url);
    await verifyHost(url, signal);
    signal.throwIfAborted();
    // One requested URL only. No user query, conversation, cookies or provider-selected links.
    const response = await fetch(TAVILY_EXTRACT_URL, {
      method: "POST", redirect: "error", cache: "no-store", signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ urls: [url.href], extract_depth: "advanced", format: "markdown", timeout: 10 }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: unavailable };
    }
    const bytes = await readLimitedBody(response, MAX_BYTES);
    if (!bytes) return { error: "The extracted page exceeded the download limit." };
    const text = extractText(JSON.parse(new TextDecoder().decode(bytes)));
    return text ? { text } : { error: unreadable };
  } catch (error) {
    // Provider errors may echo the URL or credentials. Only share our own messages.
    return { error: signal.aborted ? "The page read timed out or was stopped."
      : error instanceof PageError ? error.message : unavailable };
  }
}
