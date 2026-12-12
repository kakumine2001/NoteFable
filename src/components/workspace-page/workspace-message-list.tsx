"use client";

import { ChatMessage } from "@/components/chat-message";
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
  return (
    <TurnBusyContext.Provider value={isActiveSessionBusy}>
    <ChatStreamContext.Provider value={chatStream}>
    <div className="chat-message-list space-y-9">
      {messages.map((message, index) => {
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
