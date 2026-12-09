import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { parseSearchTerms, searchChats, searchNotes, searchNotesByKeywordOnly, searchNotesBySemantic } from "@/lib/search";
import { MAX_SEARCH_QUERY_CHARS, SEARCH_MODES, SEARCH_PROJECT_ID_PATTERN, SEARCH_SCOPES, type SearchMode, type SearchScope } from "@/types/search";
import { msg, fmt } from "@/lib/i18n/translate";
import { isPageKind } from "@/lib/page-kinds";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  // Chats と Notes をまとめて探す。q の全語を含むものだけを、利用者本人の分から返す。
  const params = new URL(request.url).searchParams;
  const query = (params.get("q") ?? "").trim();
  if (!query || query.length > MAX_SEARCH_QUERY_CHARS) {
    return NextResponse.json({ error: fmt("Enter 1 to {max} characters to search for.", { max: MAX_SEARCH_QUERY_CHARS }) }, { status: 400, headers });
  }
  const scope = params.get("scope") ?? "all";
  if (!SEARCH_SCOPES.includes(scope as SearchScope)) {
    return NextResponse.json({ error: fmt("Scope must be one of: {scopes}.", { scopes: SEARCH_SCOPES.join(", ") }) }, { status: 400, headers });
  }
  // projectId は統一プロジェクトでの絞り込み（Chats と Pages の両方に効く）。空は「絞り込まない」。利用者本人のものでない ID は 0 件になるだけ。
  const projectId = (params.get("projectId") ?? "").trim() || null;
  if (projectId && !SEARCH_PROJECT_ID_PATTERN.test(projectId)) {
    return NextResponse.json({ error: msg("Project id is not valid.") }, { status: 400, headers });
  }

  // kind は Notes の種類の絞り込み（note / whiteboard / slides、Chats には効かない）。空は「絞り込まない」。
  const kind = (params.get("kind") ?? "").trim() || undefined;
  if (kind !== undefined && !isPageKind(kind)) {
    return NextResponse.json({ error: msg("Unknown page kind.") }, { status: 400, headers });
  }

  // mode は検索の段階（types/search.ts の SEARCH_MODES）。省略は all（キーワードと意味検索をまとめて返す、古いアプリ向け）。
  const mode = params.get("mode") ?? "all";
  if (!SEARCH_MODES.includes(mode as SearchMode)) {
    // アプリが送る値は決まっているので、新しい文言は足さず既存の「不正なリクエスト」で返す。
    return NextResponse.json({ error: msg("Invalid request.") }, { status: 400, headers });
  }

  try {
    const user = await getOrCreateUser();
    const terms = parseSearchTerms(query);
    const noteOptions = { rawQuery: query, signal: request.signal, kind, projectId };
    if (mode === "semantic") {
      // 意味が近いノートだけ。会話は keyword の段階で返しているので探さない。
      const notes = scope === "chats" ? [] : await searchNotesBySemantic(user.id, terms, noteOptions);
      return NextResponse.json({ query, notes, chats: [] }, { headers });
    }
    const [notes, chats] = await Promise.all([
      scope === "chats" ? [] : mode === "keyword" ? searchNotesByKeywordOnly(user.id, terms, noteOptions) : searchNotes(user.id, terms, noteOptions),
      scope === "notes" ? [] : searchChats(user.id, terms, { projectId }),
    ]);
    return NextResponse.json({ query, notes, chats }, { headers });
  } catch (error) {
    console.error("Failed to search", error);
    return NextResponse.json({ error: msg("Database is unavailable."), notes: [], chats: [] }, { status: 503, headers });
  }
}
