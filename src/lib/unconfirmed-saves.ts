import { noteContentOf } from "@/lib/note-document";
import type { NoteContent, NotePage } from "@/types/notes";

// 通信断で応答を失った保存（サーバーに届いたかもしれない）の指紋を、同一識別子・同一ページ・同一基準版に限って
// localStorage へ小さく残す。応答喪失後に続けて入力してからタブを閉じて開き直しても、サーバーの最新版が
// まさにその「届いた保存」（version + 1・全フィールド完全一致）なら偽の衝突にせず未保存下書きを続行する。
export const UNCONFIRMED_SAVE_PREFIX = "notefable:unconfirmed-save:v1:";
const MAX_PERSISTED_DIGESTS = 4;

type UnconfirmedSaveRecord = {
  scope: string;
  recoveryId: string;
  pageId: string;
  version: number;
  digests: string[];
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// 同期 SHA-256（FIPS 180-4）。HTTPS 以外のローカル環境や constructor / pagehide の同期経路でもそのまま使える。
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

// sameJson と完全同値の正規化 JSON（キー順と undefined 項目を無視し、配列内の undefined は null とみなす）。
function canonicalJson(value: unknown): string {
  if (value == null) return "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// sameSavedContent と完全同値の SHA-256 ダイジェスト（題名はトリム・空なら Untitled、全編集可能項目を含む）。
export function savedContentDigest(content: NoteContent): string {
  const normalized = noteContentOf(content);
  return sha256Hex(canonicalJson({
    title: normalized.title.trim() || "Untitled",
    icon: normalized.icon,
    cover: normalized.cover,
    coverPosition: normalized.coverPosition,
    blocks: normalized.blocks,
    data: normalized.data,
  }));
}

function readRecord(pageId: string, recoveryId: string): UnconfirmedSaveRecord | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(UNCONFIRMED_SAVE_PREFIX + pageId + ":" + recoveryId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UnconfirmedSaveRecord>;
    if (
      !parsed
      || typeof parsed.scope !== "string"
      || !parsed.scope
      || typeof parsed.recoveryId !== "string" || !parsed.recoveryId
      || parsed.pageId !== pageId
      || typeof parsed.version !== "number"
      || !Number.isInteger(parsed.version)
      || !Array.isArray(parsed.digests)
      || parsed.digests.some((entry) => typeof entry !== "string" || entry.length !== 64)
    ) {
      return null;
    }
    return {
      scope: parsed.scope,
      recoveryId: parsed.recoveryId,
      pageId: parsed.pageId,
      version: parsed.version,
      digests: parsed.digests.slice(0, MAX_PERSISTED_DIGESTS),
    };
  } catch {
    return null;
  }
}

export function recordUnconfirmedSave(scope: string | null, pageId: string, version: number, content: NoteContent, recoveryId: string) {
  if (!scope || typeof localStorage === "undefined") return;
  try {
    const digest = savedContentDigest(content);
    const existing = readRecord(pageId, recoveryId);
    const digests = existing && existing.scope === scope && existing.version === version && existing.recoveryId === recoveryId
      ? [...existing.digests]
      : [];
    if (digests.at(-1) !== digest) {
      digests.push(digest);
      // 最初の 1 件（切断の瞬間に送っていて届いた可能性が最も高い）は残し、間のものから捨てる。
      if (digests.length > MAX_PERSISTED_DIGESTS) digests.splice(1, 1);
    }
    const next: UnconfirmedSaveRecord = { scope, recoveryId, pageId, version, digests };
    localStorage.setItem(UNCONFIRMED_SAVE_PREFIX + pageId + ":" + recoveryId, JSON.stringify(next));
  } catch {
    // ストレージ不可でも保存キュー自体は継続する。
  }
}

function confirmation(scope: string | null, pageId: string, version: number, recoveryId: string) {
  if (!scope) return null;
  const record = readRecord(pageId, recoveryId);
  return record && record.scope === scope && record.pageId === pageId && record.version === version && record.recoveryId === recoveryId ? record : null;
}

export function hasUnconfirmedSave(scope: string | null, pageId: string, version: number, recoveryId: string): boolean {
  return confirmation(scope, pageId, version, recoveryId) !== null;
}

export function matchesUnconfirmedSave(scope: string | null, page: NotePage, baseVersion: number, recoveryId: string): boolean {
  if (page.version !== baseVersion + 1) return false;
  return confirmation(scope, page.id, baseVersion, recoveryId)?.digests.includes(savedContentDigest(page)) ?? false;
}

export function clearUnconfirmedSave(pageId: string, recoveryId: string) {
  try { localStorage.removeItem(UNCONFIRMED_SAVE_PREFIX + pageId + ":" + recoveryId); } catch { /* Optional storage. */ }
}

export function clearLegacyUnconfirmedSave(pageId: string) {
  try { localStorage.removeItem(UNCONFIRMED_SAVE_PREFIX + pageId); } catch { /* Optional storage. */ }
}

// Only for pages with no remaining drafts in any tab.
export function clearPageUnconfirmedSaves(pageId: string) {
  try {
    if (typeof localStorage === "undefined") return;
    const base = UNCONFIRMED_SAVE_PREFIX + pageId;
    localStorage.removeItem(base);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(base + ":")) localStorage.removeItem(key);
    }
  } catch {
    // 無視。
  }
}

export function clearAllUnconfirmedSaves() {
  try {
    if (typeof localStorage === "undefined") return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(UNCONFIRMED_SAVE_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // 無視。
  }
}
