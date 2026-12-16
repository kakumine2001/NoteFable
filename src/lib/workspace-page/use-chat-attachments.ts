import type React from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type RefObject, type SetStateAction } from "react";
import { cleanupClientUploads, uploadChatFile } from "@/lib/client-chat-upload";
import { createUploadFile, getUploadSelectionError, getUploadValidationError, revokeUploadPreviews, snapshotClipboardFiles } from "@/lib/client-files";
import { EagerUploads } from "@/lib/eager-uploads";
import type { Translate } from "@/lib/i18n/translate";
import type { StorageLimitError } from "@/lib/usage-plans";
import { hasDraggedFiles, type ErrorText } from "@/lib/workspace-page/helpers";
import type { ChatIdentity } from "@/lib/workspace-page/chat-identity";
import type { UploadFile } from "@/types/chat";

const noPendingUploads = () => false;

// 添付の中に未完了・失敗・未着手のものがあるか。進み具合（%）ごとではなく、この真偽値が切り替わるときだけ呼び出し元を描き直す。
export function useUploadsPending(uploads: EagerUploads, files: readonly Pick<UploadFile, "id">[]) {
  const fileIds = useMemo(() => files.map(({ id }) => id), [files]);
  return useSyncExternalStore(
    uploads.subscribeStatus,
    () => uploads.hasPending(fileIds),
    noPendingUploads,
  );
}

export function useChatAttachmentsState() {
  // 添付は選んだ（貼った・落とした・共有で受け取った）時点で裏で上げ始める（eager-uploads.ts）。送信は上がった凭证を渡すだけ。
  const storageLimitHandlerRef = useRef<(error: StorageLimitError) => void>(() => {});
  // onStorageLimit は 413 応答時のコールバックでのみ呼ばれ、コンストラクタ（レンダー中）には実行されない。
  // eslint-disable-next-line react-hooks/refs
  const [uploads] = useState(() => new EagerUploads({
    upload: (file, options) => uploadChatFile(file, options),
    cleanup: (tickets) => { void cleanupClientUploads(tickets); },
    onStorageLimit: (error) => storageLimitHandlerRef.current(error),
  }));
  // 別のタブでログイン・ログアウトしたとき、上げ直すきっかけ（凭证は前の身元のもの）。
  const [uploadsEpoch, setUploadsEpoch] = useState(0);
  // 送信前に選択されている添付ファイル。画像の場合は previewUrl も持つ。
  const [files, setFiles] = useState<UploadFile[]>([]);
  // 上げている途中・失敗した添付があるあいだは送れない（タイルで進み具合を見せ、失敗はタイルの再試行か × で直す）。
  const uploadsPending = useUploadsPending(uploads, files);
  // アンマウント時のクリーンアップで最新の添付一覧を参照するための ref。
  const filesRef = useRef<UploadFile[]>([]);
  // 貼り付け直後の非同期メモリ複製が終わる前に送信された場合、送信時点のタスクだけ完了を待ってから添付一覧を確定する。
  const pendingPastesRef = useRef<Set<Promise<UploadFile[]>>>(new Set());

  return {
    storageLimitHandlerRef,
    uploads,
    uploadsPending,
    uploadsEpoch,
    setUploadsEpoch,
    files,
    setFiles,
    filesRef,
    pendingPastesRef,
  };
}

export function useFileDragState() {
  // 会話へファイルをドラッグしている間（受け皿を出す）。子要素の出入りで dragenter / dragleave が続くので深さで数える。
  const [fileDragActive, setFileDragActive] = useState(false);
  const fileDragDepthRef = useRef(0);
  useEffect(() => {
    // 受け皿の外（サイドバーや上のバー）でファイルを離しても、ブラウザがそのファイルを開いてページを離れないようにする。
    const keepPage = (event: DragEvent) => {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
    };
    // 画面の外へ出たときや、受け皿の外で離したときは受け皿を消す。
    const reset = () => {
      fileDragDepthRef.current = 0;
      setFileDragActive(false);
    };
    window.addEventListener("dragover", keepPage);
    window.addEventListener("drop", keepPage);
    window.addEventListener("drop", reset);
    window.addEventListener("dragend", reset);
    return () => {
      window.removeEventListener("dragover", keepPage);
      window.removeEventListener("drop", keepPage);
      window.removeEventListener("drop", reset);
      window.removeEventListener("dragend", reset);
    };
  }, []);

  return { fileDragActive, setFileDragActive, fileDragDepthRef };
}

export function useChatAttachments({
  uploads,
  identity,
  storageLimitHandlerRef,
  files,
  setFiles,
  filesRef,
  pendingPastesRef,
  setFileDragActive,
  fileDragDepthRef,
  uploadOptions,
  setSendError,
  onStorageLimit,
  inputRef,
  mountedRef,
  t,
}: {
  uploads: EagerUploads;
  identity: ChatIdentity;
  storageLimitHandlerRef: RefObject<(error: StorageLimitError) => void>;
  files: UploadFile[];
  setFiles: Dispatch<SetStateAction<UploadFile[]>>;
  filesRef: RefObject<UploadFile[]>;
  pendingPastesRef: RefObject<Set<Promise<UploadFile[]>>>;
  setFileDragActive: Dispatch<SetStateAction<boolean>>;
  fileDragDepthRef: RefObject<number>;
  uploadOptions: { supportsImages: boolean; claudeImages: boolean };
  setSendError: Dispatch<SetStateAction<ErrorText>>;
  onStorageLimit: (error: StorageLimitError) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  mountedRef: RefObject<boolean>;
  t: Translate;
}) {
  const uploadError = getUploadValidationError(files.map(({ file }) => file), uploadOptions, t);

  // パソコンで会話へファイルを落としたら、「＋」から選んだのと同じ添付の流れへ渡す。
  const fileDropHandlers = {
    onDragEnter: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      fileDragDepthRef.current += 1;
      setFileDragActive(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
      if (!fileDragDepthRef.current) setFileDragActive(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      fileDragDepthRef.current = 0;
      setFileDragActive(false);
      addUploadFiles(Array.from(event.dataTransfer.files));
      inputRef.current?.focus();
    },
  };

  function addUploadFiles(incoming: File[]): UploadFile[] {
    if (!identity.isCurrent() || !incoming.length) return [];
    const current = filesRef.current;
    const fileList = current.map(({ file }) => file);
    const error = getUploadSelectionError(fileList, incoming, uploadOptions);
    setSendError(error ? () => (translate: Translate) => getUploadSelectionError(fileList, incoming, uploadOptions, translate) : "");
    if (error) return [];
    // Validate before allocating preview URLs.
    const added = incoming.map(createUploadFile);
    const next = [...current, ...added];
    filesRef.current = next;
    setFiles(next);
    // 送信を待たずに、その場で上げ始める。
    for (const item of added) uploads.start(item.id, item.file);
    return added;
  }

  function handlePasteFiles(pastedFiles: File[]) {
    if (!pastedFiles.length) return;
    // メモリへ複製する前に枚数・容量・形式の上限を確認し、拒否される大きな貼り付けを読み込まない。
    const fileList = filesRef.current.map(({ file }) => file);
    const error = getUploadSelectionError(fileList, pastedFiles, uploadOptions);
    setSendError(error ? () => (translate: Translate) => getUploadSelectionError(fileList, pastedFiles, uploadOptions, translate) : "");
    if (error) return;
    const task: Promise<UploadFile[]> = snapshotClipboardFiles(pastedFiles)
      .then((ready) => (mountedRef.current && identity.isCurrent() ? addUploadFilesRef.current(ready) : []))
      .finally(() => {
        pendingPastesRef.current.delete(task);
      });
    pendingPastesRef.current.add(task);
  }

  function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    addUploadFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  }

  function removeUploadFile(fileId: string) {
    // 送信が凭证を持っていった添付は、送る中身が決まっているので外さない（プレビューの URL も発言で使う）。
    if (uploads.isSending(fileId)) return;
    setSendError("");
    // 上げている途中なら止め、上がっていれば一時ファイルを裏で消す。
    uploads.remove(fileId);
    const current = filesRef.current;
    revokeUploadPreviews(current.filter((item) => item.id === fileId));
    const next = current.filter((item) => item.id !== fileId);
    filesRef.current = next;
    setFiles(next);
  }

  useEffect(() => {
    filesRef.current = files;
  // filesRef は呼び出し元の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  // 画面を離れる・ページを閉じる（ログイン・ログアウトの再読み込みを含む）ときは、上げている途中のものを止め、上がった一時ファイルを消す。
  // bfcache に入るだけのとき（persisted）は残す（戻ってきたら、古くなった凭证は送る前に上げ直す）。
  useEffect(() => {
    if (!identity.isCurrent()) return;
    uploads.activate();
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) uploads.dispose();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      uploads.dispose();
    };
  }, [uploads, identity]);

  // 同じ身元で断られて戻った添付は上げ直す。読めない画像はモデルを切り替えるまで待つ。
  const uploadsSupportImages = uploadOptions.supportsImages;
  useEffect(() => {
    if (!identity.isCurrent()) return;
    uploads.sync(files, (file) => !getUploadValidationError([file], { supportsImages: uploadsSupportImages, claudeImages: false }));
  }, [uploads, files, uploadsSupportImages, identity]);

  // 上げる途中で容量が足りないと分かったら、送ったときと同じ案内を出す（タイルは失敗の表示になる）。
  useEffect(() => {
    storageLimitHandlerRef.current = onStorageLimit;
  });

  // 預かった中身を入れるときに、その時点で最新の添付の判定（選んだモデルなど）を使う。
  const addUploadFilesRef = useRef(addUploadFiles);

  return {
    uploadError,
    fileDropHandlers,
    addUploadFiles,
    addUploadFilesRef,
    handlePasteFiles,
    handleFileSelect,
    removeUploadFile,
  };
}

export function useSyncAddUploadFilesRef(
  addUploadFilesRef: RefObject<(incoming: File[]) => UploadFile[]>,
  addUploadFiles: (incoming: File[]) => UploadFile[],
) {
  useEffect(() => {
    addUploadFilesRef.current = addUploadFiles;
  });
}
