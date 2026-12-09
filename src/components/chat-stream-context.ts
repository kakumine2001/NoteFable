"use client";

import { createContext } from "react";
import type { ChatStreamStore } from "@/lib/chat-stream-store";

// 生成中の回答の入れ物（chat-stream-store.ts）を、生成中の 1 件の発言（chat-message.tsx の live）へ渡す。
// 値は画面の寿命のあいだ変えない（変えると、すべての発言が描き直される）。
export type ChatStreamContextValue = {
  store: ChatStreamStore;
  // 生成中の発言が届いた分で描き直された直後（画面に出る前）に呼ばれる。会話を最下部に付いていかせるのに使う。
  onLiveRender?: () => void;
};

export const ChatStreamContext = createContext<ChatStreamContextValue | null>(null);
