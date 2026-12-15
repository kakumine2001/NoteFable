import { registerCanvasFlusher } from "@/lib/canvas-flush";

const DEFAULT_UPLOAD_FLUSH_WAIT_MS = 10_000;

type PageUploads = {
  tasks: Set<Promise<void>>;
  failures: number;
  unregister: () => void;
};
const pendingPageUploads = new Map<string, PageUploads>();

// ページを閉じても残る。待っている間に始まったファイルも待ち、1 件でも失敗したら
// その時点で待っていた操作には失敗を返す。次の操作まで過去の失敗では止めない。
export function beginPageUpload(pageId: string, waitMs = DEFAULT_UPLOAD_FLUSH_WAIT_MS) {
  let batch = pendingPageUploads.get(pageId);
  if (!batch) {
    const group: PageUploads = { tasks: new Set(), failures: 0, unregister: () => {} };
    group.unregister = registerCanvasFlusher(
      async () => {
        const deadline = Date.now() + waitMs;
        const failures = group.failures;
        while (group.tasks.size) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.all(group.tasks),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
          ]);
          clearTimeout(timer);
        }
        return failures === group.failures && !pendingPageUploads.has(pageId);
      },
      () => group.tasks.size > 0,
      pageId,
    );
    pendingPageUploads.set(pageId, group);
    batch = group;
  }
  let resolve!: () => void;
  const task = new Promise<void>((done) => { resolve = done; });
  batch.tasks.add(task);
  return (ok: boolean) => {
    if (!batch.tasks.delete(task)) return;
    if (!ok) batch.failures++;
    resolve();
    if (!batch.tasks.size) {
      pendingPageUploads.delete(pageId);
      batch.unregister();
    }
  };
}

export function trackPageUpload(pageId: string, task: Promise<void>, waitMs = DEFAULT_UPLOAD_FLUSH_WAIT_MS): Promise<void> {
  const finish = beginPageUpload(pageId, waitMs);
  void task.then(() => finish(true), () => finish(false));
  return task;
}
