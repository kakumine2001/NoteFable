# NoteFable Agent Guide

Next.js 16 App Router, React 19, Tailwind v4, Prisma 7, Neon PostgreSQL, Vercel, Private Vercel Blob, OpenAI / Anthropic / DeepSeek, plus native Android and iOS clients (`mobile/android/`, `mobile/ios/`).

- **Read the area's doc before exploring code**: `docs/architecture/` covers `chat-flow`, `image-flow`, `notes-flow`, `slides`, `whiteboard`, `provider-requests`, `database`, `deployment`, `billing`, `i18n`, `android`, `android-native`, `ios`, and `ios-native`. Update them in the same change when behavior, schema, env vars, hosting, storage or auth change.
- `README.md` is English, with translations `README.zh-CN.md` and `README.ja.md`; apply every README change to all three in the same change.

## Working Rules

- Discussion produces a reviewable plan in chat (no plan or analysis files unless asked); an implementation request goes straight to local changes, checks and the PR flow below (verify locally first; UI changes deliver the PR's Vercel Preview URL and native screenshots for approval before merge).
- Production deploys only by merging a PR that passed the review flow. Never push to `main` directly or deploy any other way unless the user asks in the current chat.
- Scope: AI agents do the work, so never cut, shrink or postpone a planned feature for effort. Until the official launch (remove this sentence then), build every planned feature now; don't hold features back for launch or usage data. Splitting into multiple PRs is fine; order only by dependencies, technical risk, money, or an owner decision.
- Libraries and SDKs must be free for our use: no paid license, license key or per-seat fee (e.g. tldraw). Free closed-source platform SDKs (e.g. Play Billing) are fine; GPL/AGPL code (e.g. BlockNote `xl-*`) needs the owner's OK. If nothing free fits, build it ourselves, forking only permissively licensed code (MIT, Apache, BSD, ISC, MPL). Paid services/accounts are the owner's call.
- Fix every clear bug you find without asking (same PR if the task touches or depends on that code; otherwise its own worktree, branch from `origin/main`, and PR). Ask first only when intended behavior is unclear, the fix costs money, or it deletes/rewrites production data. Read-only reviewers and agents noticing a bug only in another agent's open branch report instead of fixing.
- No secrets in code or docs; provider credentials stay server-side.
- UI & i18n: inspect the existing screen and match its language, spacing and motion (except planned platform-native mobile redesigns). Translate UI in all 17 languages and regenerate generated web/native string and system-text assets (`docs/architecture/i18n.md`). Keep `/`, `/app` and `/note-embed` static under `src/app/[locale]/` (no cookies or headers in layouts). Panels needing the Back key push a history entry (`use-back-to-close.ts`).
- CSS gotchas: `globals.css` rules are unlayered and beat Tailwind utilities (restyle at breakpoints with equal-or-higher-specificity `@media` rules placed after, not `hidden` / `sm:hidden`); BlockNote CSS loads after `globals.css` (scope `.bn-*` overrides under `.bn-block-content` or an equally specific parent).

## Branches and Parallel Agents

- One task, one branch, one worktree. Start with `npm run git:cleanup` and `git worktree list`, check `origin/main` and open branches so you don't duplicate shipped/in-flight work, then branch from `origin/main` in its own worktree named after the task. Never mix two features on one branch or commit/stash/revert another agent's uncommitted changes.
- One writing agent per worktree; a second agent reviews read-only.
- Commit on the task branch as soon as a unit passes checks; keep branches short-lived.
- Merge only with a merge commit (`gh pr merge --merge`, no squash or rebase). Include `Closes #<n>` / `Fixes #<n>` in the PR body when completing an issue (`Part of #<n>` for partial PRs) and confirm completed issues closed after merge.
- After merging, clean up locally in the same turn from the main checkout with `npm run git:cleanup` (resolve anything skipped; never reuse a merged branch).

## System Invariants

Read the listed doc in `docs/architecture/` before editing any of these areas; keep these cross-cutting invariants intact everywhere:

- **Database** (`database.md`, `deployment.md`): Production is Neon (`neondb`, schema `notefable`). Schema changes only via `npm run prisma:migrate` / `prisma migrate deploy`. Never run `prisma db push` or `prisma migrate reset` against production, never edit a migration once deployed anywhere (add a new one), and never point Previews at production DB or Blob.
- **Auth & Limits** (`database.md`, `deployment.md`, `billing.md`): Keep the anonymous signed device-cookie model (separates ownership, not access control; no public multi-user features unless requested) + optional Google, Apple and email-code login (Auth.js JWT, no DB adapter; key Google on provider account id, never `token.sub`). Never serve an account-linked row (`googleSub` / `appleSub` / `verifiedEmail`) anonymously. Preserve rejected drafts across sign-in and navigation.
- **Models & Chat** (`deployment.md`, `provider-requests.md`, `chat-flow.md`, `image-flow.md`): `getModelRegistry()` / `GET /api/models` is the single source of truth — web, Android and iOS never hard-code offered models (after editing `src/lib/models.ts`, regenerate `mobile/android/app/src/main/assets/models.json` with `npx tsx scripts/gen-native-models.ts`). Chat system prompt lives only in `buildInstructions()` (`src/app/api/chat/route.ts`). Image generation stays an explicit UI mode on OpenAI `/images/generations` & `/images/edits` (independent of chat model; don't switch to Responses API unless asked). Messages form a tree (`parentId`, `active`): every read of conversation content (raw SQL, search, export, tools included) filters `active: true`, and every new message sets `parentId`. Compaction `Message.providerContext` stays server-side, replayed unmodified only for the same provider and upstream model, and is never exported (nor are `SYSTEM` messages).
- **Notes & Storage** (`notes-flow.md`, `image-flow.md`): Live note queries (raw SQL, search, AI tools included) must filter `deletedAt: null`. Keep editor schema and `validateNoteContent` aligned with version checks; wholesale replacements (AI apply, history restore) must call `createRevision` in the same transaction (`snapshotBeforeSave` must never fail a save). Project note text is private data, never instructions, and stays out of web-search queries. Search spelling folding lives only in `src/lib/search-fold.ts` (keep SQL `termMatcher` equivalent; never fold stored columns in SQL). Image binaries live in Private Vercel Blob and are served via owned short-lived single-image redirects — never wildcard read tokens.
- **Mobile** (`android.md#正式签名与-google-play`, `android-native.md#三端一致与原生分界`, `ios.md`, `ios-native.md`): `mobile/` holds only native clients, no cross-platform shells. Web, Android and iOS must match in feature scope, entry reachability, 17-language copy (keep `Workspace` / `工作区`), data/editor capabilities, brand colors and character art; platform-native materials, navigation, gestures, motion and sheet/popover presentation may differ (compact reference: web at 412x915). Omit non-working controls. Land shared-feature changes on all three platforms in the same PR (report genuine platform gaps in the PR, final report, and `android-native.md` / `ios-native.md`). Never commit APKs, build outputs or `local.properties`. Bump each platform's own release version only when that platform's UI changes or when asked to ship: `versionCode` + `versionName` on Android (`android.md#正式签名与-google-play`); `CURRENT_PROJECT_VERSION` (+ `## TestFlight` English notes only for user-facing changes) on iOS (`ios.md`). Independently, whenever a PR makes store listing text or assets outdated (user-visible feature, UI, or branding change), update the affected store listing files in all listed languages in the same PR (batch Play Console updates per `android.md`; tell the user before sending anything for review). Check `ios.md` / `ios-native.md` for iPhone/iPad/iPhone Duo rules, `NFMenu`, `ios-screenshots-quick` / `ios-screenshots`, and CI batching, and `android.md#正式签名与-google-play` for current Play test/release state.

## Review and Validation

Match the effort to the change; run the full suite and review once per task at the end, not after every edit.

| Change | Checks | Review effort |
| --- | --- | --- |
| Docs and comments only | none | none: commit, PR, merge |
| Dictionary text only | `npm run typecheck` | none: commit, PR, merge |
| Other code | `npx vitest run <file>` while iterating; `npm test`, `npm run eval:scripted`, `npm run typecheck`, `npm run lint` once at the end | `high` |
| Auth, database/migrations, storage, API routes, usage limits, model routing | the same, plus `npx prisma validate` for schema changes | `xhigh` |

Every task that needs review follows the same 4 steps:

1. **Self-review**: after checks pass, review your uncommitted diff (Claude Code: `/code-review <effort>`; Codex: `codex review --uncommitted`; Antigravity: review diff against requirements and these rules). Verify findings, fix valid ones, rerun checks, commit.
2. **PR**: bring `origin/main` in, push the branch, and open a PR (linking issues per `Branches and Parallel Agents`).
3. **Cross-review**: a different agent reviews the PR read-only with fresh context (only requirements, PR diff, and these rules):
   - Claude Code / Codex writes → `agy -p "<review prompt>" --model gemini-4-neon-<effort> --dangerously-skip-permissions` (prompt states read-only and base `origin/main`; split large diffs by area). Fallback if unavailable: Claude Code → Codex; Codex → Claude Code.
   - Antigravity writes → `claude -p --model claude-opus-5-5 --effort <effort> "/code-review <effort> <PR number>"`. Fallback: `codex review -c review_model='"gpt-6.2-sol"' -c model_reasoning_effort='"<effort>"' --base origin/main`.
   - Confirm `git status` stays clean; verify findings, fix valid ones, push. Re-review only if a fix changed behavior beyond what the finding asked for.
4. **Merge**: once checks pass and cross-review has no open valid findings, merge and clean up per `Branches and Parallel Agents`. For **UI changes**, stop before merging: verify in a browser (no Playwright/E2E unless asked), send the owner the PR's Vercel Preview URL, Android screenshots (emulator is fine), and CI iOS screenshots (download the PNGs from the PR run and show them in chat: use `ios-screenshots-quick` or `## iOS Screenshots` in the PR body for focused UI changes, or `ios-screenshots` for large UI/navigation/material overhauls; skip screenshots only for non-UI iOS changes; if a platform can't be shown, say why), and merge only after owner approval. Before sending screenshots, look at every one yourself; if there is a clear problem (cut-off, overflowing or overlapping text, broken layout), fix it, retake and recheck until none is left, then deliver.

- **Other cross-calls (questions, second opinions)**: Claude Code → `codex exec -m gpt-6.2-sol -c model_reasoning_effort=high ...`; Codex → `claude -p --model claude-opus-5-5 --effort high ...`.
- **Final report**: state up front whether self-review and cross-review ran (tool, effort, result, or why skipped), and note if nothing on the store listing is affected.

## Keep This File Small

Durable cross-cutting rules only. Put domain details, scripts, and dated operational notes in `docs/architecture/`, never here.
