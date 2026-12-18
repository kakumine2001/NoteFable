import type { PageKind } from "@/lib/page-kinds";

// Preserve the existing per-kind browser/WebView preferences and the wire
// value used by older panels. Unknown or conflicting input grants nothing.
export type AutoApply = boolean | "smart";
const KEY = "notefable:ai-auto-apply:v1";

export function requestedAutoApply(form: FormData): AutoApply {
  const values = form.getAll("autoApply");
  if (values.length !== 1) return false;
  return values[0] === "smart" ? "smart" : values[0] === "1";
}

function read(): Partial<Record<PageKind, unknown>> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function loadAutoApply(kind: PageKind): AutoApply {
  const value = read()[kind];
  return value === "smart" ? "smart" : value === true;
}

export function saveAutoApply(kind: PageKind, mode: AutoApply) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...read(), [kind]: mode })); } catch { /* Session only. */ }
}
