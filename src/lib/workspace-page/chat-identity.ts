import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";

// All callbacks keep the identity of the chat that created them. Establishing
// the first guest cookie does not advance this revision.
export function createChatIdentity(previousEditorId: string | null = null) {
  const revision = getIdentityRevision();
  const controller = new AbortController();
  return {
    revision,
    previousEditorId,
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted && isIdentityCurrent(revision),
    abort: () => controller.abort(),
  };
}

export type ChatIdentity = ReturnType<typeof createChatIdentity>;
