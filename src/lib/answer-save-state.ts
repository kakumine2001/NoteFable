import type { Message } from "@/types/chat";

export const SAVING_ANSWER = Symbol("saving");
type Pending = { key: string };
type Link = { pageId: string; revision: number };
const pending = new Map<string, Pending>();
// Keep the last known target even while it is in Trash. A replacement severs
// that association, so restoring an earlier page cannot take the link back.
const links = new Map<string, Link>();
const unavailable = new Set<string>();
const availabilityChanged = new Map<string, number>();
const lastHistory = new Map<string, number>();
let revision = 0;
let clearedAt = 0;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

export function subscribeAnswerSaves(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function answerSave(key: string, savedPageId?: string) {
  if (pending.has(key)) return SAVING_ANSWER;
  // The row may still be rendering the initial disk snapshot when the first
  // successful history has already confirmed that there is no live target.
  const sessionId = key.split("\n", 1)[0];
  const pageId = links.get(key)?.pageId ?? (lastHistory.has(sessionId) ? undefined : savedPageId);
  return typeof pageId === "string" && pageId && !unavailable.has(pageId) ? pageId : undefined;
}

// Capture order at the network boundary, including prefetches adopted later.
// Disk/memory reads never call this. A failed read doesn't supersede a success.
export function beginAnswerHistory(sessionId: string) {
  const startedAt = ++revision;
  return (messages: Message[]) => {
    if (startedAt < clearedAt) return messages;
    const first = !lastHistory.has(sessionId);
    const fresh = startedAt > (lastHistory.get(sessionId) ?? 0);
    if (fresh) lastHistory.set(sessionId, startedAt);
    let changed = first;
    const result = messages.map((row) => {
      if (row.role !== "ASSISTANT") return row;
      const key = `${sessionId}\n${row.id}`;
      const previous = links.get(key);
      if (fresh && (!previous || previous.revision < startedAt)) {
        const pageId = row.savedPageId;
        if (typeof pageId === "string" && pageId) {
          links.set(key, { pageId, revision: startedAt });
          if ((availabilityChanged.get(pageId) ?? 0) < startedAt && unavailable.delete(pageId)) changed = true;
          if (previous?.pageId !== pageId) changed = true;
        } else if (previous && !unavailable.has(previous.pageId) && (availabilityChanged.get(previous.pageId) ?? 0) < startedAt) {
          unavailable.add(previous.pageId);
          changed = true;
        }
      }
      // Reconcile before caching too. A save in flight still shows its spinner,
      // but if it fails the latest confirmed link is already underneath it.
      const target = links.get(key)?.pageId;
      const savedPageId = target && !unavailable.has(target) ? target : undefined;
      if (savedPageId === row.savedPageId) return row;
      const patched = { ...row };
      if (savedPageId) patched.savedPageId = savedPageId;
      else delete patched.savedPageId;
      return patched;
    });
    if (changed) notify();
    return result;
  };
}

export function startAnswerSave(key: string) {
  if (answerSave(key)) return null;
  const operation = { key };
  pending.set(key, operation);
  notify();
  return operation;
}

// The same React row may receive its stored ID while the save is in flight.
export function renameAnswerSave(from: string, to: string) {
  if (from === to) return;
  const operation = pending.get(from);
  const link = links.get(from);
  if (!operation && !link) return;
  if (operation) {
    pending.delete(from);
    operation.key = to;
    pending.set(to, operation);
  }
  if (link) {
    links.delete(from);
    if (link.revision > (links.get(to)?.revision ?? 0)) links.set(to, link);
  }
  notify();
}

export function isCurrentAnswerSave(operation: Pending) {
  return pending.get(operation.key) === operation;
}

export function finishAnswerSave(operation: Pending, pageId?: string) {
  if (!isCurrentAnswerSave(operation)) return false;
  pending.delete(operation.key);
  if (pageId) {
    unavailable.delete(pageId);
    links.set(operation.key, { pageId, revision: ++revision });
  }
  notify();
  return true;
}

// A cached history row can still contain the ID of a page moved to Trash.
export function markAnswerPagesUnavailable(ids: Iterable<string>) {
  for (const id of ids) {
    availabilityChanged.set(id, ++revision);
    unavailable.add(id);
  }
  notify();
}

export function restoreAnswerPage(id: string) {
  availabilityChanged.set(id, ++revision);
  if (unavailable.delete(id)) notify();
}

export function clearAnswerSaves() {
  clearedAt = ++revision;
  pending.clear();
  links.clear();
  unavailable.clear();
  availabilityChanged.clear();
  lastHistory.clear();
  notify();
}
