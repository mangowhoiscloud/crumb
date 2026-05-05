---
type: synthesis
status: shipped
date: 2026-05-05
session: deepdive-ritual-batch
prior:
  - bagelcode-observability-gaps-2026-05-05.md
  - bagelcode-pipeline-leak-audit-2026-05-05.md
  - bagelcode-design-fidelity-regression-2026-05-05.md
related:
  - bagelcode-system-architecture-v0.1.md # state.budget_exhausted + drainReduce gate
  - bagelcode-verifier-isolation-matrix.md # verifier scorecard schema enforcement
  - AGENTS.md # §Must — D1/D3/D5 source-of-truth
session_evidence:
  - 01KQVSE9PC HSR shorts video session (drainReduce post-mortem subject)
  - 01KQV4CC capybara verification round (observability gap audit)
  - 01KQNEYQT53P5JFGD0944NBZ9D (PR-G7-C dead-code witness)
prs_shipped:
  - 234 # crumb-deep-dive skill scaffold
  - 235 # Scorecard step.judge incremental + body fallback
  - 236 # @mention autocomplete
  - 237 # VSCode-style reopen-closed-tab UI
  - 238 # drainReduce gate user.resume / user.intervene (#61a)
  - 239 # drainReduce gate verifier-autonomous (#61b)
  - 240 # agent.wake/stop ambient model stamping
  - 241 # verifier scorecard schema enforcement
  - 242 # CHANGELOG ledger sync
tags:
  [
    crumb,
    deep-dive,
    ritual,
    observability,
    drainreduce,
    scorecard,
    verifier-schema,
    studio-ux,
    session-batch,
  ]
---

# Deep-Dive Ritual + Observability Batch — 9 PRs Shipped (2026-05-05)

> A single working session that codified the **4-stage observability ritual** (PR #234), then applied it to close 7 distinct gaps surfaced by live smoke sessions (`01KQVSE9PC` HSR shorts video + `01KQV4CC` capybara verification + `01KQNEYQT53P5JFGD0944NBZ9D`). Net: **9 PRs merged to main**, all green CI, no rollbacks.
>
> The ritual itself (Stage 1 implement → Stage 2 verify with raw observability data → Stage 3 root-cause report → Stage 4 improvement PR) replaced the prior implicit "speculate then fix" loop. Every PR in this batch followed it; the user's recurring instruction _"추정하지 말고 로그 혹은 이벤트와 같은 관측성 데이터로 원인 확정해"_ (don't speculate; confirm with observability) drove the codification.

## 1. The ritual — `.claude/skills/crumb-deep-dive/SKILL.md` (PR #234)

A 4-stage scaffold that turns ad-hoc bug-hunting into a reproducible procedure:

| Stage                   | Action                                                                          | Evidence                                |
| ----------------------- | ------------------------------------------------------------------------------- | --------------------------------------- |
| 1. Implement            | (or hypothesize when investigating)                                             | Code change OR doc-only hypothesis      |
| 2. Verify with raw data | jq cookbook + Playwright headless probe + `gh pr view --json statusCheckRollup` | Pre-fix red ∧ post-fix green snapshot   |
| 3. Root cause report    | Cite exact file:line + 5-10 line code excerpt                                   | Mechanism explained without speculation |
| 4. Improvement PR       | Single-purpose, named test, CHANGELOG entry                                     | Squash-merged after CI green            |

Two canonical worked examples are baked into the skill body:

- **Output blackbox** (PR #233): iframe can't surface uncaught errors → console hooking + 'error' / 'unhandledrejection' listeners
- **Provider mix 0%** (PR #233): `metadata.provider` only on agent.stop → scan ALL events with metadata.provider for the mix sum

Trigger phrases: Korean (`딥다이브`, `원인 확정`, `로그로 확인`) + English (`deep-dive`, `verify with data`, `observability check`).

→ The skill is now the implicit framing for every fix this batch shipped, including the 7 below.

## 2. drainReduce gate evolution — `state.done` semantics (PR #238 + #239)

The **highest-leverage** fix this batch. Pre-fix, once a budget guard set `state.done = true`, every subsequent event sat in `reduceQueue` forever — including the verifier's natural CourtEval tail (`judge.score` / `verify.result` / `handoff.rollback`) AND `crumb resume --force`'s appended `user.resume` kick. PR-G7-C had added an inner `done`-clear for `user.intervene` / `user.resume` but it was **dead code** (outer gate `!state.done` blocked entry before the inner check ran).

![drainReduce gate evolution](../diagrams/drainreduce-gate-evolution-2026-05-05.png)

> _Source: [`wiki/diagrams/drainreduce-gate-evolution-2026-05-05.mmd`](../diagrams/drainreduce-gate-evolution-2026-05-05.mmd) — re-render via `mmdc -i drainreduce-gate-evolution-2026-05-05.mmd -o drainreduce-gate-evolution-2026-05-05.png -s 2 -b transparent` after edits._

<details>
<summary>Inline mermaid source (folded)</summary>

```mermaid
flowchart TD
    A[event arrives via tail] --> B[onMessage: reduceQueue.push]
    B --> C[drainReduce]
    C --> D{Pre-fix gate:<br/>!state.done?}
    D -- false --> X[Loop exits.<br/>Event sits forever.]
    D -- true --> E[Reduce + dispatch]

    C --> F{Post-PR238 gate:<br/>peek isUserUnblocker?}
    F -- user.intervene/<br/>user.resume --> G[Clear state.done<br/>+ enter loop]
    F -- other --> D

    C --> H{Post-PR239 gate:<br/>state.budget_exhausted +<br/>verifier-tail kind?}
    H -- judge.score/<br/>verify.result/<br/>handoff.rollback --> I[Drain through<br/>state.done unchanged]
    H -- other --> F

    E --> J[Effects dispatched<br/>spawn / write / etc]
    G --> E
    I --> E

    style X fill:#fee,stroke:#a00
    style I fill:#efe,stroke:#0a0
    style G fill:#efe,stroke:#0a0
```

</details>

**State-shape change**: new `CrumbState.budget_exhausted: boolean`. Replay-derivable from the `kind=done` event's `body` field (every reason except `verdict_pass` / `user_approve_partial*` flips it true). The 8 budget guards (token_exhausted / wall_clock_exhausted / ratchet_revert / adaptive_stop / too_many_respec / too_many_verify / verifier_unavailable / builder_circuit_open) all set the flag inline alongside `state.done`.

**Cascade prevention**: the reducer's existing caps (`RESPEC_MAX` / `VERIFY_MAX` / `shouldAdaptiveStop`) bound the post-budget retry to **at most one more cycle**. Verifier-autonomous case in particular: budget hit → verifier finishes CourtEval → emits handoff.rollback → spawn(builder) once → builder's events trip the same budget guard or hit `too_many_respec` → real terminal done.

→ Confirmed red→green via two new tests (`task #61 gate fix`, `task #61b — verifier-autonomous tail drains past budget-cause done`). Pre-fix `expected [] to include 'builder'` fails; post-fix passes.

## 3. Observability metadata stamping — wiki §O1 (PR #240)

Smoke `01KQV4CC` audit (237 events): **0/6 `agent.wake` events + 0/5 `agent.stop` events** had `metadata.model` in ambient mode (no preset binding). Researcher (0/39) and verifier (0/58) full blackout. Studio waterfall tooltip + OTel `gen_ai.request.model` rendered as `—`.

Root cause was already partially diagnosed in `bagelcode-observability-gaps-2026-05-05.md` §O6: the dispatcher had `inferBindingFromAdapter()` returning fallback for harness + provider + **model**, but the agent.wake / agent.stop emit sites used only `binding?.model` (preset-only), dropping the fallback model. The spawn-call path at line ~556 had already used the fallback — wake/stop just hadn't been aligned.

The fix is two surgical edits in `src/dispatcher/live.ts`:

```ts
// agent.wake (line ~420)
- ...(binding?.model ? { model: binding.model } : {}),
+ const wakeModel = binding?.model ?? fallbackBinding?.model;
+ ...(wakeModel ? { model: wakeModel } : {}),

// agent.stop (line ~807)
- if (typeof stopMetadata.model !== 'string' && binding?.model) {
-   stopMetadata.model = binding.model;
- }
+ if (typeof stopMetadata.model !== 'string') {
+   const fallbackStopModel = binding?.model ?? stopFallback?.model;
+   if (fallbackStopModel) stopMetadata.model = fallbackStopModel;
+ }
```

Adapter-reported model on agent.stop (real model used by the spawn) still wins when present.

| Adapter        | Pre-fix wake/stop model | Post-fix                 |
| -------------- | ----------------------- | ------------------------ |
| `claude-local` | `null`                  | `claude-sonnet-4-6`      |
| `codex-local`  | `null`                  | `gpt-5.5-codex`          |
| `gemini-local` | `null`                  | `gemini-3.1-pro-preview` |
| `mock`         | `null`                  | `fixture-v1`             |

→ Closes wiki §O1; §O3 (codex `cost_usd`) was already shipped; §O5 (Studio provider color tokens) is partially shipped (CSS tokens + ProviderMix panel, 4 surfaces deferred).

## 4. Verifier scorecard schema enforcement (PR #241)

PR #235 had added a body-text fallback parser to extract scores out of the verifier's natural-language `judge.score.body` when the structured `scores` object was missing. That was a **downstream patch**. PR #241 closes the upstream contract gap that motivated it.

Per `agents/verifier.md` §"D1–D6 Source-of-Truth Matrix", D1 (spec_fit), D3 (observability LLM half), and D5 (intervention LLM half) are `verifier-llm` source — only the verifier knows them; the reducer cannot reconstruct. New `JudgeScoreFinalScoresSchema` requires `D1` + `D3` + `D5` + `aggregate` + `verdict`. D2/D4/D6 stay optional (lookup fields).

`agents/verifier.md` got an explicit critical-constraint line:

> ❌ **Do NOT emit `kind=judge.score` without explicit `scores.D1` + `scores.D3` + `scores.D5` + `scores.aggregate` + `scores.verdict`** — these are the verifier-llm fields the reducer cannot reconstruct.

Sandwich canonical hash regenerated (`d50351ef…`). Soft-fail by default (audit event flagged); `CRUMB_DATA_STRICT=1` rejects.

## 5. Studio UX (PR #235 + #236 + #237)

Three Studio improvements driven by user-observed gaps in 01KQVSE9PC live debugging:

### 5.1 Scorecard step.judge incremental updates (PR #235)

Verifier's CourtEval emits 4 `step.judge` events (Grader → Critic → Defender → Re-grader) before the final `judge.score`. Studio Scorecard previously only updated on `judge.score`, leaving the user staring at empty bars during the 30-90s the LLM took to traverse the 4 sub-steps. Fix: extract scores incrementally from each step.judge body via regex; render dashed radar + 0.7 opacity + `⏳ <step>` pill while in progress; switch to solid render on judge.score arrival.

### 5.2 @mention autocomplete in SlashBar (PR #236)

Backend was already wired (`src/inbox/parser.ts:57` parses `@<actor> <body>` → `user.intervene` event with `data.target_actor=<actor>`). UX gap: users without prior knowledge of the 6 mentionable actors would never type `@`. Fix: Slack-style `@<actor>` dropdown mirroring the existing `/`-prefix slash completion. Mode-aware (`'slash' | 'mention' | null`); both share keyboard handlers (↑↓/Tab/Enter/Esc).

### 5.3 VSCode-style reopen-closed-tab UI (PR #237)

dockview shows X on every tab. Once closed there was no way to bring a panel back without reloading. Mirrors VSCode's _File → Open Recent_ submenu: LIFO stack capped at 10, persisted to localStorage; header pill `↺ closed N` with dropdown menu (most-recent first, relative timestamps `now` / `5m` / `2h` / `3d`).

## 6. The session arc — what surprised us

Three patterns emerged that should inform future deep-dive batches:

1. **Dead code in production**: PR-G7-C had been "shipped" with documented intent but the gate logic prevented its inner check from ever firing. A 3-line gate-trace script in `node` proved this in one shot before any fix went in. Lesson: when adding "fix-the-broken-thing" code, write the test that proves it FIRES, not just the test that proves it does the right thing when it fires.
2. **Body-text fallback is a code smell**: PR #235's body-text parser was the right user-facing patch (Studio works for sessions already in flight) but wrong as a permanent solution (encoded the contract gap). PR #241 closing the upstream schema is the durable fix; the fallback now degrades gracefully to a no-op for compliant sessions.
3. **Wiki page status flip**: `bagelcode-observability-gaps-2026-05-05.md` started this session as `status: backlog`. After PRs #240 (§O1 closed) + the existing-but-not-merged §O3 codex pricing, the page should flip to `status: partial-shipped` next manifest pass with §O5 (Studio provider color tokens) + §O7-O12 (parent_event_id backrefs etc.) as residual.

## 7. Test signal

| Test                                                                 | Pre-fix                                           | Post-fix | PR   |
| -------------------------------------------------------------------- | ------------------------------------------------- | -------- | ---- |
| `task #61 gate fix — user.resume unblocks state.done`                | `expected [] to include 'builder'` ❌             | ✅ pass  | #238 |
| `task #61b — verifier-autonomous tail drains past budget-cause done` | `expected [...] to include 'builder'` ❌          | ✅ pass  | #239 |
| `stamps inferred model on agent.wake + agent.stop in ambient mode`   | `expected undefined to be 'claude-sonnet-4-6'` ❌ | ✅ pass  | #240 |
| `validateScores rejects scorecard missing D1 / aggregate / verdict`  | (test didn't exist)                               | ✅ pass  | #241 |

`npm test` final: 588/588 (1 pre-existing flaky `qa-persistence` parallel-test, passes in isolation).

## 8. Linked pages

- `bagelcode-observability-gaps-2026-05-05.md` — ★ source backlog page; §O1 + §O3 closed by this batch; §O2 + §O4 closed earlier; §O5 partially closed (CSS tokens + ProviderMix); §O7-O12 still backlog
- `bagelcode-pipeline-leak-audit-2026-05-05.md` — sibling runtime-side leak audit
- `bagelcode-design-fidelity-regression-2026-05-05.md` — design-fidelity sibling (unrelated to this batch)
- `bagelcode-system-architecture-v0.1.md` — invariant 4 (3-layer scoring) + invariant 5 (anti-deception) referenced by PR #241
- `bagelcode-verifier-isolation-matrix.md` — D1-D6 source-of-truth matrix that PR #241 enforces at schema level

## 9. Residual backlog (next batch)

- Wiki §O5 — apply `--provider-{anthropic,openai,google,none}` color tokens to Swimlane lane border + WaterfallTrace span fill + CostStrip stacked area + Sankey edges (currently only ProviderMix panel)
- Wiki §O7-O12 — parent_event_id backrefs on tool.call / step.\* (126 events @ 0%), cache_read coverage, per-event token estimates for waterfall granularity
- Live UX verification (deep-dive Stage 2) — Studio rebuild + browser interaction for PR #236 (@mention) + #237 (closed-tab dropdown). Currently only unit tests; "actually works in a browser" is unverified.
- §O5 Studio DESIGN.md addition — codify the four-token contract (Anthropic Coral / OpenAI Green / Google Blue / none Gray) as the single Studio-wide design rule for all 5 surfaces.
