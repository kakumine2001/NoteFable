import katex from "katex";
import sharp from "sharp";
import { fitFormulaDisplaySize, MAX_WHITEBOARD_FORMULA_LATEX } from "@/lib/whiteboard/formula";
import { AdapterError } from "./adapter";

// KaTeX parses the same source as the editor. Only the resulting MathML goes
// to MathJax for glyph paths. No document/window globals, TeX extension
// loader, browser, user-supplied HTML or remote fonts are involved.
const invalid = () => new AdapterError("Cannot render this equation. Use valid KaTeX without links, images or HTML, or simplify the expression.");
const MAX_SIDE = 2560;
const FONT_SIZE = 22;

// MathJax registers the extra glyph ranges on its font class. Use one ESM
// instance for both the renderer and the lazily imported font files, even
// when invoked from CommonJS. No extension, URL or arbitrary path is loaded.
async function loadRenderer() {
  const [{ liteAdaptor }, { HTMLHandler }, { MathML }, { mathjax }, { SVG }] = await Promise.all([
    import("@mathjax/src/js/adaptors/liteAdaptor.js"),
    import("@mathjax/src/js/handlers/html/HTMLHandler.js"),
    import("@mathjax/src/js/input/mathml.js"),
    import("@mathjax/src/js/mathjax.js"),
    import("@mathjax/src/js/output/svg.js"),
  ]);
  mathjax.asyncLoad = name => {
    if (!/^@mathjax\/mathjax-newcm-font\/js\/svg\/dynamic\/[a-zA-Z0-9-]+\.js$/.test(name)) throw invalid();
    return import(/* turbopackIgnore: true */ /* @vite-ignore */ name);
  };
  return { liteAdaptor, HTMLHandler, MathML, SVG };
}
let renderer: ReturnType<typeof loadRenderer> | undefined;

export async function renderFormulaPng(latex: string) {
  if (!latex.trim() || latex.length > MAX_WHITEBOARD_FORMULA_LATEX || latex.includes("\0") || !latex.isWellFormed()) throw invalid();
  try {
    let untrusted = false;
    const html = katex.renderToString(latex, {
      displayMode: true, output: "mathml", strict: false, throwOnError: true,
      maxExpand: 300, maxSize: 24,
      trust: () => { untrusted = true; return false; },
    });
    const start = html.indexOf("<math ");
    const end = html.indexOf("</math>");
    if (untrusted || start < 0 || end < start || html.length > 160_000) throw invalid();
    const math = html.slice(start, end + 7).replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, "");
    const { liteAdaptor, HTMLHandler, MathML, SVG } = await (renderer ??= loadRenderer());
    const adaptor = liteAdaptor();
    const document = new HTMLHandler(adaptor).create("", { InputJax: new MathML(), OutputJax: new SVG({ fontCache: "none" }) });
    const result = await document.convertPromise(math, { display: true, em: FONT_SIZE, ex: FONT_SIZE / 2, containerWidth: 1280 });
    const [svg] = adaptor.tags(result, "svg");
    if (!svg) throw invalid();
    const view = String(adaptor.getAttribute(svg, "viewBox")).split(/\s+/).map(Number);
    if (view.length !== 4 || !view.every(Number.isFinite) || view[2] <= 0 || view[3] <= 0) throw invalid();
    const drawing = adaptor.innerHTML(svg);
    if (drawing.length > 4_000_000 || /<(?!\/?(?:g|path|rect|text|line|circle|polygon|polyline|ellipse)\b)|\bhref\s*=|url\s*\(|data-mml-node="merror"/i.test(drawing)) throw invalid();

    // SVG glyphs use 1000 units per em. Match the padding, stroke, radius,
    // contrast and two-times raster scale of whiteboard/formula-render.
    const scale = FONT_SIZE / 1000;
    const w = Math.max(48, Math.ceil(view[2] * scale) + 40);
    const h = Math.max(36, Math.ceil(view[3] * scale) + 28);
    const density = Math.min(2, MAX_SIDE / Math.max(w, h));
    if (density < 0.25) throw invalid();
    const x = (w - view[2] * scale) / 2 - view[0] * scale;
    const y = (h - view[3] * scale) / 2 - view[1] * scale;
    const card = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w * density)}" height="${Math.round(h * density)}" viewBox="0 0 ${w} ${h}">
      <rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="10" fill="#fff" stroke="#d0d7de" stroke-width="1.5"/>
      <g color="#1e1e1e" transform="translate(${x} ${y}) scale(${scale})">${drawing}</g></svg>`;
    const buffer = await sharp(Buffer.from(card), { limitInputPixels: MAX_SIDE ** 2 }).png().toBuffer();
    return { buffer, ...fitFormulaDisplaySize(w, h) };
  } catch {
    // Parse errors can quote the private expression. Never forward them to logs.
    throw invalid();
  }
}
