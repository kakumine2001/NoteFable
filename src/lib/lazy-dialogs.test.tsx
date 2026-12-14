import { type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MemoryStorage {
  items = new Map<string, string>();
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
}

const bridge = vi.hoisted(() => ({
  posted: [] as unknown[],
  canShowAiGenerate: true,
  canShowSlidesWizard: true,
  canShowPptxImport: true,
}));

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: () => null }));

vi.mock("@/lib/native-bridge", () => ({
  nativeCanOpenPage: () => true,
  nativeCanShowAiGenerate: () => bridge.canShowAiGenerate,
  nativeCanShowSlidesWizard: () => bridge.canShowSlidesWizard,
  nativeCanShowPptxImport: () => bridge.canShowPptxImport,
  nativeCanShowUsageLimit: () => false,
  nativeCanShowStorageLimit: () => false,
  postToNative: (message: unknown) => {
    bridge.posted.push(message);
    return true;
  },
}));

describe("lazy dialogs hosts, Back-key history, native bridge, and idle preload", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let stack: Array<{ state: unknown }>;
  let historyIndex: number;
  let pushCount: number;
  let backCount: number;
  let online = true;
  let saveData = false;
  let readyState: DocumentReadyState = "complete";
  let storage: MemoryStorage;

  function makeEvent(type: string, init?: EventInit) {
    const WinEvent = (win as unknown as { Event: typeof Event }).Event;
    return new WinEvent(type, init);
  }

  function triggerUserBack() {
    if (historyIndex === 0) return;
    historyIndex -= 1;
    const event = makeEvent("popstate");
    Object.defineProperty(event, "isTrusted", { value: true });
    win.dispatchEvent(event);
  }

  function resetEnv() {
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    online = true;
    saveData = false;
    readyState = "complete";
    storage = new MemoryStorage();
    bridge.posted = [];
    bridge.canShowAiGenerate = true;
    bridge.canShowSlidesWizard = true;
    bridge.canShowPptxImport = true;
    vi.stubGlobal("localStorage", storage);
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    storage = new MemoryStorage();

    const history = {
      get state() { return stack[historyIndex]?.state ?? null; },
      get length() { return stack.length; },
      pushState(state: unknown) {
        pushCount += 1;
        stack.splice(historyIndex + 1);
        stack.push({ state });
        historyIndex = stack.length - 1;
      },
      replaceState(state: unknown) {
        stack[historyIndex] = { state };
      },
      back() {
        backCount += 1;
        if (historyIndex === 0) return;
        historyIndex -= 1;
        setTimeout(() => {
          const event = makeEvent("popstate");
          Object.defineProperty(event, "isTrusted", { value: true });
          win.dispatchEvent(event);
        }, 0);
      },
    };

    Object.defineProperty(win, "history", { value: history, configurable: true });
    Object.defineProperty(win, "location", {
      value: { href: "https://app.notefable.test/en/app", reload: vi.fn() },
      configurable: true,
    });
    Object.defineProperty(doc, "readyState", {
      get: () => readyState,
      configurable: true,
    });
    Object.defineProperty(doc, "activeElement", {
      get: () => activeEl,
      configurable: true,
    });

    const proto = dom.window.HTMLElement.prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      open?: boolean;
      focus?: () => void;
    };
    proto.focus = function focus() {
      activeEl = this as unknown as HTMLElement;
    };
    proto.showModal = function showModal() {
      (this as unknown as HTMLElement).setAttribute("open", "");
      Object.defineProperty(this, "open", { value: true, configurable: true, writable: true });
    };
    proto.close = function close() {
      (this as unknown as HTMLElement).removeAttribute("open");
      Object.defineProperty(this, "open", { value: false, configurable: true, writable: true });
    };

    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("navigator", {
      userAgent: "",
      get onLine() { return online; },
      get connection() { return { saveData, effectiveType: "4g" }; },
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    resetEnv();
  });

  afterEach(() => {
    vi.doUnmock("@/components/ai-creation-dialogs");
    vi.doUnmock("@/components/note-history-dialog");
    vi.doUnmock("@/components/canvas-page-placeholder");
    vi.runAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(node);
    });
    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(next);
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it("AiGenerateHost: answers native open/back/closed while downloading, closes on Back with one history entry, and opens instantly after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/ai-creation-dialogs", () => modDeferred.promise);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ scope: "scope-ai" })));

    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { AiGenerateHost } = await import("@/components/ai-generate-panel");
    const { aiGenerateBack, closeAiGenerate, openAiGenerate, resetAiGenerate, updateAiGenerateDraft } = await import("@/lib/ai-generate-jobs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { preloadAiCreationDialogs } = await import("@/lib/lazy-dialogs");

    resetAiGenerate();
    const mounted = await mount(<AiGenerateHost embedded />);

    // ダウンロード中にネイティブの「戻る」が来ても（下書きが outline 段階でも）確実に閉じて closed を 1 回だけ送る。
    await act(async () => {
      openAiGenerate({ kind: "slides", prompt: "Solar system" });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      updateAiGenerateDraft((draft) => ({ ...draft, slidesStep: "outline" }));
    });
    expect(bridge.posted).toEqual([{ type: "aiGenerate", state: "open" }]);
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);

    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");

    let handled = false;
    await act(async () => { handled = aiGenerateBack(); });
    expect(handled).toBe(true);
    expect(bridge.posted).toEqual([
      { type: "aiGenerate", state: "open" },
      { type: "aiGenerate", state: "closed", busy: false },
    ]);
    await act(async () => { vi.runAllTimers(); });
    expect(historyIndex).toBe(0);
    expect(backCount).toBe(1);

    // 再度未読み込み状態で開き、端末の Back キー 1 回で閉じて履歴が 0 に戻る（2 件積まれない）。
    bridge.posted = [];
    pushCount = 0;
    backCount = 0;
    await act(async () => { openAiGenerate({ kind: "note" }); });
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);
    await act(async () => { triggerUserBack(); });
    expect(historyIndex).toBe(0);
    expect(backCount).toBe(0);
    expect(bridge.posted).toEqual([
      { type: "aiGenerate", state: "open" },
      { type: "aiGenerate", state: "closed", busy: false },
    ]);

    // 先読み完了後は初回コミットで即座に本体を描画する。
    function FakeAiDialog() {
      useBackToClose(true, () => { closeAiGenerate(); });
      return <dialog open data-testid="ai-body">AI Studio Ready</dialog>;
    }
    modDeferred.resolve({
      AiGenerateDialog: FakeAiDialog,
      SlidesWizardDialog: () => null,
      PptxImportDialog: () => null,
      DrawDiagramDialog: () => null,
    });
    await preloadAiCreationDialogs();

    pushCount = 0;
    await act(async () => { openAiGenerate({ kind: "note" }); });
    expect(mounted.container.textContent).toContain("AI Studio Ready");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);

    await mounted.unmount();
    resetAiGenerate();
  });

  it("SlidesWizardHost: posts native open/slidesJobs/closed while downloading, closes on Back with one entry, and opens instantly after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/ai-creation-dialogs", () => modDeferred.promise);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ scope: "scope-slides" })));

    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { SlidesWizardHost } = await import("@/components/slides-wizard");
    const { closeSlidesWizard, openSlidesWizard, resetSlidesWizard, slidesWizardBack } = await import("@/lib/slides-wizard-jobs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { preloadAiCreationDialogs } = await import("@/lib/lazy-dialogs");

    resetSlidesWizard();
    const mounted = await mount(<SlidesWizardHost embedded />);
    // ネイティブへ slidesJobs が初期通知される。
    expect(bridge.posted).toContainEqual({ type: "slidesJobs", pageIds: [] });
    bridge.posted = [];

    await act(async () => { openSlidesWizard({ entry: { type: "new" }, model: "luna" }); });
    expect(bridge.posted).toEqual([{ type: "slidesWizard", state: "open" }]);
    expect(pushCount).toBe(1);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");

    // ネイティブの戻る呼び出しで閉じ、closed を 1 回だけ通知する。
    let handled = false;
    await act(async () => { handled = slidesWizardBack(); });
    expect(handled).toBe(true);
    expect(bridge.posted).toEqual([
      { type: "slidesWizard", state: "open" },
      { type: "slidesWizard", state: "closed", busy: false },
    ]);
    await act(async () => { vi.runAllTimers(); });
    expect(historyIndex).toBe(0);

    // ブラウザの Back キーでダウンロード中に閉じても履歴は 1 件減って 0 になる。
    pushCount = 0;
    await act(async () => { openSlidesWizard({ entry: { type: "new" }, model: "luna" }); });
    expect(pushCount).toBe(1);
    await act(async () => { triggerUserBack(); });
    expect(historyIndex).toBe(0);

    function FakeSlidesDialog() {
      useBackToClose(true, () => { closeSlidesWizard(); });
      return <dialog open>Slides Wizard Ready</dialog>;
    }
    modDeferred.resolve({
      AiGenerateDialog: () => null,
      SlidesWizardDialog: FakeSlidesDialog,
      PptxImportDialog: () => null,
      DrawDiagramDialog: () => null,
    });
    await preloadAiCreationDialogs();

    pushCount = 0;
    await act(async () => { openSlidesWizard({ entry: { type: "new" }, model: "luna" }); });
    expect(mounted.container.textContent).toContain("Slides Wizard Ready");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);

    await mounted.unmount();
    resetSlidesWizard();
  });

  it("PptxImportHost: answers native open/back/closed while downloading, closes on Back with one entry, and opens instantly after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/ai-creation-dialogs", () => modDeferred.promise);

    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { PptxImportHost } = await import("@/components/pptx-import-dialog");
    const { closePptxImport, openPptxImport, pptxImportBack, resetPptxImport } = await import("@/lib/pptx-import-jobs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { preloadAiCreationDialogs } = await import("@/lib/lazy-dialogs");

    resetPptxImport();
    const mounted = await mount(<PptxImportHost embedded />);

    await act(async () => { openPptxImport(); });
    expect(bridge.posted).toEqual([{ type: "pptxImport", state: "open" }]);
    expect(pushCount).toBe(1);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");

    let handled = false;
    await act(async () => { handled = pptxImportBack(); });
    expect(handled).toBe(true);
    expect(bridge.posted).toEqual([
      { type: "pptxImport", state: "open" },
      { type: "pptxImport", state: "closed" },
    ]);
    await act(async () => { vi.runAllTimers(); });
    expect(historyIndex).toBe(0);

    // Back キーでキャンセルしても 1 件だけ戻る。
    pushCount = 0;
    await act(async () => { openPptxImport(); });
    expect(pushCount).toBe(1);
    await act(async () => { triggerUserBack(); });
    expect(historyIndex).toBe(0);

    function FakePptxDialog() {
      useBackToClose(true, () => { closePptxImport(); });
      return <dialog open>PPTX Import Ready</dialog>;
    }
    modDeferred.resolve({
      AiGenerateDialog: () => null,
      SlidesWizardDialog: () => null,
      PptxImportDialog: FakePptxDialog,
      DrawDiagramDialog: () => null,
    });
    await preloadAiCreationDialogs();

    pushCount = 0;
    await act(async () => { openPptxImport(); });
    expect(mounted.container.textContent).toContain("PPTX Import Ready");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);

    await mounted.unmount();
    resetPptxImport();
  });

  it("DrawDiagramHost: keeps responding to closeDiagramDialog and Back during download and renders immediately after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/ai-creation-dialogs", () => modDeferred.promise);

    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { DrawDiagramHost } = await import("@/components/draw-diagram-dialog");
    const { closeDiagramDialog, getDiagramDialog, openDiagramDialog, resetDiagramJobs } = await import("@/lib/draw-diagram-jobs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { preloadAiCreationDialogs } = await import("@/lib/lazy-dialogs");

    resetDiagramJobs();
    const mounted = await mount(<DrawDiagramHost embedded />);

    await act(async () => { openDiagramDialog("note:p1"); });
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");

    // Back キーで閉じて履歴は 0 に戻る。
    await act(async () => { triggerUserBack(); });
    expect(getDiagramDialog()).toBeNull();
    expect(historyIndex).toBe(0);

    // ネイティブ openPage / close が呼ぶ closeDiagramDialog() でもダウンロード中に安全に閉じる。
    await act(async () => { openDiagramDialog("note:p1"); });
    expect(historyIndex).toBe(1);
    await act(async () => { closeDiagramDialog(); });
    await act(async () => { vi.runAllTimers(); });
    expect(getDiagramDialog()).toBeNull();
    expect(historyIndex).toBe(0);

    function FakeDiagramDialog() {
      useBackToClose(true, () => { closeDiagramDialog(); });
      return <dialog open>Diagram Ready</dialog>;
    }
    modDeferred.resolve({
      AiGenerateDialog: () => null,
      SlidesWizardDialog: () => null,
      PptxImportDialog: () => null,
      DrawDiagramDialog: FakeDiagramDialog,
    });
    await preloadAiCreationDialogs();

    pushCount = 0;
    await act(async () => { openDiagramDialog("note:p1"); });
    expect(mounted.container.textContent).toContain("Diagram Ready");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);

    await mounted.unmount();
    resetDiagramJobs();
  });

  it("LazyNoteHistoryDialog: closes cleanly on Back during download with one history entry and renders immediately after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/note-history-dialog", () => modDeferred.promise);

    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { LazyNoteHistoryDialog, preloadNoteHistoryDialog } = await import("@/lib/lazy-dialogs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");

    const onClose = vi.fn();
    const mounted = await mount(
      <LazyNoteHistoryDialog
        noteId="n1"
        getVersion={() => 1}
        flush={async () => true}
        onRestored={onClose}
        onClose={onClose}
        onLazyDismiss={onClose}
      />,
    );
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);

    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");

    await act(async () => { triggerUserBack(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(historyIndex).toBe(0);
    await mounted.rerender(null);

    function FakeHistoryDialog({ onClose: close }: { onClose: () => void }) {
      useBackToClose(true, close);
      return <dialog open>History Ready</dialog>;
    }
    modDeferred.resolve({ NoteHistoryDialog: FakeHistoryDialog });
    await preloadNoteHistoryDialog();

    pushCount = 0;
    await mounted.rerender(
      <LazyNoteHistoryDialog
        noteId="n1"
        getVersion={() => 1}
        flush={async () => true}
        onRestored={onClose}
        onClose={onClose}
        onLazyDismiss={onClose}
      />,
    );
    expect(mounted.container.textContent).toContain("History Ready");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);

    await mounted.unmount();
  });

  it("LazyCanvasPagePlaceholder: stays inline without pushing history, shows delayed status, and renders immediately after preload", async () => {
    const modDeferred = deferred<Record<string, unknown>>();
    vi.doMock("@/components/canvas-page-placeholder", () => modDeferred.promise);

    const { LazyCanvasPagePlaceholder } = await import("@/lib/lazy-dialogs");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");

    const mounted = await mount(
      <LazyCanvasPagePlaceholder kind="whiteboard" title="Board" icon={null} data={null} />,
    );
    expect(pushCount).toBe(0);
    expect(mounted.container.innerHTML).toBe("");

    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");
    expect(pushCount).toBe(0);

    modDeferred.resolve({
      CanvasPagePlaceholder: ({ title }: { title: string }) => <div data-placeholder="1">Placeholder: {title}</div>,
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(mounted.container.textContent).toContain("Placeholder: Board");
    expect(pushCount).toBe(0);

    // 2 回目はキャッシュから初回コミットで即描画する。
    const mounted2 = await mount(
      <LazyCanvasPagePlaceholder kind="slides" title="Deck" icon={null} data={null} />,
    );
    expect(mounted2.container.textContent).toContain("Placeholder: Deck");
    expect(mounted2.container.querySelector('[role="status"]')).toBeNull();

    await mounted.unmount();
    await mounted2.unmount();
  });

  it("useIdlePreloadLazyDialogs: waits until load, preloads AI dialogs then history sequentially, and skips on data-saver", async () => {
    const order: string[] = [];
    vi.doMock("@/components/ai-creation-dialogs", () => {
      order.push("ai-creation-dialogs");
      return {
        AiGenerateDialog: () => null,
        SlidesWizardDialog: () => null,
        PptxImportDialog: () => null,
        DrawDiagramDialog: () => null,
      };
    });
    vi.doMock("@/components/note-history-dialog", () => {
      order.push("note-history-dialog");
      return { NoteHistoryDialog: () => null };
    });

    const { useIdlePreloadLazyDialogs } = await import("@/lib/lazy-dialogs");

    // 1) 省データ回線では先読みしない。
    saveData = true;
    function Harness({ enabled = true }: { enabled?: boolean }) {
      useIdlePreloadLazyDialogs({ enabled, delayMs: 3500 });
      return null;
    }
    const saverMount = await mount(<Harness />);
    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(order).toEqual([]);
    await saverMount.unmount();

    // 2) 通常回線で readyState !== "complete" の間は load イベントまで待つ。
    saveData = false;
    readyState = "interactive";
    const normalMount = await mount(<Harness />);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(order).toEqual([]);

    // load 後に遅延 + アイドル枠で AI 生成系 → バージョン履歴の順に 1 つずつ先読みする。
    readyState = "complete";
    await act(async () => { win.dispatchEvent(makeEvent("load")); });
    // delayMs (3500) + fallbackDelayMs (1500) 未満では始まらない。
    await act(async () => { vi.advanceTimersByTime(3400); });
    expect(order).toEqual([]);

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(order).toEqual(["ai-creation-dialogs"]);

    await act(async () => {
      vi.advanceTimersByTime(3500);
      await Promise.resolve();
    });
    expect(order).toEqual(["ai-creation-dialogs", "note-history-dialog"]);

    await normalMount.unmount();
  });
});
