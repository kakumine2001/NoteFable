import { beforeAll, describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { EagerUploader } from "@/lib/eager-uploads";
import type { UploadFile } from "@/types/chat";

// 添付のアップロード進捗をファイルごとのタイルへ閉じ込めたとき、
// 親（Home 相当）が進み具合の更新で描き直されず、未完了→完了の切り替わりだけで 1 回描き直されることを DOM へ描いて確かめる。
let React: typeof import("react");
let act: typeof import("react").act;
let Profiler: typeof import("react").Profiler;
let createRoot: typeof import("react-dom/client").createRoot;
let fileAttachment: typeof import("./file-attachment");
let useUploadsPending: typeof import("@/lib/workspace-page/use-chat-attachments").useUploadsPending;
let EagerUploads: typeof import("@/lib/eager-uploads").EagerUploads;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    SVGElement: dom.window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  Profiler = React.Profiler;
  ({ createRoot } = await import("react-dom/client"));
  fileAttachment = await import("./file-attachment");
  ({ useUploadsPending } = await import("@/lib/workspace-page/use-chat-attachments"));
  ({ EagerUploads } = await import("@/lib/eager-uploads"));
});

type UploadCall = {
  file: File;
  progress: (percentage: number) => void;
  resolve: (ticket?: string) => void;
  reject: (error: unknown) => void;
};

function createHarness() {
  const calls: UploadCall[] = [];
  let tickets = 0;
  const upload: EagerUploader = (file, { onProgress }) => new Promise((resolve, reject) => {
    calls.push({
      file,
      progress: onProgress,
      resolve: (ticket = `ticket-${++tickets}`) => resolve({ ticket, path: `chat-uploads/u/${ticket}` }),
      reject,
    });
  });
  const uploads = new EagerUploads({
    upload,
    cleanup: () => {},
  });
  return { uploads, calls };
}

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: (next: ReactNode = node) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("composer upload tile isolation", () => {
  it("re-renders only the updating tile on progress ticks and re-renders the parent once when pending flips", async () => {
    const { SubscribedComposerFileCard, SubscribedUploadTileStatus } = fileAttachment;
    const { uploads, calls } = createHarness();
    const imgItem: UploadFile = {
      id: "img-1",
      file: new File(["img"], "photo.png", { type: "image/png" }),
      previewUrl: "blob:photo",
    };
    const docItem: UploadFile = {
      id: "doc-1",
      file: new File(["hello world"], "report.pdf", { type: "application/pdf" }),
    };

    let parentRenders = 0;
    let imgTileRenders = 0;
    let docTileRenders = 0;

    function Parent({ files }: { files: UploadFile[] }) {
      parentRenders += 1;
      const uploadsPending = useUploadsPending(uploads, files);
      const sendReady = !uploadsPending;
      return (
        <form>
          <div className="mb-3 flex flex-wrap items-start gap-2 text-xs" data-tiles="">
            {files.map(({ id, file, previewUrl }) =>
              previewUrl ? (
                <div key={id} data-tile={id} className="group motion-menu relative h-24 w-24">
                  <Profiler id={id} onRender={() => { imgTileRenders += 1; }}>
                    <SubscribedUploadTileStatus
                      uploads={uploads}
                      fileId={id}
                      filename={file.name}
                      onRetry={() => uploads.retry(id)}
                    />
                  </Profiler>
                </div>
              ) : (
                <Profiler key={id} id={id} onRender={() => { docTileRenders += 1; }}>
                  <SubscribedComposerFileCard
                    uploads={uploads}
                    fileId={id}
                    filename={file.name}
                    mimeType={file.type}
                    size={file.size}
                    onRemove={() => uploads.remove(id)}
                    onRetry={() => uploads.retry(id)}
                  />
                </Profiler>
              ),
            )}
          </div>
          <button type="submit" disabled={!sendReady}>Send</button>
        </form>
      );
    }

    uploads.start(imgItem.id, imgItem.file);
    uploads.start(docItem.id, docItem.file);
    const files = [imgItem, docItem];
    const view = mount(<Parent files={files} />);
    await view.render();

    const sendButton = () => view.container.querySelector<HTMLButtonElement>("button[type=\"submit\"]")!;
    const imgOverlay = () => view.container.querySelector<HTMLElement>("[data-tile=\"img-1\"] .upload-tile-overlay");
    const docCard = () => view.container.querySelector<HTMLElement>(".composer-file-card")!;
    const docOverlay = () => docCard().querySelector<HTMLElement>(".upload-tile-overlay");

    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1);
    expect(docTileRenders).toBe(1);
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    expect(imgOverlay()?.getAttribute("aria-label")).toBe("Uploading…");
    expect(docOverlay()?.getAttribute("aria-label")).toBe("Uploading…");

    // 画像ファイルの進み具合を 15 回更新: 親と他タイルは 0 回、画像タイルだけ 15 回描き直される。
    const imgSteps = Array.from({ length: 15 }, (_, index) => (index + 1) * 5);
    for (const pct of imgSteps) {
      await act(async () => { calls[0].progress(pct); });
    }
    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1 + imgSteps.length);
    expect(docTileRenders).toBe(1);
    expect(imgOverlay()?.getAttribute("aria-label")).toBe("Uploading… 75%");
    expect(sendButton().hasAttribute("disabled")).toBe(true);

    // ドキュメントファイルの進み具合を 10 回更新: 親と画像タイルは 0 回、ドキュメントタイルだけ 10 回描き直される。
    const docSteps = Array.from({ length: 10 }, (_, index) => (index + 1) * 10);
    for (const pct of docSteps) {
      await act(async () => { calls[1].progress(pct); });
    }
    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1 + imgSteps.length);
    expect(docTileRenders).toBe(1 + docSteps.length);
    expect(docOverlay()?.getAttribute("aria-label")).toBe("Uploading… 100%");

    // ドキュメントが失敗: pending は true のままなので親は 0 回、ドキュメントタイルだけ失敗表示へ。
    await act(async () => {
      calls[1].reject(new Error("offline"));
      await flush();
    });
    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1 + imgSteps.length);
    expect(docTileRenders).toBe(1 + docSteps.length + 1);
    expect(docCard().classList.contains("is-upload-failed")).toBe(true);
    expect(docCard().querySelector("button.upload-tile-retry")?.getAttribute("aria-label")).toBe("Retry upload");
    expect(sendButton().hasAttribute("disabled")).toBe(true);

    // 再試行: pending は true のままなので親は 0 回、ドキュメントタイルだけアップロード中へ戻る。
    await act(async () => { uploads.retry(docItem.id); });
    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1 + imgSteps.length);
    expect(docTileRenders).toBe(1 + docSteps.length + 2);
    expect(docCard().classList.contains("is-upload-failed")).toBe(false);
    expect(docOverlay()?.getAttribute("aria-label")).toBe("Uploading…");

    // 1 件目（画像）が完了しても 2 件目がまだなので、pending は true のまま（親 0 回）。
    await act(async () => {
      calls[0].resolve("ticket-img");
      await flush();
    });
    expect(parentRenders).toBe(1);
    expect(imgTileRenders).toBe(1 + imgSteps.length + 1);
    expect(docTileRenders).toBe(1 + docSteps.length + 2);
    expect(imgOverlay()).toBeNull();
    expect(sendButton().hasAttribute("disabled")).toBe(true);

    // 2 件目（ドキュメント）が完了すると pending が true → false に切り替わり、親がちょうど 1 回描き直される。
    await act(async () => {
      calls[2].resolve("ticket-doc");
      await flush();
    });
    expect(parentRenders).toBe(2);
    expect(docOverlay()).toBeNull();
    expect(sendButton().hasAttribute("disabled")).toBe(false);

    await view.unmount();
  });

  it("introduces no wrapper DOM elements and matches direct UploadTileStatus / ComposerFileCard markup", async () => {
    const { ComposerFileCard, SubscribedComposerFileCard, SubscribedUploadTileStatus, UploadTileStatus } = fileAttachment;
    const { uploads, calls } = createHarness();
    const imgFile = new File(["img"], "pic.png", { type: "image/png" });
    const pdfFile = new File(["pdf"], "notes.pdf", { type: "application/pdf" });
    uploads.start("img", imgFile);
    uploads.start("pdf", pdfFile);
    calls[0].progress(40);
    calls[1].progress(80);

    const direct = mount(
      <div>
        <UploadTileStatus upload={uploads.get("img")} filename={imgFile.name} onRetry={() => {}} />
        <ComposerFileCard filename={pdfFile.name} mimeType={pdfFile.type} size={pdfFile.size} upload={uploads.get("pdf")} onRemove={() => {}} onRetry={() => {}} />
      </div>,
    );
    const subscribed = mount(
      <div>
        <SubscribedUploadTileStatus uploads={uploads} fileId="img" filename={imgFile.name} onRetry={() => {}} />
        <SubscribedComposerFileCard uploads={uploads} fileId="pdf" filename={pdfFile.name} mimeType={pdfFile.type} size={pdfFile.size} onRemove={() => {}} onRetry={() => {}} />
      </div>,
    );
    await direct.render();
    await subscribed.render();

    expect(subscribed.container.innerHTML).toBe(direct.container.innerHTML);

    await direct.unmount();
    await subscribed.unmount();
  });

  it("re-enables send immediately when a failed or uploading file is removed", async () => {
    const { SubscribedComposerFileCard } = fileAttachment;
    const { uploads, calls } = createHarness();
    const readyItem: UploadFile = {
      id: "ready-1",
      file: new File(["ok"], "ok.txt", { type: "text/plain" }),
    };
    const failingItem: UploadFile = {
      id: "fail-1",
      file: new File(["bad"], "bad.txt", { type: "text/plain" }),
    };

    let parentRenders = 0;
    let removeFromParent: ((id: string) => void) | null = null;

    function Parent() {
      parentRenders += 1;
      const [files, setFiles] = React.useState<UploadFile[]>([readyItem, failingItem]);
      const uploadsPending = useUploadsPending(uploads, files);
      removeFromParent = (id: string) => {
        uploads.remove(id);
        setFiles((current) => current.filter((item) => item.id !== id));
      };
      return (
        <form>
          {files.map(({ id, file }) => (
            <SubscribedComposerFileCard
              key={id}
              uploads={uploads}
              fileId={id}
              filename={file.name}
              mimeType={file.type}
              size={file.size}
              onRemove={() => removeFromParent?.(id)}
              onRetry={() => uploads.retry(id)}
            />
          ))}
          <button type="submit" disabled={uploadsPending}>Send</button>
        </form>
      );
    }

    uploads.start(readyItem.id, readyItem.file);
    uploads.start(failingItem.id, failingItem.file);
    const view = mount(<Parent />);
    await view.render();

    const sendButton = () => view.container.querySelector<HTMLButtonElement>("button[type=\"submit\"]")!;
    expect(sendButton().hasAttribute("disabled")).toBe(true);
    expect(parentRenders).toBe(1);

    await act(async () => {
      calls[0].resolve("ticket-ok");
      calls[1].reject(new Error("offline"));
      await flush();
    });
    expect(parentRenders).toBe(1);
    expect(sendButton().hasAttribute("disabled")).toBe(true);

    // 失敗した添付を × で外すと、親が 1 回だけ描き直されて送信ボタンが有効に戻る。
    await act(async () => { removeFromParent?.(failingItem.id); });
    expect(parentRenders).toBe(2);
    expect(sendButton().hasAttribute("disabled")).toBe(false);

    await view.unmount();
  });
});
