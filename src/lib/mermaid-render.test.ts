import { beforeEach, describe, expect, it, vi } from "vitest";

const { initializeSpy, renderSpy } = vi.hoisted(() => ({
  initializeSpy: vi.fn(),
  renderSpy: vi.fn(),
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: initializeSpy,
    render: renderSpy,
  },
}));

import { cachedMermaidSvg, clearMermaidCacheForTest, renderMermaidSvg } from "@/lib/mermaid-render";

describe("mermaid-render", () => {
  beforeEach(() => {
    clearMermaidCacheForTest();
    initializeSpy.mockReset();
    renderSpy.mockReset();
  });

  it("renders, caches per theme, and re-initializes on theme switch", async () => {
    renderSpy.mockResolvedValueOnce({ svg: "<svg>light</svg>" });
    renderSpy.mockResolvedValueOnce({ svg: "<svg>dark</svg>" });

    const first = await renderMermaidSvg("flowchart TD\n  A --> B", "light");
    expect(first).toEqual({ svg: "<svg>light</svg>", error: null });
    expect(cachedMermaidSvg("flowchart TD\n  A --> B", "light")).toBe("<svg>light</svg>");
    expect(initializeSpy).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict", theme: "default" }));

    const cached = await renderMermaidSvg("flowchart TD\n  A --> B", "light");
    expect(cached).toEqual({ svg: "<svg>light</svg>", error: null });
    expect(renderSpy).toHaveBeenCalledTimes(1);

    const dark = await renderMermaidSvg("flowchart TD\n  A --> B", "dark");
    expect(dark).toEqual({ svg: "<svg>dark</svg>", error: null });
    expect(initializeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ securityLevel: "strict", theme: "dark" }));
  });

  it("returns an error object instead of throwing on invalid Mermaid syntax", async () => {
    renderSpy.mockRejectedValueOnce(new Error("Syntax error in text"));
    const result = await renderMermaidSvg("flowchart TD\n  A -->", "light");
    expect(result).toEqual({ svg: null, error: "Syntax error in text" });
  });
});
