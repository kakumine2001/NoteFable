import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { extractCanvasSegments } from "@/lib/canvas-document";
import type { DraftRef, ToolDefinition, ToolRun } from "@/lib/chat-tools";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { fmt, type Translate } from "@/lib/i18n/translate";
import { MAX_ATTACHMENT_IMAGES_PER_PROPOSAL } from "@/lib/note-attachments";
import { NoteValidationError } from "@/lib/note-document";
import { noteFilePaths } from "@/lib/note-files";
import { discardStoredFiles } from "@/lib/stored-files";
import { AdapterError, type AdapterPage, type CreateDraft, type EditDraft, type PageAdapter } from "./adapter";
import { clipWithEllipsis } from "./clip";
import { delimitPageContent } from "./delimit";
import type { ProposalWrite } from "./proposals";
import { DRAFT_CHECKS } from "./verify";

export const FINISH_DRAFT_TOOL: ToolDefinition = {
  name: "finish_page_draft",
  description: "Submit one checked draft as a single proposal (normal confirmation and auto-apply rules), undo the last draft correction, or discard it. Only submit publishes anything. Use the latest temporary noteId and version returned by the draft. Unsubmitted drafts expire at the end of this answer.",
  parameters: {
    type: "object",
    properties: {
      noteId: { type: "string", description: "Temporary draft ID, never a saved page ID." },
      version: { type: "integer", description: "Latest draft version." },
      action: { type: "string", enum: ["submit", "undo", "discard"] },
      checks: DRAFT_CHECKS,
    },
    required: ["noteId", "version", "action", "checks"],
    additionalProperties: false,
  },
};

export function withDraftOption(tool: ToolDefinition): ToolDefinition {
  const { properties, required } = tool.parameters as { properties: Record<string, unknown>; required: string[] };
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...properties,
        draft: { type: ["boolean", "null"], description: "true to stage for finish_page_draft, null to propose now. Temporary IDs always stay drafts." },
      },
      required: [...required, "draft"],
    },
  };
}

// Temporary IDs cannot collide with workspace record IDs. The map belongs to
// ONE answer, never to the process, session or provider's compaction history.
const PREFIX = "draft:";
export const isDraftId = (id: string) => id.startsWith(PREFIX);
const MAX_BYTES = 16 * 1024 * 1024;

type Initial = { kind: "EDIT"; page: AdapterPage; draft: EditDraft; confirm?: boolean } | { kind: "CREATE"; draft: CreateDraft };
type Revision = { page: AdapterPage; draft: EditDraft | CreateDraft; bytes: number; write?: ProposalWrite };
type Entry = { initial: Initial; revisions: Revision[]; submitting?: boolean; retained?: Set<string> };
export type DraftSubmission = { write: ProposalWrite; isClosed: () => boolean; saved: () => void };

function current(entry: Entry) {
  return entry.revisions[entry.revisions.length - 1];
}

function copied(entry: Entry) {
  return entry.revisions.flatMap(step => step.draft.copiedFiles ?? []);
}

function releasable(entry: Entry, paths: string[]) {
  return paths.filter(path => !entry.retained?.has(path));
}

function cleanupCopies(paths: string[]) {
  return Promise.resolve().then(() => discardStoredFiles(paths))
    .catch((error: unknown) => logHarness("chat.draft_cleanup_failed", safeErrorFields(error), "error"));
}

function checked(adapter: PageAdapter, userId: string, draft: EditDraft | CreateDraft) {
  try {
    return adapter.validate(userId, draft.proposed);
  } catch (error) {
    if (error instanceof NoteValidationError) throw new AdapterError(error.message);
    throw error;
  }
}

function snapshot(adapter: PageAdapter, id: string, version: number, content: ReturnType<typeof checked>, base?: AdapterPage): AdapterPage {
  return {
    id, version, kind: adapter.kind, title: content.title, updatedAt: new Date(),
    icon: content.icon === undefined ? base?.icon ?? null : content.icon,
    blocks: content.blocks,
    ...(content.data && adapter.kind !== "note" ? { data: content.data, segments: extractCanvasSegments(adapter.kind, content.data) } : {}),
    ...(base ? { projectId: base.projectId, projectName: base.projectName, locked: base.locked } : {}),
  };
}

function draftResult(adapter: PageAdapter, { page, draft }: Revision): ToolRun {
  const focused = { ...page, focusIds: draft.focusIds };
  const details = adapter.inspect?.(focused, 2_400);
  const excerpt = clipWithEllipsis(adapter.read(focused, 2_400), 2_400);
  const feedback = [excerpt, details].filter(Boolean).join("\n\n");
  return {
    content: JSON.stringify({
      status: "draft", applied: false, kind: page.kind, noteId: page.id, version: page.version,
      message: "Validated draft only. Check the result against the request. Inspect or correct it using this temporary noteId and version, then call finish_page_draft with the latest version and action submit. Nothing is proposed or applied yet.",
      result: draft.summary, preview: delimitPageContent(feedback),
    }),
    label: fmt("Previewed “{title}”", { title: page.title }),
  };
}

// All writes run in order. Reads get a snapshot, never a mutable handle to
// the draft, and an aborted late write cannot resurrect a closed session.
export class PageDrafts {
  // Keep only a fingerprint of saved boards actually read in this answer.
  private readonly boards = new Map<string, { version: number; hash: string }>();

  private fingerprint(page: AdapterPage) {
    return createHash("sha256").update(JSON.stringify([page.title, page.icon, page.data])).digest("hex");
  }

  rememberBoard(page: AdapterPage) {
    this.boards.set(page.id, { version: page.version, hash: this.fingerprint(page) });
  }

  boardChange(page: AdapterPage, version: number) {
    const prior = this.boards.get(page.id);
    if (!prior || prior.version !== version || page.version <= version) return "unknown";
    return prior.hash === this.fingerprint(page) ? "unchanged" : "changed";
  }

  private readonly entries = new Map<string, Entry>();
  private readonly cleanups: Promise<void>[] = [];
  private bytes = 0;
  private closed = false;

  constructor(private readonly userId: string, private readonly sessionId: string) {}

  get pending() {
    return this.entries.size;
  }

  pendingRefs() {
    return Array.from(this.entries, ([noteId, entry]) => ({
      noteId, version: current(entry).page.version, kind: current(entry).page.kind,
      ...(entry.initial.kind === "EDIT" ? { pageId: entry.initial.page.id } : {}),
    }));
  }

  assertOwner(userId: string, sessionId: string) {
    if (this.closed || userId !== this.userId || sessionId !== this.sessionId) throw new AdapterError("Draft session unavailable.");
  }

  forPage(pageId: string) {
    for (const [id, entry] of this.entries) {
      if (entry.initial.kind === "EDIT" && entry.initial.page.id === pageId) return id;
    }
  }

  private get(id: string, version?: number) {
    const entry = this.entries.get(id);
    if (!entry) throw new AdapterError("Draft not found. Drafts last only for the current answer. Read the saved page again if needed.");
    if (entry.submitting) throw new AdapterError("This draft is already being submitted. Wait for the submission result.");
    if (version !== undefined && current(entry).page.version !== version) throw new AdapterError("Draft version changed. Call read_note on this draft and use its latest version.");
    return entry;
  }

  read(id: string, version?: number) {
    const entry = this.get(id, version);
    return { page: { ...current(entry).page }, previous: entry.revisions.at(-2)?.page, appendOnly: entry.initial.kind === "EDIT" && entry.initial.confirm, base: entry.initial.kind === "EDIT" ? entry.initial.page : null };
  }

  async stage(adapter: PageAdapter, input: Initial, signal?: AbortSignal, replacement?: DraftRef): Promise<ToolRun> {
    const { draft } = input;
    try {
      if (this.closed || signal?.aborted) throw new AdapterError("This answer was stopped.");
      const base = input.kind === "EDIT" ? input.page : undefined;
      const prior = base && isDraftId(base.id) ? this.get(base.id, base.version) : undefined;
      // Proposal preparation may have awaited attachment copies. Recheck the
      // exact draft revision here before the synchronous, all-or-nothing swap.
      const old = replacement && this.get(replacement.noteId, replacement.version);
      if (replacement) {
        if (!Number.isSafeInteger(replacement.version) || prior || !base || old?.initial.kind !== "EDIT" ||
            old.initial.page.id !== base.id || old.initial.page.kind !== adapter.kind || base.kind !== adapter.kind) {
          throw new AdapterError("Only replace the current edit draft of the same saved page.");
        }
        if (old.initial.confirm && input.kind === "EDIT") input = { ...input, confirm: true };
      } else if (base && !prior && this.forPage(base.id)) {
        throw new AdapterError("A draft already exists for this page. Continue that draft first.");
      }
      const entry = prior ?? { initial: input, revisions: [] };
      const content = checked(adapter, this.userId, draft);
      const files = [...copied(entry), ...draft.copiedFiles ?? []];
      if (files.length > MAX_ATTACHMENT_IMAGES_PER_PROPOSAL) {
        throw new AdapterError(`At most ${MAX_ATTACHMENT_IMAGES_PER_PROPOSAL} attached images can be copied into one draft, including earlier steps. Undo or discard before retrying.`);
      }
      const bytes = Buffer.byteLength(JSON.stringify(draft));
      const replacedBytes = old?.revisions.reduce((sum, revision) => sum + revision.bytes, 0) ?? 0;
      if (this.bytes - replacedBytes + bytes > MAX_BYTES) throw new AdapterError("Draft memory limit reached. Submit or discard other drafts, or use smaller edits.");
      const id = prior ? current(prior).page.id : PREFIX + randomUUID();
      const page = snapshot(adapter, id, prior ? current(prior).page.version + 1 : 1, content, base);
      const step = { page, draft, bytes };
      const result = draftResult(adapter, step);
      if (replacement && old) {
        this.remove(replacement.noteId, old);
        const unused = releasable(old, copied(old));
        if (unused.length) this.cleanups.push(cleanupCopies(unused));
      }
      entry.revisions.push(step);
      this.bytes += bytes;
      this.entries.set(id, entry);
      return result;
    } catch (error) {
      if (draft.copiedFiles?.length) await discardStoredFiles(draft.copiedFiles);
      throw error;
    }
  }

  async undo(adapter: PageAdapter, id: string, version: number) {
    const entry = this.get(id, version);
    if (entry.revisions.length < 2) throw new AdapterError("No draft correction to undo. Use discard to remove the draft.");
    const last = current(entry);
    const previous = entry.revisions[entry.revisions.length - 2];
    // Don't recycle a version number; a tool call made against an old
    // revision must still fail even after we rewind to its content.
    const restored = { ...previous, page: { ...previous.page, version: version + 1, updatedAt: new Date() } };
    const result = draftResult(adapter, restored);
    entry.revisions.splice(-2, 2, restored);
    this.bytes -= last.bytes;
    const files = releasable(entry, last.draft.copiedFiles ?? []);
    if (files.length) await discardStoredFiles(files);
    return result;
  }

  private remove(id: string, entry: Entry) {
    this.entries.delete(id);
    for (const revision of entry.revisions) this.bytes -= revision.bytes;
  }

  async discard(id: string, version: number) {
    const entry = this.get(id, version);
    this.remove(id, entry);
    const files = releasable(entry, copied(entry));
    if (files.length) await discardStoredFiles(files);
  }

  // Reserve the revision for a single writer. A failed placement lookup or
  // save leaves the draft and its undo history intact for a retry.
  async submit(
    adapter: PageAdapter, id: string, version: number,
    publish: (input: Initial, submission: DraftSubmission) => Promise<ToolRun>, t?: Translate,
  ): Promise<ToolRun> {
    const entry = this.get(id, version);
    const { initial } = entry;
    const revision = current(entry);
    const { page, draft } = revision;
    const content = checked(adapter, this.userId, draft);
    const base = initial.kind === "EDIT" ? initial.page : null;
    if (base && base.title === page.title && base.icon === page.icon &&
        isDeepStrictEqual(base.blocks, page.blocks) && isDeepStrictEqual(base.data ?? null, page.data ?? null)) {
      throw new AdapterError("The final draft changes nothing. Discard it or make a correction.");
    }
    const files = copied(entry);
    const used = new Set(content.filePaths ?? noteFilePaths(content.blocks));
    const copiedFiles = files.filter(path => used.has(path));
    const unused = files.filter(path => !used.has(path));
    const revised = entry.revisions.length > 1;
    const steps = entry.revisions.map(step => step.draft);
    const final = revised ? adapter.reconcile?.(base, page, steps, t) : undefined;
    const fileWarnings = steps.flatMap(step => step.fileWarnings ?? []).filter(warning => used.has(warning.path));
    let summary = final?.summary ?? draft.summary;
    if (revised && fileWarnings.length) {
      const other = Array.isArray(summary?.warnings) ? summary.warnings : [];
      summary = { ...summary, warnings: [...new Set([...other, ...fileWarnings.map(warning => warning.message)])] };
    }
    const focusIds = [...new Set(entry.revisions.flatMap(step => step.draft.focusIds ?? []))];
    const common = {
      ...initial.draft, ...(revised ? { images: undefined, changes: final?.changes ?? steps.flatMap(step => step.changes ?? []) } : {}),
      proposed: { ...initial.draft.proposed, ...draft.proposed }, copiedFiles, fileWarnings, focusIds, summary,
    };
    const result: Initial = initial.kind === "EDIT"
      ? { kind: "EDIT", page: initial.page, confirm: initial.confirm, draft: {
        ...common, changes: common.changes ?? [],
        smartSafe: steps.every(step => "smartSafe" in step && step.smartSafe === true),
        title: initial.page.title === page.title ? undefined : { before: initial.page.title, after: page.title },
      } }
      : { kind: "CREATE", draft: {
        ...common, title: page.title, icon: page.icon, content: final?.content ?? initial.draft.content,
      } };
    let saved = false;
    const write = revision.write ??= {};
    entry.submitting = true;
    try {
      return await publish(result, {
        write,
        isClosed: () => this.closed,
        saved: () => {
          // A stored proposal owns its referenced copies, even if automatic
          // application fails later or the answer closes during the save.
          saved = true;
          if (!this.closed) this.remove(id, entry);
        },
      });
    } finally {
      entry.submitting = false;
      if (!saved && write.attempt) {
        // A committed proposal may still need these copies after the draft
        // is corrected, undone or abandoned. Only the collector may free them.
        entry.retained ??= new Set();
        for (const path of copiedFiles) entry.retained.add(path);
      }
      const release = releasable(entry, saved ? unused : this.closed ? files : []);
      if (release.length) {
        // Never delay recording the proposal ID (and its undo card) behind
        // blob deletion. The stream joins these jobs after saving the answer.
        const cleanup = cleanupCopies(release);
        if (this.closed) await cleanup;
        else this.cleanups.push(cleanup);
      }
    }
  }

  async close() {
    this.closed = true;
    // An in-flight save decides which files to release when it settles.
    const files = [...this.entries.values()].filter(entry => !entry.submitting).flatMap(entry => releasable(entry, copied(entry)));
    this.entries.clear();
    this.bytes = 0;
    if (files.length) this.cleanups.push(discardStoredFiles(files));
    await Promise.all(this.cleanups);
  }
}
