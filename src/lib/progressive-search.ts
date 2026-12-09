// 検索ダイアログの 2 段階の検索（search-dialog.tsx）。Android の SearchViewModel.kt、iOS の SearchViewModel.swift と同じ手順。
// 1. mode=keyword：キーワード一致のノートと会話をすぐ出す（埋め込み API を待たない）。
// 2. ノートが上限に届かず、検索語が 2 文字以上で、Chats だけの検索でなければ、mode=semantic で意味が近いノートを後ろに足す。
//    条件は mode=all のサーバー側と同じなので、埋め込み API の呼び出しは増えない。失敗してもキーワードの結果はそのまま。
// 途中で条件が変わった・閉じた（signal が中止された）ら、それ以降の結果は渡さない。
import { mergeSemanticNotes, wantsSemanticNotes, type SearchMode, type SearchResponse, type SearchScope } from "@/types/search";

export type ProgressiveSearchHandlers = {
  // キーワードの結果。semanticPending なら、このあと（意味検索に失敗しても）onSemantic が 1 回来る（中止されたときは来ない）。
  onKeyword: (data: SearchResponse, semanticPending: boolean) => void;
  // 意味が近いノートを足した結果（足せなかったときはキーワードの結果のまま）。added は足した件数。
  onSemantic: (data: SearchResponse, added: number) => void;
  // キーワード検索そのものに失敗した。
  onError: () => void;
};

export async function runProgressiveSearch(
  { scope, query, signal, fetchMode }: { scope: SearchScope; query: string; signal: AbortSignal; fetchMode: (mode: SearchMode) => Promise<SearchResponse> },
  { onKeyword, onSemantic, onError }: ProgressiveSearchHandlers,
) {
  let keyword: SearchResponse;
  try {
    keyword = await fetchMode("keyword");
  } catch {
    if (!signal.aborted) onError();
    return;
  }
  if (signal.aborted) return;
  const semanticPending = wantsSemanticNotes(scope, query, keyword.notes.length);
  onKeyword(keyword, semanticPending);
  if (!semanticPending) return;
  const semantic = await fetchMode("semantic").catch(() => null);
  if (signal.aborted) return;
  const notes = semantic ? mergeSemanticNotes(keyword.notes, semantic.notes) : keyword.notes;
  onSemantic({ ...keyword, notes }, notes.length - keyword.notes.length);
}
