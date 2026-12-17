import { afterEach, expect, it, vi } from "vitest";
import { loadAutoApply, requestedAutoApply, saveAutoApply } from "./ai-auto-apply";

afterEach(() => vi.unstubAllGlobals());

it("treats invalid or ambiguous permissions as always ask", () => {
  const form = new FormData();
  expect(requestedAutoApply(form)).toBe(false);
  form.append("autoApply", "1");
  form.append("autoApply", "smart");
  expect(requestedAutoApply(form)).toBe(false);
  form.set("autoApply", "true");
  expect(requestedAutoApply(form)).toBe(false);
  const getItem = vi.fn().mockReturnValueOnce("{").mockReturnValueOnce('{"note":"true"}').mockReturnValueOnce('{"note":"smart"}');
  vi.stubGlobal("localStorage", { getItem });
  expect(loadAutoApply("note")).toBe(false);
  expect(loadAutoApply("note")).toBe(false);
  expect(loadAutoApply("note")).toBe("smart");
});

it("defaults to review when browser storage is unavailable", () => {
  const unavailable = () => { throw new Error("denied"); };
  vi.stubGlobal("localStorage", { getItem: unavailable, setItem: unavailable });
  expect(loadAutoApply("slides")).toBe(false);
  expect(() => saveAutoApply("slides", false)).not.toThrow();
});
