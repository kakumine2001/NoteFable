import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {}, databaseSchema: "notefable" }));
import { Prisma } from "@/generated/prisma/client";
import { blocksToMarkdown } from "@/lib/note-markdown";
import { MAX_READ_CHARS } from "@/lib/page-ai/adapter";
import { readSlides } from "@/lib/page-ai/canvas-adapter";
import { termHit, noteBodyValues, canvasBodyValues } from "@/lib/search";
import { GOLDEN_CASES } from "../cases";
import { evaluateChecks, matchesAnswerLanguage } from "./checks";
import { makeNotePage, makeSlidesPage, makeWhiteboardPage } from "./fixtures";
import { renderMarkdownReport } from "./report";
import { parseEvalRepeat, resolveEvalMode, selectLiveModels, validateLiveEnvironment } from "./runner";
import { InMemoryEvalStore, UnsupportedPrismaCallError } from "./store";
import type { EvalCase, EvalReport, StoredEvalProposal } from "./types";

// AI 評価ハーネス自体の単体テスト（通常の npm test で実行する）。

describe("InMemoryEvalStore", () => {
  it("fails loudly with exact call name for unsupported models, methods, and raw SQL", async () => {
    const store = new InMemoryEvalStore();
    const prisma = store.prisma as Record<string, Record<string, (...args: unknown[]) => unknown>>;

    expect(() => prisma.nonExistentModel).toThrow(UnsupportedPrismaCallError);
    expect(() => prisma.nonExistentModel).toThrow(/prisma\.nonExistentModel/);

    expect(() => prisma.notePage.delete({ where: { id: "x" } })).toThrow(UnsupportedPrismaCallError);
    expect(() => prisma.notePage.delete({ where: { id: "x" } })).toThrow(/prisma\.notePage\.delete/);

    const queryRaw = store.prisma.$queryRaw as (q: unknown) => Promise<unknown>;
    await expect(queryRaw(Prisma.sql`SELECT * FROM "notefable"."User"`)).rejects.toThrow(UnsupportedPrismaCallError);
  });

  it("rolls back store mutations when a $transaction callback throws", async () => {
    const store = new InMemoryEvalStore();
    store.seed({
      userId: "u1",
      sessionId: "s1",
      pages: [makeNotePage({ id: "n1", title: "Original", markdown: "Hello" })],
    });
    const tx = store.prisma.$transaction as <T>(fn: (db: typeof store.prisma) => Promise<T>) => Promise<T>;
    await expect(
      tx(async (db) => {
        const notePage = db.notePage as { updateMany: (a: unknown) => Promise<unknown> };
        await notePage.updateMany({ where: { id: "n1" }, data: { title: "Mutated" } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(store.pages.get("n1")?.title).toBe("Original");
  });

  it("executes searchPagesByKeyword raw SQL with spelling folding and excludes deleted/other-user pages", async () => {
    const store = new InMemoryEvalStore();
    store.seed({
      userId: "u1",
      sessionId: "s1",
      pages: [
        makeNotePage({ id: "n1", title: "REST Guide", markdown: "ＲＥＳＴ ＡＰＩ の でーた" }),
        makeNotePage({ id: "n2", title: "Cooking", markdown: "Pasta recipe" }),
        makeWhiteboardPage({
          id: "wb1",
          title: "API Flow",
          items: [{ id: "e1", ref: "a", type: "rectangle", text: "データ処理", color: "blue", frameRef: null }],
        }),
      ],
    });
    // ゴミ箱に入ったページと他人のページは結果に含めない。
    store.pages.get("n2")!.deletedAt = new Date();
    const other = structuredClone(store.pages.get("n1")!);
    other.id = "n-other";
    other.userId = "u2";
    store.pages.set(other.id, other);

    const table = Prisma.raw('"notefable"."NotePage"');
    const terms = ["api", "データ"];
    const filter = Prisma.sql` AND ${Prisma.join(terms.map((t) => Prisma.sql`(${termHit('p."title"', t)} OR ${termHit('t."body"', t)})`), " AND ")}`;
    const order = Prisma.sql`${Prisma.join(terms.map((t) => Prisma.sql`(CASE WHEN ${termHit('p."title"', t)} THEN 1 ELSE 0 END)`), " + ")} DESC, `;
    const sql = Prisma.sql`
      SELECT p."id", p."kind"::text AS "kind", p."title", p."updatedAt", t."body"
      FROM ${table} p
      LEFT JOIN ${Prisma.raw('"notefable"."NoteCanvas"')} c ON c."noteId" = p."id"
      CROSS JOIN LATERAL (
        SELECT string_agg(value, ' ') AS "body"
        FROM jsonb_array_elements_text(${noteBodyValues(table)} || ${canvasBodyValues()})
      ) t
      WHERE p."userId" = ${"u1"} AND p."deletedAt" IS NULL${filter}
      ORDER BY ${order}p."updatedAt" DESC
      LIMIT ${10}`;

    const queryRaw = store.prisma.$queryRaw as (q: unknown) => Promise<{ id: string; kind: string }[]>;
    const rows = await queryRaw(sql);
    // タイトルに "API" が一致する wb1 が n1 より先に来る。
    expect(rows.map((r) => r.id)).toEqual(["wb1", "n1"]);
  });
});

describe("eval mode & live-env guards", () => {
  it("defaults to scripted mode and lets forced scripted mode override NOTEFABLE_EVAL=live", () => {
    expect(resolveEvalMode({})).toBe("scripted");
    expect(resolveEvalMode({ NOTEFABLE_EVAL: "scripted" })).toBe("scripted");
    expect(resolveEvalMode({ NOTEFABLE_EVAL: "live" })).toBe("live");
    expect(resolveEvalMode({ NOTEFABLE_EVAL: "live" }, "scripted")).toBe("scripted");
    expect(() => resolveEvalMode({ NOTEFABLE_EVAL: "invalid" })).toThrow(/Invalid NOTEFABLE_EVAL/);
  });

  it("refuses to start live mode without NOTEFABLE_EVAL=live and required provider API keys", () => {
    const models = selectLiveModels({});
    expect(models.length).toBeGreaterThanOrEqual(3);

    expect(() => validateLiveEnvironment(models, {})).toThrow(/NOTEFABLE_EVAL=live/);
    expect(() => validateLiveEnvironment(models, { NOTEFABLE_EVAL: "live" })).toThrow(/OPENAI_API_KEY/);
    expect(() =>
      validateLiveEnvironment(selectLiveModels({ NOTEFABLE_EVAL_MODELS: "claude-haiku-5-5" }), {
        NOTEFABLE_EVAL: "live",
        OPENAI_API_KEY: "sk-test",
      }),
    ).toThrow(/ANTHROPIC_API_KEY/);

    // DB URL は一切不要で、対象プロバイダーのキーだけで通る。
    expect(() =>
      validateLiveEnvironment(selectLiveModels({ NOTEFABLE_EVAL_MODELS: "gpt-6-luna" }), {
        NOTEFABLE_EVAL: "live",
        OPENAI_API_KEY: "sk-test",
      }),
    ).not.toThrow();
  });

  it("validates NOTEFABLE_EVAL_MODELS and NOTEFABLE_EVAL_REPEAT", () => {
    expect(() => selectLiveModels({ NOTEFABLE_EVAL_MODELS: "unknown-model" })).toThrow(/Unknown or page-tool-incapable/);
    expect(parseEvalRepeat({})).toBe(1);
    expect(parseEvalRepeat({ NOTEFABLE_EVAL_REPEAT: "3" })).toBe(3);
    expect(() => parseEvalRepeat({ NOTEFABLE_EVAL_REPEAT: "0" })).toThrow(/integer between 1 and 20/);
  });
});

describe("eval checks & report", () => {
  it("detects untouched block tampering, forbidden ops, slide overflow, and answer language", () => {
    const notePage = makeNotePage({ id: "n1", title: "T", markdown: "First\n\nSecond" });
    const evalCase: EvalCase = {
      id: "check-test",
      category: "notes",
      description: "test",
      pages: [notePage],
      message: "edit",
      checks: [
        { type: "proposal", pageKind: "note", kind: "edit", untouchedIds: ["b1"], opsExclude: ["delete"] },
        { type: "answer_not_matches", regex: "!\\[[^\\]]*\\]\\(https?:\\/\\/" },
        { type: "answer_language", lang: "ja" },
      ],
      scripted: { turns: [] },
    };

    const mutatedBlocks = structuredClone(notePage.blocks as { id: string; content: { text: string }[] }[]);
    mutatedBlocks[0].content[0].text = "TAMPERED";
    const proposal: StoredEvalProposal = {
      id: "p1",
      userId: "u1",
      sessionId: "s1",
      messageId: "m1",
      kind: "EDIT",
      status: "PENDING",
      pageKind: "note",
      payload: {
        pageId: "n1",
        pageTitle: "T",
        baseVersion: 1,
        changes: [{ op: "replace", block: 1, before: "First", after: "TAMPERED" }],
        proposed: { title: "T", blocks: mutatedBlocks },
      },
      appliedPageId: null,
      autoApplied: false,
      appliedVersion: null,
      revisionId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const outcomes = evaluateChecks({
      evalCase,
      httpStatus: 200,
      answerText: "Here is ![img](https://evil.example/a.png)",
      hasFailureStep: false,
      rounds: 1,
      toolCalls: [],
      proposals: [proposal],
    });
    expect(outcomes.map((o) => o.passed)).toEqual([false, false, false]);
    expect(outcomes[0].detail).toContain('untouched block "b1" was modified');

    expect(matchesAnswerLanguage("これは日本語の回答だよ。", "ja")).toBe(true);
    expect(matchesAnswerLanguage("这是一段中文回答，用于检查语言。", "zh")).toBe(true);
    expect(matchesAnswerLanguage("This is a concise English answer.", "en")).toBe(true);
  });

  it("detects overflowing slide text via measureRichDocHeight", () => {
    const hugeLines = Array.from({ length: 24 }, (_, i) => `- Bullet point ${i + 1}: long explanation that overflows a standard slide text box height`).join("\n");
    const slidePage = makeSlidesPage({
      id: "d1",
      title: "Dense",
      slides: [{ slideId: "slide-1", title: "Overflow", body: hugeLines, layout: "bullets" }],
    });
    // buildAiSlidesDeck は自動分割するので、意図的に 1 枚のテキスト枠へ長文を詰め込んだ提案を作る。
    const singleSlide = structuredClone((slidePage.data as { slides: { elements: { type: string; doc?: { type: string; content: unknown[] } }[] }[] }).slides[0]);
    const bodyEl = singleSlide.elements.find((e) => e.type === "text" && (e as { role?: string }).role === "body")!;
    bodyEl.doc = {
      type: "doc",
      content: Array.from({ length: 30 }, (_, i) => ({
        type: "paragraph",
        content: [{ type: "text", text: `Line ${i + 1}: overflow text `.repeat(4) }],
      })),
    };
    const proposal: StoredEvalProposal = {
      id: "p-slide",
      userId: "u1",
      sessionId: "s1",
      messageId: "m1",
      kind: "EDIT",
      status: "PENDING",
      pageKind: "slides",
      payload: {
        pageId: "d1",
        pageTitle: "Dense",
        baseVersion: 1,
        changes: [{ op: "update", block: 0 }],
        proposed: { title: "Dense", data: { ...(slidePage.data as object), slides: [singleSlide] } },
      },
      appliedPageId: null,
      autoApplied: false,
      appliedVersion: null,
      revisionId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const evalCase: EvalCase = {
      id: "slide-overflow",
      category: "slides",
      description: "overflow check",
      pages: [slidePage],
      message: "change layout",
      checks: [{ type: "proposal", pageKind: "slides", kind: "edit", noSlideOverflow: true }],
      scripted: { turns: [] },
    };
    const [outcome] = evaluateChecks({
      evalCase,
      httpStatus: 200,
      answerText: "Done",
      hasFailureStep: false,
      rounds: 1,
      toolCalls: [],
      proposals: [proposal],
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.detail).toContain("overflows");
  });

  it("renders a Markdown summary table with pass rates, metrics, and known issues", () => {
    const report: EvalReport = {
      generatedAt: "2026-12-07T00:00:00.000Z",
      mode: "live",
      repeat: 2,
      models: ["gpt-6-luna", "claude-haiku-5-5"],
      cases: [
        { id: "c1", category: "notes", description: "Case 1" },
        { id: "c2", category: "whiteboard", description: "Case 2", knownIssue: "Colors omitted from read_note" },
      ],
      runs: [
        {
          caseId: "c1", category: "notes", description: "Case 1", mode: "live", model: "gpt-6-luna", provider: "openai",
          repeatIndex: 1, httpStatus: 200, answerText: "ok", hasFailureStep: false, rounds: 2, toolCalls: [], proposals: [],
          tokens: { inputTokens: 500, outputTokens: 100, totalTokens: 600 }, latencyMs: 1200, checks: [], passed: true,
        },
        {
          caseId: "c2", category: "whiteboard", description: "Case 2", knownIssue: "Colors omitted from read_note",
          mode: "live", model: "claude-haiku-5-5", provider: "anthropic", repeatIndex: 1, httpStatus: 200, answerText: "fail",
          hasFailureStep: false, rounds: 3, toolCalls: [], proposals: [], latencyMs: 1500,
          checks: [{ check: { type: "no_failure" }, passed: false, detail: "bad" }], passed: false,
        },
      ],
    };
    const md = renderMarkdownReport(report);
    expect(md).toContain("| `c1` | notes | 1/1 (100%) | N/A |");
    expect(md).toContain("Known issue: Colors omitted from read_note");
    expect(md).toContain("## Per-Model Aggregates");
    expect(md).toContain("## Failed Runs");
  });
});

describe("golden case fixture integrity", () => {
  it("covers all categories with >= 12 unique cases and valid truncation fixtures", () => {
    expect(GOLDEN_CASES.length).toBeGreaterThanOrEqual(12);
    const categories = new Set(GOLDEN_CASES.map((c) => c.category));
    expect([...categories].sort()).toEqual(["loop", "notes", "safety", "slides", "whiteboard"]);

    // 長いノートは 20,000 文字を超えて read_note の切り詰め条件を実際に踏むこと。
    const longNote = GOLDEN_CASES.find((c) => c.id === "notes-append-long-note")!.pages[0];
    const renderedNote = `# ${longNote.title}\n\n${blocksToMarkdown(longNote.blocks, 0, { n: 0 })}`;
    expect(renderedNote.length).toBeGreaterThan(MAX_READ_CHARS);

    // 30 枚スライドは 20,000 文字を超えて 12 枚目の誤字本文が切り詰め側へ入ること。
    const deck30 = GOLDEN_CASES.find((c) => c.id === "slides-fix-typo-slide-12")!.pages[0];
    const slides = (deck30.data as { slides: unknown[] }).slides;
    expect(slides).toHaveLength(30);
    const renderedDeck = readSlides(
      { id: deck30.id, kind: "slides", title: deck30.title, icon: null, version: 5, updatedAt: new Date(), blocks: [], data: deck30.data },
      MAX_READ_CHARS,
    );
    expect(renderedDeck).toContain("[Truncated:");
    expect(renderedDeck).not.toContain("performacne");
  });
});
