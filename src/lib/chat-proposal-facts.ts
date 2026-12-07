import { Prisma } from "@/generated/prisma/client";
import { databaseSchema, prisma } from "@/lib/prisma";
import type { ProposalFact, ProposalStatus } from "@/lib/chat-turn-context";
import type { PageKind } from "@/lib/page-kinds";

// 会話の回答が出した提案を、モデルに伝える分だけ読む（履歴の注記と今回の発言の末尾の状態に使う）。
// payload の本体（proposed・changes・画像）は読まない。タイトル・対象ページ・状態と、待ちの編集案が古くなったかだけ。
// 古いかどうかは、対象ページ（本人の、ゴミ箱に無いもの）の今の版と種類が、提案のもとの版と種類に一致するかで決める。

const MAX_FACTS = 500;
const KINDS = new Set(["EDIT", "CREATE"]);
const STATUSES = new Set<ProposalStatus>(["PENDING", "APPLIED", "DISCARDED", "UNDONE"]);
const PAGE_KINDS = new Set<PageKind>(["note", "whiteboard", "slides"]);

type FactRow = {
  id: unknown; messageId: unknown; kind: unknown; status: unknown; pageKind: unknown;
  pageId: unknown; title: unknown; appliedPageId: unknown; stale: unknown;
};

export async function loadProposalFacts(userId: string, sessionId: string, messageIds: readonly string[]): Promise<ProposalFact[]> {
  if (!messageIds.length) return [];
  const proposals = Prisma.raw(`"${databaseSchema}"."NoteProposal"`);
  const pages = Prisma.raw(`"${databaseSchema}"."NotePage"`);
  const rows = await prisma.$queryRaw<FactRow[]>(Prisma.sql`
    SELECT
      p."id",
      p."messageId",
      p."kind"::text AS "kind",
      p."status"::text AS "status",
      p."pageKind"::text AS "pageKind",
      p."appliedPageId",
      CASE WHEN p."kind"::text = 'EDIT' THEN p."payload"->>'pageId' ELSE NULL END AS "pageId",
      CASE WHEN p."kind"::text = 'EDIT' THEN p."payload"->>'pageTitle' ELSE p."payload"->>'title' END AS "title",
      CASE
        WHEN p."kind"::text = 'EDIT' AND p."status"::text = 'PENDING' THEN (
          n."id" IS NULL
          OR n."version"::text IS DISTINCT FROM (p."payload"->>'baseVersion')
          OR n."kind"::text IS DISTINCT FROM p."pageKind"::text
        )
        ELSE false
      END AS "stale"
    FROM ${proposals} AS p
    LEFT JOIN ${pages} AS n
      ON p."kind"::text = 'EDIT'
      AND n."id" = p."payload"->>'pageId'
      AND n."userId" = p."userId"
      AND n."deletedAt" IS NULL
    WHERE p."userId" = ${userId}
      AND p."sessionId" = ${sessionId}
      AND p."messageId" IN (${Prisma.join([...messageIds])})
    ORDER BY p."createdAt" DESC, p."id" DESC
    LIMIT ${MAX_FACTS}
  `);
  // 長い会話で上限を超えたときは新しい提案を残す（今回の発言の末尾の状態と、直近の注記に要るのは新しい方）。返すのは古い順。
  return rows.reverse().flatMap((row): ProposalFact[] => {
    if (typeof row.id !== "string" || typeof row.messageId !== "string") return [];
    if (!KINDS.has(row.kind as string) || !STATUSES.has(row.status as ProposalStatus) || !PAGE_KINDS.has(row.pageKind as PageKind)) return [];
    return [{
      id: row.id,
      messageId: row.messageId,
      kind: row.kind as ProposalFact["kind"],
      pageKind: row.pageKind as PageKind,
      title: typeof row.title === "string" ? row.title : "",
      pageId: typeof row.pageId === "string" && row.pageId ? row.pageId : null,
      status: row.status as ProposalStatus,
      stale: row.stale === true,
      appliedPageId: typeof row.appliedPageId === "string" ? row.appliedPageId : null,
    }];
  });
}

// 回答ごと（messageId → 古い順）にまとめる。
export function factsByMessage(facts: readonly ProposalFact[]) {
  const grouped = new Map<string, ProposalFact[]>();
  for (const fact of facts) grouped.set(fact.messageId, [...(grouped.get(fact.messageId) ?? []), fact]);
  return grouped;
}
