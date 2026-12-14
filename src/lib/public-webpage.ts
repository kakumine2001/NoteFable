// A single anonymous GET per hop. No cookies, credentials, referer, proxy or shared sockets.
import { lookup } from "node:dns";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import { Parser } from "htmlparser2";
import ipaddr from "ipaddr.js";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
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

// Validate inside the socket lookup. Pass the checked IP directly to connect while
// retaining the original hostname for Host, TLS/SNI and certificate verification.
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, order: "ipv4first" }, (error, addresses) => {
    if (error || !addresses.length || !addresses.every(({ address }) => publicAddress(address))) {
      callback(error ?? blocked(), "", 0);
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    get(url, {
      signal, agent: false, lookup: publicLookup,
      headers: {
        "User-Agent": "NoteFable/1.0 (+https://notefable.com)",
        Accept: "text/html, application/xhtml+xml, text/plain, text/markdown",
        "Accept-Encoding": "gzip, deflate, br",
      },
    }, resolve).on("error", reject);
  });
}

async function readBody(response: IncomingMessage, signal: AbortSignal) {
  const tooBig = new PageError("The web page exceeded the download limit.");
  if (Number(response.headers["content-length"]) > MAX_BYTES) throw tooBig;
  const encoding = response.headers["content-encoding"]?.toLowerCase();
  const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate()
    : encoding === "br" ? createBrotliDecompress() : undefined;
  if (encoding && encoding !== "identity" && !decoder) throw new PageError("Unsupported web page encoding.");
  let wireBytes = 0;
  if (decoder) {
    response.on("data", (chunk: Buffer) => {
      wireBytes += chunk.length;
      if (wireBytes > MAX_BYTES) response.destroy(tooBig);
    });
    response.on("error", (error) => decoder.destroy(error));
  }
  const stream = decoder ? response.pipe(decoder) : response;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > MAX_BYTES) throw tooBig;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const skip = new Set(["script", "style", "svg", "template", "iframe", "canvas", "nav", "footer", "form", "noscript"]);
const block = /^(?:p|br|li|div|blockquote|pre|article|section|h[1-6]|tr|ul|ol|hr|main|table)$/;

// Streaming parser, no DOM, scripts, stylesheets or subresource requests.
export function pageText(bytes: Buffer, contentType: string) {
  const plain = /^text\/(plain|markdown)\b/i.test(contentType);
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? (plain ? undefined : /<meta\b[^>]*?charset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 4096).toString("latin1"))?.[1]);
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder(); }
  const printable = (value: string) => value.replace(/(?![\t\n\r])\p{Cc}/gu, "").trim();
  const text = printable(decoder.decode(bytes));
  if (plain) return text;
  let hidden = 0, main = 0, depth = 0, title = false;
  let body = "", primary = "", heading = "";
  function append(value: string) {
    if (hidden) return;
    if (title) heading += value;
    else {
      body += value;
      if (main) primary += value;
    }
  }
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (++depth > 256) throw new PageError("The web page is too deeply nested.");
      if (hidden || skip.has(tag) || "hidden" in attrs || attrs["aria-hidden"] === "true"
          || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attrs.style ?? "")) hidden++;
      if (tag === "title") title = true;
      if (tag === "main" || tag === "article") main++;
      if (block.test(tag)) append("\n");
      if (tag === "td" || tag === "th") append("\t");
    },
    ontext: append,
    onclosetag(tag) {
      if (block.test(tag)) append("\n");
      if (hidden) hidden--;
      if (tag === "main" || tag === "article") main--;
      if (tag === "title") title = false;
      depth--;
    },
  }, { recognizeSelfClosing: /^application\/xhtml\+xml\b/i.test(contentType) });
  parser.end(text);
  const clean = (value: string) => printable(value).replace(/[ \t\r]+/g, " ").replace(/ ?\n\s*/g, "\n").trim();
  const article = clean(primary);
  const readable = article.length >= 200 ? article : clean(body);
  return readable ? [clean(heading), readable].filter(Boolean).join("\n") : "";
}

export type PageRead = { text: string } | { error: string };

export async function readPublicPage(link: string, stop: AbortSignal): Promise<PageRead> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(12_000)]);
  try {
    let url = new URL(link);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      signal.throwIfAborted();
      checkDestination(url);
      const response = await request(url, signal);
      try {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          const next = new URL(response.headers.location, url);
          if (url.protocol === "https:" && next.protocol === "http:") throw blocked();
          url = next;
          continue;
        }
        if (status !== 200) throw new PageError(`The website returned HTTP ${status}.`);
        const type = response.headers["content-type"] ?? "";
        if (!/^(?:text\/(?:html|plain|markdown)|application\/xhtml\+xml)\s*(?:;|$)/i.test(type)) {
          throw new PageError("This link did not return an HTML, plain text or Markdown page.");
        }
        const text = pageText(await readBody(response, signal), type);
        if (!text) throw new PageError("No readable text was found. The page may need JavaScript or sign-in.");
        return { text };
      } finally {
        response.destroy();
      }
    }
    return { error: "Too many redirects." };
  } catch (error) {
    return { error: signal.aborted ? "The page read timed out or was stopped."
      : error instanceof PageError ? error.message : "The website could not be reached or decoded." };
  }
}
