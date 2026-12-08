import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_REGISTRY, getModelOption } from "@/lib/models";
import { ModelSelect } from "./model-controls";

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: vi.fn(),
}));
vi.mock("@/components/i18n-provider", () => ({ useT: () => (key: string) => key }));
vi.mock("@/lib/use-media-query", () => ({ useMediaQuery: () => false }));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({
    options: BUILTIN_REGISTRY.options,
    defaultModel: BUILTIN_REGISTRY.defaultModel,
    getModelOption: (id: string) => getModelOption(id, BUILTIN_REGISTRY.options),
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

function renderReasoningPanel(modelId: string, reasoning = "medium") {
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
});
