import { describe, expect, it } from "vitest";
import { MAX_WEB_SEARCHES_PER_REQUEST, type ToolDefinition } from "@/lib/chat-tools";
import { buildOpenAIResponsesRequest } from "./providers";

const sampleTool: ToolDefinition = {
  name: "read_note",
  description: "Read a note",
  parameters: { type: "object", properties: { noteId: { type: "string" } }, required: ["noteId"], additionalProperties: false },
};

describe("buildOpenAIResponsesRequest", () => {
  it("builds a basic request with compaction, reasoning summary, and web search auto", () => {
    const body = buildOpenAIResponsesRequest({
      model: "gpt-6-luna",
      instructions: "Be helpful.",
      input: [{ role: "user", content: "hi" }],
      restoredItems: [{ type: "compaction", encrypted_content: "abc" }],
      supportsCompaction: true,
      reasoning: "medium",
      webSearchMode: "auto",
      pageTools: [sampleTool],
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(body).toEqual({
      model: "gpt-6-luna",
      instructions: "Be helpful.",
      input: [{ type: "compaction", encrypted_content: "abc" }, { role: "user", content: "hi" }],
      context_management: [{ type: "compaction" }],
      reasoning: { effort: "medium", summary: "auto" },
      safety_identifier: "user-1",
      prompt_cache_key: "session-1",
      include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
      tools: [
        { type: "web_search" },
        { type: "function", name: "read_note", description: "Read a note", parameters: sampleTool.parameters, strict: true },
      ],
      max_tool_calls: MAX_WEB_SEARCHES_PER_REQUEST,
      tool_choice: "auto",
      store: false,
      stream: true,
    });
  });

  it("omits reasoning summary on none, omits compaction when unsupported, and omits tools when web search is off and no page tools exist", () => {
    const body = buildOpenAIResponsesRequest({
      model: "gpt-6-luna",
      instructions: "sys",
      input: [{ role: "user", content: "hi" }],
      restoredItems: [],
      supportsCompaction: false,
      reasoning: "none",
      webSearchMode: "off",
      pageTools: [],
      userId: "u",
      sessionId: "s",
    });

    expect(body.context_management).toBeUndefined();
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.max_tool_calls).toBeUndefined();
  });

  it("uses allowed_tools when web search is forced alongside page tools, and required when no page tools exist", () => {
    const withPageTools = buildOpenAIResponsesRequest({
      model: "gpt-6-luna",
      instructions: "sys",
      input: [{ role: "user", content: "hi" }],
      restoredItems: [],
      supportsCompaction: true,
      reasoning: "low",
      webSearchMode: "force",
      pageTools: [sampleTool],
      userId: "u",
      sessionId: "s",
    });
    expect(withPageTools.tool_choice).toEqual({
      type: "allowed_tools",
      mode: "required",
      tools: [{ type: "web_search" }],
    });

    const withoutPageTools = buildOpenAIResponsesRequest({
      model: "gpt-6-luna",
      instructions: "sys",
      input: [{ role: "user", content: "hi" }],
      restoredItems: [],
      supportsCompaction: true,
      reasoning: "low",
      webSearchMode: "force",
      pageTools: [],
      userId: "u",
      sessionId: "s",
    });
    expect(withoutPageTools.tool_choice).toBe("required");
  });
});
