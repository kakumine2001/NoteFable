import { optionalEnv, requireEnv } from "@/lib/env";

export function postGeminiBeta(endpoint: "decisions" | "interactions", body: object, signal?: AbortSignal) {
  const base = (optionalEnv("GEMINI_BASE_URL") || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const versioned = /\/v\d+[a-z0-9]*$/i.test(base) ? base : base + "/v1beta";
  return fetch(versioned + "/" + endpoint, {
    method: "POST",
    headers: {
      "x-goog-api-key": requireEnv("GEMINI_API_KEY"),
      "Content-Type": "application/json",
      ...(endpoint === "interactions" ? { "Api-Revision": "2026-05-20" } : {}),
    },
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
}
