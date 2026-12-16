import { createHash } from "node:crypto";
import type { AnswerStats } from "@/lib/answer-stats";
import {
  callKey, isReadOnlyTool, MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER,
  runToolCalls, STEP_LIMIT_MESSAGE, WRAP_UP_MARGIN_MS, type PendingDraft, type ToolCall, type ToolRun, type ToolRunner,
} from "@/lib/chat-tools";
import { estimateTokens, IMAGE_TOKEN_ESTIMATE, RESERVE_REFERENCE_WINDOW, TOOL_ROUND_RESERVE_TOKENS } from "@/lib/context-budget";

// One budget per answer, shared by every workspace tool and the provider.
// Time is wall time. Logical steps never include HTTP or provider retries.
type Phase = "work" | "repair" | "submit" | "answer";
type Reason = "time" | "stalled" | "context" | "search" | "steps";
type Options = {
  deadlineAt?: number;
  contextWindow?: number;
  pendingRefs?: () => PendingDraft[];
};
const ANSWER_RESERVE_MS = 20_000;
const SUBMIT_RESERVE_MS = 25_000;
const WORK_STEPS = MAX_TOOL_ROUNDS - 1;
const FINAL_NOTE = "This was your last tool step for this answer. Do not call tools again. Answer using actual results. Distinguish applied changes, pending proposals and unfinished work. Do not ask the user to repeat a request just to get more steps.";

// Tool output is private. Only digests live in the loop detector, and none
// enter logs. Page/file boundaries contain a fresh random tag on every read.
function readFingerprint(key: string, result: ToolRun) {
  const text = result.content.replace(/((?:page|file)-content) [0-9a-f]{12}/g, "$1");
  return createHash("sha256").update(key).update("\0").update(text).digest("hex");
}

// A repair is scoped to the failed operation and its original destination.
// Corrected arguments may differ, but it cannot become an unrelated write,
// a request to generate a paid image, or an implicit draft publication.
function repairTarget(call: ToolCall) {
  if (!/^propose_(note|slides|whiteboard)_(edit|create)$/.test(call.name) || call.argumentsError) return;
  const fields = call.input as Record<string, unknown> | null;
  if (!fields) return;
  if (call.name.endsWith("_edit") && typeof fields.noteId !== "string") return;
  return JSON.stringify([call.name, fields.noteId, fields.parentId, fields.projectId, fields.draft === true]);
}

function resultTokens(run: ToolRun) {
  return estimateTokens(run.content) + (run.images?.length ?? 0) * IMAGE_TOKEN_ESTIMATE;
}

// Do not truncate a private text boundary, JSON argument, or base64 image.
// A short status for an already delivered edit takes precedence over reads.
function compactResult(run: ToolRun): ToolRun {
  const proposal = run.events?.find(event => {
    const type = (event as { type?: string }).type;
    return type === "notefable.proposal" || type === "notefable.create_proposal";
  }) as { status?: string } | undefined;
  if (proposal) {
    const applied = proposal.status === "applied";
    return { ...run, images: undefined, content: JSON.stringify({ status: applied ? "applied" : "proposed", applied }) };
  }
  return {
    ...run, images: undefined, isError: true,
    content: "Result omitted for length. Do not infer its contents or claim this operation succeeded.",
  };
}

export class ToolBudget {
  private phase: Phase = "work";
  private reason?: Reason;
  private rounds = 0;
  private stalls = 0;
  private repeated = 0;
  private repeatedSteps = 0;
  private failures = 0;
  private discarded = 0;
  private attempted = false;
  private applied = 0;
  private proposed = 0;
  private previous = Date.now();
  private estimateMs = 0;
  private tokens = 0;
  private withheld = 0;
  private webSearches = 0;
  private repair?: string;
  private readonly starts = new Set<string>();
  private readonly reserve: number;
  private readonly reads = new Set<string>();
  private readonly committed = new Set<string>();
  private pending = false;
  private interruptions = 0;

  constructor(private readonly options: Options = {}) {
    const scale = Math.min(1, (options.contextWindow ?? RESERVE_REFERENCE_WINDOW) / RESERVE_REFERENCE_WINDOW);
    this.reserve = Math.floor(TOOL_ROUND_RESERVE_TOKENS * scale);
  }

  private get remaining() {
    return (this.options.deadlineAt ?? Infinity) - Date.now();
  }

  get final() { return this.phase === "answer"; }

  // Only preempt a follow-up model request which hasn't delivered text or
  // citations. Never interrupt a write, the initial answer, or a final reply.
  get interruptAt() {
    if (!this.rounds || this.final || !this.options.deadlineAt) return undefined;
    const reserveSubmit = this.pending && this.phase !== "submit";
    return this.options.deadlineAt - ANSWER_RESERVE_MS - (reserveSubmit ? SUBMIT_RESERVE_MS : 0);
  }

  recordSearches(count: number, stats?: AnswerStats) {
    this.webSearches += count;
    if (stats) stats.webSearches = this.webSearches;
  }

  get searchLimit() { return this.webSearches >= MAX_WEB_SEARCHES_PER_ANSWER; }

  interrupt() {
    this.interruptions++;
    this.deliver(this.searchLimit ? "search" : "time");
  }

  canCorrectDraft() {
    // Called during submit, before the current tool batch is accounted for.
    return this.phase === "work" && !this.searchLimit && this.rounds + 2 <= WORK_STEPS &&
      this.remaining > WRAP_UP_MARGIN_MS + Math.max(20_000, this.estimateMs) && this.tokens < this.reserve;
  }

  // These fields describe observed tool results. Textual success cannot
  // establish that the requested mutation reached the user's workspace.
  report() {
    const pendingDrafts = this.options.pendingRefs?.().length ?? Number(this.pending);
    return {
      toolRounds: this.rounds, repeatedReads: this.repeated, toolFailures: this.failures,
      ...(this.withheld ? { omittedResults: this.withheld } : {}),
      ...(this.reason ? { wrapReason: this.reason } : {}),
      ...(this.interruptions ? { interruptedRounds: this.interruptions } : {}),
      ...(this.attempted || pendingDrafts ? {
        pageWork: { applied: this.applied, proposed: this.proposed, discarded: this.discarded, pendingDrafts },
      } : {}),
    };
  }

  private deliver(reason: Reason) {
    this.reason ??= reason;
    // This extra step accepts explicit, checked submissions only. A budget
    // event never supplies checks, publishes, or grants auto-apply permission.
    this.phase = this.pending && this.phase !== "submit" && this.remaining > ANSWER_RESERVE_MS &&
      reason !== "search" ? "submit" : "answer";
  }

  private progress(calls: ToolCall[], runs: ToolRun[]) {
    let progress = false;
    let failedWrite: string | undefined;
    const previousRepeats = this.repeated;
    for (const [index, run] of runs.entries()) {
      const call = calls[index];
      const key = callKey(call);
      const write = call.name.startsWith("propose_") || call.name === "finish_page_draft";
      if (write) this.attempted = true;
      if (run.code === "duplicate") continue;
      if (run.isError) {
        this.failures++;
        if (write) failedWrite ??= repairTarget(call);
        continue;
      }
      if (isReadOnlyTool(call.name)) {
        const hash = readFingerprint(key, run);
        // Identical read_note arguments fetch successive batches of images.
        if (run.images?.length || !this.reads.has(hash)) progress = true;
        else this.repeated++;
        this.reads.add(hash);
        continue;
      }
      if (call.name === "finish_page_draft" && (call.input as { action?: string } | null)?.action === "discard") {
        this.discarded++;
        continue;
      }
      const args = call.input as { draft?: boolean; noteId?: string } | null;
      if (args?.draft && !(typeof args.noteId === "string" && args.noteId.startsWith("draft:")) && !run.events?.length) {
        if (this.starts.has(key)) continue;
        this.starts.add(key);
      }
      for (const event of run.events ?? []) {
        const { type, status } = event as { type?: string; status?: string };
        if (type !== "notefable.proposal" && type !== "notefable.create_proposal") continue;
        if (status === "applied") this.applied++;
        else this.proposed++;
        this.committed.add(key);
      }
      progress = true;
    }
    // A failed edit followed by a real reread of the same version still
    // deserves a correction. Two consecutive stale reads are different.
    this.repeatedSteps = !progress && this.repeated > previousRepeats && !failedWrite ? this.repeatedSteps + 1 : 0;
    this.stalls = progress ? 0 : this.stalls + 1;
    return failedWrite;
  }

  private fitResults(runs: ToolRun[]) {
    const sizes = runs.map(resultTokens);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    this.tokens += total;
    if (this.tokens <= this.reserve) return runs;
    // Keep complete results in order, preferentially retaining the first
    // usable evidence. Always return a matching output for every call ID.
    const fitted = [...runs];
    for (let i = runs.length - 1; i >= 0 && this.tokens > this.reserve; i--) {
      const short = compactResult(runs[i]);
      const saved = sizes[i] - resultTokens(short);
      if (saved <= 0) continue;
      this.tokens -= saved;
      this.withheld++;
      fitted[i] = short;
    }
    return fitted;
  }

  private advance() {
    const now = Date.now();
    // Allow for a slow round without assuming all future calls cost as much.
    this.estimateMs = Math.max(0, now - this.previous, this.estimateMs * 0.5);
    this.previous = now;
    this.rounds++;
  }

  // Claude pause_turn is a logical step even without a local tool call.
  // A pending server search retains auto for the required continuation only.
  pause(waiting: boolean) {
    if (this.final) throw new Error(STEP_LIMIT_MESSAGE);
    this.advance();
    if (this.searchLimit) this.deliver("search");
    else if (this.rounds >= WORK_STEPS) this.deliver("steps");
    else if (this.remaining < WRAP_UP_MARGIN_MS || this.phase !== "work") this.deliver("time");
    return this.final && !waiting;
  }

  async execute(calls: ToolCall[], runTool: ToolRunner, send: (event: object) => void, signal: AbortSignal, stats?: AnswerStats) {
    if (this.final) throw new Error(STEP_LIMIT_MESSAGE);
    for (const call of calls) this.tokens += estimateTokens(JSON.stringify(call.input) ?? "") + 32;
    const needsSubmit = this.pending || calls.some(call => (call.input as { draft?: boolean } | null)?.draft === true);
    const reserve = ANSWER_RESERVE_MS + (needsSubmit ? SUBMIT_RESERVE_MS : 0);
    const runs = await runToolCalls(calls, runTool, send, {
      signal, outcomes: stats?.tools, pending: this.options.pendingRefs?.(), committed: this.committed,
      repairIndex: this.phase === "repair" ? calls.findIndex(call => repairTarget(call) === this.repair) : undefined,
      submitOnly: this.phase === "submit", readUntil: this.options.deadlineAt === undefined ? undefined : this.options.deadlineAt - reserve,
    });
    this.advance();
    const failedWrite = this.progress(calls, runs);
    this.pending = this.options.pendingRefs
      ? this.options.pendingRefs().length > 0
      : runs.some(run => run.hasDrafts) || (this.pending && runs.every(run => run.isError));
    const fitted = this.fitResults(runs);
    if (this.searchLimit) this.deliver("search");
    else if (this.phase === "submit" || this.phase === "repair") this.deliver("time");
    else if (this.withheld || this.tokens >= this.reserve) this.deliver("context");
    else if (this.rounds >= WORK_STEPS) this.deliver("steps");
    else if (this.repeatedSteps >= 2 || this.stalls >= 3) this.deliver("stalled");
    else if (this.remaining < WRAP_UP_MARGIN_MS) {
      if (failedWrite && !this.pending && this.remaining > ANSWER_RESERVE_MS + SUBMIT_RESERVE_MS) {
        this.repair = failedWrite;
        this.phase = "repair";
        this.reason = "time";
      } else this.deliver("time");
    }
    return fitted;
  }

  // Rebuild the final tool result when an unfinished model attempt gives up
  // its time. The provider's signed history and earlier outputs stay intact.
  annotate(runs: ToolRun[]) {
    const left = WORK_STEPS - this.rounds;
    const refs = this.options.pendingRefs?.().slice(0, MAX_TOOL_CALLS_PER_ROUND).map(({ noteId, version }) => ({ noteId, version }));
    const drafts = refs?.length ? " Current temporary drafts: " + JSON.stringify(refs) + "." : "";
    let note = "";
    if (this.phase === "answer") {
      note = FINAL_NOTE + (this.pending ? " Drafts left unsubmitted have expired. Do not claim they were proposed or applied." : "");
    } else if (this.phase === "submit") {
      note = "Delivery step. Only finish_page_draft with action submit is available. Submit checked drafts now, together, with their latest versions and checks. Do not restart or discard. If a draft is unsafe, leave it unsubmitted and explain why." + drafts;
    } else if (this.phase === "repair") {
      note = "Time is short. Only one correction to the same failed operation and destination is available. Do not repeat failed arguments, rebuild the entire result or start unrelated work. Use the latest verified version.";
    } else {
      if (this.stalls) note = "No new result in this step. Use the results already returned. Correct the cause, change the query or conclude. Do not repeat unchanged work.";
      if (this.remaining < WRAP_UP_MARGIN_MS + Math.max(30_000, this.estimateMs)) {
        note += " Time is short. Deliver now. Avoid further exploration or a full rewrite.";
      } else if (left <= 2) note += " At most " + left + " more working " + (left === 1 ? "step" : "steps") + ", time permitting.";
      if (this.pending && note) note += " Submit checked work with finish_page_draft. Keep the draft and batch only essential corrections." + drafts;
    }
    if (!note || !runs.length) return runs;
    const last = runs[runs.length - 1];
    return [...runs.slice(0, -1), { ...last, content: last.content + "\n\n" + note.trim() }];
  }
}
