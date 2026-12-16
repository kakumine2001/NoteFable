import type { Prisma } from "@/generated/prisma/client";

// 発行・照合・アカウント削除を同じアドレスごとに直列化する。
export async function lockEmailLogin(tx: Prisma.TransactionClient, email: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`email-login:${email}`}))`;
}
