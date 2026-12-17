// Mermaid 図の遅延読み込み・直列描画・キャッシュ。
// Mermaid を含まない画面では本体を読み込まない（KaTeX と同じ方針）。

export type MermaidTheme = "light" | "dark";
export type MermaidRenderResult = { svg: string; error: null } | { svg: null; error: string };

type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
};

const MAX_CACHE_ENTRIES = 64;
const cache = new Map<string, { idPrefix: string; svg: string }>();
let mermaidApi: MermaidApi | null = null;
let mermaidLoading: Promise<MermaidApi> | null = null;
let lastTheme: MermaidTheme | null = null;
let renderCounter = 0;
let instanceCounter = 0;
let renderQueue: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<MermaidApi> {
  if (mermaidApi) return Promise.resolve(mermaidApi);
  if (!mermaidLoading) {
    mermaidLoading = import("mermaid")
      .then((mod) => {
        mermaidApi = (mod.default ?? mod) as MermaidApi;
        return mermaidApi;
      })
      .catch((error) => {
        mermaidLoading = null;
        throw error;
      });
  }
  return mermaidLoading;
}

function cacheKey(source: string, theme: MermaidTheme) {
  return `${theme}\0${source}`;
}

// 同じ図をページ内に複数描いたときに SVG 内の id（矢印マーカー等）が衝突しないよう複製時に接頭辞を振り直す。
function uniqueSvgInstance(entry: { idPrefix: string; svg: string }): string {
  const nextPrefix = `nf-mermaid-i${++instanceCounter}`;
  return entry.svg.split(entry.idPrefix).join(nextPrefix);
}

export function cachedMermaidSvg(source: string, theme: MermaidTheme): string | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  const hit = cache.get(cacheKey(trimmed, theme));
  return hit ? uniqueSvgInstance(hit) : null;
}

function setCachedSvg(key: string, idPrefix: string, svg: string) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { idPrefix, svg });
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function renderMermaidSvg(
  source: string,
  theme: MermaidTheme,
  options?: { isCancelled?: () => boolean },
): Promise<MermaidRenderResult> {
  const trimmed = source.trim();
  if (!trimmed) return Promise.resolve({ svg: null, error: "Empty diagram" });

  const key = cacheKey(trimmed, theme);
  const hit = cache.get(key);
  if (hit) return Promise.resolve({ svg: uniqueSvgInstance(hit), error: null });

  const task = renderQueue.then(async (): Promise<MermaidRenderResult> => {
    if (options?.isCancelled?.()) return { svg: null, error: "Cancelled" };
    const again = cache.get(key);
    if (again) return { svg: uniqueSvgInstance(again), error: null };
    try {
      const api = await loadMermaid();
      if (options?.isCancelled?.()) return { svg: null, error: "Cancelled" };
      if (lastTheme !== theme) {
        api.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: theme === "dark" ? "dark" : "default",
          suppressErrorRendering: true,
        });
        lastTheme = theme;
      }
      const id = `nf-mermaid-${++renderCounter}`;
      const { svg } = await api.render(id, trimmed);
      setCachedSvg(key, id, svg);
      return { svg: uniqueSvgInstance({ idPrefix: id, svg }), error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { svg: null, error: message || "Invalid Mermaid diagram" };
    }
  });

  renderQueue = task.then(() => undefined, () => undefined);
  return task;
}

export function clearMermaidCacheForTest() {
  cache.clear();
  lastTheme = null;
}
