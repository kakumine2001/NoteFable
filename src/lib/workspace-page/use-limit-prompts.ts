import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { composeQuotedMessage, splitQuotedMessage } from "@/lib/chat-quote";
import type { ComposerTextStore } from "@/lib/composer-text-store";
import { savePendingDraft, takePendingDraft, takeReloadDraft, useKeepDraftOnLeave, useKeepDraftOnReload } from "@/lib/pending-draft";
import type { StorageLimitError, UsageKind } from "@/lib/usage-plans";

export function useLimitPrompts({
  composerText,
  inputRef,
  quoteRef,
  setQuote,
  rejectedEditRef,
}: {
  composerText: ComposerTextStore;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  quoteRef: RefObject<string | null>;
  setQuote: Dispatch<SetStateAction<string | null>>;
  rejectedEditRef: RefObject<{ messageId: string; text: string } | null>;
}) {
  // 未ログインで上限に達したとき、入力欄の上に閉じられるログイン案内を出す。
  const [guestLimit, setGuestLimit] = useState<UsageKind | null>(null);
  // 無料の利用者が上限に達したときの有料プランの案内。
  const [upgradeLimit, setUpgradeLimit] = useState<UsageKind | null>(null);
  // ファイル置き場の容量が足りずに断られたとき（添付・画像の生成）。理由と、ログイン・アップグレードの案内を出す。
  const [storageLimit, setStorageLimit] = useState<StorageLimitError | null>(null);
  // 上限の案内は一度に 1 つだけ出す（Android / iOS と同じく、新しく断られた理由に置き換える）。
  const showLimitPrompt = (next: { guest?: UsageKind; upgrade?: UsageKind; storage?: StorageLimitError }) => {
    setGuestLimit(next.guest ?? null);
    setUpgradeLimit(next.upgrade ?? null);
    setStorageLimit(next.storage ?? null);
  };
  // 断られた本文を消すか再送するまで、ログインや画面遷移をまたいで預ける。
  const guestLimitHitRef = useRef(false);
  const forgetRejectedDraft = useCallback(() => {
    if (!guestLimitHitRef.current) return;
    guestLimitHitRef.current = false;
    savePendingDraft("chat", "");
  }, []);
  const composerMountedRef = useKeepDraftOnLeave("chat", () => (guestLimitHitRef.current
    ? withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEditRef.current?.text || ""
    : null));
  // コードのダウンロードに失敗して再読み込みを勧めたあとは、その再読み込みの間だけ本文を預ける（添付は預からない）。
  useKeepDraftOnReload("chat", () => withComposerQuote(inputRef.current?.value ?? composerText.get()));

  // 預ける下書きには、入力欄の上の引用も付ける（本文が空なら何も預けない）。
  function withComposerQuote(text: string) {
    return text.trim() ? composeQuotedMessage(quoteRef.current, text) : text;
  }

  // 預けた・断られた下書きを入力欄へ戻す。先頭の引用は入力欄の上の引用に戻す。
  // ただし待つ間に別の引用を選んでいたら、それを残し、戻す下書きは引用ブロックごと入力欄へ入れる（Android も同じ）。
  function restoreComposerText(text: string) {
    if (quoteRef.current) return text;
    const { quote: restoredQuote, body } = splitQuotedMessage(text);
    if (restoredQuote) {
      quoteRef.current = restoredQuote;
      setQuote(restoredQuote);
    }
    return body;
  }

  function saveDraftBeforeLeaving(rejectedEditText?: string) {
    const text = withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEditText || "";
    guestLimitHitRef.current = Boolean(text.trim());
    savePendingDraft("chat", text);
  }

  return {
    guestLimit,
    setGuestLimit,
    upgradeLimit,
    setUpgradeLimit,
    storageLimit,
    setStorageLimit,
    showLimitPrompt,
    guestLimitHitRef,
    forgetRejectedDraft,
    composerMountedRef,
    withComposerQuote,
    restoreComposerText,
    saveDraftBeforeLeaving,
  };
}

export function usePendingDraftRestore({
  composerText,
  inputRef,
  guestLimitHitRef,
  restoreComposerText,
}: {
  composerText: ComposerTextStore;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  guestLimitHitRef: RefObject<boolean>;
  restoreComposerText: (text: string) => string;
}) {
  useEffect(() => {
    // 上限の案内からログインして戻ってきたら、送れなかった本文を入力欄へ戻す。
    const pending = takePendingDraft("chat");
    // コードのダウンロードに失敗して勧めた再読み込みのあとなら、そのとき入力欄にあった本文を戻す（同じ URL の再読み込みだけ）。
    const reloaded = takeReloadDraft("chat");
    const restored = pending || reloaded;
    if (!restored) return;
    // ログインの往復で戻した本文は、送るか消すまで次にページを離れるときも預け続ける（再読み込みで戻した本文は預け続けない）。
    if (pending) guestLimitHitRef.current = true;
    // 引用を付けた本文なら、引用は入力欄の上へ戻す。
    queueMicrotask(() => {
      if (inputRef.current?.value) return;
      composerText.set(restoreComposerText(restored));
    });
  // inputRef / guestLimitHitRef は呼び出し元の useRef で固定、restoreComposerText は初回復元時の 1 回だけ使うため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerText]);
}
