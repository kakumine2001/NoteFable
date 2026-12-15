import { useEffect, useState } from "react";

// Keep the last visible value during a CSS exit. A row that starts hidden
// never mounts its contents. Reopening cancels the pending removal.
export function useExitValue<T extends string | number>(value: T | null, durationMs: number) {
  const [last, setLast] = useState(value);
  if (value !== null && last !== value) setLast(value);
  const closing = value === null && last !== null;
  const retain = closing && typeof window !== "undefined" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  useEffect(() => {
    if (!retain) return;
    const timer = setTimeout(() => setLast(null), durationMs);
    return () => clearTimeout(timer);
  }, [retain, durationMs]);
  if (closing && !retain) setLast(null);
  return retain ? last : value;
}
