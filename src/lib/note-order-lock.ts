import type { Prisma } from "@/generated/prisma/client";

// 並べ替え・移動・作成・複製で、同じ利用者の一覧の操作を順番に行う（並べ替えの API と同じ鍵）。
export async function lockNoteOrder(tx: Pick<Prisma.TransactionClient, "$executeRaw">, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`note-order:${userId}`}))`;
}
