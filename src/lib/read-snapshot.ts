import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

// Prisma の入れ子の select も複数の SQL になる。関連する行を同じ時点で読むため、
// 必要な DB 読み取りだけをここにまとめる。ファイル取得・外部通信・描画は終了後に行う。
export function readSnapshot<T>(read: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(read, { isolationLevel: "RepeatableRead" });
}
