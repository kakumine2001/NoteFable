import type { ProposalContentPayload } from "@/lib/page-ai/proposals";

// キャンバス提案の改前・改後の中身（GET /api/proposals/:id/content?side=before|after）を読む。
// 表示はキャンバス提案のプレビュー（canvas-proposal-preview.tsx。提案カードの中と /note-embed のプレビュー画面）。
// /note-embed のプレビュー画面は部品（遅延読み込みのチャンク）を取りに行くのと同時に中身も取り始める（prefetchProposalContent）。
// 部品が届いてから中身を取りに行くと、待ちが 2 回続くため。先に取った中身は、最初に表示する 1 回だけ使う。

export type ProposalContentSide = "before" | "after";
export type ProposalContentResult = { payload: ProposalContentPayload | null; status: number };

// 先に取った中身を使ってよい時間。これより古ければ捨てて取り直す（提案の状態が変わっているかもしれない）。
export const PROPOSAL_CONTENT_PREFETCH_TTL_MS = 10_000;

const SIDES: readonly ProposalContentSide[] = ["before", "after"];
const prefetched = new Map<string, { at: number; promise: Promise<ProposalContentResult> }>();

export async function fetchProposalContent(proposalId: string, side: ProposalContentSide, signal?: AbortSignal): Promise<ProposalContentResult> {
  try {
    const response = await fetch(`/api/proposals/${encodeURIComponent(proposalId)}/content?side=${side}`, {
      cache: "no-store",
      signal,
    });
    if (!response.ok) return { payload: null, status: response.status };
    return { payload: (await response.json()) as ProposalContentPayload, status: response.status };
  } catch {
    return { payload: null, status: 0 };
  }
}

function dropExpired(now: number) {
  for (const [key, entry] of prefetched) {
    if (now - entry.at >= PROPOSAL_CONTENT_PREFETCH_TTL_MS) prefetched.delete(key);
  }
}

// 両側の中身を取り始める。同じ提案をもう取り始めていれば（まだ使っていなければ）何もしない。
export function prefetchProposalContent(proposalId: string) {
  if (typeof window === "undefined" || navigator.onLine === false) return;
  const now = Date.now();
  dropExpired(now);
  for (const side of SIDES) {
    const key = `${proposalId}\n${side}`;
    if (prefetched.has(key)) continue;
    prefetched.set(key, { at: now, promise: fetchProposalContent(proposalId, side) });
  }
}

// 先に取り始めた中身を 1 回だけ受け取る。無い・古いときは null（呼び出し側が取りに行く）。
export function takePrefetchedProposalContent(proposalId: string, side: ProposalContentSide): Promise<ProposalContentResult> | null {
  const key = `${proposalId}\n${side}`;
  const entry = prefetched.get(key);
  if (!entry) return null;
  prefetched.delete(key);
  return Date.now() - entry.at < PROPOSAL_CONTENT_PREFETCH_TTL_MS ? entry.promise : null;
}

// 表示しないまま閉じた（プレビューを収めた）とき、使わなかった中身を捨てる。
export function dropPrefetchedProposalContent(proposalId: string) {
  for (const side of SIDES) prefetched.delete(`${proposalId}\n${side}`);
}

export function resetProposalContentPrefetchForTests() {
  prefetched.clear();
}
