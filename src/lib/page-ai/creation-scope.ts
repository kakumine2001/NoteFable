import type { Prisma } from "@/generated/prisma/client";
import { descendantIds } from "@/lib/note-tree-server";

// Use the same rule when proposing and when committing. The caller must
// resolve the live, owned parent again under the page-order lock at commit.
export async function autoApplyCreateAllowed(
  tx: Prisma.TransactionClient,
  { userId, panelPageId }: { userId: string; panelPageId?: string },
  parent: { id: string; projectId: string | null } | null,
  projectId: string | null,
): Promise<boolean> {
  if (!parent && !projectId) return true;
  if (!panelPageId) return false;
  if (parent?.id === panelPageId) return true;
  const panel = await tx.notePage.findFirst({
    where: { id: panelPageId, userId, deletedAt: null }, select: { projectId: true },
  });
  if (!panel) return false;
  if (panel.projectId && panel.projectId === (parent ? parent.projectId : projectId)) return true;
  return parent !== null && (await descendantIds(tx, userId, panelPageId)).includes(parent.id);
}
