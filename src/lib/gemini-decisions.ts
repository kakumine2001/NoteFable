import { decisionText } from "@/lib/decision-text";
import { safeSlice, safeStart } from "@/lib/page-ai/clip";
import { optionalEnv } from "@/lib/env";
import { postGeminiBeta } from "@/lib/gemini-beta";
import { logHarness } from "@/lib/harness-log";

export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: readonly string[] }
  | { type: "noul"; instructions: string };

export type DecisionAnswer =
  | { type: "choice"; choice: string; probability: number; margin: number }
  | { type: "score"; score: number }
  | { type: "noul"; probability: number };

const probability = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function parseAnswer(q: DecisionQuestion, answer: unknown): DecisionAnswer | null {
  if (!record(answer) || q.type !== answer.type) return null;
  if (q.type === "noul") return probability(answer.noul) ? { type: q.type, probability: answer.noul } : null;
  if (q.type === "score") {
    const { score } = answer;
    return typeof score === "number" && score >= 0 && score <= q.criteria.length - 1 ? { type: q.type, score } : null;
  }
  const { choice, probabilities } = answer;
  if (typeof choice !== "string" || !Object.hasOwn(q.criteria, choice) || !record(probabilities)) return null;
  const best = probabilities[choice];
  if (!probability(best)) return null;
  let runnerUp = 0;
  let total = 0;
  for (const key of Object.keys(q.criteria)) {
    const value = probabilities[key];
    if (!probability(value) || value > best) return null;
    if (key !== choice) runnerUp = Math.max(runnerUp, value);
    total += value;
  }
  if (Math.abs(total - 1) > 0.01) return null;
  return { type: q.type, choice, probability: best, margin: best - runnerUp };
}

// One bounded pass per batch. A decision is optional. Never retry it, use a
// provider error body as a hint or log any of the inputs or returned strings.
export async function decide(
  purpose: "route" | "rank" | "review",
  input: object,
  questions: Record<string, DecisionQuestion>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, DecisionAnswer> | null> {
  if (!optionalEnv("GEMINI_API_KEY") || !Object.keys(questions).length || signal?.aborted) return null;
  const start = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  // Some transports stop reading only after the socket unwinds. Bound the
  // caller independently, including a stalled body after successful headers.
  const canceled = Promise.withResolvers<null>();
  const onAbort = () => canceled.resolve(null);
  stop.addEventListener("abort", onAbort, { once: true });
  let outcome = "unavailable";
  let tokens: number | undefined;
  try {
    const request = postGeminiBeta("decisions", {
      model: "gemini-decision-2", input: JSON.stringify(input, (_, value) => typeof value === "string" ? decisionText(value) : value), questions,
    }, stop);
    const response = await Promise.race([canceled.promise, request]);
    if (!response || stop.aborted) {
      // The transport may still deliver headers after the abort won.
      void request.then(late => late.body?.cancel()).catch(() => {});
      return null;
    }
    if (!response.ok) {
      outcome = "http_" + response.status;
      // An error response is terminal. Never block fallback on socket cleanup.
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const result = await Promise.race([canceled.promise, response.json()]);
    if (stop.aborted) return null;
    if (Number.isSafeInteger(result?.usage?.total_input_tokens)) tokens = result.usage.total_input_tokens;
    const answers: Record<string, DecisionAnswer> = Object.create(null);
    for (const [key, question] of Object.entries(questions)) {
      const answer = parseAnswer(question, result?.answers?.[key]);
      if (!answer) {
        outcome = "invalid";
        return null;
      }
      answers[key] = answer;
    }
    outcome = "ok";
    return answers;
  } catch {
    return null;
  } finally {
    stop.removeEventListener("abort", onAbort);
    logHarness("decisions." + purpose, {
      durationMs: Date.now() - start, questions: Object.keys(questions).length, tokens,
      outcome: signal?.aborted ? "aborted" : timeout.aborted ? "timeout" : outcome,
    });
  }
}

export function excerpt(text: string, limit: number) {
  const value = decisionText(text);
  if (value.length <= limit) return value;
  const tail = Math.floor(limit / 4);
  const start = safeStart(value, value.length - tail);
  return safeSlice(value, limit - (value.length - start) - 1) + "…" + value.slice(start);
}
