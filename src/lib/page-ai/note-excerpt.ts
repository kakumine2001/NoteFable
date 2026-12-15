import { safeSlice, safeStart } from "./clip";
import type { ProposalChange } from "./types";

// Only the excerpts travel in chat history. Never shorten the actual proposed
// blocks. Budget the serialized UTF-8, including JSON escapes and ellipses.
const MAX_SIDE_BYTES = 4096;
const MAX_CHANGE_BYTES = 64 * 1024;
const bytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

// Keep both sides on the very same window. Independent cuts shift the common
// prefix if an edit changes length, obscuring the real diff on a second pass.
function excerpts(inputs: string[], limit: number, focus: number) {
  if (inputs.every(text => text.length <= limit && bytes(text) <= limit)) return inputs;
  const longest = inputs.reduce((a, b) => a.length >= b.length ? a : b);
  let lo = 0, hi = Math.min(longest.length, limit), result = inputs.map(() => "…");
  while (lo < hi) {
    const size = Math.ceil((lo + hi) / 2);
    const start = safeStart(longest, Math.min(longest.length - size, focus - Math.floor(size / 3)));
    const parts = inputs.map(text => {
      const part = safeSlice(text.slice(start), size);
      return (start ? "…" : "") + part + (start + part.length < text.length ? "…" : "");
    });
    if (parts.every(part => bytes(part) <= limit)) {
      result = parts;
      lo = size;
    } else hi = size - 1;
  }
  // Don't retain a reference to a megabyte-long source via a sliced string.
  return result.map(part => Buffer.from(part).toString());
}

export function noteExcerpt(text: string) {
  return excerpts([text], 16 * 1024, 0)[0];
}

export function compactNoteChange(change: ProposalChange, limit = MAX_SIDE_BYTES): ProposalChange {
  const { before, after } = change;
  let focus = 0;
  if (before && after && before !== after) {
    const max = Math.min(before.length, after.length);
    while (focus < max && before.charCodeAt(focus) === after.charCodeAt(focus)) focus++;
  }
  const [left, right] = excerpts([before ?? "", after ?? ""], limit, focus);
  return {
    ...change,
    ...(before !== undefined ? { before: left } : {}),
    ...(after !== undefined ? { after: right } : {}),
  };
}

// At most 50 operations or reconciled ranges. Redistribute any unused
// allowance from short entries among the longer ones.
export function fitNoteChanges(changes: ProposalChange[]) {
  const result = [...changes];
  const sides = changes.map((change, index) => ({ index, size: Buffer.byteLength(JSON.stringify(change)) }));
  let remaining = MAX_CHANGE_BYTES - changes.length - 1;
  for (const [i, { index, size }] of sides.sort((a, b) => a.size - b.size).entries()) {
    const share = Math.floor(remaining / (changes.length - i));
    if (size <= share) {
      remaining -= size;
      continue;
    }
    const change = changes[index];
    const overhead = Buffer.byteLength(JSON.stringify({ ...change, before: "", after: "" }));
    const slots = change.before === undefined || change.after === undefined ? 1 : 2;
    result[index] = compactNoteChange(change, Math.floor((share - overhead) / slots));
    remaining -= Buffer.byteLength(JSON.stringify(result[index]));
  }
  return result;
}
