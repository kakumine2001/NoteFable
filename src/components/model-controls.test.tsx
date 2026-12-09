import { useState, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_REGISTRY, getModelOption } from "@/lib/models";
import { useMediaQuery } from "@/lib/use-media-query";
import { ModelSelect } from "./model-controls";

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: vi.fn(),
}));
vi.mock("react-dom", async (original) => ({
  ...await original<typeof import("react-dom")>(),
  createPortal: (children: ReactNode) => children,
}));
vi.mock("@/components/i18n-provider", () => ({ useT: () => (key: string) => key }));
vi.mock("@/lib/use-media-query", () => ({ useMediaQuery: vi.fn(() => false) }));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: vi.fn() }));
vi.mock("@/lib/use-swipe-dismiss", () => ({
  useSwipeDismiss: () => ({ attach: vi.fn(), bind: {} }),
}));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({
    options: BUILTIN_REGISTRY.options,
    defaultModel: BUILTIN_REGISTRY.defaultModel,
    getModelOption: (id: string) => getModelOption(id, BUILTIN_REGISTRY.options),
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(useMediaQuery).mockReturnValue(false);
});

function renderReasoningPanel(modelId: string, reasoning = "medium") {
  vi.mocked(useMediaQuery).mockReturnValue(false);
  let stateCall = 0;
  vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => {
    stateCall += 1;
    // 1st state is openPanel ("models" | "reasoning" | null); open "reasoning" to inspect the slider.
    const value = stateCall === 1 ? "reasoning" : (typeof initial === "function" ? (initial as () => unknown)() : initial);
    return [value, vi.fn()];
  });
  return renderToStaticMarkup(
    <ModelSelect value={modelId} reasoning={reasoning} onModelChange={vi.fn()} onReasoningChange={vi.fn()} />,
  );
}

function renderMobileSheet(modelId: string, reasoning = "medium") {
  vi.stubGlobal("document", { body: {} });
  vi.mocked(useMediaQuery).mockReturnValue(true);
  let stateCall = 0;
  vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => {
    stateCall += 1;
    // 1st state in ModelSheetSelect is `open`; force true to render the sheet body.
    const value = stateCall === 1 ? true : (typeof initial === "function" ? (initial as () => unknown)() : initial);
    return [value, vi.fn()];
  });
  return renderToStaticMarkup(
    <ModelSelect value={modelId} reasoning={reasoning} onModelChange={vi.fn()} onReasoningChange={vi.fn()} />,
  );
}

describe("ModelSelect reasoning slider", () => {
  it("renders subtle 4-point star particles for Gemini models and dot particles for other providers", () => {
    const geminiHtml = renderReasoningPanel("gemini-4-hydrogen", "high");
    expect(geminiHtml).toContain('data-provider="gemini"');
    expect(geminiHtml).toContain('class="codex-reasoning-star"');

    const neonHtml = renderReasoningPanel("gemini-4-neon", "xhigh");
    expect(neonHtml).toContain('data-provider="gemini"');
    expect(neonHtml).toContain('class="codex-reasoning-star"');

    const openaiHtml = renderReasoningPanel("gpt-6-luna", "high");
    expect(openaiHtml).toContain('data-provider="openai"');
    expect(openaiHtml).not.toContain("codex-reasoning-star");

    const anthropicHtml = renderReasoningPanel("claude-haiku-5-5", "high");
    expect(anthropicHtml).toContain('data-provider="anthropic"');
    expect(anthropicHtml).not.toContain("codex-reasoning-star");
  });

  it("uses the same reasoning slider inside the mobile model sheet below the model list", () => {
    const geminiHtml = renderMobileSheet("gemini-4-hydrogen", "low");
    expect(geminiHtml).toContain("codex-reasoning-slider--sheet");
    expect(geminiHtml).toContain('dir="ltr"');
    expect(geminiHtml).toContain('role="slider"');
    expect(geminiHtml).toContain('data-provider="gemini"');
    expect(geminiHtml).toContain('class="codex-reasoning-star"');
    expect(geminiHtml).toContain("Faster");
    expect(geminiHtml).toContain("Smarter");
    expect(geminiHtml).toContain("Light reasoning");
    expect(geminiHtml).not.toContain("model-sheet-efforts");
    // Model list appears above the reasoning slider.
    expect(geminiHtml.indexOf("model-sheet-list")).toBeLessThan(geminiHtml.indexOf("model-sheet-reasoning"));

    const openaiNoneHtml = renderMobileSheet("gpt-6-luna", "none");
    expect(openaiNoneHtml).toContain('data-provider="openai"');
    expect(openaiNoneHtml).toContain('data-no-reasoning="true"');
    expect(openaiNoneHtml).not.toContain("codex-reasoning-star");

    const claudeHtml = renderMobileSheet("claude-haiku-5-5", "max");
    expect(claudeHtml).toContain('data-provider="anthropic"');
    expect(claudeHtml).toContain('aria-valuenow="4"');
    expect(claudeHtml).toContain('aria-valuemax="4"');
  });
});
