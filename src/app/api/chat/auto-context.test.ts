import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureText } from "@/lib/failure-text";
import { UPSTREAM_ERROR_SENTENCES } from "@/lib/upstream-fetch";
import { chatRouteContext } from "./auto-context";

const db = vi.hoisted(() => ({ findMany: vi.fn(), findFirst: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { message: db } }));

const ctx = { work: "chat" as const, message: "Why?" };
const prompt = { id: "u", role: "USER", content: "earlier question", notes: [], attachments: [] };
const answer = { id: "a", parentId: "u", role: "ASSISTANT", content: "private reply", model: "gpt-6-luna", reasoningEffort: "HIGH" };

describe("Auto routing context", () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it("only includes the matched previous request and concrete choice from the current branch", async () => {
    db.findMany.mockResolvedValue([answer, { ...prompt, id: "other", content: "unrelated" }, prompt]);
    const value = await chatRouteContext(ctx, "s", "", "");
    expect(value?.previous).toEqual({ model: answer.model, effort: "HIGH", request: prompt.content });
    expect(db.findMany.mock.calls[0][0].where).toEqual({ sessionId: "s", active: true, role: { in: ["USER", "ASSISTANT"] } });
    expect(db.findMany.mock.calls[0][0].select).not.toHaveProperty("providerContext");
    expect(JSON.stringify(value)).not.toMatch(/unrelated|private reply/);
  });

  it.each([UPSTREAM_ERROR_SENTENCES.refusal, "Claude response stopped: refusal. Please retry."])("excludes a verified refusal and its request: %s", async detail => {
    const activity = JSON.stringify([{ id: "f", kind: "failure", offset: 0, detail }]);
    db.findMany.mockResolvedValueOnce([{ ...answer, activity, content: failureText(detail) }, prompt]);
    expect(await chatRouteContext(ctx, "s", "", "")).toEqual({ ...ctx, failedModel: answer.model });
    db.findMany.mockResolvedValueOnce([{ ...answer, activity }, prompt]);
    expect((await chatRouteContext(ctx, "s", "", ""))?.previous?.request).toBe(prompt.content);
  });

  it("does not borrow a stale model after an unanswered prompt, generated image, or service failure", async () => {
    db.findMany.mockResolvedValueOnce([{ ...prompt, id: "newer" }, { ...answer, parentId: null }, prompt]);
    expect(await chatRouteContext(ctx, "s", "", "")).toEqual(ctx);
    db.findMany.mockResolvedValueOnce([{ ...answer, content: "" }, prompt]);
    expect(await chatRouteContext(ctx, "s", "", "")).toEqual(ctx);
    const detail = "Service unavailable";
    const activity = JSON.stringify([{ id: "failure", kind: "failure", offset: 0, detail }]);
    db.findMany.mockResolvedValueOnce([{ ...answer, activity, content: failureText(detail) }, prompt]);
    expect(await chatRouteContext(ctx, "s", "", "")).toEqual({ ...ctx, failedModel: answer.model });
  });

  it.each(["edit", "regenerate"])("resolves a short follow-up against its actual ancestor for %s", async action => {
    const regen = action === "regenerate";
    if (regen) db.findFirst.mockResolvedValueOnce(answer);
    db.findFirst.mockResolvedValueOnce({ ...prompt, content: "Why?", parentId: "older-answer" })
      .mockResolvedValueOnce({ ...answer, id: "older-answer", parentId: "older-user", model: "different" })
      .mockResolvedValueOnce({ content: "Explain a proof." });
    const value = await chatRouteContext(ctx, "s", regen ? "" : "u", regen ? "a" : "");
    expect(value?.previous).toEqual({ request: "Explain a proof.", model: regen ? answer.model : "different", effort: "HIGH" });
    expect(db.findFirst.mock.calls.every(([args]) => args.where.sessionId === "s" && args.where.active === true)).toBe(true);
  });

  it("uses the original prompt, attachment counts and previous answer only when regenerating", async () => {
    db.findFirst.mockResolvedValueOnce(answer).mockResolvedValueOnce({
      ...prompt, attachments: [{ imageStoragePath: "private" }, { imageStoragePath: null }], notes: [{ noteId: "n" }],
    });
    const value = await chatRouteContext(ctx, "s", "", "a");
    expect(value).toEqual({
      work: "chat", message: prompt.content, imageCount: 1, fileCount: 1, pageCount: 1,
      previous: { model: answer.model, effort: "HIGH", request: "" }, regenerate: true,
    });
    expect(db.findMany).not.toHaveBeenCalled();
    expect(db.findFirst.mock.calls.map(([args]) => args.where)).toEqual([
      { sessionId: "s", active: true, id: "a", role: "ASSISTANT" },
      { sessionId: "s", active: true, id: "u", role: "USER" },
    ]);
  });
});
