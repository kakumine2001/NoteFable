// Preserve display text, never the app's private link targets. Call before
// slicing user data; passage selection also needs stable UTF-16 offsets.
const LINK = /\((?:page|whiteboard|attachment):[^\s)]*\)?|(?:\b(?:https?:\/\/|www\.|notefable:\/\/|page:|whiteboard:|attachment:)|\/api\/(?:pages|attachments|files)(?:\/|\?))[^\s<>"']+/giu;

export function decisionText(value: string, keepOffsets = false) {
  return value.replace(LINK, match => keepOffsets ? " ".repeat(match.length) : match.startsWith("(") ? "" : "[link]");
}
