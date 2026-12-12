import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";

// 枠ピッカーが、すでに手元にある一覧・白板をすぐ出し、裏で読み直すことを、実際に DOM へ描いて確かめる。
// サムネイル（Excalidraw を読む）は、渡された値だけを残す軽いものに替える。
const mocks = vi.hoisted(() => ({
  // 画面に出そうとした文（t が呼ばれた文）。読み込み中の文は、読み込み中の表示のときだけ呼ばれる。
  shown: [] as string[],
}));

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (text: string, values?: Record<string, unknown>) => {
    mocks.shown.push(text);
    return values ? text.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key])) : text;
  },
}));
vi.mock("@/components/whiteboard/whiteboard-thumbnail", () => ({
  default: ({ cacheKey, frameId, ariaLabel }: { cacheKey?: string; frameId?: string | null; ariaLabel?: string }) => (
    <div className="thumb-mock" data-cache-key={cacheKey} data-frame={frameId ?? ""} aria-label={ariaLabel} />
  ),
}));
vi.mock("@/components/note-icon", () => ({ NoteIcon: () => null }));
vi.mock("@/components/page-kind-icon", () => ({ PageKindIcon: () => null }));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: () => {} }));
vi.mock("@/lib/whiteboard/render-frame", () => ({ renderWhiteboardSnapshot: vi.fn() }));
vi.mock("@/lib/whiteboard/upload", () => ({ uploadImageBlob: vi.fn() }));

type Reply = { status?: number; body?: unknown };

let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let WhiteboardFramePicker: typeof import("./whiteboard-frame-picker").default;
let previewCache: typeof import("@/lib/whiteboard/preview-cache");
let dialogCache: typeof import("@/lib/dialog-cache");
let renderWhiteboardSnapshot: ReturnType<typeof vi.fn>;
let uploadImageBlob: ReturnType<typeof vi.fn>;

const replies = new Map<string, Reply>();
const held: { url: string; resolve: () => void }[] = [];
let holding = false;
const fetchMock = vi.fn((url: string) => {
  const respond = () => {
    const reply = replies.get(url) ?? { status: 500, body: { error: `unexpected fetch ${url}` } };
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => reply.body ?? null,
      text: async () => JSON.stringify(reply.body ?? null),
    };
  };
  if (!holding) return Promise.resolve(respond());
  return new Promise((resolve) => { held.push({ url, resolve: () => resolve(respond()) }); });
});
const fetches = (url: string) => fetchMock.mock.calls.filter(([called]) => called === url).length;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  // linkedom の <dialog> には showModal が無い。
  (dom.window.HTMLElement.prototype as unknown as { showModal: () => void }).showModal = function showModal() {};
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  vi.stubGlobal("fetch", fetchMock);
  ({ act } = await import("react"));
  ({ createRoot } = await import("react-dom/client"));
  WhiteboardFramePicker = (await import("./whiteboard-frame-picker")).default;
  previewCache = await import("@/lib/whiteboard/preview-cache");
  dialogCache = await import("@/lib/dialog-cache");
  renderWhiteboardSnapshot = (await import("@/lib/whiteboard/render-frame")).renderWhiteboardSnapshot as unknown as ReturnType<typeof vi.fn>;
  uploadImageBlob = (await import("@/lib/whiteboard/upload")).uploadImageBlob as unknown as ReturnType<typeof vi.fn>;
});

const board = (id: string, version: number, frames: string[] = ["Intro", "Details"]) => ({
  page: {
    id,
    kind: "whiteboard",
    title: `Board ${id}`,
    icon: null,
    version,
    data: {
      elements: [
        ...frames.map((name, index) => ({ id: `${id}-frame-${index}`, type: "frame", name, x: index * 300, y: 0, width: 200, height: 150 })),
        { id: `${id}-box`, type: "rectangle", x: 10, y: 10, width: 80, height: 40 },
      ],
    },
  },
});

const summary = (id: string, kind: "note" | "whiteboard" | "slides", title: string, version = 1) => ({ id, kind, title, icon: null, version, updatedAt: "2026-12-01T00:00:00.000Z" });

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    // 同期の act：最初の描画と effect まで。裏の取得の結果はまだ反映されない。
    renderSync: (node: ReactNode) => { void act(() => root.render(node)); },
    unmount: () => act(() => root.unmount()),
    boards: () => Array.from(container.querySelectorAll(".whiteboard-picker-board-title")).map((node) => node.textContent),
    cards: () => Array.from(container.querySelectorAll(".whiteboard-picker-card-label")).map((node) => node.textContent),
    thumbs: () => Array.from(container.querySelectorAll(".thumb-mock")).map((node) => node.getAttribute("data-cache-key")),
    errors: () => Array.from(container.querySelectorAll(".whiteboard-picker-error")).map((node) => node.textContent),
    click: (selector: string, index = 0) => act(async () => {
      const target = container.querySelectorAll(selector)[index] as unknown as { click?: () => void; dispatchEvent: (event: Event) => boolean };
      target.dispatchEvent(new window.Event("click", { bubbles: true }));
    }),
  };
}

const settle = () => act(async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
});
const release = () => act(async () => {
  holding = false;
  held.splice(0).forEach((request) => request.resolve());
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
});
const shown = (text: string) => mocks.shown.filter((entry) => entry === text).length;

const embedProps = { mode: "embed" as const, onPickEmbed: () => {}, onClose: () => {} };

beforeEach(() => {
  previewCache.resetWhiteboardPreviewCachesForTests();
  dialogCache.resetDialogCaches();
  replies.clear();
  held.length = 0;
  holding = false;
  fetchMock.mockClear();
  mocks.shown.length = 0;
  renderWhiteboardSnapshot.mockReset();
  renderWhiteboardSnapshot.mockResolvedValue({ ok: true, blob: { size: 1 }, width: 400, height: 300, frameName: null });
  uploadImageBlob.mockReset();
  uploadImageBlob.mockResolvedValue({ url: "/api/pages/files?key=snapshot" });
  replies.set("/api/pages", { body: { pages: [summary("b1", "whiteboard", "Board b1"), summary("n1", "note", "A note"), summary("b2", "whiteboard", "Board b2")] } });
});

afterEach(async () => {
  await release();
  document.body.innerHTML = "";
});

describe("WhiteboardFramePicker board list", () => {
  it("seeds the list from the pages prop and still revalidates it in the background", async () => {
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} pages={[summary("b1", "whiteboard", "Board b1"), summary("n1", "note", "A note")]} />);
    expect(view.boards()).toEqual(["Board b1"]);
    expect(shown("Loading…")).toBe(0);
    expect(fetches("/api/pages")).toBe(1);

    // 裏の読み直しで、新しく作った白板が並ぶ。
    await release();
    expect(view.boards()).toEqual(["Board b1", "Board b2"]);
    expect(shown("Loading…")).toBe(0);
    await view.unmount();
  });

  it("seeds the list from the shared workspace pages when no pages prop is given", async () => {
    dialogCache.setCachedWorkspacePages([summary("b1", "whiteboard", "Cached board"), summary("n1", "note", "A note")]);
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} />);
    expect(view.boards()).toEqual(["Cached board"]);
    expect(shown("Loading…")).toBe(0);
    expect(fetches("/api/pages")).toBe(1);

    await release();
    expect(view.boards()).toEqual(["Board b1", "Board b2"]);
    // 読み直した一覧は、ほかのダイアログとも共有する。
    expect(dialogCache.getCachedWorkspacePages()?.map((page) => page.id)).toEqual(["b1", "n1", "b2"]);
    await view.unmount();
  });

  it("shows the loading row only when no list is available yet", async () => {
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} />);
    expect(view.boards()).toEqual([]);
    expect(view.container.textContent).toContain("Loading…");
    await release();
    expect(view.boards()).toEqual(["Board b1", "Board b2"]);
    expect(view.container.textContent).not.toContain("Loading…");
    await view.unmount();
  });

  it("keeps the seeded list when the background revalidation fails", async () => {
    replies.set("/api/pages", { status: 500, body: { error: "Could not load pages." } });
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} pages={[summary("b1", "whiteboard", "Board b1")]} />);
    await settle();
    expect(view.boards()).toEqual(["Board b1"]);
    expect(view.errors()).toEqual(["Could not load pages."]);
    await view.unmount();
  });

  it("treats a success response without a page array as an empty list, not as a failure", async () => {
    // JSON でない応答（body が null）も、pages の無い JSON も同じ扱い。
    for (const body of [{ unexpected: true }, null]) {
      replies.set("/api/pages", { status: 200, body });
      const view = mount();
      view.renderSync(<WhiteboardFramePicker {...embedProps} pages={[summary("b1", "whiteboard", "Board b1")]} />);
      expect(view.boards()).toEqual(["Board b1"]);
      await settle();
      expect(view.boards()).toEqual([]);
      expect(view.errors()).toEqual([]);
      // 共有の一覧キャッシュには書かない。
      expect(dialogCache.getCachedWorkspacePages() ?? null).toBeNull();
      await view.unmount();
    }
  });
});

describe("WhiteboardFramePicker board selection", () => {
  it("shows a cached board at once when it is selected, without the loading row", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    // このページ読み込みの中で、ノートの埋め込みやスライドの刷新がすでに読んでいる。
    await previewCache.revalidateWhiteboardPreview("b1");
    expect(fetches("/api/pages/b1")).toBe(1);

    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} pages={[summary("b1", "whiteboard", "Board b1"), summary("b2", "whiteboard", "Board b2")]} />);
    await view.click(".whiteboard-picker-board");

    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details"]);
    expect(view.thumbs()).toEqual(["b1:1", "b1:1", "b1:1"]);
    expect(shown("Loading whiteboard…")).toBe(0);
    // 一覧の版と同じなので、白板の本体は読み直さない。
    await release();
    expect(fetches("/api/pages/b1")).toBe(1);
    expect(shown("Loading whiteboard…")).toBe(0);
    await view.unmount();
  });

  it("opens straight onto a cached board for an existing embed and revalidates it silently", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    await previewCache.revalidateWhiteboardPreview("b1");
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);

    // 裏の読み直しでは、枠が 1 つ増えた新しい版が返る。
    replies.set("/api/pages/b1", { body: board("b1", 2, ["Intro", "Details", "Summary"]) });
    replies.set("/api/pages", { body: { pages: [summary("b1", "whiteboard", "Board b1", 2)] } });
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} initialPageId="b1" initialFrameId="b1-frame-1" />);

    // 一覧も本体もまだ読み直し中だが、前に読んだ白板がもう出ている。
    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details"]);
    expect(view.container.querySelectorAll(".whiteboard-picker-card.is-selected")).toHaveLength(1);
    expect(shown("Loading whiteboard…")).toBe(0);
    expect(fetches("/api/pages/b1")).toBe(2);

    await release();
    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details", "Summary"]);
    expect(view.thumbs()).toEqual(["b1:2", "b1:2", "b1:2", "b1:2"]);
    expect(shown("Loading whiteboard…")).toBe(0);
    vi.restoreAllMocks();
    await view.unmount();
  });

  it("shows the loading row for a board that is not cached, then its frames", async () => {
    replies.set("/api/pages/b2", { body: board("b2", 1, ["Only"]) });
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} initialPageId="b2" pages={[summary("b2", "whiteboard", "Board b2")]} />);
    expect(view.container.textContent).toContain("Loading whiteboard…");
    expect(view.cards()).toEqual([]);
    await release();
    expect(view.cards()).toEqual(["Whole whiteboard", "Only"]);
    expect(view.container.textContent).not.toContain("Loading whiteboard…");

    // 一覧へ戻ってもう一度選ぶ：さっき読んだものがすぐ出る。
    mocks.shown.length = 0;
    await view.click(".whiteboard-picker-back");
    expect(view.boards()).toEqual(["Board b1", "Board b2"]);
    await view.click(".whiteboard-picker-board", 1);
    expect(view.cards()).toEqual(["Whole whiteboard", "Only"]);
    expect(shown("Loading whiteboard…")).toBe(0);
    await view.unmount();
  });

  it("replaces a cached board with the unavailable message when revalidation says it is gone", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    await previewCache.revalidateWhiteboardPreview("b1");
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);

    // 一覧にはまだ残っているが、本体はもう読めない（ほかの端末で消した直後など）。
    replies.set("/api/pages/b1", { status: 404, body: { error: "Page not found." } });
    replies.set("/api/pages", { body: { pages: [summary("b1", "whiteboard", "Board b1", 2)] } });
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} initialPageId="b1" />);
    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details"]);

    await settle();
    expect(view.cards()).toEqual([]);
    expect(view.errors()).toEqual(["Page not found."]);
    expect(previewCache.peekWhiteboardPreview("b1").status).toBe("missing");
    vi.restoreAllMocks();
    await view.unmount();
  });

  it("falls back to the generic unavailable message and returns to the list when the board left the list", async () => {
    replies.set("/api/pages/b9", { body: { page: { id: "b9", kind: "note", title: "Not a board", version: 1 } } });
    holding = true;
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} initialPageId="b9" pages={[summary("b9", "whiteboard", "Board b9")]} />);
    // 本体の応答だけ先に届く：白板ではない →「利用できません」。
    await act(async () => {
      held.filter((request) => request.url === "/api/pages/b9").forEach((request) => request.resolve());
      for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.errors()).toEqual(["This whiteboard is no longer available."]);
    // 一覧の読み直しで、その白板がもう無いと分かったら一覧へ戻す。
    await release();
    expect(view.boards()).toEqual(["Board b1", "Board b2"]);
    expect(view.errors()).toEqual([]);
    await view.unmount();
  });

  it("drops the previous identity's list and board when the identity changes while open", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    const view = mount();
    view.renderSync(<WhiteboardFramePicker {...embedProps} initialPageId="b1" />);
    await settle();
    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details"]);

    // 別のタブでアカウントを切り替えた：新しい識別子ではこの白板は読めない。
    replies.set("/api/pages/b1", { status: 404, body: { error: "Page not found." } });
    replies.set("/api/pages", { body: { pages: [summary("x1", "whiteboard", "Other account board")] } });
    await act(async () => {
      previewCache.clearWhiteboardPreviewCaches();
      for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.cards()).toEqual([]);
    expect(view.boards()).toEqual(["Other account board"]);
    expect(fetches("/api/pages")).toBe(2);
    await view.unmount();
  });

  it("captures a slide snapshot from a fresh read of the board, not from the cached copy", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    await previewCache.revalidateWhiteboardPreview("b1");
    const onPickSnapshot = vi.fn();
    const onClose = vi.fn();
    const view = mount();
    // 一覧の版はキャッシュと同じなので、開いた時点では読み直さない。その後、ほかの端末で白板が編集された。
    view.renderSync(<WhiteboardFramePicker mode="snapshot" onPickSnapshot={onPickSnapshot} onClose={onClose} initialPageId="b1" pages={[summary("b1", "whiteboard", "Board b1")]} />);
    expect(view.cards()).toEqual(["Whole whiteboard", "Intro", "Details"]);
    expect(fetches("/api/pages/b1")).toBe(1);

    const latest = board("b1", 2, ["Intro", "Details", "Summary"]);
    replies.set("/api/pages/b1", { body: latest });
    await view.click(".whiteboard-picker-card");
    await settle();

    expect(fetches("/api/pages/b1")).toBe(2);
    expect(renderWhiteboardSnapshot).toHaveBeenCalledTimes(1);
    expect(renderWhiteboardSnapshot.mock.calls[0][0]).toEqual(latest.page.data);
    expect(onPickSnapshot).toHaveBeenCalledWith(expect.objectContaining({ pageId: "b1", frameId: "", sourceVersion: 2, src: "/api/pages/files?key=snapshot" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it("does not capture a snapshot when the fresh read says the board is gone", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    await previewCache.revalidateWhiteboardPreview("b1");
    const onPickSnapshot = vi.fn();
    const view = mount();
    view.renderSync(<WhiteboardFramePicker mode="snapshot" onPickSnapshot={onPickSnapshot} onClose={() => {}} initialPageId="b1" pages={[summary("b1", "whiteboard", "Board b1")]} />);

    replies.set("/api/pages/b1", { status: 404, body: { error: "Page not found." } });
    await view.click(".whiteboard-picker-card");
    await settle();

    expect(renderWhiteboardSnapshot).not.toHaveBeenCalled();
    expect(onPickSnapshot).not.toHaveBeenCalled();
    expect(view.errors()).toContain("Page not found.");
    expect(view.cards()).toEqual([]);
    await view.unmount();
  });

  it("aborts slide snapshot upload if identity changes mid-capture", async () => {
    replies.set("/api/pages/b1", { body: board("b1", 1) });
    await previewCache.revalidateWhiteboardPreview("b1");
    let finishSnapshot: (result: { ok: true; blob: { size: number }; width: number; height: number; frameName: null }) => void = () => {};
    renderWhiteboardSnapshot.mockImplementationOnce(() => new Promise((resolve) => { finishSnapshot = resolve; }));
    const onPickSnapshot = vi.fn();
    const onClose = vi.fn();
    const view = mount();
    view.renderSync(<WhiteboardFramePicker mode="snapshot" onPickSnapshot={onPickSnapshot} onClose={onClose} initialPageId="b1" pages={[summary("b1", "whiteboard", "Board b1")]} />);

    await view.click(".whiteboard-picker-card");
    await settle();
    expect(renderWhiteboardSnapshot).toHaveBeenCalledTimes(1);

    // スナップショット描画中に別アカウントへ切り替わった：新しいアカウントへアップロードしない。
    replies.set("/api/pages/b1", { status: 404, body: { error: "Page not found." } });
    replies.set("/api/pages", { body: { pages: [] } });
    await act(async () => {
      previewCache.clearWhiteboardPreviewCaches();
      finishSnapshot({ ok: true, blob: { size: 1 }, width: 400, height: 300, frameName: null });
      for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(uploadImageBlob).not.toHaveBeenCalled();
    expect(onPickSnapshot).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("ends in its existing error state instead of Loading when stale restarts are exhausted, and works again on a later load", async () => {
    const { invalidateWorkspacePageList } = await import("@/lib/workspace-page-list");
    holding = true;
    replies.set("/api/pages", { body: { pages: [summary("secret", "whiteboard", "Old Secret Board")] } });
    const view = mount();
    view.renderSync(<WhiteboardFramePicker mode="embed" onPickEmbed={() => {}} onClose={() => {}} />);

    for (let round = 0; round < 3; round += 1) {
      expect(held.filter((h) => h.url === "/api/pages")).toHaveLength(1);
      await act(async () => {
        invalidateWorkspacePageList();
        held.splice(0).forEach((request) => request.resolve());
        for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(view.container.textContent).not.toContain("Loading…");
    expect(view.container.textContent).not.toContain("Old Secret Board");
    expect(view.errors()).toContain("Could not load whiteboards.");
    await view.unmount();

    // A later load works again and displays the current identity's whiteboards.
    holding = false;
    replies.set("/api/pages", { body: { pages: [summary("b-fresh", "whiteboard", "Fresh Board")] } });
    const retryView = mount();
    retryView.renderSync(<WhiteboardFramePicker mode="embed" onPickEmbed={() => {}} onClose={() => {}} />);
    await settle();
    expect(retryView.errors()).toEqual([]);
    expect(retryView.boards()).toEqual(["Fresh Board"]);
    await retryView.unmount();
  });
});
