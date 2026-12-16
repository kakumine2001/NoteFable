// Preserve display text, never the app's private link targets. Call before
// slicing user data; passage selection also needs stable UTF-16 offsets.
export function decisionText(value: string, keepOffsets = false) {
  return value.replace(/(?:\((?:page|whiteboard):[^\s)]*\)?|https?:\/\/[^\s)<>"']+|\/api\/(?:pages|attachments|files)\/[^\s)<>"']+)/giu,
    match => keepOffsets ? " ".repeat(match.length) : match.startsWith("(") ? "" : "[link]");
}
