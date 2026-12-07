import type { CanvasData, CanvasSegment } from "@/lib/canvas-document";
import { blockText, walkBlocks } from "@/lib/note-text";
import type { PageKind } from "@/lib/page-kinds";
import { canvasSegmentsFor } from "./fixtures";
import type { EvalFixturePage, EvalFixtureProject, StoredEvalProposal } from "./types";

// 評価ハーネス用のインメモリ Prisma ダブル。
// 実データベースには一切接続せず、POST /api/chat と src/lib/page-ai/tools.ts が実際に発行する
// クエリだけを正確に再現する。未対応のモデル・メソッド・生 SQL が呼ばれた場合は即座に例外を投げる。

export class UnsupportedPrismaCallError extends Error {
  constructor(call: string, detail?: string) {
    super(`InMemoryEvalStore does not support ${call}${detail ? `: ${detail}` : ""}`);
    this.name = "UnsupportedPrismaCallError";
  }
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

// 汎用的な Prisma where 条件の評価（スカラー一致・in / notIn / not・日付比較・リレーション条件）。
function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (expected === undefined) return true;
  if (expected === null || typeof expected !== "object" || expected instanceof Date) {
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
    return actual === expected;
  }
  const ops = expected as Record<string, unknown>;
  if ("in" in ops && Array.isArray(ops.in)) {
    if (!ops.in.includes(actual)) return false;
  }
  if ("notIn" in ops && Array.isArray(ops.notIn)) {
    if (ops.notIn.includes(actual)) return false;
  }
  if ("not" in ops) {
    if (matchesCondition(actual, ops.not)) return false;
  }
  if ("lte" in ops && ops.lte instanceof Date && actual instanceof Date) {
    if (actual.getTime() > ops.lte.getTime()) return false;
  }
  if ("gte" in ops && ops.gte instanceof Date && actual instanceof Date) {
    if (actual.getTime() < ops.gte.getTime()) return false;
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

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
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

function wrapDelegate<T extends Record<string, unknown>>(modelName: string, impl: T): T {
  return new Proxy(impl, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      return () => {
        throw new UnsupportedPrismaCallError(`prisma.${modelName}.${String(prop)}`);
      };
    },
  });
}

export class InMemoryEvalStore {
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

  private seq = 0;
  private clock = Date.parse("2026-12-01T00:00:00.000Z");

  // テスト間で時刻や ID が衝突しないよう単調増加で発行する。
  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private nextTime(): Date {
    this.clock += 10;
    return new Date(this.clock);
  }

  reset() {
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
    this.seq = 0;
    this.clock = Date.parse("2026-12-01T00:00:00.000Z");
  }

  seed(opts: {
    userId: string;
    pages: EvalFixturePage[];
    projects?: EvalFixtureProject[];
    sessionId: string;
    panelPageId?: string | null;
  }) {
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

    throw new UnsupportedPrismaCallError("prisma.$queryRaw", sqlText.slice(0, 160));
  }

  private executeKeywordPageSearch(strings: readonly string[], values: readonly unknown[]) {
    // WHERE p."userId" = ${userId} の直前のプレースホルダー位置を探す。
    const userIdx = strings.findIndex((chunk) => chunk.includes('WHERE p."userId" = '));
    if (userIdx < 0 || typeof values[userIdx] !== "string") {
      throw new UnsupportedPrismaCallError("prisma.$queryRaw (searchPagesByKeyword)", "could not locate userId parameter");
    }
    const userId = values[userIdx] as string;

    const limitIdx = strings.findIndex((chunk) => chunk.includes("LIMIT "));
    const limit = limitIdx >= 0 && typeof values[limitIdx] === "number" ? values[limitIdx] : 10;

    // WHERE 句〜ORDER BY 句の間から termHit の条件（LIKE または ~）を取り出す。
    const orderIdx = strings.findIndex((chunk, idx) => idx > userIdx && chunk.includes("ORDER BY"));
    const endWhere = orderIdx >= 0 ? orderIdx : limitIdx >= 0 ? limitIdx : values.length;
    const matchers: ((text: string) => boolean)[] = [];
    for (let i = userIdx + 1; i < endWhere; i += 1) {
      const chunk = strings[i] ?? "";
      const param = values[i];
      if (typeof param !== "string") continue;
      // 1 語あたり (p."title" ... OR t."body" ...) の 2 箇所あるため、title 側だけを 1 回拾う。
      if (chunk.includes('p."title" LIKE ')) {
        const re = likePatternToRegExp(param);
        matchers.push((text) => re.test(text));
      } else if (chunk.includes('p."title" ~ ')) {
        const re = new RegExp(param, "u");
        matchers.push((text) => re.test(text));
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
    const session = wrapDelegate("session", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const found = [...this.sessions.values()].find((row) => matchesRow(row, args.where));
        return found ? pickFields(found, args.select) : null;
      },
      findUnique: async (args: { where?: { id?: string }; select?: Record<string, unknown> }) => {
        const row = args.where?.id ? this.sessions.get(args.where.id) : undefined;
        return row ? pickFields(row, args.select) : null;
      },
      create: async (args: { data: Partial<StoredSession> & { userId: string }; select?: Record<string, unknown> }) => {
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
        const row = this.sessions.get(args.where.id);
        if (!row) throw new Error(`Session not found: ${args.where.id}`);
        Object.assign(row, args.data);
        return pickFields(row, args.select);
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredSession> }) => {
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

    const message = wrapDelegate("message", {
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
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const filtered = [...this.messages.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        return sorted.map((row) =>
          pickFields(row, args.select, {
            attachments: (spec) => {
              const sel = spec && typeof spec === "object" ? (spec as { select?: Record<string, unknown>; orderBy?: OrderEntry | OrderEntry[] }) : {};
              const rows = sortRows([...this.attachments.values()].filter((a) => a.messageId === row.id), sel.orderBy);
              return rows.map((a) => pickFields(a, sel.select));
            },
            notes: (spec) => {
              const sel = spec && typeof spec === "object" ? (spec as { select?: Record<string, unknown> }) : {};
              const rows = this.messageNotes.filter((n) => n.messageId === row.id).sort((a, b) => a.position - b.position);
              return rows.map((n) => pickFields(n, sel.select));
            },
          }),
        );
      },
      findFirst: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; select?: Record<string, unknown> } = {}) => {
        const list = await message.findMany(args);
        return list[0] ?? null;
      },
      findUnique: async (args: { where: { id: string }; select?: Record<string, unknown> }) => {
        const row = this.messages.get(args.where.id);
        return row ? pickFields(row, args.select) : null;
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredMessage> }) => {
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

    const messageNote = wrapDelegate("messageNote", {
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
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

    const attachment = wrapDelegate("attachment", {
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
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

    const notePage = wrapDelegate("notePage", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const found = [...this.pages.values()].find((page) => matchesRow(page, args.where));
        if (!found) return null;
        return projectPage(found, args.select);
      },
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; take?: number; select?: Record<string, unknown> } = {}) => {
        const filtered = [...this.pages.values()].filter((page) => matchesRow(page, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const limited = typeof args.take === "number" ? sorted.slice(0, args.take) : sorted;
        return limited.map((page) => projectPage(page, args.select));
      },
      create: async (args: { data: Partial<StoredPage> & { userId: string }; select?: Record<string, unknown> }) => {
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
        let count = 0;
        for (const page of this.pages.values()) {
          if (!matchesRow(page, args.where)) continue;
          for (const [key, val] of Object.entries(args.data)) {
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

    const noteCanvas = wrapDelegate("noteCanvas", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const found = [...this.canvases.values()].find((canvas) => {
          const page = this.pages.get(canvas.noteId);
          return matchesRow(canvas, args.where, { note: (w) => Boolean(page && matchesRow(page, w)) });
        });
        return found ? pickFields(found, args.select) : null;
      },
      findUnique: async (args: { where: { noteId: string }; select?: Record<string, unknown> }) => {
        const row = this.canvases.get(args.where.noteId);
        return row ? pickFields(row, args.select) : null;
      },
      upsert: async (args: { where: { noteId: string }; create: Omit<StoredCanvas, "updatedAt">; update: Partial<StoredCanvas> }) => {
        const now = this.nextTime();
        const existing = this.canvases.get(args.where.noteId);
        if (existing) {
          Object.assign(existing, structuredClone(args.update), { updatedAt: now });
          return structuredClone(existing);
        }
        const created: StoredCanvas = { ...structuredClone(args.create), updatedAt: now };
        this.canvases.set(created.noteId, created);
        return structuredClone(created);
      },
    });

    const chatProject = wrapDelegate("chatProject", {
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const found = [...this.projects.values()].find((proj) => matchesRow(proj, args.where));
        return found ? pickFields(found, args.select) : null;
      },
    });

    const noteProposal = wrapDelegate("noteProposal", {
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
      findFirst: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const found = [...this.proposals.values()].find((row) => matchesRow(row, args.where));
        return found ? pickFields(found, args.select) : null;
      },
      update: async (args: { where: { id: string }; data: Partial<StoredEvalProposal>; select?: Record<string, unknown> }) => {
        const row = this.proposals.get(args.where.id);
        if (!row) throw new Error(`Proposal not found: ${args.where.id}`);
        Object.assign(row, structuredClone(args.data), { updatedAt: this.nextTime() });
        return pickFields(row, args.select);
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredEvalProposal> }) => {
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

    const noteRevision = wrapDelegate("noteRevision", {
      create: async (args: { data: Omit<StoredRevision, "id" | "createdAt">; select?: Record<string, unknown> }) => {
        const row: StoredRevision = {
          id: this.nextId("rev"),
          ...structuredClone(args.data),
          createdAt: this.nextTime(),
        };
        this.revisions.set(row.id, row);
        return pickFields(row, args.select);
      },
      findMany: async (args: { where?: WhereRecord; orderBy?: OrderEntry | OrderEntry[]; skip?: number; select?: Record<string, unknown> } = {}) => {
        const filtered = [...this.revisions.values()].filter((row) => matchesRow(row, args.where));
        const sorted = sortRows(filtered, args.orderBy);
        const sliced = typeof args.skip === "number" ? sorted.slice(args.skip) : sorted;
        return sliced.map((row) => pickFields(row, args.select));
      },
      deleteMany: async (args: { where?: WhereRecord }) => {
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

    const storedFile = wrapDelegate("storedFile", {
      findMany: async (args: { where?: WhereRecord; select?: Record<string, unknown> } = {}) => {
        const filtered = [...this.storedFiles.values()].filter((row) => matchesRow(row, args.where));
        return filtered.map((row) => pickFields(row, args.select));
      },
      updateMany: async (args: { where?: WhereRecord; data: Partial<StoredFileRow> }) => {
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
      $queryRaw: async (query: SqlLike) => this.handleQueryRaw(query),
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const snap = this.snapshot();
        try {
          return await fn(proxy);
        } catch (error) {
          this.restore(snap);
          throw error;
        }
      },
    };

    const proxy = new Proxy(client, {
      get(target, prop, receiver) {
        if (typeof prop === "symbol" || prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        throw new UnsupportedPrismaCallError(`prisma.${String(prop)}`);
      },
    });

    return proxy;
  }

  readonly prisma = this.createDelegates();
}
