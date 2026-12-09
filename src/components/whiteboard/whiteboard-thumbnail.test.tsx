import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";

// 描画済みの絵があるとき、サムネイルが「読み込み中」を挟まずに出ることを、実際に DOM へ描いて確かめる。
// Excalidraw だけを差し替え、描画済み SVG のキャッシュ（render-frame.ts）は本物を使う。
const mocks = vi.hoisted(() => ({
  exportScene: vi.fn(),
  // 画面に出そうとした文（t が呼ばれた文）を残す。「Loading whiteboard…」は読み込み中の表示のときだけ呼ばれる。
  shown: [] as string[],
}));

vi.mock("@excalidraw/excalidraw", () => ({
  exportScene: mocks.exportScene,
  isInvisiblySmallElement: () => false,
  restoreElements: (elements: unknown[]) => elements,
}));
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (text: string) => {
    mocks.shown.push(text);
    return text;
  },
}));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolved: "light" }) }));

let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let WhiteboardThumbnail: typeof import("./whiteboard-thumbnail").default;
let renderFrame: typeof import("@/lib/whiteboard/render-frame");
let previewCache: typeof import("@/lib/whiteboard/preview-cache");
let parseSvg: (markup: string) => SVGSVGElement;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  parseSvg = (markup) => {
    const holder = dom.document.createElement("div");
    holder.innerHTML = markup;
    return holder.firstElementChild as unknown as SVGSVGElement;
  };
  ({ act } = await import("react"));
  ({ createRoot } = await import("react-dom/client"));
  WhiteboardThumbnail = (await import("./whiteboard-thumbnail")).default;
  renderFrame = await import("@/lib/whiteboard/render-frame");
  previewCache = await import("@/lib/whiteboard/preview-cache");
});

function frameSvg() {
  return parseSvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150">` +
      `<defs><clipPath id="frame-1"><rect width="200" height="150"></rect></clipPath></defs>` +
      `<g clip-path="url(#frame-1)"><rect width="80" height="40"></rect></g></svg>`,
  );
}

function boardData() {
  return {
    elements: [
      { id: "frame-1", type: "frame", name: "API", x: 0, y: 0, width: 200, height: 150 },
      { id: "box-1", type: "rectangle", x: 10, y: 10, width: 80, height: 40, frameId: "frame-1" },
    ],
  };
}

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    // 同期の act：描画と useLayoutEffect まで。マイクロタスクで届く結果はまだ反映されない。
    renderSync: (node: ReactNode) => { void act(() => root.render(node)); },
    render: (node: ReactNode) => act(async () => { root.render(node); }),
    unmount: () => act(() => root.unmount()),
    state: () => container.querySelector(".whiteboard-thumbnail")?.getAttribute("data-state"),
  };
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const loadingShown = () => mocks.shown.filter((text) => text === "Loading whiteboard…").length;

beforeEach(() => {
  mocks.exportScene.mockReset();
  mocks.exportScene.mockImplementation(async () => frameSvg());
  mocks.shown.length = 0;
  renderFrame.clearWhiteboardSvgCache();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("WhiteboardThumbnail", () => {
  it("shows the loading text on the first render, then mounts the picture", async () => {
    let finish: (svg: SVGSVGElement) => void = () => {};
    mocks.exportScene.mockImplementation(() => new Promise<SVGSVGElement>((resolve) => { finish = resolve; }));
    const statuses: string[] = [];
    const view = mount();
    await view.render(<WhiteboardThumbnail data={boardData()} frameId="frame-1" ariaLabel="API" onStatusChange={(status) => statuses.push(status)} />);

    expect(view.state()).toBe("loading");
    expect(view.container.textContent).toContain("Loading whiteboard…");
    expect(view.container.querySelector("svg")).toBeNull();

    await act(async () => { finish(frameSvg()); });
    await settle();
    expect(view.state()).toBe("ready");
    expect(view.container.textContent).not.toContain("Loading whiteboard…");
    expect(view.container.querySelector("svg")?.getAttribute("aria-label")).toBe("API");
    expect(statuses).toEqual(["loading", "ready"]);
    await view.unmount();
  });

  it("mounts a cached picture on remount without ever showing the loading text", async () => {
    const data = boardData();
    const first = mount();
    await first.render(<WhiteboardThumbnail data={data} frameId="frame-1" />);
    await settle();
    expect(first.state()).toBe("ready");
    await first.unmount();
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);

    // ピッカーを開き直す・白板を行き来する・スクロールで出し直す：同じ絵は描き直さない。
    mocks.shown.length = 0;
    const statuses: string[] = [];
    const again = mount();
    again.renderSync(<WhiteboardThumbnail data={data} frameId="frame-1" ariaLabel="API" onStatusChange={(status) => statuses.push(status)} />);
    // 最初の描画の時点で、もう絵が入っている。
    expect(again.state()).toBe("ready");
    expect(again.container.querySelector("svg")?.getAttribute("aria-label")).toBe("API");
    expect(again.container.textContent).not.toContain("Loading whiteboard…");
    await settle();
    expect(again.state()).toBe("ready");
    expect(again.container.querySelector("svg")).not.toBeNull();
    expect(loadingShown()).toBe(0);
    expect(statuses).toEqual(["ready"]);
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);
    await again.unmount();
  });

  it("hits the cache for a re-fetched copy of the same page version, and re-renders for a new version", async () => {
    const first = mount();
    await first.render(<WhiteboardThumbnail data={boardData()} cacheKey="page-1:3" />);
    await settle();
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);

    // 裏の読み直しで data が別のオブジェクトになっても、同じ版なら描き直さず、読み込み中にもならない。
    mocks.shown.length = 0;
    first.renderSync(<WhiteboardThumbnail data={boardData()} cacheKey="page-1:3" />);
    expect(first.state()).toBe("ready");
    expect(first.container.querySelector("svg")).not.toBeNull();
    await settle();
    expect(loadingShown()).toBe(0);
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);

    // 版が進んだら、前の絵を残さずに描き直す。
    first.renderSync(<WhiteboardThumbnail data={boardData()} cacheKey="page-1:4" />);
    expect(first.state()).toBe("loading");
    expect(first.container.querySelector("svg")).toBeNull();
    await settle();
    expect(first.state()).toBe("ready");
    expect(mocks.exportScene).toHaveBeenCalledTimes(2);
    await first.unmount();
  });

  it("gives every thumbnail on screen its own SVG ids, cached or not", async () => {
    const data = boardData();
    const view = mount();
    const pair = (extra: ReactNode = null) => (
      <>
        <WhiteboardThumbnail data={data} frameId="frame-1" />
        <WhiteboardThumbnail data={data} frameId="frame-1" />
        {extra}
      </>
    );
    await view.render(pair());
    await settle();
    // 同じ枠を 2 か所に同時に出しても、描くのは 1 回。
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);
    // 3 つ目はキャッシュから。
    await view.render(pair(<WhiteboardThumbnail data={data} frameId="frame-1" />));
    await settle();
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);

    const svgs = Array.from(view.container.querySelectorAll("svg"));
    expect(svgs).toHaveLength(3);
    const ids = svgs.map((svg) => svg.querySelector("clipPath")?.getAttribute("id"));
    expect(new Set(ids).size).toBe(3);
    svgs.forEach((svg, index) => {
      expect(svg.querySelector("g")?.getAttribute("clip-path")).toBe(`url(#${ids[index]})`);
    });
    // 文書全体で id が重複していない。
    const all = Array.from(view.container.querySelectorAll("[id]")).map((node) => node.getAttribute("id"));
    expect(new Set(all).size).toBe(all.length);
    await view.unmount();
  });

  it("keeps the empty, missing-frame and error states, cached or not", async () => {
    const empty = { elements: [] };
    const data = boardData();
    const statuses: string[] = [];
    const onStatusChange = (status: string) => statuses.push(status);

    const view = mount();
    await view.render(<WhiteboardThumbnail data={empty} onStatusChange={onStatusChange} />);
    await settle();
    expect(view.state()).toBe("empty");
    expect(view.container.textContent).toContain("This whiteboard is empty.");
    await view.render(<WhiteboardThumbnail data={data} frameId="gone" onStatusChange={onStatusChange} />);
    await settle();
    expect(view.state()).toBe("missing-frame");
    expect(view.container.textContent).toContain("This frame is no longer on the whiteboard.");
    expect(statuses).toEqual(["loading", "empty", "loading", "missing-frame"]);
    await view.unmount();

    // 2 回目は覚えている状態をすぐ出す（読み込み中を挟まない）。
    mocks.shown.length = 0;
    statuses.length = 0;
    const again = mount();
    again.renderSync(<WhiteboardThumbnail data={empty} onStatusChange={onStatusChange} />);
    expect(again.state()).toBe("empty");
    await settle();
    again.renderSync(<WhiteboardThumbnail data={data} frameId="gone" onStatusChange={onStatusChange} />);
    expect(again.state()).toBe("missing-frame");
    await settle();
    expect(loadingShown()).toBe(0);
    expect(statuses).toEqual(["empty", "missing-frame"]);

    // 描けなかったときはエラー表示。失敗は覚えないので、次は描き直す。
    mocks.exportScene.mockImplementation(async () => { throw new Error("boom"); });
    await again.render(<WhiteboardThumbnail data={data} onStatusChange={onStatusChange} />);
    await settle();
    expect(again.state()).toBe("error");
    expect(again.container.textContent).toContain("Could not show this version.");
    expect(renderFrame.peekWhiteboardSvgStatus(data, { canvasBackgroundColor: false })).toBeNull();
    await again.unmount();
  });

  it("does not show a picture cached before an identity change", async () => {
    const data = boardData();
    const first = mount();
    await first.render(<WhiteboardThumbnail data={data} cacheKey="page-1:3" />);
    await settle();
    await first.unmount();
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);

    previewCache.clearWhiteboardPreviewCaches();

    const again = mount();
    again.renderSync(<WhiteboardThumbnail data={data} cacheKey="page-1:3" />);
    expect(again.state()).toBe("loading");
    expect(again.container.querySelector("svg")).toBeNull();
    await settle();
    expect(again.state()).toBe("ready");
    expect(mocks.exportScene).toHaveBeenCalledTimes(2);
    await again.unmount();
  });
});
