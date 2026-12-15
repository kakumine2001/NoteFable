import { Prisma } from "@/generated/prisma/client";
import { searchableBlocks } from "@/lib/canvas-document";
import { pageKindOf, type PageKind } from "@/lib/page-kinds";
import { databaseSchema, prisma } from "@/lib/prisma";
import { scheduleNoteEmbeddingBackfill, semanticSearchNotes, UI_SEMANTIC_THRESHOLD } from "@/lib/note-embeddings";
import { blockText, leadingText, walkBlocks, type NoteTextOptions } from "@/lib/note-text";
import { loadEmbeddedWhiteboardMeta } from "@/lib/note-whiteboards";
import { maskAnswerMath } from "@/lib/math-markdown";
import { plainAnswerBlocks } from "@/lib/plain-answer";
import { buildSearchSnippet, countMatchedTerms, findTermRanges, foldSearchText, likePattern, termMatcher } from "@/lib/search-fold";
import { extractNoteWhiteboardPageIds } from "@/lib/whiteboard/frames";
import { MAX_SEARCH_TERMS, mergeSemanticNotes, parseSearchTerms, SEARCH_RESULT_LIMIT, type ChatSearchResult, type NoteSearchResult } from "@/types/search";

export { parseSearchTerms };

// Chats と Notes の横断キーワード検索（大文字小文字・全角半角・ひらがなカタカナを区別しない部分一致）。
// 語は畳み込み（search-fold.ts）して JS 側で比べる。DB 側は本文を畳み込まず、語を「その語に畳み込まれる元の表記すべて」にした正規表現で
// 探す（lower() + normalize() + translate() を全行にかけると 20,000 件で 6〜35 倍遅くなるため）。絞り込みと並べ替えは DB で行い、
// JS には上位 15 件ぶんだけを持ち込む。Notes は全部の語がタイトルか本文にあるもの。Chats は全部の語がタイトル、またはメッセージ
// （と添付ファイルの本文）のどこかにあるもの（同じメッセージに揃っている必要はない）。

// 本文中の文字列（inline の text）と数式（mathBlock / mathInline の props.latex）を集める JSONPath。page-ai/tools.ts の searchPages と同じ。
export const TEXT_PATH = 'strict $.** ? (@.type() == "object" && exists(@.text)).text';
export const LATEX_PATH = 'strict $.** ? (@.type() == "object" && exists(@.latex)).latex';
// 「@」メンションの表示文字（ページのタイトル、日付）。本文の文字と同じく検索の対象にする（note-text.ts の inlineText と対）。
export const MENTION_TITLE_PATH = 'strict $.** ? (@.type() == "object" && @.type == "mention" && exists(@.props)).props ? (@.kind == "page").title';
export const MENTION_DATE_PATH = 'strict $.** ? (@.type() == "object" && @.type == "mention" && exists(@.props)).props ? (@.kind == "date").date';

export const MENTION_PAGE_ID_PATH = 'strict $.** ? (@.type() == "object" && @.type == "mention" && exists(@.props)).props ? (@.kind == "page").pageId';
// ノートに埋め込まれたホワイトボード（props.pageId・props.frameId）。生きている自分のホワイトボードの題名と枠名も検索対象にする。
export const WHITEBOARD_EMBED_PAGE_ID_PATH = 'strict $.** ? (@.type() == "object" && @.type == "whiteboard" && exists(@.props)).props.pageId';
export const WHITEBOARD_EMBED_PROPS_PATH = 'strict $.** ? (@.type() == "object" && @.type == "whiteboard" && exists(@.props)).props';

// ノートの本文として検索する文字列の配列（SQL）：文字、行内・独立の数式の TeX、メンションの表示文字、埋め込みホワイトボードの題名・枠名。
// ページのメンションは、エディターが表示する「いまのタイトル」でも見つかるよう、同じ持ち主の生きているページのタイトルも足す
// （p は NotePage の別名。書いた時のタイトルも残すので、相手のページが消えていても見つかる）。
export function noteBodyValues(notePageTable: Prisma.Sql, noteCanvasTable: Prisma.Sql = table("NoteCanvas")) {
  return Prisma.sql`jsonb_path_query_array(p."blocks", ${TEXT_PATH}::jsonpath)
        || jsonb_path_query_array(p."blocks", ${LATEX_PATH}::jsonpath)
        || jsonb_path_query_array(p."blocks", ${MENTION_TITLE_PATH}::jsonpath)
        || jsonb_path_query_array(p."blocks", ${MENTION_DATE_PATH}::jsonpath)
        || COALESCE((SELECT jsonb_agg(m."title") FROM ${notePageTable} m
          WHERE m."userId" = p."userId" AND m."deletedAt" IS NULL
            AND m."id" IN (SELECT jsonb_array_elements_text(jsonb_path_query_array(p."blocks", ${MENTION_PAGE_ID_PATH}::jsonpath)))), '[]'::jsonb)
        || COALESCE((SELECT jsonb_agg(wbt."val") FROM (
          SELECT wb."title" AS "val"
          FROM ${notePageTable} wb
          WHERE wb."userId" = p."userId" AND wb."deletedAt" IS NULL AND wb."kind" = 'whiteboard'
            AND wb."id" IN (SELECT jsonb_array_elements_text(jsonb_path_query_array(p."blocks", ${WHITEBOARD_EMBED_PAGE_ID_PATH}::jsonpath)))
          UNION ALL
          SELECT seg->>'text' AS "val"
          FROM jsonb_array_elements(jsonb_path_query_array(p."blocks", ${WHITEBOARD_EMBED_PROPS_PATH}::jsonpath)) ref
          JOIN ${notePageTable} wb ON wb."id" = ref->>'pageId' AND wb."userId" = p."userId" AND wb."deletedAt" IS NULL AND wb."kind" = 'whiteboard'
          JOIN ${noteCanvasTable} wbc ON wbc."noteId" = wb."id"
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(wbc."segments", '[]'::jsonb)) seg
          WHERE COALESCE(ref->>'frameId', '') <> '' AND seg->>'id' = ref->>'frameId'
        ) wbt), '[]'::jsonb)`;
}
// ホワイトボード・スライドの本文として検索する文字（SQL）。本体（NoteCanvas.data）は走査せず、保存時に取り出した segments の text だけを使う。
// c は NoteCanvas の別名（LEFT JOIN。ノートには行が無いので空になる）。
export const CANVAS_TEXT_PATH = 'lax $[*].text';
export function canvasBodyValues() {
  return Prisma.sql`jsonb_path_query_array(COALESCE(c."segments", '[]'::jsonb), ${CANVAS_TEXT_PATH}::jsonpath)`;
}


// 一致したメッセージの抜粋として DB から受け取る範囲。語の 100 文字前から 600 文字。
// 添付ファイルの抽出本文は、保存する時点で 120,000 文字に切られている（src/lib/files.ts の MAX_TEXT_CHARS）ので、DB 側ではさらに切らない。
const EXCERPT_BEFORE = 100;
const EXCERPT_CHARS = 600;

// 一致する語がいちばん多いブロック（同数なら文書の順で先）。ID の無いブロックは飛ばす（移動先にできない）。
export function findMatchingBlock(blocks: unknown, terms: string[], options?: NoteTextOptions): { blockId: string; text: string } | null {
  const needles = prepareTerms(terms);
  if (!needles.length) return null;
  let best: { blockId: string; text: string; count: number } | null = null;
  for (const block of walkBlocks(blocks)) {
    if (typeof block.id !== "string" || !block.id) continue;
    const text = blockText(block, options);
    const count = countMatchedTerms(text, needles);
    if (count > (best?.count ?? 0)) best = { blockId: block.id, text, count };
    if (count === needles.length) break;
  }
  return best ? { blockId: best.blockId, text: best.text } : null;
}

// ---- SQL ----

const table = (name: string) => Prisma.raw(`"${databaseSchema}"."${name}"`);
// substr の位置と長さは int である必要がある（パラメーターにすると bigint で渡り、関数が見つからない）。固定の定数だけを直接埋め込む。
const literal = (value: number) => Prisma.raw(String(Math.trunc(value)));

// 呼び出し側が畳み込んでいない語でも一致するよう、ここでも畳み込む（畳み込みは何度かけても同じ）。
export function prepareTerms(terms: string[]) {
  return [...new Set(terms.map(foldSearchText).filter(Boolean))].slice(0, MAX_SEARCH_TERMS);
}

// 列 column（利用者の入力ではない、自前の式）がその語を含む。他の表記が無い語（漢字など）は LIKE で、% と _ は文字として扱い、
// エスケープは ESCAPE '!' と合わせる。それ以外（英数字・かな・記号）は、元の表記すべてに当たる正規表現で探す。
export function termHit(column: string, term: string) {
  const matcher = termMatcher(term);
  return matcher.literal
    ? Prisma.sql`${Prisma.raw(column)} LIKE ${likePattern(term)} ESCAPE '!'`
    : Prisma.sql`${Prisma.raw(column)} ~ ${matcher.regex}`;
}

// 語ごとに 1 ビットを立てた整数（語 i が含まれていれば 1 << i）。1 回の走査で「どの語が含まれるか」を取り出す。
function termMask(column: string, terms: string[]) {
  return Prisma.join(terms.map((term, index) => Prisma.sql`(CASE WHEN ${termHit(column, term)} THEN ${literal(1 << index)} ELSE 0 END)`), " | ");
}

// 立っているビットの数（一致した語の数）。bit_count() は PostgreSQL 14 以降なので、語は最大 8 個の整数のビット演算で数える。
const popcount = (mask: string, termCount: number) => Prisma.raw(Array.from({ length: termCount }, (_, index) => `((${mask} >> ${index}) & 1)`).join(" + "));

const toIso = (value: Date | string) => new Date(value).toISOString();

// ---- Notes ----

type NoteRow = { id: string; kind: string; title: string; icon: string | null; projectId?: string | null; updatedAt: Date | string; blocks: unknown; segments: unknown };

// ごみ箱のノート（deletedAt あり）は対象外。タイトルに一致した語が多いものを先に、次に更新が新しい順。
// 一致した最大 15 件だけが blocks を持ち帰り、移動先のブロックと抜粋は JS で求める。
async function searchNotesByKeyword(userId: string, needles: string[], kind?: PageKind, projectId?: string | null): Promise<NoteSearchResult[]> {
  const rows = await prisma.$queryRaw<NoteRow[]>(Prisma.sql`
    SELECT p."id", p."kind"::text AS "kind", p."title", p."icon", p."projectId", p."updatedAt", p."blocks", c."segments"
    FROM ${table("NotePage")} p
    LEFT JOIN ${table("NoteCanvas")} c ON c."noteId" = p."id"
    CROSS JOIN LATERAL (
      SELECT string_agg(value, ' ') AS "body"
      FROM jsonb_array_elements_text(${noteBodyValues(table("NotePage"))} || ${canvasBodyValues()})
    ) t
    WHERE p."userId" = ${userId} AND p."deletedAt" IS NULL ${kind ? Prisma.sql`AND p."kind"::text = ${kind}` : Prisma.empty} ${projectId ? Prisma.sql`AND p."projectId" = ${projectId}` : Prisma.empty}
      AND ${Prisma.join(needles.map((term) => Prisma.sql`(${termHit('p."title"', term)} OR ${termHit('t."body"', term)})`), " AND ")}
    ORDER BY ${Prisma.join(needles.map((term) => Prisma.sql`(CASE WHEN ${termHit('p."title"', term)} THEN 1 ELSE 0 END)`), " + ")} DESC, p."updatedAt" DESC, p."id" DESC
    LIMIT ${SEARCH_RESULT_LIMIT}`);
  const noteBlocksWithEmbeds = rows
    .filter((row) => pageKindOf(row) === "note" && extractNoteWhiteboardPageIds(row.blocks).length > 0)
    .map((row) => row.blocks);
  const whiteboards = noteBlocksWithEmbeds.length > 0
    ? await loadEmbeddedWhiteboardMeta(userId, noteBlocksWithEmbeds)
    : undefined;
  const textOptions: NoteTextOptions | undefined = whiteboards ? { whiteboards } : undefined;
  return rows.map((row) => {
    const pageKind = pageKindOf(row);
    const blocks = searchableBlocks(pageKind, row.blocks, row.segments);
    const hit = findMatchingBlock(blocks, needles, textOptions);
    return {
      kind: "note",
      id: row.id,
      pageKind,
      title: row.title,
      icon: row.icon,
      snippet: buildSearchSnippet(hit ? hit.text : leadingText(blocks, undefined, textOptions), needles),
      blockId: hit?.blockId ?? null,
      projectId: row.projectId ?? null,
      updatedAt: toIso(row.updatedAt),
    };
  });
}

export type NoteSearchOptions = {
  // 利用者が打った検索語そのまま。意味検索はこちらを使う（空白で割った語ではなく、文として埋め込む）。
  rawQuery?: string;
  signal?: AbortSignal;
  // ページの種類で絞る（検索の種類の絞り込み）。省略はすべての種類。
  kind?: PageKind;
  // 統一プロジェクトで絞る。利用者本人のプロジェクトでなければ結果は空になる。
  projectId?: string | null;
};

// キーワードで一致したノートだけ（mode=keyword）。埋め込み API は呼ばない。
export async function searchNotesByKeywordOnly(userId: string, terms: string[], options: NoteSearchOptions = {}): Promise<NoteSearchResult[]> {
  const needles = prepareTerms(terms);
  return needles.length ? searchNotesByKeyword(userId, needles, options.kind, options.projectId) : [];
}

// 意味が近いノートだけ（mode=semantic と、mode=all の後半）。ごみ箱・種類・プロジェクトの絞り込み、類似度の下限、
// 埋め込みの予算・外部 AI の利用停止・時間切れ・中止は semanticSearchNotes がそのまま守る。キーワードとの重複は呼び出し側が除く。
export async function searchNotesBySemantic(userId: string, terms: string[], options: NoteSearchOptions = {}): Promise<NoteSearchResult[]> {
  const needles = prepareTerms(terms);
  const rawQuery = options.rawQuery?.trim() || needles.join(" ");
  if (!rawQuery) return [];
  const semantic = await semanticSearchNotes(userId, rawQuery, {
    limit: SEARCH_RESULT_LIMIT, minSimilarity: UI_SEMANTIC_THRESHOLD, maxBackfillNotes: 0, timeoutMs: 2500, signal: options.signal, kind: options.kind, projectId: options.projectId,
  });
  if (semantic.hasMoreBackfill) scheduleNoteEmbeddingBackfill(userId);
  return semantic.hits.map((hit) => ({
    kind: "note",
    id: hit.id,
    pageKind: hit.kind,
    title: hit.title,
    icon: hit.icon,
    snippet: hit.chunkText ? buildSearchSnippet(hit.chunkText, needles) : "",
    blockId: hit.blockId,
    projectId: hit.projectId ?? null,
    updatedAt: toIso(hit.updatedAt),
  }));
}

// キーワードで見つかったノートを先に（順序・移動先・抜粋はそのまま）、枠が余っていれば意味が近いノートを後ろに足す（mode=all）。
export async function searchNotes(userId: string, terms: string[], options: NoteSearchOptions = {}): Promise<NoteSearchResult[]> {
  const needles = prepareTerms(terms);
  const rawQuery = options.rawQuery?.trim() || needles.join(" ");
  if (!needles.length && !rawQuery) return [];
  const keyword = await searchNotesByKeywordOnly(userId, terms, options);
  // キーワード一致だけで上限件数が埋まっていれば、意味検索（外部 API）を待たずにそのまま返す。
  if (keyword.length >= SEARCH_RESULT_LIMIT) return keyword;
  return mergeSemanticNotes(keyword, await searchNotesBySemantic(userId, terms, { ...options, rawQuery }));
}

// ---- Chats ----

type ChatRow = {
  id: string; title: string; icon: string | null; projectId: string | null; updatedAt: Date | string; titleMatch: boolean;
  messageId: string | null; role: string | null; attachmentName: string | null; excerpt: string | null;
};

// 回答だけを、空白を畳んで切り出す前に整形する。リンク先・書式記号自体への一致や、
// 記号を外すと語の境界が変わる場合は、別の一致に飛ばないよう原文を使う。
function chatSnippet({ excerpt, role, attachmentName }: ChatRow, terms: string[]) {
  if (!excerpt || role !== "ASSISTANT" || attachmentName != null) return buildSearchSnippet(excerpt, terms);
  const readable = (source: string) => plainAnswerBlocks(source, maskAnswerMath).map((block) => block.text).join(" ");
  const plain = readable(excerpt);
  if (plain !== excerpt) {
    const original = findTermRanges(excerpt, terms);
    const displayed = findTermRanges(plain, terms);
    // リンク先の一致が消えるのと同時に、強調を外した語が新しく一致する場合は数も文字も同じ。
    // 最初の一致の末尾に仮の印を置き、整形後にも同じ一致が抜粋の基準になることを確認する。
    const flag = (text: string, end: number) => text.slice(0, end) + "\ue000" + text.slice(end);
    if (!original.length || original.length !== displayed.length ||
        original.some(({ start, end }, i) => excerpt.slice(start, end) !== plain.slice(displayed[i].start, displayed[i].end)) ||
        readable(flag(excerpt, original[0].end)) !== flag(plain, displayed[0].end)) {
      return buildSearchSnippet(excerpt, terms);
    }
  }
  return buildSearchSnippet(plain, terms);
}

export type ChatSearchOptions = {
  // 指定すると、そのプロジェクトの会話だけを探す。利用者本人のプロジェクトでなければ、結果は空になる。
  projectId?: string | null;
};

// ノートの AI パネルで始めた会話も含む。表示中の発言が無い空の会話は、一覧と同じく出さない（題名の「New chat」だけで当たらないように）。1 会話 1 件で、全語がタイトルか、いずれかのメッセージ（添付ファイルの本文を含む）にあるものだけ。
// 並び順は、タイトルに全語がある会話 → 1 つのメッセージに全語が揃っている会話 → 語が複数のメッセージに散らばっている会話。
// 同じ区分の中では、タイトルに入っている語が多い順、最新の一致メッセージ（無ければ会話の更新）が新しい順。
// 抜粋と移動先は、会話の中で一致する語がいちばん多い（同数なら新しい）メッセージ。その抜粋だけを DB から受け取る。
export async function searchChats(userId: string, terms: string[], options: ChatSearchOptions = {}): Promise<ChatSearchResult[]> {
  const needles = prepareTerms(terms);
  if (!needles.length) return [];
  const count = needles.length;
  const full = literal((1 << count) - 1);
  const inProject = (alias: string) => (options.projectId ? Prisma.sql`AND ${Prisma.raw(alias)}."projectId" = ${options.projectId}` : Prisma.empty);
  // 条件を満たす最初の一致の直前までを取り出す。文字だけで再検索すると、たとえば
  // 「ｶﾞ … ｶ」の後ろの ｶ に当たったのに前の ｶﾞ の位置で抜粋してしまう。
  const anyTerm = needles.map((term) => `(?:${termMatcher(term).regex})`).join("|");
  const rows = await prisma.$queryRaw<ChatRow[]>(Prisma.sql`
    WITH "hit" AS (
      SELECT x."sessionId", x."messageId", x."createdAt", x."mask" FROM (
        SELECT m."sessionId", m."id" AS "messageId", m."createdAt", ${termMask('m."content"', needles)} AS "mask"
        FROM ${table("Message")} m
        JOIN ${table("Session")} ms ON ms."id" = m."sessionId"
        WHERE ms."userId" = ${userId} ${inProject("ms")} AND m."role" IN ('USER', 'ASSISTANT') AND m."active"
        OFFSET 0
      ) x WHERE x."mask" > 0
      UNION ALL
      SELECT y."sessionId", y."messageId", y."createdAt", y."mask" FROM (
        SELECT m."sessionId", a."messageId", m."createdAt", ${termMask('a."extractedText"', needles)} AS "mask"
        FROM ${table("Attachment")} a
        JOIN ${table("Message")} m ON m."id" = a."messageId"
        JOIN ${table("Session")} ms ON ms."id" = m."sessionId"
        WHERE ms."userId" = ${userId} ${inProject("ms")} AND m."role" IN ('USER', 'ASSISTANT') AND m."active" AND a."extractedText" IS NOT NULL
        OFFSET 0
      ) y WHERE y."mask" > 0
    ), "msg" AS (
      SELECT "sessionId", "messageId", max("createdAt") AS "createdAt", bit_or("mask") AS "mask"
      FROM "hit" GROUP BY "sessionId", "messageId"
    ), "agg" AS (
      SELECT "sessionId", bit_or("mask") AS "allMask", bool_or("mask" = ${full}) AS "oneMessage", max("createdAt") AS "lastHitAt",
        (array_agg("messageId" ORDER BY ${popcount('"mask"', count)} DESC, "createdAt" DESC, "messageId" DESC))[1] AS "bestId"
      FROM "msg" GROUP BY "sessionId"
    )
    SELECT r."id", r."title", r."icon", r."projectId", r."updatedAt", r."titleMatch", r."messageId", b."role", b."attachmentName",
      CASE WHEN b."text" IS NULL THEN NULL
        ELSE substr(b."text", GREATEST(1, b."pos" - ${literal(EXCERPT_BEFORE)}), ${literal(EXCERPT_CHARS)}) END AS "excerpt"
    FROM (
      SELECT s."id", s."title", s."icon", s."projectId", s."updatedAt", (tm."mask" = ${full}) AS "titleMatch", ag."bestId" AS "messageId",
        CASE WHEN tm."mask" = ${full} THEN 0 WHEN COALESCE(ag."oneMessage", false) THEN 1 ELSE 2 END AS "tier",
        ${popcount('tm."mask"', count)} AS "titleTerms",
        COALESCE(ag."lastHitAt", s."updatedAt") AS "sortAt"
      FROM ${table("Session")} s
      CROSS JOIN LATERAL (SELECT ${termMask('s."title"', needles)} AS "mask" OFFSET 0) tm
      LEFT JOIN "agg" ag ON ag."sessionId" = s."id"
      WHERE s."userId" = ${userId} ${inProject("s")} AND (tm."mask" | COALESCE(ag."allMask", 0)) = ${full}
        AND EXISTS (SELECT 1 FROM ${table("Message")} em WHERE em."sessionId" = s."id" AND em."active")
      ORDER BY "tier", "titleTerms" DESC, "sortAt" DESC, s."id" DESC
      LIMIT ${SEARCH_RESULT_LIMIT}
    ) r
    LEFT JOIN LATERAL (
      SELECT c."text", c."attachmentName", c."role", length(substring(c."text" FROM ${`^(.*?)(?:${anyTerm})`})) + 1 AS "pos"
      FROM (
        SELECT t.*, ${termMask('t."text"', needles)} AS "mask" FROM (
          SELECT 0 AS "rank", m."content" AS "text", NULL::text AS "attachmentName", m."role"::text AS "role", m."createdAt" AS "at"
          FROM ${table("Message")} m WHERE m."id" = r."messageId" AND m."active"
          UNION ALL
          SELECT 1, a."extractedText", a."filename", m."role"::text, a."createdAt"
          FROM ${table("Attachment")} a JOIN ${table("Message")} m ON m."id" = a."messageId"
          WHERE a."messageId" = r."messageId" AND m."active" AND a."extractedText" IS NOT NULL
        ) t
        OFFSET 0
      ) c
      WHERE c."mask" > 0
      ORDER BY ${popcount('c."mask"', count)} DESC, c."rank", c."at", c."attachmentName"
      LIMIT 1
    ) b ON TRUE
    ORDER BY r."tier", r."titleTerms" DESC, r."sortAt" DESC, r."id" DESC`);
  return rows.map((row) => ({
    kind: "chat",
    id: row.id,
    title: row.title,
    icon: row.icon,
    // excerpt は語の 100 文字前から始まる。buildSearchSnippet が語の前後を切り出し、先頭・末尾の省略記号を全文のときと同じ条件で付ける。
    snippet: chatSnippet(row, needles),
    messageId: row.messageId,
    role: row.role === "USER" || row.role === "ASSISTANT" ? row.role : null,
    attachmentName: row.attachmentName ?? null,
    projectId: row.projectId,
    titleMatch: row.titleMatch === true,
    updatedAt: toIso(row.updatedAt),
  }));
}
