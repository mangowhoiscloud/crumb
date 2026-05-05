---
type: synthesis
status: in-progress
date: 2026-05-05
session: pipeline-leak-audit
branch: pipeline-leak-audit (worktree)
prior:
  - bagelcode-pr-zod-data-schema-2026-05-05.md
  - bagelcode-phaser-ground-collision-2026-05-05.md
  - bagelcode-phaser-hit-event-leak-2026-05-05.md
related:
  - bagelcode-system-architecture-v0.1.md   # invariant #1 transcript-as-SoT
  - bagelcode-verifier-isolation-matrix.md  # cross-provider boundary
session_evidence:
  - 01KQS37Z capybara baseline (manual y-clamp, additive gravity)
  - 01KQQSHC cat puzzle (token_exhausted)
  - 01KQNAK1 Reba berserker (wall_clock_exhausted at 28h)
  - 01KQV4CC capybara verification round (2026-05-05 — this audit's primary evidence)
tags: [crumb, pipeline-leak, audit, prompt-side-prevention, multi-agent-context-isolation, hit-event-leak]
---

# Pipeline Leak Audit (2026-05-05) — Cascading Failures from 01KQV4CC

> Sister page to the two Phaser-side references already shipped today
> (`bagelcode-phaser-ground-collision-2026-05-05.md` covers ground-tunneling,
> `bagelcode-phaser-hit-event-leak-2026-05-05.md` covers hit-handling leaks).
> This page captures the **harness-side** failures that 01KQV4CC exposed —
> the same session that prompted the in-game audit. Every finding here is
> an action-item; the matrix at §3 is the single source of truth for which
> get fixed in the bundled spec PR.

## 1. Session evidence

`01KQV4CC3JRNXAS9YKNHGRQW9H` — verification round triggered after PR #225
merged. Goal identical to baseline 01KQS37Z. Outcome: `done(token_exhausted)`
at 25:00 wall, ~$4.55 cost, **0 step.judge / 0 judge.score** emitted.
Builder shipped 14 artifact.created × 2 build (rebuild after qa.result FAIL),
verifier never reached scoring.

| Time | Event | Note |
|---|---|---|
| 04:06:35 | Phase B planner-lead handoff → builder | Zod audit log: `data.to=Required` (soft-fail) |
| 04:17:08 | qa.result FAIL `artifact_missing` | **Bug**: multi-file `artifacts/game/index.html` exists but reducer's `pickEntry()` returned undefined |
| 04:17:08 | verifier spawned (claude-local) | judge-input.jsonl prepared (7991 B) — verifier ignores it |
| 04:18:18+ | verifier reads `transcript.jsonl` directly × 6 | **Sandwich rule violated** — agents/verifier.md:213 forbids direct read |
| 04:18:21 | builder rebuild — adds `artifacts/game.html` shim | self-recovery |
| 04:18:23 | builder kind=build | rebuild ok |
| **04:18:39** | **token_exhausted** | budget cap fired. verifier 0 step.judge before kill |
| 04:19:40 (post-end) | step.judge schema mismatch | `initial_scores.D1` shape wrong (number vs ScoreDimension object) |
| 04:20:23 (post-end) | qa-check 120s timeout | dispatcher abort signal not propagated on session.end |
| 04:22:26+ | verifier respawn, handoff.rollback to builder | partial recovery via re-spawn |

## 2. Root-cause taxonomy (8 distinct failure modes)

### 2.1 Pipeline / harness-side (5)

| ID | Failure | Where today | Where it should be caught |
|---|---|---|---|
| **P1** | `qa.result FAIL: artifact_missing` on a valid multi-file build | `src/reducer/index.ts:306-316` `pickEntry()` returns undefined despite `artifact.created` events emitted | Race: artifact.created flushed but reducer state not yet updated when qa_check effect fires. Two fixes possible: `pickEntry()` falls back to disk listing, OR reducer waits for artifact.created flush. |
| **P2** | verifier reads transcript.jsonl directly despite sandwich forbid | LLM noncompliance with prose rule (agents/verifier.md:213) — judge-input.jsonl was prepared (7991 B) but verifier ignored it | Dispatcher-level read sandbox: chmod / `--add-dir` + remove transcript.jsonl from verifier's working scope so OS denies the read regardless of LLM choice. |
| **P3** | planner-lead Phase B sanctioned to re-read full transcript | `agents/planner-lead.md:112` literal instruction — planner-lead phase B emits 23K-30K out tokens (×3 of phase A) | Mirror verifier pattern: dispatcher prepares `$CRUMB_PLAN_INPUT_PATH` (goal + step.research synthesis + Phase A's step.concept). Sandwich switches from "re-read transcript" to "cat $CRUMB_PLAN_INPUT_PATH". |
| **P4** | `handoff.requested` missing required `data.to` field (3 cases in 01KQV4CC) | Zod firewall caught it (audit log) — soft-fail. Reducer log: "no reducer routing for this pair" | Sandwich emit examples must include `data.to` literally; for `kind=handoff.requested` flip to strict mode (single-kind whitelist for `CRUMB_DATA_STRICT`). |
| **P5** | `step.judge.data.initial_scores.D1` shape invalid (number vs ScoreDimensionSchema object) | Zod audit log post-session.end | Verifier sandwich emit example needs the full `{score, source, evidence?}` shape. |

### 2.2 Game-side at first generation (3 — supplements the 7 in `bagelcode-phaser-hit-event-leak-2026-05-05.md`)

| ID | Failure | Where today | Where it should be caught at first-gen |
|---|---|---|---|
| **G1** | WebAudio AudioContext nodes never `disconnect()`ed on hit | Stage 3 Δtween/displayList catches it AFTER 30s stress; user reports tab freeze on 2-3 hits BEFORE stress phase even runs | Builder DON'T entry: every `audio.play('hit')` MUST go through Phaser's WebAudioSoundManager (auto-cleans), OR if using raw `createOscillator/createBufferSource`, MUST `node.disconnect()` in `node.onended`. Cite Phaser issue #5224. |
| **G2** | tween/timer/listener race with `scene.start('GameOverScene')` mid-flash | Rule 12 catches accumulated counts but not the destroyed-sprite-callback crash itself | `setTint + delayedCall(clearTint)` MUST be guarded `if (sprite.scene && sprite.active)`. Phaser keyboard event removal MUST be in `scene.events.on(SHUTDOWN, off)`. game-design.md §4.7 sub-case (f). |
| **G3** | `textures.addCanvas` accumulates across scene swaps | qa-check Stage 3+ doesn't measure texture cache size | Builder DON'T: every `addCanvas(key, ...)` MUST have a corresponding `events.on(SHUTDOWN, () => textures.remove(key))`. Phaser issues #5456 / #6669 cite. |

## 3. Improvement matrix — bundled fix for next PR

Columns:
- **Failure** — short ID (P1-P5, G1-G3)
- **Layer** — sandwich (prompt) / dispatcher (code) / qa-check (deterministic gate) / Zod schema
- **Cost** — S (≤30 min) / M (1-2 h) / L (3+ h)
- **Drift-back risk** — likelihood the failure recurs after fix lapses

| ID | Layer | Action | Cost | Drift risk |
|---|---|---|---|---|
| **P1** | dispatcher + reducer | `pickEntry()` falls back to disk read of `<sessionDir>/artifacts/game/index.html` when reducer state hasn't flushed; OR enforce serial flush of artifact.created → qa_check effect via reducer single-effect pop. | M | Low — once the disk fallback is added, racing artifact emits become tolerable. |
| **P2** | dispatcher | Spawn verifier with `--add-dir` ONLY for `agent-workspace/verifier/` (containing judge-input.jsonl) + `artifacts/`. Drop `transcript.jsonl` from the read scope at OS level. Sandwich rule becomes informational. | M | Medium — dispatcher needs per-actor read scope plumbing; once shipped, LLM noncompliance becomes a no-op. |
| **P3** | dispatcher + sandwich | New `src/dispatcher/plan-input.ts` (mirror of `judge-input.ts`); `$CRUMB_PLAN_INPUT_PATH` env; planner-lead.md Phase B switches from "re-read transcript" to "cat $CRUMB_PLAN_INPUT_PATH". | M | Low — once the bundle is the only readable path, drift requires sandwich edit. |
| **P4** | sandwich + Zod | (a) sandwich emit examples (planner-lead, researcher, verifier) include `"data": {"to": "<actor>"}` literally; (b) Zod firewall flips to **strict** for kind=handoff.requested only (per-kind strict via `CRUMB_DATA_STRICT_KINDS=handoff.requested`). | S | Low — strict enforcement makes drift impossible. |
| **P5** | sandwich | verifier.md emit example shows full ScoreDimensionSchema shape: `{score: 4, source: "verifier-llm", evidence: [...]}`. | S | Medium — LLM may still simplify; pair with Zod strict on step.judge later. |
| **G1** | sandwich + qa-check Stage 5 | (a) builder.md DON'T: WebAudio node disconnect contract + cite Phaser #5224; (b) qa-check Stage 5 hit-stress probe — synthesize 30 hits, sample `audioContext.listener` graph node count → `runtime_audio_node_growth=true` if >50/30hits. New Rule 14. | M | Low once Stage 5 ratchets. |
| **G2** | sandwich + game-design.md §4.7 | sub-case (f): "delayedCall + scene.start race" — guard pattern `if (sprite.scene && sprite.active)` mandatory. game-vibe.md updated. | S | Medium — DON'T-only enforcement; Stage 3 already detects symptom. |
| **G3** | sandwich | builder.md DON'T: `textures.addCanvas` cleanup contract. Pair with Phaser issue #5456 cite from new wiki page. | S | Medium. |

### 3.1 Out-of-scope (for next PR — defer)

- **`done` after `session.end` event ordering** (qa-check 120s post-end) — dispatcher abort signal needs `AbortController` propagation. Defer to follow-up; affects only diagnostic clarity, not pipeline correctness.
- **Stage 5 hit-stress probe (G1's deterministic gate half)** — new Stage means new probe + new Rule 14 + new Zod field; coordinate with G1's prompt-side fix in same PR but separate sub-task.
- **Wall-clock budget tightening (28h Reba berserker case)** — separate ratchet PR; not in this audit's scope.

## 4. Implementation order (this audit's PR)

1. **P1 dispatcher fix** (highest leverage, blocks every multi-file build):
   - `src/dispatcher/qa-runner.ts`: when `pickEntry()` returns undefined, fall back to fs.statSync on the canonical multi-file path. Emit qa.result with sourcePath logged.
2. **P3 planner-lead bundle** (saves 15-25K out tokens / spawn — biggest budget win):
   - `src/dispatcher/plan-input.ts` (parallel to judge-input.ts) curates: latest goal + step.concept + step.research synthesis (only the synth event, NOT step.research.video frames).
   - dispatcher sets `CRUMB_PLAN_INPUT_PATH` on planner-lead spawn req when phase=B.
   - `agents/planner-lead.md` line 112 swap: "re-read transcript" → "cat $CRUMB_PLAN_INPUT_PATH (do NOT cat transcript.jsonl)".
3. **P2 verifier read sandbox** (closes prompt-rule-gap):
   - dispatcher's verifier spawn: `--add-dir` only for verifier-specific paths.
   - sandwich rule becomes informational ("you can't read transcript.jsonl anyway").
4. **P4-P5 sandwich emit shape fixes** (S effort, parallel):
   - planner-lead / researcher / verifier .md emit examples updated.
   - `CRUMB_DATA_STRICT_KINDS=handoff.requested` env var support in cli.ts firewall.
5. **G1 prompt-side WebAudio DON'T** (preventative half):
   - builder.md scene-lifecycle leaks block extends to 6 sub-cases.
6. **G2-G3 game-design.md §4.7 extensions** (S effort, parallel).

## 5. Out-of-scope but tracked

- Stage 5 hit-stress probe + Rule 14 — follow-up PR.
- Token budget cap tuning + per-spawn limits — follow-up PR.
- AbortSignal propagation through qa-check — follow-up PR.
- Bagelcode submission CHANGELOG / README polish.
- sessions/fixtures/ commit (zod-replay-strict cron activation).

## 6. Frontier alignment summary

The matrix above aligns with multiple frontier patterns surveyed today:

- **P3 plan-input bundle** — Anthropic claude-code "Each Agent invocation starts fresh" + LangGraph subgraph state schemas + Magentic-One "orchestrator clears agents' contexts" + TradingAgents "extract only what you need" + kiki-appmaker "PROGRESS.md, not full transcript".
- **P2 read sandbox** — Microsoft GroupChat `select_speaker_auto_messages_filter` + OpenAI Agents SDK `RunConfig.input_filter`. Crumb adds the OS-level firewall (ratchet over prose).
- **G1 WebAudio prevention** — Phaser issue #5224 (iOS Safari refresh after 400 SFX), MDN AudioNode.disconnect, Padenot Web Audio perf notes.
- **G2-G3 lifecycle** — Phaser issues #5456 / #6669 / #5520.

## 7. Sibling pages

- `bagelcode-phaser-ground-collision-2026-05-05.md` — ground tunneling reference (already shipped in PR #225)
- `bagelcode-phaser-hit-event-leak-2026-05-05.md` — hit-event leak reference (shipped earlier in this audit)
- `bagelcode-pr-zod-data-schema-2026-05-05.md` — Zod hybrid schema layer
