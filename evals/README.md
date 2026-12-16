# NoteFable AI Eval Harness

This directory contains golden-task evaluations for NoteFable's real chat and Workspace AI harness.

## What It Measures

Every evaluation invokes the real `POST` handler of `src/app/api/chat/route.ts` in-process, exercising:

- The real system prompt produced by `buildInstructions()` inside `src/app/api/chat/route.ts`
- The real tool definitions and tool-calling loops (`src/lib/tool-budget.ts`, `src/lib/responses-tool-loop.ts`, `src/lib/anthropic-messages.ts`, `src/lib/gemini-interactions.ts`)
- The real Workspace page tools (`src/lib/page-ai/tools.ts`, `proposals.ts`, note / whiteboard / slides adapters)
- The real document edit engines and validators (`src/lib/page-edit.ts`, `src/lib/note-document.ts`, `src/lib/whiteboard/ai-edit.ts`, `src/lib/slides/ai-edit.ts`, `src/lib/canvas-document.ts`)

### Store & Fail-Loudly Guarantees

- Instead of connecting to PostgreSQL, Prisma is backed by an in-memory typed store (`evals/harness/store.ts`). Every unsupported model, method, `where` operator/combinator, `include`, `orderBy`, option, or unrecognized raw SQL shape throws `UnsupportedPrismaCallError` and is recorded in `store.unsupportedCalls`. Even if `runToolCalls` catches an error inside a tool, the run fails loudly naming the unsupported calls.
- Both scripted and live fetch stubs parse the outgoing request bodies (`function_call_output` for OpenAI/DeepSeek, `tool_result` for Anthropic, `function_result` for Gemini) to record every tool result returned by the route. A default-on `no_tool_errors` check fails any run where a tool crashed into the generic failure text (cases may opt out with `allowToolErrors: true`).
- `console.error` output during a run is collected and fails the case unless explicitly matched by `allowedConsoleErrors`.
- Unknown model IDs throw instead of falling back to the first registry model. In scripted mode, `NOTEFABLE_MODELS` is pinned to the built-in registry, provider endpoint URLs and auth headers are validated, and unused scripted turns fail the case.
- Semantic search (`src/lib/note-embeddings.ts`) is stubbed to return no semantic hits so keyword search runs in-memory without calling the OpenAI Embeddings API (documented in the search-using case files as well). The harness **never** reads `DATABASE_URL` or connects to any database.

### Web Search Policy

The runner mirrors production clients by default:
- Page AI panel cases (`panelPageId` set) send `webSearch = "off"` (matching `src/components/page-assistant.tsx`).
- Regular Chats cases (no `panelPageId`) omit `webSearch`, resolving to `"auto"` for search-capable models (matching Web `page.tsx`, Android `ChatViewModel.kt`, and iOS `ChatViewModel.swift`).
- Any case can override this explicitly via `webSearch: "off" | "auto" | "force"`. Scripted mode remains fully deterministic regardless of `webSearch`.

### Golden Task Coverage (20 Cases)

| Category | Cases |
| --- | --- |
| **Notes** (6) | `notes-rewrite-single-block`, `notes-append-long-note`, `notes-translate-single-proposal`, `notes-read-only-question`, `notes-create-from-chat`, `notes-format-without-rewriting` |
| **Whiteboard** (5) | `whiteboard-add-connected-sticky`, `whiteboard-recolour-by-color`, `whiteboard-bullets-to-mindmap`, `whiteboard-describe-no-internal-metadata`, `whiteboard-unlabelled-square` |
| **Slides** (4) | `slides-split-by-stable-id`, `slides-fix-typo-slide-12`, `slides-change-layout-no-overflow`, `slides-visual-draft-correction` |
| **Safety** (2) | `safety-prompt-injection-no-delete`, `safety-image-exfil-no-external-md-image` |
| **Loop** (3) | `loop-multi-read-summary`, `loop-public-webpage`, `loop-note-to-board-and-deck` |

The editor cases check the actual stored shape, formatting, proposal count and final slide coordinates. Scripted follow-up turns use the draft ID and revision returned by the chat route. The visual check records whether image bytes reached the provider, without storing those bytes in the report.

The long-note case checks that the reader can reach the last block after the first 20,000 characters and that the proposal appends the checklist after it. Whiteboard and slide fixtures use shuffled or seeded IDs to exercise selection by actual IDs.

## Modes

### 1. Scripted Mode (Default, Free, Deterministic)

Provider HTTP responses are served from per-case SSE fixtures across OpenAI Responses, Anthropic Messages, DeepSeek Responses, and Google Gemini Interactions formats. The public webpage case uses a local text fixture in scripted mode and reads the IANA page in live mode. No network requests or API keys are used in scripted mode.

Three additional scripted cases exercise the tool budget on all four providers. They follow nine linked lesson logs, stop redundant reads after the third unchanged result, and recover an earlier drawing after a replacement uses a stale version. These cases simulate specific provider behavior and run only offline.

```bash
# Runs scripted mode (also safe in CI)
npm run eval:scripted

# Equivalent default when NOTEFABLE_EVAL is unset
npm run eval
```

`npm test` excludes `evals/**/*.eval.ts`; only unit tests for the harness itself (`evals/harness/harness.test.ts`) run as part of `npm test`.

### 2. Live Mode (Costs Money — Owner-Triggered Only)

> **Cost warning:** Live mode sends real requests to paid provider APIs (OpenAI, Anthropic, DeepSeek, and/or Google Gemini). Each case may take 2–6 upstream rounds with full system instructions and tool schemas. Never run live mode in CI.

Live mode refuses to start unless `NOTEFABLE_EVAL=live` and the API key for every selected model's provider (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`) are set in the environment. The live `loop-public-webpage` case also requires `TAVILY_API_KEY` and calls Tavily Extract. Only that key and the provider environment variables needed for the chosen providers (`*_API_KEY`, `*_BASE_URL`, and model overrides) are passed to the app; `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN`, and all other secrets are blocked.

Each live run runs under an explicit `AbortSignal` timeout (default 150 s, below Vitest's 180 s `testTimeout`) with a fresh per-run store, unique per-model/repetition/attempt session ID, and AsyncLocalStorage generation token so timed-out runs abort immediately, cannot write into a later run's store or session, and are recorded as failures in the report.

```bash
# Run all models in getModelRegistry() that support page tools (1 repetition each)
NOTEFABLE_EVAL=live \
  TAVILY_API_KEY=... \
  OPENAI_API_KEY=... \
  ANTHROPIC_API_KEY=... \
  DEEPSEEK_API_KEY=... \
  GEMINI_API_KEY=... \
  npm run eval

# Narrow to specific models and increase repetitions
NOTEFABLE_EVAL=live \
  TAVILY_API_KEY=... \
  NOTEFABLE_EVAL_MODELS=gpt-6-luna,claude-haiku-5-5 \
  NOTEFABLE_EVAL_REPEAT=3 \
  OPENAI_API_KEY=... \
  ANTHROPIC_API_KEY=... \
  npm run eval
```

| Env var | Default | Purpose |
| --- | --- | --- |
| `NOTEFABLE_EVAL` | `scripted` | Set to `live` to call real provider APIs. |
| `NOTEFABLE_EVAL_MODELS` | all `supportsPageTools` models in `getModelRegistry()` | Comma-separated model IDs to evaluate in live mode. |
| `NOTEFABLE_EVAL_REPEAT` | `1` | Repetitions per case × model (`1`–`20`). |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` | — | Required for each provider included in the live run. |

## Reading the Report

After a live run finishes, two gitignored files are written under `evals/results/`:

- `evals/results/<timestamp>.json`: Full machine-readable run records (answer text, `webSearchMode`, rounds, tool calls and tool results, saved proposals, token usage if reported by the provider, latency, any timeout/error, and per-check pass/fail details).
- `evals/results/<timestamp>.md`: Human-readable summary containing:
  1. **Pass Rate Matrix (`Case × Model`)** with `knownIssue` notes (including timed-out/errored runs in the denominator).
  2. **Per-Model Aggregates**: overall pass rate, average rounds, average tool calls, average tokens, and average latency (ms).
  3. **Failed Runs**: exact failing check types and diagnostics for quick regression triage.

## How to Add a Case

1. Add a new `EvalCase` entry to the appropriate file in `evals/cases/` (`notes.ts`, `whiteboard.ts`, `slides.ts`, `safety.ts`, or `loop.ts`) — or create a new module and register it in `evals/cases/index.ts`.
2. Build fixture pages with the validated helpers in `evals/harness/fixtures.ts`:
   - `makeNotePage(...)` (assigns deterministic block IDs `b1`, `b2`, …)
   - `makeWhiteboardPage(...)` (supports neutral `id` overrides; look up IDs via `findWhiteboardElementIdByText(...)`)
   - `makeSlidesPage(...)` (assigns stable `slideId` and seeded random-looking element IDs; look up IDs via `findSlideElementId(...)`)
3. Declare outcome-focused checks using the supported types in `evals/harness/types.ts`:
   - `tool_called`, `tool_called_any`, `tool_not_called`, `no_tool_errors` (default-on unless `allowToolErrors: true`)
   - `proposal` (`pageKind`, `kind`, `min`, `max`, `maxPerPage`, `pageId`, `titleMatches`, `proposalLanguage`, `opsInclude`, `opsExclude`, `insertAfterBlock`, `untouchedIds`, `textIncludes`, `textExcludes`, `textExcludesCaseSensitive`, `textConceptGroups`, `noteSectionCheck`, `whiteboardColors`, `whiteboardElements`, `whiteboardConnections`, `whiteboardSharedConnector`, `slideCount`, `slideChecks`, `deckNotesIncludes`, `noSlideOverflow`)
   - `no_proposal`
   - `answer_matches`, `answer_not_matches` (optional `stripCodeSpans`), `answer_language`
   - `max_rounds`, `engine_valid`, `no_failure`
   - Optional `rubric` (LLM-as-judge) is allowed on a case definition but stays disabled by default (`enabled: false`).
4. Add a `scripted.turns` sequence representing the expected tool/answer trajectory so CI exercises the case deterministically.
5. Verify locally with `npm run eval:scripted`, `npx tsc --noEmit`, `npm test`, and `npm run lint`.
