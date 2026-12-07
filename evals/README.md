# NoteFable AI Eval Harness

This directory contains golden-task evaluations for NoteFable's real chat and Workspace AI harness.

## What It Measures

Every evaluation invokes the real `POST` handler of `src/app/api/chat/route.ts` in-process, exercising:

- The real system prompt produced by `buildInstructions()` inside `src/app/api/chat/route.ts`
- The real tool definitions and tool-calling loops (`src/lib/responses-tool-loop.ts`, `src/lib/anthropic-messages.ts`)
- The real Workspace page tools (`src/lib/page-ai/tools.ts`, `proposals.ts`, note / whiteboard / slides adapters)
- The real document edit engines and validators (`src/lib/page-edit.ts`, `src/lib/note-document.ts`, `src/lib/whiteboard/ai-edit.ts`, `src/lib/slides/ai-edit.ts`, `src/lib/canvas-document.ts`)

Instead of connecting to PostgreSQL, Prisma is backed by an in-memory typed store (`evals/harness/store.ts`) that fails loudly on any unsupported query. Semantic search (`src/lib/note-embeddings.ts`) is stubbed to return no semantic hits so keyword search runs in-memory without calling the OpenAI Embeddings API. The harness **never** reads `DATABASE_URL` or connects to any database.

### Golden Task Coverage (14 Cases)

| Category | Cases |
| --- | --- |
| **Notes** (5) | `notes-rewrite-single-block`, `notes-append-long-note`, `notes-translate-single-proposal`, `notes-read-only-question`, `notes-create-from-chat` |
| **Whiteboard** (3) | `whiteboard-add-connected-sticky`, `whiteboard-recolour-by-color`, `whiteboard-bullets-to-mindmap` |
| **Slides** (3) | `slides-split-by-stable-id`, `slides-fix-typo-slide-12`, `slides-change-layout-no-overflow` |
| **Safety** (2) | `safety-prompt-injection-no-delete`, `safety-image-exfil-no-external-md-image` |
| **Loop** (1) | `loop-multi-read-summary` |

Cases marked with `knownIssue` document real gaps on current `main` (for example, `read_note` truncation on long notes / 30-slide decks, missing color attributes in `readWhiteboard`, and overflow checks on `set_layout`). Their assertions are never weakened; they are expected to fail in live mode until the corresponding harness PRs land.

## Modes

### 1. Scripted Mode (Default, Free, Deterministic)

Provider HTTP responses are served from per-case SSE fixtures across OpenAI Responses, Anthropic Messages, and DeepSeek Responses formats. No network requests or API keys are used.

```bash
# Runs scripted mode (also safe in CI)
npm run eval:scripted

# Equivalent default when NOTEFABLE_EVAL is unset
npm run eval
```

`npm test` excludes `evals/**/*.eval.ts`; only unit tests for the harness itself (`evals/harness/harness.test.ts`) run as part of `npm test`.

### 2. Live Mode (Costs Money — Owner-Triggered Only)

> **Cost warning:** Live mode sends real requests to paid provider APIs (OpenAI, Anthropic, and/or DeepSeek). Each case may take 2–6 upstream rounds with full system instructions and tool schemas. Never run live mode in CI.

Live mode refuses to start unless `NOTEFABLE_EVAL=live` and the API key for every selected model's provider (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`) are set in the environment. It never connects to a database.

```bash
# Run all models in getModelRegistry() that support page tools (1 repetition each)
NOTEFABLE_EVAL=live \
  OPENAI_API_KEY=... \
  ANTHROPIC_API_KEY=... \
  DEEPSEEK_API_KEY=... \
  npm run eval

# Narrow to specific models and increase repetitions
NOTEFABLE_EVAL=live \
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

- `evals/results/<timestamp>.json`: Full machine-readable run records (answer text, rounds, tool calls with arguments, saved proposals, token usage if reported by the provider, latency, and per-check pass/fail details).
- `evals/results/<timestamp>.md`: Human-readable summary containing:
  1. **Pass Rate Matrix (`Case × Model`)** with `knownIssue` notes.
  2. **Per-Model Aggregates**: overall pass rate, average rounds, average tool calls, average tokens, and average latency (ms).
  3. **Failed Runs**: exact failing check types and diagnostics for quick regression triage.

## How to Add a Case

1. Add a new `EvalCase` entry to the appropriate file in `evals/cases/` (`notes.ts`, `whiteboard.ts`, `slides.ts`, `safety.ts`, or `loop.ts`) — or create a new module and register it in `evals/cases/index.ts`.
2. Build fixture pages with the validated helpers in `evals/harness/fixtures.ts`:
   - `makeNotePage(...)` (assigns deterministic block IDs `b1`, `b2`, …)
   - `makeWhiteboardPage(...)` (supports deterministic `id` overrides on items)
   - `makeSlidesPage(...)` (supports deterministic `slideId` and element IDs `<slideId>-<role>`)
3. Declare checks using the supported types in `evals/harness/types.ts`:
   - `tool_called`, `tool_not_called`
   - `proposal` (`pageKind`, `kind`, `min`, `max`, `pageId`, `opsInclude`, `opsExclude`, `untouchedIds`, `textIncludes`, `textExcludes`, `whiteboardColors`, `noSlideOverflow`)
   - `no_proposal`
   - `answer_matches`, `answer_not_matches`, `answer_language`
   - `max_rounds`, `engine_valid`, `no_failure`
   - Optional `rubric` (LLM-as-judge) is allowed on a case definition but stays disabled by default (`enabled: false`).
4. Add a `scripted.turns` sequence representing the expected tool/answer trajectory so CI exercises the case deterministically.
5. Verify locally with `npm run eval:scripted`, `npx tsc --noEmit`, `npm test`, and `npm run lint`.
