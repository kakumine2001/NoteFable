import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { candidatesFor, selectModel, type RouteContext } from "./auto-model";
import { parseModelRegistry, publicModels } from "./model-registry";
import { AUTO_MODEL, BUILTIN_REGISTRY, type ModelRegistry } from "./models";
import { rankContext } from "./rank-context";

const fetchMock = vi.fn();
const route = (ctx: Partial<RouteContext> = {}, registry: ModelRegistry = BUILTIN_REGISTRY) =>
  selectModel(registry, AUTO_MODEL, { work: "chat", message: "test", ...ctx });
const previous = { model: "gemini-4-neon", effort: "XHIGH", request: "Explain this proof" };

function decisions(values: Record<string, string | number> = {}, confidence = 0.95, depthConfidence = confidence) {
  fetchMock.mockImplementationOnce(async (_, init) => {
    const { questions } = JSON.parse(init.body);
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries(questions) as [string, {type:string; criteria:object}][]) {
      if (q.type === "noul") answers[name] = { type: q.type, noul: values[name] ?? 0.02 };
      else if (q.type === "score") answers[name] = { type: q.type, score: values[name] ?? 1.5 };
      else {
        const choice = values[name] ?? ({ drawing: "neither", task: "study", depth: "normal" } as Record<string, string>)[name];
        const keys = Object.keys(q.criteria);
        const second = keys.find(key => key !== choice);
        const probability = name === "depth" ? depthConfidence : confidence;
        const probabilities = Object.fromEntries(keys.map(key => [key, key === choice ? probability : key === second ? 1 - probability : 0]));
        answers[name] = { type: "choice", choice, probabilities, confidence };
      }
    }
    return Response.json({ answers });
  });
}
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  for (const provider of ["GEMINI", "OPENAI", "ANTHROPIC", "DEEPSEEK"]) vi.stubEnv(provider + "_API_KEY", "test");
  vi.stubEnv("GEMINI_BASE_URL", "");
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("automatic model selection", () => {
  it("advertises a separate preference to new clients without adding a synthetic provider to the roster", () => {
    const publicList = publicModels();
    expect(publicList.autoModel).toMatchObject({ id: "auto", supportsImageInput: true });
    expect(publicList.models.some(m => m.id === "auto")).toBe(false);
    expect(publicList.models.every(m => !("autoRole" in m))).toBe(true);
    expect(publicList.defaultModel).toBe("gpt-6-luna");
    expect(publicModels(parseModelRegistry('[{"id":"claude-haiku-5-5"}]')).autoModel).toBeUndefined();
  });
  it("honors manual model, manual reasoning, and legacy default without decisions", async () => {
    for (const requested of ["claude-haiku-5-5", "no-such-model", null]) {
      const result = await selectModel(BUILTIN_REGISTRY, requested, { work: "chat", message: "test" }, undefined, "high");
      expect(result).toMatchObject({ model: requested === "claude-haiku-5-5" ? requested : "gpt-6-luna", reasoning: "high", automatic: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not reintroduce models without credentials or claim their capabilities", async () => {
    const registry = parseModelRegistry('[{"id":"claude-haiku-5-5"},{"id":"gpt-6-luna"}]');
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(publicModels(registry).autoModel).toBeUndefined();
    await expect(route({}, registry)).rejects.toThrow("No eligible Auto model");
    const partial = parseModelRegistry('[{"id":"gpt-6-luna"},{"id":"deepseek-flash","supportsImageInput":false}]');
    expect(publicModels(partial).autoModel?.supportsImageInput).toBe(false);
    await expect(route({ imageCount: 1 }, partial)).rejects.toThrow("No eligible Auto model");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("separates long quotes before limiting routing context", async () => {
    decisions({ follow: 0.8 });
    const request = "> quoted-secret " + "q".repeat(1800) + "\n\n" + "b".repeat(600);
    await route({ message: request, previous: { ...previous, request } });
    const input = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1].body).input);
    expect(input.previousRequest).toMatch(/^b/);
    expect(input.request).toMatch(/^b/);
    expect(JSON.stringify(input)).not.toContain("quoted-secret");
  });

  it("shares a single bounded request, removes quoted material, and returns only trusted hints", async () => {
    decisions({ workspace: 0.99, drawing: "board", follow: 0.02, depth: "deep" });
    const result = await route({ message: "> secret\n\nMake a mind map " + "🌍".repeat(3000), previous });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    const body = JSON.parse(init.body);
    expect(body.input).not.toContain("secret");
    expect(body.input.length).toBeLessThan(2000);
    expect(body.input).toContain("Explain this proof");
    expect(body.questions).toHaveProperty("follow");
    expect(result.hints).toEqual({ workspace: true, drawing: "board" });
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toMatch(/secret|Make a mind map|Explain this proof/);
  });
  it("excludes private link targets from scoring without changing the visible words", async () => {
    decisions({ p0: 3, p1: 0 });
    await rankContext("question", [
      { title: "Resource", text: "[@Physics](page:private123) [Board](whiteboard:hidden456#frame-0)" },
      { title: "Another", text: "[file](/api/pages/files/private987) and https://example.com/?token=unsafe" },
    ]);
    const body = fetchMock.mock.calls[0][1].body;
    expect(body).toContain("Physics");
    expect(body).toContain("Board");
    expect(body).not.toMatch(/private123|hidden456|private987|unsafe/);
  });

  it("keeps the model on an ambiguous follow-up and inherits depth but simplifies a clear rewrite", async () => {
    decisions({ follow: 0.9, task: "reasoning", depth: "normal" }, 0.51);
    expect(await route({ previous, message: "なぜ？" })).toMatchObject({ model: previous.model, reasoning: "xhigh" });
    decisions({ follow: 0.98, task: "writing", depth: "light" });
    expect(await route({ previous, message: "改成表格" })).toMatchObject({ model: previous.model, reasoning: "low" });
    decisions({ follow: 0.02, task: "direct", depth: "light" });
    expect(await route({ previous, message: "What is 5+3?" })).toMatchObject({ model: "deepseek-flash", reasoning: "low" });
  });
  it("prioritizes new visual or research requirements over a previously fast model", async () => {
    const fast = { ...previous, model: "deepseek-flash", effort: "LOW" };
    const message = "> " + "a long quoted selection ".repeat(15) + "\n\n为什么？";
    decisions({ follow: 0.98, task: "vision", depth: "light" });
    expect(await route({ previous: fast, message, imageCount: 1 })).toMatchObject({ model: "gemini-4-hydrogen", reasoning: "high" });
    decisions({ follow: 0.94, task: "research", depth: "deep" });
    expect(await route({ previous: fast, fileCount: 2 })).toMatchObject({ model: "gemini-4-hydrogen", reasoning: "high" });
    decisions({ follow: 0.95, task: "study", depth: "normal" });
    expect(await route({ previous: fast, pageCount: 2 })).toMatchObject({ model: "gpt-6-luna", reasoning: "high" });
    decisions({ follow: 0.92, task: "study", depth: "normal" });
    expect(await route({ previous, message })).toMatchObject({ model: previous.model, reasoning: "xhigh" });
    decisions({ task: "direct", depth: "light" });
    expect((await route({ failedModel: "deepseek-flash" })).model).not.toBe("deepseek-flash");
  });

  it("maps needs to levels the selected model actually supports and guards short image questions", async () => {
    decisions({ task: "reasoning", depth: "intensive" });
    expect(await route()).toMatchObject({ model: "gemini-4-neon", reasoning: "xhigh" });
    decisions({ task: "direct", depth: "light" });
    expect(await route({ message: "怎么做？", imageCount: 1 })).toMatchObject({ model: "gemini-4-hydrogen", reasoning: "high" });
    const registry = parseModelRegistry('[{"id":"deepseek-flash","supportsImageInput":false},{"id":"gpt-6-luna","upstreamModel":"private-model"}]');
    decisions({ task: "reasoning", depth: "deep" });
    expect(await route({ imageCount: 1 }, registry)).toMatchObject({ model: "gpt-6-luna", upstreamModel: "private-model", reasoning: "high" });
    expect(fetchMock.mock.calls[2][1].body).not.toContain("private-model");
  });
  it("uses the registry's ordering, credentials, and opt-out when mapping a recommendation", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const registry = parseModelRegistry('[{"id":"deepseek-flash"},{"id":"claude-haiku-5-5","autoRole":"writing"},{"id":"gpt-6-luna","autoRole":"manual"}]');
    decisions({ task: "writing", depth: "light" });
    expect(await route({}, registry)).toMatchObject({ model: "claude-haiku-5-5", reasoning: "low" });
  });
  it("classifies a failed retry on its own merits without promoting the previous conversation model", async () => {
    decisions({ task: "reasoning", depth: "intensive" });
    const result = await route({
      message: "Prove it", previous: { model: null, effort: null, request: "earlier task" },
      failedModel: "gpt-6-luna", regenerate: true,
    });
    expect(result).toMatchObject({ model: "gemini-4-neon", reasoning: "xhigh" });
  });

  it("steps reasoning up on regenerate, tries another model at the ceiling, never invents an effort", async () => {
    decisions();
    expect(await route({ regenerate: true, previous: { model: "gpt-6-luna", effort: "MEDIUM", request: "" } })).toMatchObject({ model: "gpt-6-luna", reasoning: "high" });
    decisions();
    const retry = await route({ regenerate: true, previous });
    expect(retry).toMatchObject({ model: "gpt-6-luna", reasoning: "max" });
    expect(retry.modelOption.reasoningEfforts).toContain(retry.reasoning);
    decisions();
    const single = parseModelRegistry('[{"id":"deepseek-flash"}]');
    expect(await route({ regenerate: true, previous: { ...previous, model: "deepseek-flash", effort: "MAX" } }, single))
      .toMatchObject({ model: "deepseek-flash", reasoning: "max" });
  });
  it("does not offer drawing hints in a page panel, or for a one-shot operation", async () => {
    for (const context of [{ panel: "note" }, { work: "whiteboard" as const }]) {
      decisions();
      expect((await route(context)).hints).toBeUndefined();
      expect(Object.keys(JSON.parse(fetchMock.mock.lastCall![1].body).questions)).toEqual(["task", "depth"]);
    }
  });
  it("fails back in one pass on errors, missing keys, unknown choices or malformed probabilities", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 })).mockRejectedValueOnce(new Error("secret"))
      .mockResolvedValueOnce(Response.json({ answers: { task: { type: "choice", choice: "constructor" } } }));
    decisions({ task: "study" }, 2);
    for (let i = 0; i < 4; i++) expect(await route()).toMatchObject({ model: "gpt-6-luna", reasoning: "medium" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.stubEnv("GEMINI_API_KEY", "");
    expect(await route()).toMatchObject({ model: "gpt-6-luna", reasoning: "medium" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("replays the task/depth grid against the actual selector without a live classifier", async () => {
    const expected = {
      direct: ["fast", "general", "general", "advanced"],
      writing: ["fast", "fast", "fast", "advanced"],
      reasoning: ["fast", "fast", "fast", "advanced"],
      study: ["general", "general", "general", "advanced"],
      vision: ["visual", "visual", "visual", "advanced"],
      research: ["general", "general", "visual", "advanced"],
    };
    for (const [task, roles] of Object.entries(expected)) {
      for (const [i, depth] of ["light", "normal", "deep", "intensive"].entries()) {
        decisions({ task, depth });
        const chosen = await route();
        expect(chosen.modelOption.autoRole, task + "/" + depth).toBe(roles[i]);
        expect(chosen.reasoning).toBe(i === 1 && roles[i] === "fast" ? "high" : ["low", "medium", "high", "xhigh"][i]);
      }
    }
    expect(fetchMock).toHaveBeenCalledTimes(24);
  });

  it("does not transfer a specialist role to a replacement upstream or reveal its binding", async () => {
    const id = "deepseek-flash";
    const roster = (extra = {}) => parseModelRegistry(JSON.stringify([{ id, ...extra }, { id: "gpt-6-luna" }]));
    const classify = async (registry: ModelRegistry) => {
      decisions({ task: "reasoning", depth: "deep" });
      return (await route({}, registry)).model;
    };
    const original = roster();
    expect(await classify(original)).toBe(id);
    vi.stubEnv("DEEPSEEK_FLASH_MODEL", "revision-b");
    expect(await classify(original)).toBe("gpt-6-luna");
    const bound = roster({ autoTarget: "deepseek:revision-b" });
    expect(await classify(bound)).toBe(id);
    expect(JSON.stringify(publicModels(bound))).not.toContain("revision-b");
    vi.stubEnv("DEEPSEEK_FLASH_MODEL", "revision-c");
    expect(await classify(bound)).toBe("gpt-6-luna");
    expect(await selectModel(bound, id, { work: "chat", message: "manual" }))
      .toMatchObject({ upstreamModel: "revision-c", automatic: false });
    expect(await classify(roster({ enabled: false }))).toBe("gpt-6-luna");
    for (const autoTarget of [null, " ", 42]) {
      const invalid = parseModelRegistry(JSON.stringify([{ id, autoTarget }]));
      expect(invalid.options.map(m => m.id)).toEqual([id]);
      expect(publicModels(invalid).autoModel).toBeUndefined();
    }
    expect(await classify(roster({ upstreamModel: "alias", autoTarget: "openai:alias" }))).toBe("gpt-6-luna");
  });

  it("uses an unbound legacy alias only when assigned candidates fail or cannot meet the depth", async () => {
    const roster = parseModelRegistry(JSON.stringify([
      { id: "gpt-6-luna", upstreamModel: "legacy" },
      { id: "deepseek-flash", reasoningEfforts: ["low"], defaultReasoning: "low" },
    ]));
    decisions({ task: "study", depth: "light" });
    expect((await route({}, roster)).model).toBe("deepseek-flash");
    decisions({ task: "study", depth: "normal" });
    expect(await route({ work: "slides" }, roster)).toMatchObject({ model: "gpt-6-luna", reasoning: "high" });
    decisions({ task: "direct", depth: "light" });
    expect((await route({ failedModel: "deepseek-flash", regenerate: true }, roster)).model).toBe("gpt-6-luna");
    decisions();
    const previous = { model: "gpt-6-luna", effort: "medium", request: "hello" };
    expect(await route({ previous, regenerate: true }, roster)).toMatchObject({ model: previous.model, reasoning: "high" });
    const larger = { ...roster, options: [...roster.options, { ...roster.options[0], id: "extra", upstreamModel: "extra", autoRole: "writing" as const }] };
    decisions();
    expect((await route({}, larger)).model).toBe("extra");
  });

  it("preserves the depth of a legacy fallback on a short follow-up only when needed", async () => {
    const roster = parseModelRegistry(JSON.stringify([
      { id: "gpt-6-luna", upstreamModel: "legacy" },
      { id: "deepseek-flash", reasoningEfforts: ["low"], defaultReasoning: "low" },
    ]));
    const previous = { model: "gpt-6-luna", effort: "high", request: "Explain a proof" };
    decisions({ task: "direct", depth: "light", follow: 0.95 });
    expect(await route({ previous, message: "为什么？" }, roster)).toMatchObject({ model: previous.model, reasoning: "high" });
    decisions({ task: "writing", depth: "light", follow: 0.95 });
    expect(await route({ previous, message: "改成表格" }, roster)).toMatchObject({ model: "deepseek-flash", reasoning: "low" });
    decisions({ task: "direct", depth: "light", follow: 0.01 });
    expect(await route({ previous, message: "星期几？" }, roster)).toMatchObject({ model: "deepseek-flash", reasoning: "low" });
  });

  it("keeps an unassigned new model behind reviewed options and rechecks reduced capabilities", async () => {
    const custom = { ...BUILTIN_REGISTRY.options[0], id: "new", autoRole: undefined };
    const registry = parseModelRegistry(JSON.stringify([custom, { id: "gpt-6-luna", supportsImageInput: false }]));
    decisions({ task: "study" });
    expect((await route({}, registry)).model).toBe("gpt-6-luna");
    decisions({ task: "vision" });
    expect((await route({ imageCount: 1 }, registry)).model).toBe("new");
    const limited = parseModelRegistry('[{"id":"gpt-6-luna","supportsWebSearch":false,"supportsPageTools":false,"reasoningEfforts":["medium"]}]');
    expect(candidatesFor(limited, { work: "chat", message: "", forceSearch: true })).toEqual([]);
    expect(candidatesFor(limited, { work: "chat", message: "", panel: "note" })).toEqual([]);
    decisions({ task: "reasoning", depth: "intensive" });
    expect((await route({}, limited)).reasoning).toBe("medium");
  });

  it("keeps uncertainty separate for task, depth and follow-up decisions", async () => {
    // In a two-way split, 57.4% clears the probability floor but misses
    // the 15-point lead. A weak light vote must not downgrade reasoning.
    decisions({ task: "reasoning", depth: "light" }, 0.95, 0.574);
    expect(await route()).toMatchObject({ model: "deepseek-flash", reasoning: "high" });
    decisions({ task: "reasoning", depth: "light" }, 0.95, 0.576);
    expect(await route()).toMatchObject({ model: "deepseek-flash", reasoning: "low" });
    decisions({ task: "writing", depth: "light" }, 0.54, 0.95);
    expect(await route()).toMatchObject({ model: "gpt-6-luna", reasoning: "low" });
    const prior = { model: "gpt-6-luna", effort: "high", request: "Explain a proof" };
    decisions({ task: "reasoning", depth: "normal", follow: 0.301 });
    expect(await route({ previous: prior, message: "继续" })).toMatchObject({ model: prior.model, reasoning: "high" });
    decisions({ task: "direct", depth: "light", follow: 0.3 });
    expect(await route({ previous: prior })).toMatchObject({ model: "deepseek-flash", reasoning: "low" });
  });

  it("respects depth when the fast model loses high, including follow-ups and retries", async () => {
    const fast = { id: "deepseek-flash", reasoningEfforts: ["low"], defaultReasoning: "low" };
    const general = { id: "gpt-6-luna" };
    const previous = { model: fast.id, effort: "low", request: "Prove it" };
    const roster = parseModelRegistry(JSON.stringify([fast, general]));
    for (const ctx of [{}, { previous }, { previous, regenerate: true }]) {
      decisions({ task: "reasoning", depth: "deep", follow: 0.95 });
      expect(await route(ctx, roster)).toMatchObject({ model: general.id, reasoning: "regenerate" in ctx ? "max" : "high" });
    }
    decisions({ task: "reasoning", depth: "deep" });
    const another = parseModelRegistry(JSON.stringify([fast, general, { id: "gemini-4-hydrogen", autoRole: "fast" }]));
    expect(await route({}, another)).toMatchObject({ model: "gemini-4-hydrogen", reasoning: "high" });
    decisions({ task: "reasoning", depth: "deep" });
    const limited = parseModelRegistry(JSON.stringify([fast, { ...general, reasoningEfforts: ["medium"] }]));
    expect(await route({}, limited)).toMatchObject({ model: general.id, reasoning: "medium" });
  });

  it("returns immediately on 503 even if the error body hangs during cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }));
    expect(await route()).toMatchObject({ model: "gpt-6-luna", reasoning: "medium" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["headers", "body"])("bounds waits even if the transport ignores cancellation at %s", async phase => {
    const timer = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    const hang = () => {
      queueMicrotask(() => timer.abort());
      return new Promise<never>(() => {});
    };
    fetchMock.mockImplementationOnce(phase === "headers" ? hang : async () => ({ ok: true, json: hang }));
    expect(await route({ previous })).toMatchObject({ model: previous.model, reasoning: "xhigh" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("respects explicitly assigned versioned entries and cross-provider xhigh retries", async () => {
    const custom = { ...BUILTIN_REGISTRY.options.find(m => m.provider === "openai"), id: "next", upstreamModel: "next-v2" };
    const roster = parseModelRegistry(JSON.stringify([custom,
      { id: "claude-haiku-5-5", upstreamModel: "writer-v2", autoRole: "writing" }, { id: "deepseek-flash" },
    ]));
    decisions();
    expect(await route({}, roster)).toMatchObject({ model: "next", reasoning: "medium" });
    decisions({ task: "writing" });
    expect((await route({}, roster)).upstreamModel).toBe("writer-v2");
    const capped = parseModelRegistry(JSON.stringify([{ id: "gemini-4-hydrogen" }, { id: "gemini-4-neon" },
      { id: "gpt-6-luna", reasoningEfforts: ["medium", "high", "xhigh"] }]));
    decisions();
    expect(await route({ previous, regenerate: true }, capped)).toMatchObject({ model: "gpt-6-luna", reasoning: "xhigh" });
  });

  it("does not inherit top effort on a clear topic change with uncertain task or depth", async () => {
    decisions({ task: "direct", depth: "light", follow: 0.01 }, 0.54, 0.95);
    expect(await route({ previous, message: "hi" })).toMatchObject({ model: "gpt-6-luna", reasoning: "low" });
    decisions({ task: "reasoning", depth: "light", follow: 0.01 }, 0.95, 0.574);
    expect(await route({ previous })).toMatchObject({ model: "deepseek-flash", reasoning: "high" });
  });

  it("releases late response streams after the caller has left", async () => {
    const controller = new AbortController();
    const late = Promise.withResolvers<Response>();
    const cancel = vi.fn();
    fetchMock.mockReturnValueOnce(late.promise);
    const pending = selectModel(BUILTIN_REGISTRY, AUTO_MODEL, { work: "chat", message: "test" }, controller.signal);
    controller.abort();
    await pending;
    late.resolve(new Response(new ReadableStream({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("keeps the previous real model on timeout with no retry", async () => {
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    fetchMock.mockImplementationOnce((_, init) => {
      timer.abort();
      init.signal.throwIfAborted();
    });
    expect(await route({ previous })).toMatchObject({ model: previous.model, reasoning: "xhigh" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledWith(650);
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"outcome":"timeout"'));
  });
});

it("scores passages together by index, rejecting missing or out-of-range scores and respecting cancellation", async () => {
  const candidates = [{ title: "1", text: "x".repeat(5000) }, { title: "2", text: "y" }];
  decisions({ p0: 0.3, p1: 3 });
  const scores = await rankContext("what", candidates);
  expect(scores?.[0]).toBeCloseTo(0.1);
  expect(scores?.[1]).toBe(1);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).input.length).toBeLessThan(1700);
  decisions({ p0: 5 });
  expect(await rankContext("what", candidates)).toBeNull();
  expect(await rankContext("what", candidates, AbortSignal.abort())).toBeNull();
  expect(await rankContext("what", candidates.slice(1))).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
