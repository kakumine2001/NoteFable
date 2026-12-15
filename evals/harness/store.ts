import { AsyncLocalStorage } from "node:async_hooks";
import type { CanvasData, CanvasSegment } from "@/lib/canvas-document";
import { blockText, walkBlocks } from "@/lib/note-text";
import type { PageKind } from "@/lib/page-kinds";
import { canvasSegmentsFor } from "./fixtures";
import type {
  EvalFixturePage,
  EvalFixtureProject,
  RecordedUnsupportedCall,
  StoredEvalProposal,
} from "./types";

// 評価ハーネス用のインメモリ Prisma ダブル。
// 実データベースには一切接続せず、POST /api/chat と src/lib/page-ai/tools.ts が実際に発行する
// クエリだけを正確に再現する。未対応のモデル・メソッド・演算子・オプション・生 SQL が呼ばれた場合は
// 呼び出しを unsupportedCalls へ記録した上で即座に例外を投げる。

export class UnsupportedPrismaCallError extends Error {
  constructor(call: string, detail?: string) {
    super(`InMemoryEvalStore does not support ${call}${detail ? `: ${detail}` : ""}`);
    this.name = "UnsupportedPrismaCallError";
  }
}

export class StaleEvalRunError extends Error {
  constructor(detail?: string) {
    super(`Stale or aborted eval run cannot access InMemoryEvalStore${detail ? `: ${detail}` : ""}`);
    this.name = "StaleEvalRunError";
  }
}

// 実行ごとの AsyncLocalStorage コンテキスト。タイムアウト等で中断した実行の残骸が
// 次の実行（別モデル・別反復・別ストア）へ読み書き・汚染できないよう世代トークンで隔離する。
export type EvalRunStoreContext = {
  runId: string;
  store: InMemoryEvalStore;
  generation: number;
  isActive: () => boolean;
};

const evalRunStoreStorage = new AsyncLocalStorage<EvalRunStoreContext>();

export function runWithEvalRunContext<T>(ctx: EvalRunStoreContext, fn: () => T): T {
  return evalRunStoreStorage.run(ctx, fn);
}

export function getEvalRunContext(): EvalRunStoreContext | undefined {
  return evalRunStoreStorage.getStore();
}

export function getActiveEvalRunStore(): InMemoryEvalStore | undefined {
  return evalRunStoreStorage.getStore()?.store;
}

export type StoredSession = {
  id: string;
  userId: string;
  title: string;
  position: number;
  icon: string | null;
  pinned: boolean;
  titleManual: boolean;
  projectId: string | null;
  noteId: string | null;
  stopRequestedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type StoredMessage = {
  id: string;
  sessionId: string;
  role: "USER" | "ASSISTANT" | "SYSTEM";
  content: string;
  model: string | null;
  reasoningEffort: string | null;
  providerContext: string | null;
  activity: string | null;
  thinkingMs: number | null;
  parentId: string | null;
  selectedAt: Date | null;
  active: boolean;
  createdAt: Date;
};

export type StoredAttachment = {
  id: string;
  messageId: string;
  filename: string;
  mimeType: string;
  size: number;
  extractedText: string | null;
  imageStoragePath: string | null;
  createdAt: Date;
};

export type StoredMessageNote = {
  messageId: string;
  noteId: string;
  position: number;
  selectionIds: string | null;
};

export type StoredProject = {
  id: string;
  userId: string;
  name: string;
  instructions: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type StoredPage = {
  id: string;
  userId: string;
  title: string;
  position: number;
  kind: PageKind;
  icon: string | null;
  cover: string | null;
  coverPosition: number | null;
  blocks: unknown[];
  version: number;
  projectId: string | null;
  deletedAt: Date | null;
  parentId: string | null;
  favoritedAt: Date | null;
  fullWidth: boolean;
  smallText: boolean;
  font: string;
  locked: boolean;
  shareToken: string | null;
  shareEnabled: boolean;
  shareIncludeSubpages: boolean;
  shareExpiresAt: Date | null;
  shareExcludeFromParent: boolean;
  aiUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type StoredCanvas = {
  noteId: string;
  data: CanvasData;
  segments: CanvasSegment[];
  links: string[];
  hash: string;
  size: number;
  updatedAt: Date;
};

export type StoredRevision = {
  id: string;
  noteId: string;
  userId: string;
  reason: "AUTO" | "AI_EDIT" | "RESTORE";
  title: string;
  icon: string | null;
  blocks: unknown[];
  data: unknown;
  version: number;
  createdAt: Date;
};

export type StoredFileRow = {
  path: string;
  userId: string | null;
  kind: string;
  size: number | null;
  releasedAt: Date | null;
  deletingAt: Date | null;
  createdAt: Date;
};

type SqlLike = { strings?: readonly string[]; sql?: string; values?: readonly unknown[] };
type WhereRecord = Record<string, unknown>;
type OrderEntry = Record<string, "asc" | "desc" | Record<string, "asc" | "desc">>;
type FailUnsupportedFn = (call: string, detail?: string) => never;

// 各モデルの許可フィールド一覧。空テーブルに対しても未対応の where / select / orderBy を即座に検出する。
const MODEL_FIELDS = {
  session: new Set([
    "id", "userId", "title", "position", "icon", "pinned", "titleManual",
    "projectId", "noteId", "stopRequestedAt", "createdAt", "updatedAt",
  ]),
  message: new Set([
    "id", "sessionId", "role", "content", "model", "reasoningEffort",
    "providerContext", "activity", "thinkingMs", "parentId", "selectedAt", "active", "createdAt",
  ]),
  attachment: new Set([
    "id", "messageId", "filename", "mimeType", "size", "extractedText", "imageStoragePath", "createdAt",
  ]),
  messageNote: new Set(["messageId", "noteId", "position", "selectionIds"]),
  chatProject: new Set(["id", "userId", "name", "instructions", "createdAt", "updatedAt"]),
  notePage: new Set([
    "id", "userId", "title", "position", "kind", "icon", "cover", "coverPosition", "blocks",
    "version", "projectId", "deletedAt", "parentId", "favoritedAt", "fullWidth", "smallText",
    "font", "locked", "shareToken", "shareEnabled", "shareIncludeSubpages", "shareExpiresAt",
    "shareExcludeFromParent", "aiUpdatedAt", "createdAt", "updatedAt",
  ]),
  noteCanvas: new Set(["noteId", "data", "segments", "links", "hash", "size", "updatedAt"]),
  noteProposal: new Set([
    "id", "userId", "sessionId", "messageId", "kind", "status", "pageKind", "payload",
    "appliedPageId", "autoApplied", "appliedVersion", "revisionId", "createdAt", "updatedAt",
  ]),
  noteRevision: new Set([
    "id", "noteId", "userId", "reason", "title", "icon", "blocks", "data", "version", "createdAt",
  ]),
  storedFile: new Set(["path", "userId", "kind", "size", "releasedAt", "deletingAt", "createdAt"]),
} as const;

const SUPPORTED_FILTER_OPS = new Set(["equals", "in", "notIn", "not", "lt", "lte", "gt", "gte"]);
const TITLE_LIKE_RE = /(?:^|[^\w"])p\."title"\s+LIKE\s*$/;
const TITLE_REGEX_RE = /(?:^|[^\w"])p\."title"\s+~\s*$/;
const BODY_LIKE_RE = /(?:^|[^\w"])t\."body"\s+LIKE\s*$/;
const BODY_REGEX_RE = /(?:^|[^\w"])t\."body"\s+~\s*$/;

type RelationWhereSchema = Record<string, { fields: ReadonlySet<string>; relations?: RelationWhereSchema }>;

function validateArgs(
  callSite: string,
  args: Record<string, unknown> | undefined,
  allowedKeys: readonly string[],
  fail: FailUnsupportedFn,
): void {
  if (!args || typeof args !== "object") return;
  const allowed = new Set(allowedKeys);
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (!allowed.has(key)) {
      fail(callSite, `unsupported option "${key}"`);
    }
  }
}

function validateCondition(
  callSite: string,
  field: string,
  expected: unknown,
  fail: FailUnsupportedFn,
): void {
  if (expected === undefined || expected === null || expected instanceof Date) return;
  if (typeof expected !== "object") return;
  if (Array.isArray(expected)) {
    fail(callSite, `unsupported array filter on "${field}"`);
  }
  const entries = Object.entries(expected as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  for (const [op, val] of entries) {
    if (!SUPPORTED_FILTER_OPS.has(op)) {
      fail(callSite, `unsupported where operator "${op}" on "${field}"`);
    }
    if ((op === "in" || op === "notIn") && !Array.isArray(val)) {
      fail(callSite, `operator "${op}" on "${field}" requires an array`);
    }
    if ((op === "lt" || op === "lte" || op === "gt" || op === "gte") && !(val instanceof Date || typeof val === "number")) {
      fail(callSite, `operator "${op}" on "${field}" only supports Date or number`);
    }
    if (op === "equals" || op === "not") {
      validateCondition(callSite, `${field}.${op}`, val, fail);
    }
  }
}

function validateWhere(
  callSite: string,
  where: WhereRecord | undefined,
  fields: ReadonlySet<string>,
  fail: FailUnsupportedFn,
  relations?: RelationWhereSchema,
): void {
  if (!where) return;
  if (typeof where !== "object" || Array.isArray(where)) {
    fail(callSite, "where must be an object");
  }
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    if (relations && key in relations) {
      if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
        fail(callSite, `unsupported relation filter on "${key}"`);
      }
      validateWhere(callSite, expected as WhereRecord, relations[key].fields, fail, relations[key].relations);
      continue;
    }
    if (!fields.has(key)) {
      fail(callSite, `unsupported where field or combinator "${key}"`);
    }
    validateCondition(callSite, key, expected, fail);
  }
}

function validateOrderBy(
  callSite: string,
  orderBy: OrderEntry | OrderEntry[] | undefined,
  fields: ReadonlySet<string>,
  fail: FailUnsupportedFn,
  nestedRelations?: Record<string, ReadonlySet<string>>,
): void {
  if (!orderBy) return;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  for (const spec of specs) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      fail(callSite, "invalid orderBy entry");
    }
    for (const [field, dirOrNested] of Object.entries(spec)) {
      if (typeof dirOrNested === "string") {
        if (!fields.has(field)) {
          fail(callSite, `unsupported orderBy field "${field}"`);
        }
        if (dirOrNested !== "asc" && dirOrNested !== "desc") {
          fail(callSite, `unsupported orderBy direction "${dirOrNested}" on "${field}"`);
        }
      } else if (dirOrNested && typeof dirOrNested === "object" && !Array.isArray(dirOrNested)) {
        const subFields = nestedRelations?.[field];
        if (!subFields) {
          fail(callSite, `unsupported nested orderBy "${field}"`);
        }
        for (const [subField, dir] of Object.entries(dirOrNested)) {
          if (!subFields.has(subField)) {
            fail(callSite, `unsupported nested orderBy field "${field}.${subField}"`);
          }
          if (dir !== "asc" && dir !== "desc") {
            fail(callSite, `unsupported orderBy direction "${String(dir)}" on "${field}.${subField}"`);
          }
        }
      } else {
        fail(callSite, `unsupported orderBy spec for "${field}"`);
      }
    }
  }
}

function validateSelect(
  callSite: string,
  select: Record<string, unknown> | undefined,
  fields: ReadonlySet<string>,
  fail: FailUnsupportedFn,
  computedKeys?: ReadonlySet<string>,
): void {
  if (!select) return;
  if (typeof select !== "object" || Array.isArray(select)) {
    fail(callSite, "select must be an object");
  }
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    if (computedKeys?.has(key)) continue;
    if (!fields.has(key)) {
      fail(callSite, `unsupported select field "${key}"`);
    }
    if (spec !== true) {
      fail(callSite, `unsupported nested select on scalar field "${key}"`);
    }
  }
}

function compareOrderable(actual: unknown, bound: Date | number): number | null {
  if (bound instanceof Date) {
    if (!(actual instanceof Date)) return null;
    return actual.getTime() - bound.getTime();
  }
  if (typeof actual !== "number") return null;
  return actual - bound;
}

// 検証済みの Prisma where 条件を評価する（スカラー一致・equals / in / notIn / not・lt / lte / gt / gte）。
function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (expected === undefined) return true;
  if (expected === null || typeof expected !== "object" || expected instanceof Date) {
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
    return actual === expected;
  }
  const ops = expected as Record<string, unknown>;
  if ("equals" in ops && ops.equals !== undefined) {
    if (!matchesCondition(actual, ops.equals)) return false;
  }
  if ("in" in ops && Array.isArray(ops.in)) {
    if (!ops.in.includes(actual)) return false;
  }
  if ("notIn" in ops && Array.isArray(ops.notIn)) {
    if (ops.notIn.includes(actual)) return false;
  }
  if ("not" in ops && ops.not !== undefined) {
    if (matchesCondition(actual, ops.not)) return false;
  }
  if ("lt" in ops && ops.lt !== undefined) {
    const cmp = compareOrderable(actual, ops.lt as Date | number);
    if (cmp === null || cmp >= 0) return false;
  }
  if ("lte" in ops && ops.lte !== undefined) {
    const cmp = compareOrderable(actual, ops.lte as Date | number);
    if (cmp === null || cmp > 0) return false;
  }
  if ("gt" in ops && ops.gt !== undefined) {
    const cmp = compareOrderable(actual, ops.gt as Date | number);
    if (cmp === null || cmp <= 0) return false;
  }
  if ("gte" in ops && ops.gte !== undefined) {
    const cmp = compareOrderable(actual, ops.gte as Date | number);
    if (cmp === null || cmp < 0) return false;
  }
  return true;
}

function matchesRow<T extends Record<string, unknown>>(
  row: T,
  where: WhereRecord | undefined,
  relations?: Record<string, (value: WhereRecord) => boolean>,
): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    if (relations && key in relations) {
      if (!relations[key](expected as WhereRecord)) return false;
      continue;
    }
    if (!matchesCondition(row[key], expected)) return false;
  }
  return true;
}

// PostgreSQL 既定の NULL 順序に合わせる（ASC は NULLS LAST、DESC は -cmp で NULLS FIRST）。
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function sortRows<T extends Record<string, unknown>>(
  rows: T[],
  orderBy: OrderEntry | OrderEntry[] | undefined,
  resolveNested?: (row: T, relation: string, field: string) => unknown,
): T[] {
  if (!orderBy) return rows;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((left, right) => {
    for (const spec of specs) {
      for (const [field, dirOrNested] of Object.entries(spec)) {
        if (typeof dirOrNested === "string") {
          const cmp = compareValues(left[field], right[field]);
          if (cmp !== 0) return dirOrNested === "desc" ? -cmp : cmp;
        } else if (dirOrNested && typeof dirOrNested === "object" && resolveNested) {
          for (const [subField, dir] of Object.entries(dirOrNested)) {
            const cmp = compareValues(resolveNested(left, field, subField), resolveNested(right, field, subField));
            if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
          }
        }
      }
    }
    return 0;
  });
}

// select 指定があるときだけ対象フィールドを抜き出す。
function pickFields<T extends Record<string, unknown>>(
  row: T,
  select: Record<string, unknown> | undefined,
  computed?: Record<string, (sel: unknown) => unknown>,
): Record<string, unknown> {
  if (!select) return structuredClone(row);
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    if (computed && key in computed) {
      out[key] = computed[key](spec);
    } else {
      out[key] = structuredClone(row[key]);
    }
  }
  return out;
}

// PostgreSQL の LIKE（ESCAPE '!'）を JavaScript の正規表現に変換する。
function likePatternToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "!" && i + 1 < pattern.length) {
      i += 1;
      regex += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "%") {
      regex += "[\\s\\S]*";
    } else if (ch === "_") {
      regex += "[\\s\\S]";
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex, "u");
}

function pageSearchBody(page: StoredPage, canvas: StoredCanvas | undefined): string {
  if (page.kind !== "note") {
    return (canvas?.segments ?? []).map((seg) => seg.text).filter(Boolean).join(" ");
  }
  const parts: string[] = [];
  for (const block of walkBlocks(page.blocks)) {
    const text = blockText(block).trim();
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

export class InMemoryEvalStore {
  private static nextStoreId = 0;

  readonly storeId = ++InMemoryEvalStore.nextStoreId;
  sessions = new Map<string, StoredSession>();
  messages = new Map<string, StoredMessage>();
  attachments = new Map<string, StoredAttachment>();
  messageNotes: StoredMessageNote[] = [];
  projects = new Map<string, StoredProject>();
  pages = new Map<string, StoredPage>();
  canvases = new Map<string, StoredCanvas>();
  proposals = new Map<string, StoredEvalProposal>();
  revisions = new Map<string, StoredRevision>();
  storedFiles = new Map<string, StoredFileRow>();
  // 実行中に踏まれた未対応 Prisma 呼び出しをすべて記録する（ツール側で catch されても失われない）。
  unsupportedCalls: RecordedUnsupportedCall[] = [];

  private generation = 0;
  private sealed = false;
  private seq = 0;
  private clock = Date.parse("2026-12-01T00:00:00.000Z");

  get currentGeneration(): number {
    return this.generation;
  }

  seal(): void {
    this.sealed = true;
  }

  private assertActiveContext(operation: string): void {
    if (this.sealed) {
      throw new StaleEvalRunError(`${operation} blocked on sealed store s${this.storeId}`);
    }
    const ctx = evalRunStoreStorage.getStore();
    if (!ctx) return;
    if (ctx.store !== this) {
      throw new StaleEvalRunError(`${operation} attempted by run ${ctx.runId} against foreign store s${this.storeId}`);
    }
    if (!ctx.isActive()) {
      throw new StaleEvalRunError(`${operation} blocked after run ${ctx.runId} ended`);
    }
    if (ctx.generation !== this.generation) {
      throw new StaleEvalRunError(
        `${operation} blocked for stale generation ${ctx.generation} (current ${this.generation}, run ${ctx.runId})`,
      );
    }
  }

  private readonly failUnsupported: FailUnsupportedFn = (call: string, detail?: string): never => {
    this.assertActiveContext(call);
    this.unsupportedCalls.push({ call, ...(detail ? { detail } : {}) });
    throw new UnsupportedPrismaCallError(call, detail);
  };

  // テスト間・ストア間・世代間で時刻や ID が衝突しないよう一意な識別子を発行する。
  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_s${this.storeId}_g${this.generation}_${this.seq}`;
  }

  private nextTime(): Date {
    this.clock += 10;
    return new Date(this.clock);
  }

  reset() {
    this.generation += 1;
    this.sealed = false;
    this.sessions.clear();
    this.messages.clear();
    this.attachments.clear();
    this.messageNotes = [];
    this.projects.clear();
    this.pages.clear();
    this.canvases.clear();
    this.proposals.clear();
    this.revisions.clear();
    this.storedFiles.clear();
    this.unsupportedCalls = [];
    this.seq = 0;
    this.clock = Date.parse("2026-12-01T00:00:00.000Z");
  }

  seed(opts: {
    userId: string;
    pages: EvalFixturePage[];
    projects?: EvalFixtureProject[];
    sessionId: string;
    panelPageId?: string | null;
  }): number {
    this.reset();
    const now = this.nextTime();

    for (const proj of opts.projects ?? []) {
      this.projects.set(proj.id, {
        id: proj.id,
        userId: opts.userId,
        name: proj.name,
        instructions: proj.instructions ?? null,
        createdAt: now,
        updatedAt: now,
      });
    }

    opts.pages.forEach((page, position) => {
      const updatedAt = page.updatedAt ?? new Date(now.getTime() + position * 1000);
      this.pages.set(page.id, {
        id: page.id,
        userId: opts.userId,
        title: page.title,
        position,
        kind: page.kind,
        icon: page.icon ?? null,
        cover: null,
        coverPosition: null,
        blocks: page.kind === "note" ? structuredClone(page.blocks ?? []) : [],
        version: page.version ?? 1,
        projectId: page.projectId ?? null,
        deletedAt: null,
        parentId: page.parentId ?? null,
        favoritedAt: null,
        fullWidth: false,
        smallText: false,
        font: "default",
        locked: page.locked ?? false,
        shareToken: null,
        shareEnabled: false,
        shareIncludeSubpages: true,
        shareExpiresAt: null,
        shareExcludeFromParent: false,
        aiUpdatedAt: null,
        createdAt: updatedAt,
        updatedAt,
      });
      if (page.kind !== "note") {
        const data = structuredClone(page.data ?? (page.kind === "whiteboard" ? { elements: [] } : { slides: [] }));
        const segments = canvasSegmentsFor(page);
        this.canvases.set(page.id, {
          noteId: page.id,
          data,
          segments,
          links: [],
          hash: `eval-hash-${page.id}`,
          size: Buffer.byteLength(JSON.stringify(data), "utf8"),
          updatedAt,
        });
      }
    });

    // titleManual: true にして評価ターンで AI タイトル生成リクエストが走らないようにする。
    this.sessions.set(opts.sessionId, {
      id: opts.sessionId,
      userId: opts.userId,
      title: "Eval session",
      position: 0,
      icon: null,
      pinned: false,
      titleManual: true,
      projectId: null,
      noteId: opts.panelPageId ?? null,
      stopRequestedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return this.generation;
  }

  private snapshot() {
    return {
      sessions: structuredClone(this.sessions),
      messages: structuredClone(this.messages),
      attachments: structuredClone(this.attachments),
      messageNotes: structuredClone(this.messageNotes),
      projects: structuredClone(this.projects),
      pages: structuredClone(this.pages),
      canvases: structuredClone(this.canvases),
      proposals: structuredClone(this.proposals),
      revisions: structuredClone(this.revisions),
      storedFiles: structuredClone(this.storedFiles),
    };
  }

  private restore(snap: ReturnType<InMemoryEvalStore["snapshot"]>) {
    this.sessions = snap.sessions;
    this.messages = snap.messages;
    this.attachments = snap.attachments;
    this.messageNotes = snap.messageNotes;
    this.projects = snap.projects;
    this.pages = snap.pages;
    this.canvases = snap.canvases;
    this.proposals = snap.proposals;
    this.revisions = snap.revisions;
    this.storedFiles = snap.storedFiles;
  }

  private wrapDelegate<T extends Record<string, unknown>>(modelName: string, impl: T): T {
    return new Proxy(impl, {
      get: (target, prop, receiver) => {
        if (typeof prop === "symbol") {
          return Reflect.get(target, prop, receiver);
        }
        if (prop in target) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value === "function") {
            return async (...args: unknown[]) => {
              this.assertActiveContext(`prisma.${modelName}.${String(prop)}`);
              return await (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return value;
        }
        return () => {
          this.assertActiveContext(`prisma.${modelName}.${String(prop)}`);
          return this.failUnsupported(`prisma.${modelName}.${String(prop)}`);
        };
      },
    });
  }

  private handleQueryRaw(query: SqlLike): unknown[] {
    const sqlText = typeof query?.sql === "string"
      ? query.sql
      : Array.isArray(query?.strings)
        ? query.strings.join("?")
        : "";
    const strings = Array.isArray(query?.strings) ? query.strings : [];
    const values = Array.isArray(query?.values) ? query.values : [];

    // 1. chat-branch-store.ts の lockSession（SELECT "id" FROM "notefable"."Session" WHERE ... FOR UPDATE）
    if (sqlText.includes('."Session"') && sqlText.includes("FOR UPDATE")) {
      const sessionId = typeof values[0] === "string" ? values[0] : "";
      const userId = typeof values[1] === "string" ? values[1] : undefined;
      const row = this.sessions.get(sessionId);
      if (!row || (userId && row.userId !== userId)) return [];
      return [{ id: row.id }];
    }

    // 2. page-ai/tools.ts の searchPagesByKeyword（NotePage + NoteCanvas のキーワード検索）
    if (sqlText.includes('."NotePage"') && sqlText.includes("jsonb_array_elements_text")) {
      return this.executeKeywordPageSearch(strings, values);
    }

    // A page tool reads the page, optional project and canvas at one snapshot.
    if (sqlText.includes('."NotePage" p') && sqlText.includes('."NoteCanvas" c')
      && sqlText.includes('p."id" = ?') && sqlText.includes('p."userId" = ?') && sqlText.includes('p."deletedAt" IS NULL')) {
      const [pageId, userId] = values;
      const page = typeof pageId === "string" ? this.pages.get(pageId) : undefined;
      if (!page || page.userId !== userId || page.deletedAt !== null) return [];
      const canvas = page.kind === "note" ? undefined : this.canvases.get(page.id);
      if (sqlText.includes('pr."name" AS "projectName"')) {
        const project = page.projectId ? this.projects.get(page.projectId) : undefined;
        const { id, kind, title, icon, blocks, version, updatedAt, locked, projectId } = page;
        return [{ id, kind, title, icon, blocks, version, updatedAt, locked, projectId,
          projectName: project?.userId === userId ? project?.name ?? null : null,
          segments: canvas?.segments ?? null, data: canvas?.data ?? null }];
      }
      if (sqlText.includes('c."data" AS "canvasData"')) return [{ ...page, canvasData: canvas?.data ?? null }];
    }

    return this.failUnsupported("prisma.$queryRaw", sqlText.slice(0, 160));
  }

  private executeKeywordPageSearch(strings: readonly string[], values: readonly unknown[]) {
    const callSite = "prisma.$queryRaw (searchPagesByKeyword)";
    // WHERE p."userId" = ${userId} の直前のプレースホルダー位置を探す。
    const userIdx = strings.findIndex((chunk) => chunk.includes('WHERE p."userId" = '));
    if (userIdx < 0 || typeof values[userIdx] !== "string") {
      this.failUnsupported(callSite, "could not locate userId parameter");
    }
    const userId = values[userIdx] as string;

    const orderIdx = strings.findIndex((chunk, idx) => idx > userIdx && chunk.includes("ORDER BY"));
    const limitIdx = strings.findIndex((chunk, idx) => idx > userIdx && chunk.includes("LIMIT "));
    if (orderIdx < 0) {
      this.failUnsupported(callSite, "missing ORDER BY clause");
    }
    if (limitIdx >= 0 && typeof values[limitIdx] !== "number") {
      this.failUnsupported(callSite, "invalid LIMIT parameter");
    }
    const limit = limitIdx >= 0 ? (values[limitIdx] as number) : 10;

    // WHERE 句〜ORDER BY 句の間の全パラメーターを厳密に検査し、未認識の述語があればフェイルクローズにする。
    const endWhere = orderIdx;
    const whereParamCount = endWhere - (userIdx + 1);
    const matchers: ((text: string) => boolean)[] = [];
    let bodyPredicateCount = 0;

    if (whereParamCount === 0) {
      const whereTail = (strings[userIdx + 1] ?? "").split("ORDER BY")[0]?.replace(/\s+/g, " ").trim() ?? "";
      if (whereTail !== 'AND p."deletedAt" IS NULL') {
        this.failUnsupported(callSite, `unrecognized WHERE clause "${whereTail.slice(0, 120)}"`);
      }
    } else {
      for (let i = userIdx + 1; i < endWhere; i += 1) {
        const chunk = strings[i] ?? "";
        const param = values[i];
        if (typeof param !== "string") {
          this.failUnsupported(callSite, `non-string WHERE parameter at index ${i}`);
        }
        if (TITLE_LIKE_RE.test(chunk)) {
          const re = likePatternToRegExp(param);
          matchers.push((text) => re.test(text));
        } else if (TITLE_REGEX_RE.test(chunk)) {
          const re = new RegExp(param, "u");
          matchers.push((text) => re.test(text));
        } else if (BODY_LIKE_RE.test(chunk) || BODY_REGEX_RE.test(chunk)) {
          bodyPredicateCount += 1;
        } else {
          this.failUnsupported(callSite, `unrecognized term predicate "${chunk.trim().slice(-80)}"`);
        }
      }
      if (matchers.length === 0 || matchers.length !== bodyPredicateCount || matchers.length + bodyPredicateCount !== whereParamCount) {
        this.failUnsupported(
          callSite,
          `mismatched term predicates (title=${matchers.length}, body=${bodyPredicateCount}, params=${whereParamCount})`,
        );
      }
    }

    const candidates = [...this.pages.values()]
      .filter((page) => page.userId === userId && page.deletedAt === null)
      .map((page) => {
        const body = pageSearchBody(page, this.canvases.get(page.id));
        const titleHits = matchers.reduce((sum, test) => sum + (test(page.title) ? 1 : 0), 0);
        const matchesAll = matchers.every((test) => test(page.title) || test(body));
        return { page, body, titleHits, matchesAll };
      })
      .filter((item) => item.matchesAll)
      .sort((a, b) => {
        if (matchers.length && b.titleHits !== a.titleHits) return b.titleHits - a.titleHits;
        return b.page.updatedAt.getTime() - a.page.updatedAt.getTime();
      })
      .slice(0, limit);

    return candidates.map(({ page, body }) => ({
      id: page.id,
      kind: page.kind,
      title: page.title,
      updatedAt: page.updatedAt,
      body: body || null,
    }));
  }

  private createDelegates(): Record<string, unknown> {
    const fail = this.failUnsupported;

    const session = this.wrapDelegate("session", {
      findFirst: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.session.findFirst";
        validateArgs(call, args, ["where", "orderBy", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.session, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.session, fail);
        validateSelect(call, args.select, MODEL_FIELDS.session, fail);
        const filtered = [...this.sessions.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const found = sorted[0];
        return found ? pickFields(found, args.select) : null;
      },
      findUnique: async (args: { where?: { id?: string }; select?: Record<string, unknown> }) => {
        const call = "prisma.session.findUnique";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args?.where, new Set(["id"]), fail);
        validateSelect(call, args?.select, MODEL_FIELDS.session, fail);
        const row = args?.where?.id ? this.sessions.get(args.where.id) : undefined;
        return row ? pickFields(row, args?.select) : null;
      },
      create: async (args: { data: Partial<StoredSession> & { userId: string }; select?: Record<string, unknown> }) => {
        const call = "prisma.session.create";
        validateArgs(call, args, ["data", "select"], fail);
        validateSelect(call, args.select, MODEL_FIELDS.session, fail);
        const now = this.nextTime();
        const row: StoredSession = {
          id: args.data.id ?? this.nextId("sess"),
          userId: args.data.userId,
          title: args.data.title ?? "New chat",
          position: args.data.position ?? 0,
          icon: args.data.icon ?? null,
          pinned: args.data.pinned ?? false,
          titleManual: args.data.titleManual ?? false,
          projectId: args.data.projectId ?? null,
          noteId: args.data.noteId ?? null,
          stopRequestedAt: args.data.stopRequestedAt ?? null,
          createdAt: now,
          updatedAt: now,
        };
        this.sessions.set(row.id, row);
        return pickFields(row, args.select);
      },
      update: async (args: { where: { id: string }; data: Partial<StoredSession>; select?: Record<string, unknown> }) => {
        const call = "prisma.session.update";
        validateArgs(call, args, ["where", "data", "select"], fail);
        validateWhere(call, args.where, new Set(["id"]), fail);
        validateSelect(call, args.select, MODEL_FIELDS.session, fail);
        const row = this.sessions.get(args.where.id);
        if (!row) throw new Error(`Session not found: ${args.where.id}`);
        Object.assign(row, args.data);
        return pickFields(row, args.select);
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredSession> }) => {
        const call = "prisma.session.updateMany";
        validateArgs(call, args, ["where", "data"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.session, fail);
        let count = 0;
        for (const row of this.sessions.values()) {
          if (matchesRow(row, args.where)) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
    });

    const messageComputed = new Set(["attachments", "notes"]);
    const message = this.wrapDelegate("message", {
      create: async (args: {
        data: Partial<StoredMessage> & {
          sessionId: string;
          role: StoredMessage["role"];
          content: string;
          attachments?: { create?: Omit<StoredAttachment, "id" | "messageId" | "createdAt">[] };
          notes?: { create?: { noteId: string; position?: number; selectionIds?: string | null }[] };
        };
        select?: Record<string, unknown>;
      }) => {
        const call = "prisma.message.create";
        validateArgs(call, args, ["data", "select"], fail);
        validateSelect(call, args.select, MODEL_FIELDS.message, fail);
        const now = this.nextTime();
        const id = args.data.id ?? this.nextId("msg");
        const row: StoredMessage = {
          id,
          sessionId: args.data.sessionId,
          role: args.data.role,
          content: args.data.content,
          model: args.data.model ?? null,
          reasoningEffort: args.data.reasoningEffort ?? null,
          providerContext: args.data.providerContext ?? null,
          activity: args.data.activity ?? null,
          thinkingMs: args.data.thinkingMs ?? null,
          parentId: args.data.parentId ?? null,
          selectedAt: args.data.selectedAt ?? null,
          active: args.data.active ?? true,
          createdAt: args.data.createdAt ?? now,
        };
        this.messages.set(id, row);
        for (const att of args.data.attachments?.create ?? []) {
          const attId = this.nextId("att");
          this.attachments.set(attId, {
            id: attId,
            messageId: id,
            filename: att.filename,
            mimeType: att.mimeType,
            size: att.size,
            extractedText: att.extractedText ?? null,
            imageStoragePath: att.imageStoragePath ?? null,
            createdAt: this.nextTime(),
          });
        }
        for (const ref of args.data.notes?.create ?? []) {
          this.messageNotes.push({
            messageId: id,
            noteId: ref.noteId,
            position: ref.position ?? 0,
            selectionIds: ref.selectionIds ?? null,
          });
        }
        return pickFields(row, args.select);
      },
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.message.findMany";
        validateArgs(call, args, ["where", "orderBy", "take", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.message, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.message, fail);
        validateSelect(call, args.select, MODEL_FIELDS.message, fail, messageComputed);
        const filtered = [...this.messages.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const limited = typeof args.take === "number" ? sorted.slice(0, args.take) : sorted;
        return limited.map((row) =>
          pickFields(row, args.select, {
            attachments: (spec) => {
              const sel = spec && typeof spec === "object" ? (spec as Record<string, unknown>) : {};
              validateArgs(`${call}.select.attachments`, sel, ["select", "orderBy"], fail);
              validateOrderBy(`${call}.select.attachments`, sel.orderBy as OrderEntry | OrderEntry[] | undefined, MODEL_FIELDS.attachment, fail);
              validateSelect(`${call}.select.attachments`, sel.select as Record<string, unknown> | undefined, MODEL_FIELDS.attachment, fail);
              const rows = sortRows(
                [...this.attachments.values()].filter((a) => a.messageId === row.id),
                sel.orderBy as OrderEntry | OrderEntry[] | undefined,
              );
              return rows.map((a) => pickFields(a, sel.select as Record<string, unknown> | undefined));
            },
            notes: (spec) => {
              const sel = spec && typeof spec === "object" ? (spec as Record<string, unknown>) : {};
              validateArgs(`${call}.select.notes`, sel, ["select", "orderBy"], fail);
              validateOrderBy(`${call}.select.notes`, sel.orderBy as OrderEntry | OrderEntry[] | undefined, MODEL_FIELDS.messageNote, fail);
              validateSelect(`${call}.select.notes`, sel.select as Record<string, unknown> | undefined, MODEL_FIELDS.messageNote, fail);
              const base = this.messageNotes.filter((n) => n.messageId === row.id);
              const rows = sel.orderBy
                ? sortRows(base, sel.orderBy as OrderEntry | OrderEntry[])
                : base.sort((a, b) => a.position - b.position);
              return rows.map((n) => pickFields(n, sel.select as Record<string, unknown> | undefined));
            },
          }),
        );
      },
      findFirst: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.message.findFirst";
        validateArgs(call, args, ["where", "orderBy", "select"], fail);
        const list = await message.findMany({ ...args, take: 1 });
        return list[0] ?? null;
      },
      findUnique: async (args: { where: { id: string }; select?: Record<string, unknown> }) => {
        const call = "prisma.message.findUnique";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args.where, new Set(["id"]), fail);
        validateSelect(call, args.select, MODEL_FIELDS.message, fail);
        const row = this.messages.get(args.where.id);
        return row ? pickFields(row, args.select) : null;
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredMessage> }) => {
        const call = "prisma.message.updateMany";
        validateArgs(call, args, ["where", "data"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.message, fail);
        let count = 0;
        for (const row of this.messages.values()) {
          if (matchesRow(row, args.where)) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
    });

    const messageNoteRelationSchema: RelationWhereSchema = {
      message: { fields: MODEL_FIELDS.message },
      note: { fields: MODEL_FIELDS.notePage },
    };
    const messageNote = this.wrapDelegate("messageNote", {
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.messageNote.findMany";
        validateArgs(call, args, ["where", "orderBy", "take", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.messageNote, fail, messageNoteRelationSchema);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.messageNote, fail, {
          message: MODEL_FIELDS.message,
          note: MODEL_FIELDS.notePage,
        });
        validateSelect(call, args.select, MODEL_FIELDS.messageNote, fail);
        const filtered = this.messageNotes.filter((ref) => {
          const msg = this.messages.get(ref.messageId);
          const note = this.pages.get(ref.noteId);
          return matchesRow(ref, args.where, {
            message: (w) => Boolean(msg && matchesRow(msg, w)),
            note: (w) => Boolean(note && matchesRow(note, w)),
          });
        });
        const sorted = sortRows(filtered, args.orderBy, (ref, rel, field) => {
          if (rel === "message") return this.messages.get(ref.messageId)?.[field as keyof StoredMessage];
          if (rel === "note") return this.pages.get(ref.noteId)?.[field as keyof StoredPage];
          return undefined;
        });
        const limited = typeof args.take === "number" ? sorted.slice(0, args.take) : sorted;
        return limited.map((ref) => pickFields(ref, args.select));
      },
    });

    const attachmentRelationSchema: RelationWhereSchema = {
      message: {
        fields: MODEL_FIELDS.message,
        relations: { session: { fields: MODEL_FIELDS.session } },
      },
    };
    const attachment = this.wrapDelegate("attachment", {
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.attachment.findMany";
        validateArgs(call, args, ["where", "orderBy", "take", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.attachment, fail, attachmentRelationSchema);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.attachment, fail);
        validateSelect(call, args.select, MODEL_FIELDS.attachment, fail);
        const filtered = [...this.attachments.values()].filter((att) => {
          const msg = this.messages.get(att.messageId);
          const sess = msg ? this.sessions.get(msg.sessionId) : undefined;
          return matchesRow(att, args.where, {
            message: (w) => Boolean(msg && matchesRow(msg, w, { session: (sw) => Boolean(sess && matchesRow(sess, sw)) })),
          });
        });
        const sorted = sortRows(filtered, args.orderBy);
        const limited = typeof args.take === "number" ? sorted.slice(0, args.take) : sorted;
        return limited.map((att) => pickFields(att, args.select));
      },
    });

    const pageComputed = new Set(["project", "canvas", "_count"]);
    const validatePageSelect = (call: string, select: Record<string, unknown> | undefined) => {
      validateSelect(call, select, MODEL_FIELDS.notePage, fail, pageComputed);
      if (!select) return;
      if (select.project && typeof select.project === "object") {
        const spec = select.project as Record<string, unknown>;
        validateArgs(`${call}.select.project`, spec, ["select"], fail);
        validateSelect(`${call}.select.project`, spec.select as Record<string, unknown> | undefined, MODEL_FIELDS.chatProject, fail);
      }
      if (select.canvas && typeof select.canvas === "object") {
        const spec = select.canvas as Record<string, unknown>;
        validateArgs(`${call}.select.canvas`, spec, ["select"], fail);
        validateSelect(`${call}.select.canvas`, spec.select as Record<string, unknown> | undefined, MODEL_FIELDS.noteCanvas, fail);
      }
      if (select._count && typeof select._count === "object") {
        const spec = select._count as { select?: Record<string, unknown> };
        validateArgs(`${call}.select._count`, spec as Record<string, unknown>, ["select"], fail);
        if (spec.select) {
          for (const [k, v] of Object.entries(spec.select)) {
            if (!v) continue;
            if (k !== "children") fail(`${call}.select._count`, `unsupported count relation "${k}"`);
            if (typeof v === "object") {
              validateArgs(`${call}.select._count.children`, v as Record<string, unknown>, ["where"], fail);
              validateWhere(`${call}.select._count.children`, (v as { where?: WhereRecord }).where, MODEL_FIELDS.notePage, fail);
            }
          }
        }
      }
    };

    const projectPage = (page: StoredPage, select: Record<string, unknown> | undefined) =>
      pickFields(page, select, {
        project: (spec) => {
          if (!page.projectId) return null;
          const proj = this.projects.get(page.projectId);
          if (!proj) return null;
          const sel = spec && typeof spec === "object" ? (spec as { select?: Record<string, unknown> }).select : undefined;
          return pickFields(proj, sel);
        },
        canvas: (spec) => {
          const canvas = this.canvases.get(page.id);
          if (!canvas) return null;
          const sel = spec && typeof spec === "object" ? (spec as { select?: Record<string, unknown> }).select : undefined;
          return pickFields(canvas, sel);
        },
        _count: (spec) => {
          const sel = spec && typeof spec === "object" ? (spec as { select?: { children?: { where?: WhereRecord } | boolean } }).select : undefined;
          if (!sel?.children) return {};
          const childWhere = typeof sel.children === "object" ? sel.children.where : undefined;
          const count = [...this.pages.values()].filter((p) => p.parentId === page.id && matchesRow(p, childWhere)).length;
          return { children: count };
        },
      });

    const notePage = this.wrapDelegate("notePage", {
      findFirst: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.notePage.findFirst";
        validateArgs(call, args, ["where", "orderBy", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.notePage, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.notePage, fail);
        validatePageSelect(call, args.select);
        const filtered = [...this.pages.values()].filter((page) => matchesRow(page, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const found = sorted[0];
        if (!found) return null;
        return projectPage(found, args.select);
      },
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.notePage.findMany";
        validateArgs(call, args, ["where", "orderBy", "take", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.notePage, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.notePage, fail);
        validatePageSelect(call, args.select);
        const filtered = [...this.pages.values()].filter((page) => matchesRow(page, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const limited = typeof args.take === "number" ? sorted.slice(0, args.take) : sorted;
        return limited.map((page) => projectPage(page, args.select));
      },
      create: async (args: { data: Partial<StoredPage> & { userId: string }; select?: Record<string, unknown> }) => {
        const call = "prisma.notePage.create";
        validateArgs(call, args, ["data", "select"], fail);
        validatePageSelect(call, args.select);
        const now = this.nextTime();
        const row: StoredPage = {
          id: args.data.id ?? this.nextId("page"),
          userId: args.data.userId,
          title: args.data.title ?? "Untitled",
          position: args.data.position ?? this.pages.size,
          kind: args.data.kind ?? "note",
          icon: args.data.icon ?? null,
          cover: args.data.cover ?? null,
          coverPosition: args.data.coverPosition ?? null,
          blocks: structuredClone((args.data.blocks as unknown[]) ?? []),
          version: args.data.version ?? 0,
          projectId: args.data.projectId ?? null,
          deletedAt: args.data.deletedAt ?? null,
          parentId: args.data.parentId ?? null,
          favoritedAt: null,
          fullWidth: false,
          smallText: false,
          font: "default",
          locked: args.data.locked ?? false,
          shareToken: null,
          shareEnabled: false,
          shareIncludeSubpages: true,
          shareExpiresAt: null,
          shareExcludeFromParent: false,
          aiUpdatedAt: args.data.aiUpdatedAt ?? null,
          createdAt: now,
          updatedAt: now,
        };
        this.pages.set(row.id, row);
        return projectPage(row, args.select);
      },
      updateMany: async (args: { where?: WhereRecord; data: Record<string, unknown> }) => {
        const call = "prisma.notePage.updateMany";
        validateArgs(call, args, ["where", "data"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.notePage, fail);
        let count = 0;
        for (const page of this.pages.values()) {
          if (!matchesRow(page, args.where)) continue;
          for (const [key, val] of Object.entries(args.data)) {
            if (!MODEL_FIELDS.notePage.has(key)) {
              fail(call, `unsupported data field "${key}"`);
            }
            if (key === "version" && val && typeof val === "object" && "increment" in val) {
              page.version += Number((val as { increment: number }).increment);
            } else {
              (page as Record<string, unknown>)[key] = structuredClone(val);
            }
          }
          page.updatedAt = this.nextTime();
          count += 1;
        }
        return { count };
      },
    });

    const noteCanvasRelationSchema: RelationWhereSchema = {
      note: { fields: MODEL_FIELDS.notePage },
    };
    const noteCanvas = this.wrapDelegate("noteCanvas", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.noteCanvas.findFirst";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.noteCanvas, fail, noteCanvasRelationSchema);
        validateSelect(call, args.select, MODEL_FIELDS.noteCanvas, fail);
        const found = [...this.canvases.values()].find((canvas) => {
          const page = this.pages.get(canvas.noteId);
          return matchesRow(canvas, args.where, { note: (w) => Boolean(page && matchesRow(page, w)) });
        });
        return found ? pickFields(found, args.select) : null;
      },
      findUnique: async (args: { where: { noteId: string }; select?: Record<string, unknown> }) => {
        const call = "prisma.noteCanvas.findUnique";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args.where, new Set(["noteId"]), fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteCanvas, fail);
        const row = this.canvases.get(args.where.noteId);
        return row ? pickFields(row, args.select) : null;
      },
      upsert: async (args: { where: { noteId: string }; create: Omit<StoredCanvas, "updatedAt">; update: Partial<StoredCanvas>; select?: Record<string, unknown> }) => {
        const call = "prisma.noteCanvas.upsert";
        validateArgs(call, args, ["where", "create", "update", "select"], fail);
        validateWhere(call, args.where, new Set(["noteId"]), fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteCanvas, fail);
        const now = this.nextTime();
        const existing = this.canvases.get(args.where.noteId);
        if (existing) {
          Object.assign(existing, structuredClone(args.update), { updatedAt: now });
          return pickFields(existing, args.select);
        }
        const created: StoredCanvas = { ...structuredClone(args.create), updatedAt: now };
        this.canvases.set(created.noteId, created);
        return pickFields(created, args.select);
      },
    });

    const chatProject = this.wrapDelegate("chatProject", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.chatProject.findFirst";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.chatProject, fail);
        validateSelect(call, args.select, MODEL_FIELDS.chatProject, fail);
        const found = [...this.projects.values()].find((proj) => matchesRow(proj, args.where));
        return found ? pickFields(found, args.select) : null;
      },
    });

    const noteProposal = this.wrapDelegate("noteProposal", {
      create: async (args: {
        data: {
          userId: string;
          sessionId: string;
          kind: "EDIT" | "CREATE";
          pageKind: PageKind;
          payload: Record<string, unknown>;
        };
        select?: Record<string, unknown>;
      }) => {
        const call = "prisma.noteProposal.create";
        validateArgs(call, args, ["data", "select"], fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteProposal, fail);
        const now = this.nextTime();
        const row: StoredEvalProposal = {
          id: this.nextId("prop"),
          userId: args.data.userId,
          sessionId: args.data.sessionId,
          messageId: null,
          kind: args.data.kind,
          status: "PENDING",
          pageKind: args.data.pageKind,
          payload: structuredClone(args.data.payload),
          appliedPageId: null,
          autoApplied: false,
          appliedVersion: null,
          revisionId: null,
          createdAt: now,
          updatedAt: now,
        };
        this.proposals.set(row.id, row);
        return pickFields(row, args.select);
      },
      findFirst: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.noteProposal.findFirst";
        validateArgs(call, args, ["where", "orderBy", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.noteProposal, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.noteProposal, fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteProposal, fail);
        const filtered = [...this.proposals.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const found = sorted[0];
        return found ? pickFields(found, args.select) : null;
      },
      update: async (args: { where: { id: string }; data: Partial<StoredEvalProposal>; select?: Record<string, unknown> }) => {
        const call = "prisma.noteProposal.update";
        validateArgs(call, args, ["where", "data", "select"], fail);
        validateWhere(call, args.where, new Set(["id"]), fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteProposal, fail);
        const row = this.proposals.get(args.where.id);
        if (!row) throw new Error(`Proposal not found: ${args.where.id}`);
        Object.assign(row, structuredClone(args.data), { updatedAt: this.nextTime() });
        return pickFields(row, args.select);
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredEvalProposal> }) => {
        const call = "prisma.noteProposal.updateMany";
        validateArgs(call, args, ["where", "data"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.noteProposal, fail);
        let count = 0;
        for (const row of this.proposals.values()) {
          if (matchesRow(row, args.where)) {
            Object.assign(row, structuredClone(args.data), { updatedAt: this.nextTime() });
            count += 1;
          }
        }
        return { count };
      },
    });

    const noteRevision = this.wrapDelegate("noteRevision", {
      create: async (args: { data: Omit<StoredRevision, "id" | "createdAt">; select?: Record<string, unknown> }) => {
        const call = "prisma.noteRevision.create";
        validateArgs(call, args, ["data", "select"], fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteRevision, fail);
        const row: StoredRevision = {
          id: this.nextId("rev"),
          ...structuredClone(args.data),
          createdAt: this.nextTime(),
        };
        this.revisions.set(row.id, row);
        return pickFields(row, args.select);
      },
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; skip?: number; take?: number; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.noteRevision.findMany";
        validateArgs(call, args, ["where", "orderBy", "skip", "take", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.noteRevision, fail);
        validateOrderBy(call, args.orderBy, MODEL_FIELDS.noteRevision, fail);
        validateSelect(call, args.select, MODEL_FIELDS.noteRevision, fail);
        const filtered = [...this.revisions.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const afterSkip = typeof args.skip === "number" ? sorted.slice(args.skip) : sorted;
        const limited = typeof args.take === "number" ? afterSkip.slice(0, args.take) : afterSkip;
        return limited.map((row) => pickFields(row, args.select));
      },
      deleteMany: async (args: { where?: WhereRecord } = {}) => {
        const call = "prisma.noteRevision.deleteMany";
        validateArgs(call, args, ["where"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.noteRevision, fail);
        let count = 0;
        for (const [id, row] of this.revisions.entries()) {
          if (matchesRow(row, args.where)) {
            this.revisions.delete(id);
            count += 1;
          }
        }
        return { count };
      },
    });

    const storedFile = this.wrapDelegate("storedFile", {
      findMany: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const call = "prisma.storedFile.findMany";
        validateArgs(call, args, ["where", "select"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.storedFile, fail);
        validateSelect(call, args.select, MODEL_FIELDS.storedFile, fail);
        const filtered = [...this.storedFiles.values()].filter((row) => matchesRow(row, args.where));
        return filtered.map((row) => pickFields(row, args.select));
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredFileRow> }) => {
        const call = "prisma.storedFile.updateMany";
        validateArgs(call, args, ["where", "data"], fail);
        validateWhere(call, args.where, MODEL_FIELDS.storedFile, fail);
        let count = 0;
        for (const row of this.storedFiles.values()) {
          if (matchesRow(row, args.where)) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
    });

    const client: Record<string, unknown> = {
      session,
      message,
      messageNote,
      attachment,
      notePage,
      noteCanvas,
      chatProject,
      noteProposal,
      noteRevision,
      storedFile,
      $queryRaw: async (query: SqlLike) => {
        this.assertActiveContext("prisma.$queryRaw");
        return this.handleQueryRaw(query);
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        this.assertActiveContext("prisma.$transaction");
        const txGen = this.generation;
        const snap = this.snapshot();
        try {
          const result = await fn(proxy);
          this.assertActiveContext("prisma.$transaction.commit");
          return result;
        } catch (error) {
          if (!this.sealed && this.generation === txGen) {
            const ctx = evalRunStoreStorage.getStore();
            if (!ctx || (ctx.store === this && ctx.isActive() && ctx.generation === txGen)) {
              this.restore(snap);
            }
          }
          throw error;
        }
      },
    };

    const proxy = new Proxy(client, {
      get: (target, prop, receiver) => {
        if (typeof prop === "symbol" || prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        this.assertActiveContext(`prisma.${String(prop)}`);
        return this.failUnsupported(`prisma.${String(prop)}`);
      },
    });

    return proxy;
  }

  readonly prisma = this.createDelegates();
}
