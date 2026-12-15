// Keep the original key for the common single-editor case. When another tab
// already owns that backup, save this draft alongside it. A reloaded tab knows
// its own key, and a fresh tab can still find backups after their writers close.
import { draftFingerprint } from "@/lib/leave-page-save";

function alternatePrefix(primary: string) {
  return primary + ":tab:";
}

function alternateKeys(primary: string) {
  const prefix = alternatePrefix(primary);
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

// Only the pointer is tab-local. Browsers can discard sessionStorage without
// closing a tab, so recovery must not depend on that pointer.
export type DraftEntry = { key: string; raw: string };

export function* draftEntries(primary: string): Generator<DraftEntry> {
  let preferred: string | null = null;
  try { preferred = sessionStorage.getItem(primary); } catch { /* Optional. */ }
  if (preferred?.startsWith(alternatePrefix(primary))) {
    const raw = localStorage.getItem(preferred);
    if (raw !== null) yield { key: preferred, raw };
  }
  const raw = localStorage.getItem(primary);
  if (raw !== null) yield { key: primary, raw };
  for (const key of alternateKeys(primary)) {
    if (key === preferred) continue;
    const other = localStorage.getItem(key);
    if (other !== null) yield { key, raw: other };
  }
}

export function storedDraft(primary: string) {
  return draftEntries(primary).next().value?.raw ?? null;
}

export class NoteDraftStorage {
  private key: string;
  private last: string | null = null;
  private writeFailed = false;

  constructor(private readonly primary: string, recovered?: DraftEntry) {
    this.key = recovered?.key ?? primary;
    this.last = recovered?.raw ?? null;
  }

  get draftKey() { return this.key; }

  hasCurrentBackup() {
    try { return !this.writeFailed && this.last !== null && localStorage.getItem(this.key) === this.last; }
    catch { return false; }
  }

  write(raw: string) {
    this.writeFailed = true;
    const stored = localStorage.getItem(this.key);
    if (stored !== null && stored !== this.last) {
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.key = alternatePrefix(this.primary) + id;
      this.last = null;
    }
    localStorage.setItem(this.key, raw);
    this.last = raw;
    this.writeFailed = false;
    if (this.key !== this.primary) {
      try { sessionStorage.setItem(this.primary, this.key); } catch { /* Optional. */ }
    }
  }

  fingerprint() {
    return this.last === null ? undefined : draftFingerprint(this.last);
  }

  // The submitted revision can be newer than the last successful disk write.
  // Only that particular predecessor is safe to remove on acknowledgement.
  leaveFingerprints(draft: unknown) {
    const previous = this.fingerprint();
    const sent = this.writeFailed || !previous ? draftFingerprint(JSON.stringify(draft)) : previous;
    return { draftFingerprint: sent, ...(previous && previous !== sent ? { supersededFingerprint: previous } : {}) };
  }

  clear() {
    if (this.last !== null && localStorage.getItem(this.key) === this.last) {
      localStorage.removeItem(this.key);
    }
    this.last = null;
    if (this.key !== this.primary) {
      try {
        if (sessionStorage.getItem(this.primary) === this.key) sessionStorage.removeItem(this.primary);
      } catch { /* Optional. */ }
    }
    this.key = this.primary;
  }
}
