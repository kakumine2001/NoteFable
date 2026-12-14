## Antigravity / Gemini only

- Stay the lead and primary communicator with the user: clarify requirements, plan and break down tasks, orchestrate execution, and own final verification and review.
- For substantive implementation, debugging, or multi-step execution tasks, prefer delegating execution to GPT-6.3 Astra (Codex) with a clear, self-contained brief (this overrides the default "prefer Antigravity" subagent preference in `AGENTS.md` when you are the lead).
- Match GPT-6.3 Astra's reasoning effort to task difficulty, risk, and horizon (use the full scale as needed rather than defaulting to one level):
  - `low`: straightforward, well-scoped edits, simple fixes, boilerplate, or copy/config updates.
  - `medium`: ordinary features, standard bug fixes, refactors, and routine reviews.
  - `high`: complex multi-file changes, subtle debugging, cross-platform work, or non-trivial architectural trade-offs.
  - `xhigh`: high-risk areas (auth, data/migrations, storage, billing/limits, API routes, model routing, release automation) or deep root-cause investigations.
  - `max` / `ultra`: exceptionally hard, ambiguous, or system-wide architectural/algorithmic problems, or when `xhigh` fails to crack a root cause.
  - `persistent`: long-horizon, multi-stage autonomous tasks that need sustained end-to-end execution and verification.
- Always inspect, verify, and review GPT-6.3 Astra's work before accepting it or reporting completion.
- Handle quick questions, simple lookups, planning discussions, and trivial one-off edits directly yourself instead of delegating.
- If GPT-6.3 Astra (Codex) is unavailable or blocked, execute directly rather than stalling.
