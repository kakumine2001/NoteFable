// The history response is authoritative across clients. Keep only local operations
// and explicit removals in memory, including while the answer row is unmounted.
export const SAVING_ANSWER = Symbol("saving");
type Pending = { key: string };
const saves = new Map<string, Pending | string>();
const unavailable = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

export function subscribeAnswerSaves(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function answerSave(key: string, savedPageId?: string) {
  const local = saves.get(key);
  if (typeof local === "object") return SAVING_ANSWER;
  const pageId = local ?? savedPageId;
  return typeof pageId === "string" && pageId && !unavailable.has(pageId) ? pageId : undefined;
}

export function startAnswerSave(key: string) {
  if (answerSave(key)) return null;
  const pending = { key };
  saves.set(key, pending);
  notify();
  return pending;
}

// The same React row may receive its stored ID while the save is in flight.
export function renameAnswerSave(from: string, to: string) {
  const value = saves.get(from);
  if (!value || from === to) return;
  saves.delete(from);
  if (typeof value === "object") value.key = to;
  saves.set(to, value);
  notify();
}

export function isCurrentAnswerSave(pending: Pending) {
  return saves.get(pending.key) === pending;
}

export function finishAnswerSave(pending: Pending, pageId?: string) {
  if (!isCurrentAnswerSave(pending)) return false;
  if (pageId) {
    unavailable.delete(pageId);
    saves.set(pending.key, pageId);
  } else {
    saves.delete(pending.key);
  }
  notify();
  return true;
}

// A cached history row can still contain the ID of a page moved to Trash.
export function markAnswerPagesUnavailable(ids: Iterable<string>) {
  for (const id of ids) unavailable.add(id);
  notify();
}

export function restoreAnswerPage(id: string) {
  if (unavailable.delete(id)) notify();
}

export function clearAnswerSaves() {
  saves.clear();
  unavailable.clear();
  notify();
}
