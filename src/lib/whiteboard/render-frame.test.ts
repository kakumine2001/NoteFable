import { DOMParser } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  exportScene: vi.fn(),
  isInvisiblySmallElement: vi.fn(() => false),
  restoreElements: vi.fn((elements: unknown[]) => elements),
}));

vi.mock("@excalidraw/excalidraw", () => ({
  exportScene: mocks.exportScene,
  isInvisiblySmallElement: mocks.isInvisiblySmallElement,
  restoreElements: mocks.restoreElements,
}));

import { clearWhiteboardPreviewCaches } from "./preview-cache";
import {
  clearWhiteboardSvgCache,
  isolateSvgIds,
  MAX_WHITEBOARD_SVG_ENTRIES,
  MAX_WHITEBOARD_SVG_ENTRY_CHARS,
  peekWhiteboardSvgStatus,
  readCachedWhiteboardSvg,
  renderWhiteboardSvg,
} from "./render-frame";

function parseSvg(markup: string): SVGSVGElement {
  const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
  return doc.documentElement as unknown as SVGSVGElement;
}

function buildFrameSvg(frameId: string): SVGSVGElement {
  return parseSvg(`
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <defs>
        <clipPath id="${frameId}"><rect x="0" y="0" width="100" height="80" /></clipPath>
        <linearGradient id="grad-1"></linearGradient>
        <style>.box { fill: url(#grad-1); }</style>
      </defs>
      <g clip-path="url(#${frameId})">
        <use href="#${frameId}" xlink:href="#${frameId}" />
        <rect fill="url('#grad-1')" filter="url(#external-untouched)" />
      </g>
    </svg>
  `);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.exportScene.mockReset();
  clearWhiteboardSvgCache();
});

function boardData() {
  return {
    elements: [
      { id: "frame-1", type: "frame", name: "API", x: 0, y: 0, width: 200, height: 150 },
      { id: "box-1", type: "rectangle", x: 10, y: 10, width: 80, height: 40, frameId: "frame-1" },
    ],
  };
}

function clipIds(...svgs: SVGSVGElement[]) {
  return svgs.map((svg) => svg.querySelector("clipPath")?.getAttribute("id"));
}

function readySvg(result: Awaited<ReturnType<typeof renderWhiteboardSvg>> | null): SVGSVGElement {
  if (result?.status !== "ready") throw new Error(`expected a ready SVG, got ${result?.status}`);
  return result.svg;
}

describe("isolateSvgIds", () => {
  it("namespaces duplicate clipPath/gradient IDs and all internal references across multiple previews", () => {
    const whole = buildFrameSvg("frame-api-gw");
    const cropped = buildFrameSvg("frame-api-gw");

    isolateSvgIds(whole, "nf-wb-1");
    isolateSvgIds(cropped, "nf-wb-2");

    expect(whole.querySelector("clipPath")?.getAttribute("id")).toBe("nf-wb-1-frame-api-gw");
    expect(cropped.querySelector("clipPath")?.getAttribute("id")).toBe("nf-wb-2-frame-api-gw");
    expect(whole.querySelector("g")?.getAttribute("clip-path")).toBe("url(#nf-wb-1-frame-api-gw)");
    expect(cropped.querySelector("g")?.getAttribute("clip-path")).toBe("url(#nf-wb-2-frame-api-gw)");
    expect(whole.querySelector("use")?.getAttribute("href")).toBe("#nf-wb-1-frame-api-gw");
    expect(cropped.querySelector("use")?.getAttribute("href")).toBe("#nf-wb-2-frame-api-gw");
    expect(whole.querySelector("g rect")?.getAttribute("fill")).toBe("url('#nf-wb-1-grad-1')");
    expect(whole.querySelector("style")?.textContent).toBe(".box { fill: url(#nf-wb-1-grad-1); }");
    // Unmatched external references stay untouched.
    expect(whole.querySelector("g rect")?.getAttribute("filter")).toBe("url(#external-untouched)");
  });
});

describe("renderWhiteboardSvg", () => {
  it("sizes shared images relative to each use, preserving explicitly sized cropped images", async () => {
    mocks.exportScene.mockResolvedValueOnce(parseSvg(`<svg xmlns="http://www.w3.org/2000/svg">
      <defs>
        <symbol id="shared"><image width="100%" height="100%"/></symbol>
        <symbol id="cropped"><image width="500" height="140"/></symbol>
      </defs>
      <use href="#shared" width="100" height="40"/><use href="#shared" width="200" height="80"/>
    </svg>`));
    const svg = readySvg(await renderWhiteboardSvg(boardData()));
    const [shared, cropped] = svg.querySelectorAll("symbol");
    expect(shared.getAttribute("viewBox")).toBe("0 0 1 1");
    expect(shared.getAttribute("preserveAspectRatio")).toBe("none");
    expect(shared.querySelector("image")?.getAttribute("width")).toBe("1");
    expect([...svg.querySelectorAll("use")].map((node) => node.getAttribute("width"))).toEqual(["100", "200"]);
    expect(cropped.hasAttribute("viewBox")).toBe(false);
    expect(cropped.querySelector("image")?.getAttribute("width")).toBe("500");
  });

  it("reuses prepared scene across frames of the same board data and isolates exported SVG IDs", async () => {
    const data = {
      elements: [
        { id: "frame-1", type: "frame", name: "API", x: 0, y: 0, width: 200, height: 150 },
        { id: "box-1", type: "rectangle", x: 10, y: 10, width: 80, height: 40, frameId: "frame-1" },
      ],
    };
    mocks.exportScene
      .mockResolvedValueOnce(buildFrameSvg("frame-1"))
      .mockResolvedValueOnce(buildFrameSvg("frame-1"));

    const whole = await renderWhiteboardSvg(data);
    const frame = await renderWhiteboardSvg(data, { frameId: "frame-1" });

    expect(whole.status).toBe("ready");
    expect(frame.status).toBe("ready");
    // restoreElements runs once for the same saved data object.
    expect(mocks.restoreElements).toHaveBeenCalledTimes(1);
    if (whole.status === "ready" && frame.status === "ready") {
      const wholeClipId = whole.svg.querySelector("clipPath")?.getAttribute("id");
      const frameClipId = frame.svg.querySelector("clipPath")?.getAttribute("id");
      expect(wholeClipId).toBeTruthy();
      expect(frameClipId).toBeTruthy();
      expect(wholeClipId).not.toBe(frameClipId);
    }
  });
});

describe("rendered SVG cache", () => {
  it("renders a board once and hands out a fresh clone with newly isolated IDs on every hit", async () => {
    const data = boardData();
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));

    const first = readySvg(await renderWhiteboardSvg(data, { frameId: "frame-1", ariaLabel: "In the note" }));
    const second = readySvg(await renderWhiteboardSvg(data, { frameId: "frame-1", ariaLabel: "In the picker" }));
    expect(peekWhiteboardSvgStatus(data, { frameId: "frame-1" })).toBe("ready");
    const third = readySvg(readCachedWhiteboardSvg(data, { frameId: "frame-1" }));

    expect(mocks.exportScene).toHaveBeenCalledTimes(1);
    // 3 枚とも別の要素で、clipPath の id も参照も 1 枚ごとに違う（同じ画面に並んでも別の絵を切り抜かない）。
    expect(new Set([first, second, third]).size).toBe(3);
    const ids = clipIds(first, second, third);
    expect(new Set(ids).size).toBe(3);
    for (const [svg, id] of [[first, ids[0]], [second, ids[1]], [third, ids[2]]] as const) {
      // 接頭辞は 1 回だけ付く（原本は加工しないので、当たるたびに重なっていかない）。
      expect(id).toMatch(/^nf-wb-\d+-frame-1$/);
      expect(svg.querySelector("g")?.getAttribute("clip-path")).toBe(`url(#${id})`);
      expect(svg.querySelector("use")?.getAttribute("href")).toBe(`#${id}`);
      expect(svg.getAttribute("role")).toBe("img");
      expect(svg.hasAttribute("width")).toBe(false);
    }
    // 読み上げ用の名前は 1 枚ごと。前の 1 枚の名前を引き継がない。
    expect(first.getAttribute("aria-label")).toBe("In the note");
    expect(second.getAttribute("aria-label")).toBe("In the picker");
    expect(third.hasAttribute("aria-label")).toBe(false);
  });

  it("shares one render between concurrent thumbnails of the same frame without sharing IDs", async () => {
    const data = boardData();
    let finish: (svg: SVGSVGElement) => void = () => {};
    mocks.exportScene.mockImplementation(() => new Promise<SVGSVGElement>((resolve) => { finish = resolve; }));

    const note = renderWhiteboardSvg(data, { frameId: "frame-1" });
    const picker = renderWhiteboardSvg(data, { frameId: "frame-1" });
    expect(peekWhiteboardSvgStatus(data, { frameId: "frame-1" })).toBeNull();
    finish(buildFrameSvg("frame-1"));
    const [a, b] = [readySvg(await note), readySvg(await picker)];

    expect(mocks.exportScene).toHaveBeenCalledTimes(1);
    expect(a).not.toBe(b);
    const [idA, idB] = clipIds(a, b);
    expect(idA).not.toBe(idB);
    expect(a.querySelector("g")?.getAttribute("clip-path")).toBe(`url(#${idA})`);
    expect(b.querySelector("g")?.getAttribute("clip-path")).toBe(`url(#${idB})`);
  });

  it("keeps a separate picture per theme, frame, file URL mode, padding and background", async () => {
    const data = boardData();
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));
    const variants = [
      {},
      { theme: "dark" as const },
      { frameId: "frame-1" },
      { fileUrlMode: "public" as const },
      { padding: 12 },
      { canvasBackgroundColor: false as const },
      { canvasBackgroundColor: "#fff000" },
    ];
    for (const options of variants) await renderWhiteboardSvg(data, options);
    expect(mocks.exportScene).toHaveBeenCalledTimes(variants.length);
    for (const options of variants) await renderWhiteboardSvg(data, options);
    expect(mocks.exportScene).toHaveBeenCalledTimes(variants.length);

    // 既定値を明示しても同じ絵。枠の絵は余白 0 で描くので padding では分けない。
    await renderWhiteboardSvg(data, { theme: "light", fileUrlMode: "owner", padding: 16 });
    await renderWhiteboardSvg(data, { frameId: "frame-1", padding: 40 });
    expect(mocks.exportScene).toHaveBeenCalledTimes(variants.length);
    const dark = mocks.exportScene.mock.calls[1][0] as { config: { theme: string } };
    expect(dark.config.theme).toBe("dark");
  });

  it("keys on the data object by default and on (page, version) when a cache key is given", async () => {
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));

    // キー無し（公開ページ・履歴など）：同じオブジェクトだけが当たる。
    const publicScene = boardData();
    await renderWhiteboardSvg(publicScene, { fileUrlMode: "public" });
    await renderWhiteboardSvg(publicScene, { fileUrlMode: "public" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(1);
    await renderWhiteboardSvg(boardData(), { fileUrlMode: "public" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(2);

    // キー有り：読み直しで別のオブジェクトになっても、同じページ・同じ版なら描き直さない。
    await renderWhiteboardSvg(boardData(), { cacheKey: "page-1:7" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(3);
    const reparsed = JSON.parse(JSON.stringify(boardData()));
    expect(peekWhiteboardSvgStatus(reparsed, { cacheKey: "page-1:7" })).toBe("ready");
    readySvg(await renderWhiteboardSvg(reparsed, { cacheKey: "page-1:7" }));
    expect(mocks.exportScene).toHaveBeenCalledTimes(3);
    // 版が進んだら描き直す。持ち主用と公開用の絵も混ざらない。
    await renderWhiteboardSvg(reparsed, { cacheKey: "page-1:8" });
    await renderWhiteboardSvg(reparsed, { cacheKey: "page-1:7", fileUrlMode: "public" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(5);
  });

  it("remembers empty boards and missing frames without rendering", async () => {
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));
    const empty = { elements: [] };
    expect(await renderWhiteboardSvg(empty)).toEqual({ status: "empty" });
    expect(peekWhiteboardSvgStatus(empty)).toBe("empty");
    expect(readCachedWhiteboardSvg(empty)).toEqual({ status: "empty" });

    const data = boardData();
    expect(await renderWhiteboardSvg(data, { frameId: "gone" })).toEqual({ status: "missing-frame" });
    expect(peekWhiteboardSvgStatus(data, { frameId: "gone" })).toBe("missing-frame");
    expect(mocks.exportScene).not.toHaveBeenCalled();
    // 保存データでない値は覚えない（毎回「空」と判定するだけ）。
    expect(await renderWhiteboardSvg(null)).toEqual({ status: "empty" });
    expect(peekWhiteboardSvgStatus(null)).toBeNull();
  });

  it("evicts the least recently used pictures beyond the entry bound", async () => {
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));
    const data = boardData();
    for (let i = 0; i < MAX_WHITEBOARD_SVG_ENTRIES; i += 1) await renderWhiteboardSvg(data, { cacheKey: `page-${i}:1` });
    expect(mocks.exportScene).toHaveBeenCalledTimes(MAX_WHITEBOARD_SVG_ENTRIES);
    // いちばん古い page-0 をもう一度使ってから、新しい絵を 1 枚足す → 次に古い page-1 が捨てられる。
    await renderWhiteboardSvg(data, { cacheKey: "page-0:1" });
    await renderWhiteboardSvg(data, { cacheKey: "page-new:1" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(MAX_WHITEBOARD_SVG_ENTRIES + 1);
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-0:1" })).toBe("ready");
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-1:1" })).toBeNull();
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-2:1" })).toBe("ready");
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-new:1" })).toBe("ready");
  });

  it("does not keep a picture that is larger than the per-picture size bound", async () => {
    mocks.exportScene.mockImplementation(async () => {
      const svg = buildFrameSvg("frame-1");
      svg.setAttribute("data-fonts", "x".repeat(MAX_WHITEBOARD_SVG_ENTRY_CHARS));
      return svg;
    });
    const data = boardData();
    const [a, b] = await Promise.all([renderWhiteboardSvg(data), renderWhiteboardSvg(data)]);
    // 残さなくても、同時に待っていた 2 枚は別の要素・別の id で受け取る。
    expect(clipIds(readySvg(a))[0]).not.toBe(clipIds(readySvg(b))[0]);
    expect(peekWhiteboardSvgStatus(data)).toBeNull();
    await renderWhiteboardSvg(data);
    expect(mocks.exportScene).toHaveBeenCalledTimes(2);
  });

  it("forgets every picture when the identity changes, including one still being rendered", async () => {
    const data = boardData();
    mocks.exportScene.mockImplementation(async () => buildFrameSvg("frame-1"));
    await renderWhiteboardSvg(data, { cacheKey: "page-1:1" });
    await renderWhiteboardSvg(data);
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-1:1" })).toBe("ready");

    // 前の識別子で描き始めた絵が、識別子の変更後に描き上がる。
    let finish: (svg: SVGSVGElement) => void = () => {};
    mocks.exportScene.mockImplementationOnce(() => new Promise<SVGSVGElement>((resolve) => { finish = resolve; }));
    const pending = renderWhiteboardSvg(data, { cacheKey: "page-2:1" });

    clearWhiteboardPreviewCaches();

    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-1:1" })).toBeNull();
    expect(peekWhiteboardSvgStatus(data)).toBeNull();
    expect(readCachedWhiteboardSvg(data, { cacheKey: "page-1:1" })).toBeNull();
    finish(buildFrameSvg("frame-1"));
    await pending;
    expect(peekWhiteboardSvgStatus(data, { cacheKey: "page-2:1" })).toBeNull();

    // 新しい識別子では、同じ (ページ, 版) の名前でも描き直す。
    const calls = mocks.exportScene.mock.calls.length;
    await renderWhiteboardSvg(data, { cacheKey: "page-1:1" });
    expect(mocks.exportScene).toHaveBeenCalledTimes(calls + 1);
  });
});
