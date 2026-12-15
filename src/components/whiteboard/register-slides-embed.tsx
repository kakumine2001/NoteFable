"use client";

import dynamic from "next/dynamic";
import {
  hasWhiteboardFrameProvider,
  registerWhiteboardFrameProvider,
  type WhiteboardFramePickerProps,
  type WhiteboardFrameRefreshResult,
} from "@/lib/slides/whiteboard-embed";
import { editablePageTitle } from "@/lib/page-title";
import { chunkLoadErrorMessage } from "@/lib/chunk-load-error";
import { StorageLimitError } from "@/lib/usage-plans";
import { listWhiteboardFrames } from "@/lib/whiteboard/frames";
import { revalidateWhiteboardPreview } from "@/lib/whiteboard/preview-cache";

// スライドエディターへホワイトボード側の枠ピッカー・手動刷新プロバイダーを登録する。
// ピッカーとオフスクリーン描画は開いた時・刷新した時だけ動的読み込みするため、スライドの初期バンドルに Excalidraw を含めない。

const DynamicWhiteboardFramePicker = dynamic(
  () => import("@/components/whiteboard/whiteboard-frame-picker"),
  { ssr: false },
);

// 手動刷新は必ずサーバーから読み直す。読んだ結果はノートの埋め込み・枠ピッカーと共有のキャッシュ（preview-cache.ts）にも入るので、
// 続けてピッカーを開いたときにすぐ出る。
async function refreshFrame({ pageId, frameId }: { pageId: string; frameId: string }): Promise<WhiteboardFrameRefreshResult> {
  if (!pageId) return { ok: false, reason: "not-found" };
  try {
    const page = await revalidateWhiteboardPreview(pageId);
    if (page.status === "missing") return { ok: false, reason: "not-found", message: page.message };
    // "stale"：読んでいる間に識別子が変わった。前の識別子の内容では刷新しない。
    if (page.status !== "ready") return { ok: false, reason: "error", message: page.status === "error" ? page.message : undefined };
    const [{ renderWhiteboardSnapshot }, { uploadImageBlob }] = await Promise.all([
      import("@/lib/whiteboard/render-frame"),
      import("@/lib/whiteboard/upload"),
    ]);
    const snapshot = await renderWhiteboardSnapshot(page.data, { frameId: frameId || null });
    if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
    const uploaded = await uploadImageBlob(
      snapshot.blob,
      frameId ? `whiteboard-frame-${frameId.slice(0, 12)}` : `whiteboard-${page.id.slice(0, 12)}`,
    );
    const frameInfo = frameId ? listWhiteboardFrames(page.data).find((item) => item.id === frameId) : null;
    const frameName = frameId
      ? (snapshot.frameName || frameInfo?.name || "")
      : editablePageTitle(page.title).trim();
    return {
      ok: true,
      frame: {
        pageId: page.id,
        frameId,
        frameName,
        boardTitle: page.title,
        src: uploaded.url,
        width: snapshot.width,
        height: snapshot.height,
        sourceVersion: page.version,
      },
    };
  } catch (caught) {
    if (caught instanceof StorageLimitError) {
      return { ok: false, reason: "storage-limit", message: caught.message };
    }
    // エラー自身の文は出さない（呼び出し側が "Could not refresh the whiteboard snapshot." を出す）。描画・アップロードのコードを
    // ダウンロードできなかったときは、同じページでやり直しても読めないので再読み込みを勧める。
    return { ok: false, reason: "error", message: chunkLoadErrorMessage(caught, "") || undefined };
  }
}

export function ensureWhiteboardSlidesEmbedRegistered() {
  if (hasWhiteboardFrameProvider()) return;
  registerWhiteboardFrameProvider({
    renderPicker: (props: WhiteboardFramePickerProps) => (
      <DynamicWhiteboardFramePicker
        mode="snapshot"
        initialPageId={props.initialPageId}
        initialFrameId={props.initialFrameId}
        pages={props.pages}
        onPickSnapshot={props.onPick}
        onClose={props.onClose}
      />
    ),
    refreshFrame,
  });
}
