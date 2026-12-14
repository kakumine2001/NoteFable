// Only the exact trailer written by formatWebCitations belongs in the toolbar.
// Keep the persisted Markdown intact for copy, save, export and model history.
export type AnswerSourceLink = { href: string; title: string; host: string };

const marker = "\n\nSources:\n";
const legacyMarker = "\r\n\r\nSources:\r\n";
const link = /^- \[([^\[\]\\]*)\]\(<(https?:\/\/[^\s<>]+)>\)$/;

function publicDomain(host: string) {
  return host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host) &&
    !/\.(?:local|localhost|localdomain|internal|intranet|private|lan|home|corp|test|example|invalid|onion|arpa)$/i.test(host);
}

export function sourceIcon(host: string) {
  if (!publicDomain(host)) return null;
  // Only send a hostname to the icon service, never the cited URL or search terms.
  return 'https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://' + host;
}

function insideCodeBlock(body: string) {
  let fence = "";
  // A fence that starts on a list marker ends on dedent, at the latest
  // when the unindented source footer begins.
  let listIndent = 0;
  for (const line of body.split(/\r?\n/)) {
    if (listIndent && !line.startsWith(" ".repeat(listIndent)) && line.trim()) {
      fence = "";
      listIndent = 0;
    }
    const prefix = fence ? "" : /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/.exec(line)?.[0] ?? "";
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(listIndent || prefix.length));
    if (!match) continue;
    const [, run, rest] = match;
    if (fence) {
      if (run.startsWith(fence) && !rest.trim()) {
        fence = "";
        listIndent = 0;
      }
    } else if (run[0] !== "`" || !rest.includes("`")) {
      fence = run;
      listIndent = prefix.length;
    }
  }
  return !!fence && !listIndent;
}

export function splitAnswerSources(content: string) {
  const lf = content.lastIndexOf(marker);
  const crlf = content.lastIndexOf(legacyMarker);
  const at = Math.max(lf, crlf);
  if (at < 0) return null;
  const tail = content.slice(at + (at === lf ? marker.length : legacyMarker.length));
  const links = new Map<string, AnswerSourceLink>();
  for (const line of tail.split(/\r?\n/)) {
    const match = link.exec(line);
    if (!match || !URL.canParse(match[2])) return null;
    const url = new URL(match[2]);
    if (url.username || url.password) return null;
    if (links.has(url.href)) continue;
    const title = match[1].trim();
    // Gemini can supply an opaque grounding redirect and the publisher's domain as its title.
    const publisher = url.hostname === "vertexaisearch.cloud.google.com" && publicDomain(title)
      ? title.toLowerCase() : url.hostname;
    links.set(url.href, { href: url.href, title: title || publisher, host: publisher.replace(/^www\./, "") });
  }
  const body = content.slice(0, at);
  return insideCodeBlock(body) ? null : { body, sources: [...links.values()] };
}
