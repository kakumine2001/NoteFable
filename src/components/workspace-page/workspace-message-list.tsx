"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ANSWER_RESIZED_EVENT, useAssistantMarkdownStatus } from "@/components/assistant-markdown";
import { ChatMessage } from "@/components/chat-message";
import { loadAssistantMarkdown } from "@/lib/assistant-markdown-loader";
import { ChatStreamContext, type ChatStreamContextValue } from "@/components/chat-stream-context";
import { TurnBusyContext, type TurnActions } from "@/components/turn-actions";
import type { CharacterState } from "@/lib/characters";
import type { Message } from "@/types/chat";

export function WorkspaceMessageList({
  messages,
  isActiveSessionStreaming,
  activeStreamStartedAt,
  liveReplyId,
  activeSessionId,
  activeTitle,
  turnActions,
  rejectedEdit,
  activeReplyCharacterState,
  isActiveSessionBusy,
  chatStream,
}: {
  messages: Message[];
  isActiveSessionStreaming: boolean;
  activeStreamStartedAt: number | undefined;
  liveReplyId: string | null;
  activeSessionId: string | null;
  activeTitle: string;
  turnActions: TurnActions;
  rejectedEdit: { messageId: string; text: string } | null;
  activeReplyCharacterState: CharacterState;
  isActiveSessionBusy: boolean;
  chatStream: ChatStreamContextValue;
}) {
  // 会話を出すので、回答の Markdown の描き手を読み始める（空のチャットで最初の発言を送ったときなど、空き時間の先読みがまだのとき）。
  useEffect(() => { loadAssistantMarkdown(); }, []);
  // 開いた会話に本文のある回答があり、描き手がまだ届いていなければ、届くまで一覧ごと描くのを待つ（端末に残した会話が、断片より先に出たとき）。
  // 一部だけ先に出したり記号のまま出したりすると、届いたときに高さが変わって跳ぶ。待つのは会話を開いた直後だけで、一度出した会話は
  // 隠さない（生成が終わったときなど）。待てる時間を過ぎたら、記号を外した文字で出す（assistant-markdown-loader.ts）。
  const hasAnswerText = messages.some((message) => message.role === "ASSISTANT" && message.content.length > 0);
  const markdown = useAssistantMarkdownStatus(hasAnswerText);
  const [shownSessionId, setShownSessionId] = useState<string | null | undefined>(undefined);
  // 新しいチャット（ID なし）で出した会話に ID が付いたときは同じ会話なので待たない（回答の文字が ID より先に届いても隠さない）。
  const holding = markdown === "loading" && hasAnswerText && shownSessionId !== activeSessionId && shownSessionId !== null;
  if (!holding && shownSessionId !== activeSessionId) setShownSessionId(activeSessionId);
  // 待っていた一覧を出したとき・記号を外した文字から描き直したときは高さが変わる。最下部を見ていたなら、描いた直後（画面に出る前）に最下部へ寄せる。
  const display = holding ? "holding" : markdown;
  const displayRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = displayRef.current;
    displayRef.current = display;
    if (previous !== null && previous !== display && display !== "holding") window.dispatchEvent(new Event(ANSWER_RESIZED_EVENT));
  }, [display]);

  return (
    <TurnBusyContext.Provider value={isActiveSessionBusy}>
    <ChatStreamContext.Provider value={chatStream}>
    <div className="chat-message-list space-y-9" aria-busy={holding || undefined}>
      {!holding && messages.map((message, index) => {
        const isWaitingAssistant =
          message.role === "ASSISTANT" &&
          !message.content &&
          !message.generatedImages?.length &&
          index === messages.length - 1;
        // 画像を作った発言は書き直させない（書き直すと、文章の回答として作り直されるため）。
        const reply = messages[index + 1];
        const canEdit = message.role === "USER"
          && !(reply?.role === "ASSISTANT" && (!!reply.generatedImages?.length || !!reply.isGeneratingImage || !!reply.isImageTurn));

        return (
          <ChatMessage
            key={message.renderKey ?? message.id}
            message={message}
            isStreaming={isActiveSessionStreaming && isWaitingAssistant}
            thinkingSeconds={0}
            thinkingStartedAt={isActiveSessionStreaming && isWaitingAssistant ? activeStreamStartedAt : undefined}
            live={message.id === liveReplyId}
            isGenerating={isActiveSessionStreaming && index === messages.length - 1}
            sessionId={activeSessionId}
            conversationTitle={activeTitle}
            actions={turnActions}
            canEdit={canEdit}
            editDraft={rejectedEdit?.messageId === message.id ? rejectedEdit.text : undefined}
            characterState={index === messages.length - 1 && message.role === "ASSISTANT" ? activeReplyCharacterState : undefined}
          />
        );
      })}
    </div>
    </ChatStreamContext.Provider>
    </TurnBusyContext.Provider>
  );
}
