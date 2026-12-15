"use client";

import { Check, Copy, ListPlus, LoaderCircle } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import type { AnswerAnchor, NoteAnswerEditor } from "@/components/note-answer-insertion";
import { isSavedMessageId } from "@/lib/chat-message-sync";
import type { ChatStreamDone } from "@/lib/chat-turn-done";
import { chunkLoadErrorMessage, isChunkLoadFailedMessage, reloadPage } from "@/lib/chunk-load-error";
import { writeClipboardText } from "@/lib/clipboard";
import { answerMarkdown, isFailureInfo } from "@/lib/failure-text";
import { msg } from "@/lib/i18n/translate";
import { isTouchPrimaryDevice } from "@/lib/idle-preload";
import { NoteValidationError } from "@/lib/note-document";
import { getPageAssistantGeneration, subscribePageAssistantReset } from "@/lib/page-assistant-cache";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";
import type { Message } from "@/types/chat";

// An image-only reply can also arrive as Markdown with no generatedImages array.
const imagesOnly = /^(?:!\[[^\]\n]*\]\([^()\n]*\)\s*)+$/;

type Options = {
  editor?: NoteAnswerEditor;
  chatId: string;
  chatTitle?: string;
  touch: boolean;
  onClose: () => void;
};

// Keep positions only for the lifetime of this note panel. A restored conversation
// has no reliable cursor for its older turns and therefore appends at the end.
export function useNoteAnswerActions({ editor, chatId, chatTitle, touch, onClose }: Options) {
  const anchors = useRef(new Map<string, AnswerAnchor>());
  // The completion frame can confirm a proposal even when its activity card
  // was unavailable. Never offer to insert its summary as a second edit.
  const [ineligibleIds, setIneligibleIds] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => subscribePageAssistantReset(() => {
    anchors.current.clear();
    setIneligibleIds(new Set());
  }), []);
  function capture(ids: readonly string[]) {
    const anchor = editor?.capture(ids);
    return ({ assistantMessageId: messageId, active, proposals }: ChatStreamDone) => {
      if (!active || proposals > 0) {
        setIneligibleIds((ids) => new Set(ids).add(messageId));
        return;
      }
      if (!anchor) return;
      const positions = anchors.current;
      if (positions.size >= 32) positions.delete(positions.keys().next().value!);
      positions.set(messageId, anchor);
    };
  }
  const renderActions = useCallback((message: Message) => {
    if (!chatId || !isSavedMessageId(message.id) || message.role !== "ASSISTANT" || message.usageLimit || message.storageLimit
      || message.isGeneratingImage || message.isImageTurn
      || ineligibleIds.has(message.id) || message.proposals?.length
      || message.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal")) return null;
    const failure = message.activity?.find((step) => step.kind === "failure");
    if (failure && !isFailureInfo(failure)) return null;
    const markdown = answerMarkdown(message.content, failure);
    const body = markdown.trim();
    if (!body || imagesOnly.test(body) || (message.failed && markdown === message.content)) return null;
    return <NoteAnswerActions messageId={message.id} markdown={markdown} chatId={chatId} chatTitle={chatTitle} touch={touch}
      editor={editor} getAnchor={() => anchors.current.get(message.id)} onClose={onClose} />;
  }, [chatId, chatTitle, touch, editor, onClose, ineligibleIds]);
  return { capture, renderActions };
}

function NoteAnswerActions({ editor, messageId, markdown, chatId, chatTitle, touch, getAnchor, onClose }: Options & {
  messageId: string;
  markdown: string;
  getAnchor: () => AnswerAnchor | undefined;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef(0);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { pending.current?.abort(); }, [editor, chatId, messageId, markdown]);
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);

  async function insert() {
    if (!editor || pending.current) return;
    const generation = getPageAssistantGeneration();
    const identityRev = getIdentityRevision();
    if (!isIdentityCurrent(identityRev)) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError("");
    try {
      const { answerToInsertableBlocks, answerConversationUrl } = await import("@/lib/answer-export");
      if (request.signal.aborted || generation !== getPageAssistantGeneration() || !isIdentityCurrent(identityRev)) return;
      const blocks = answerToInsertableBlocks(markdown, {
        conversationTitle: chatTitle || t("New chat"),
        conversationUrl: answerConversationUrl(window.location.origin, chatId, messageId),
        savedAt: new Date(),
      }, t);
      if (!editor.insert(blocks, getAnchor(), !touch && !isTouchPrimaryDevice())) {
        setError(msg("Could not save the change. Please try again."));
        return;
      }
      onClose();
    } catch (caught) {
      setError(caught instanceof NoteValidationError
        ? msg("This answer won’t fit in this note.")
        : chunkLoadErrorMessage(caught, msg("Something went wrong. Please try again.")));
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  async function copy() {
    setError("");
    if (!(await writeClipboardText(markdown))) {
      setError(msg("Could not copy. Select the text and copy it instead."));
      return;
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return <>
    {editor && <button type="button" className="answer-action note-answer-insert" disabled={busy} aria-busy={busy}
      onClick={() => void insert()}>
      {busy ? <LoaderCircle size={16} className="animate-spin" aria-hidden /> : <ListPlus size={16} aria-hidden />}
      {t("Insert into note")}
    </button>}
    <button type="button" className="answer-action" onClick={() => void copy()} aria-label={t("Copy answer")} title={t("Copy answer")}>
      {copied ? <Check size={16} /> : <Copy size={16} strokeWidth={1.9} />}
    </button>
    <span className="sr-only" role="status">{copied ? t("Copied") : ""}</span>
    {error && <span role="alert" className="answer-actions-error">{t(error)}
      {isChunkLoadFailedMessage(error) && <button type="button" className="notion-button" onClick={reloadPage}>{t("Reload page")}</button>}
    </span>}
  </>;
}
