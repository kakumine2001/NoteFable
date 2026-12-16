import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_OPTIONS } from "@/lib/models";
import { hasAutoPreference, isAutoRequest, usableAutoOptions, getModelRegistry, parseModelRegistry, publicModels, upstreamModelFor } from "./model-registry";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("model registry", () => {
  it.each([null, "typo", 1])("isolates malformed autoRole %j to its own manual entry", autoRole => {
    vi.stubEnv("DEEPSEEK_API_KEY", "test");
    const registry = parseModelRegistry(JSON.stringify([{ id: "deepseek-flash", autoRole }]));
    expect(registry.options).toHaveLength(1);
    expect(hasAutoPreference("auto", registry)).toBe(true);
    expect(isAutoRequest("auto", registry)).toBe(false);
    expect(usableAutoOptions(registry)).toEqual([]);
  });

  it("uses the built-in list when nothing is configured", () => {
    expect(parseModelRegistry(undefined).options).toBe(MODEL_OPTIONS);
    expect(parseModelRegistry("  ").defaultModel).toBe("gpt-6-luna");
  });

  it("lists only the models named in the variable, in that order, and the first is the default", () => {
    const registry = parseModelRegistry('[{"id":"claude-haiku-5-5"},{"id":"gpt-6-luna"}]');
    expect(registry.options.map((m) => m.id)).toEqual(["claude-haiku-5-5", "gpt-6-luna"]);
    expect(registry.defaultModel).toBe("claude-haiku-5-5");
    // 組み込みの能力はそのまま引き継ぐ
    expect(registry.options[0].provider).toBe("anthropic");
  });

  it("overrides only the fields that are written, and can switch a model off", () => {
    const registry = parseModelRegistry(
      '[{"id":"gpt-6-luna","label":"GPT-6","upstreamModel":"gpt-6-2026-11"},{"id":"deepseek-flash","enabled":false}]',
    );
    expect(registry.options).toHaveLength(1);
    expect(registry.options[0]).toMatchObject({ id: "gpt-6-luna", label: "GPT-6", upstreamModel: "gpt-6-2026-11", supportsWebSearch: true });
  });

  it("accepts a brand-new model when every field is given", () => {
    const registry = parseModelRegistry(JSON.stringify([
      { id: "gpt-7", label: "GPT-7", provider: "openai", supportsImageInput: true, supportsWebSearch: true, supportsCompaction: true, supportsPageTools: true, reasoningEfforts: ["low", "high"], defaultReasoning: "high" },
    ]));
    expect(registry.options[0]).toMatchObject({ id: "gpt-7", provider: "openai", defaultReasoning: "high" });
  });

  it("keeps valid token limits so the Anthropic request can use the model's output cap", () => {
    const registry = parseModelRegistry(JSON.stringify([{ id: "claude-haiku-5-5", tokenLimits: { contextWindow: 200000, maxOutputTokens: 8192 } }]));
    expect(registry.options[0].tokenLimits).toEqual({ contextWindow: 200000, maxOutputTokens: 8192 });
  });

  it("keeps a valid compaction trigger and the built-in Haiku trigger below the higher price tier", () => {
    const registry = parseModelRegistry(JSON.stringify([{ id: "claude-haiku-5-5", tokenLimits: { contextWindow: 200000, maxOutputTokens: 8192, compactAt: 60000 } }]));
    expect(registry.options[0].tokenLimits).toEqual({ contextWindow: 200000, maxOutputTokens: 8192, compactAt: 60000 });
    const haiku = MODEL_OPTIONS.find((option) => option.id === "claude-haiku-5-5")!;
    expect(haiku.tokenLimits?.compactAt).toBe(75000);
    expect(MODEL_OPTIONS.find((option) => option.id === "deepseek-flash")?.tokenLimits).toEqual({ contextWindow: 1000000, maxOutputTokens: 384000 });
  });

  it.each([
    ["not JSON", "{oops"],
    ["not an array", '{"id":"gpt-6-luna"}'],
    ["a new model with missing fields", '[{"id":"gpt-7","label":"GPT-7"}]'],
    ["an unknown provider", '[{"id":"x","label":"X","provider":"acme"}]'],
    ["a default reasoning outside the supported list", '[{"id":"gpt-6-luna","reasoningEfforts":["low"],"defaultReasoning":"high"}]'],
    ["a reasoning level that cannot be stored", '[{"id":"gpt-6-luna","reasoningEfforts":["minimal"],"defaultReasoning":"minimal"}]'],
    ["a reasoning level the provider rejects", '[{"id":"claude-haiku-5-5","reasoningEfforts":["none","low"],"defaultReasoning":"low"}]'],
    ["a reasoning level Gemini rejects", '[{"id":"gemini-4-hydrogen","reasoningEfforts":["none","low"],"defaultReasoning":"low"}]'],
    ["token limits that are not an object", '[{"id":"claude-haiku-5-5","tokenLimits":null}]'],
    ["token limits that are not positive integers", '[{"id":"claude-haiku-5-5","tokenLimits":{"contextWindow":-1,"maxOutputTokens":"many"}}]'],
    ["a compaction trigger below the API minimum", '[{"id":"claude-haiku-5-5","tokenLimits":{"contextWindow":200000,"maxOutputTokens":8192,"compactAt":10000}}]'],
    ["a compaction trigger beyond the context window", '[{"id":"claude-haiku-5-5","tokenLimits":{"contextWindow":200000,"maxOutputTokens":8192,"compactAt":200000}}]'],
    ["every model switched off", '[{"id":"gpt-6-luna","enabled":false}]'],
  ])("falls back to the built-in list for %s, without throwing", (_name, raw) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(parseModelRegistry(raw).options).toBe(MODEL_OPTIONS);
    expect(error).toHaveBeenCalled();
  });

  it("supports Gemini env upstream overrides and falls back to model ids", () => {
    expect(upstreamModelFor("gemini-4-hydrogen", MODEL_OPTIONS)).toBe("gemini-4-hydrogen");
    expect(upstreamModelFor("gemini-4-neon", MODEL_OPTIONS)).toBe("gemini-4-neon");
    vi.stubEnv("GEMINI_HYDROGEN_MODEL", "gemini-4-hydrogen-preview");
    vi.stubEnv("GEMINI_NEON_MODEL", "gemini-4-neon-preview");
    expect(upstreamModelFor("gemini-4-hydrogen", MODEL_OPTIONS)).toBe("gemini-4-hydrogen-preview");
    expect(upstreamModelFor("gemini-4-neon", MODEL_OPTIONS)).toBe("gemini-4-neon-preview");
  });

  it("re-reads the variable when it changes and never exposes server-only fields", () => {
    vi.stubEnv("NOTEFABLE_MODELS", '[{"id":"gpt-6-luna","upstreamModel":"secret-upstream"}]');
    expect(getModelRegistry().options).toHaveLength(1);
    expect(JSON.stringify(publicModels())).not.toContain("secret-upstream");
    expect(JSON.stringify(publicModels())).not.toContain("tokenLimits");
    vi.stubEnv("NOTEFABLE_MODELS", "");
    expect(getModelRegistry().options).toHaveLength(5);
  });
});
