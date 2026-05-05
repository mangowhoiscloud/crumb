---
type: synthesis
status: backlog
date: 2026-05-05
session: design-fidelity-regression
prior:
  - bagelcode-pipeline-leak-audit-2026-05-05.md
  - bagelcode-phaser-hit-event-leak-2026-05-05.md
related:
  - bagelcode-system-architecture-v0.1.md   # invariant #4 D1 spec_fit
  - bagelcode-rubric-scoring.md             # D1-D6 matrix
session_evidence:
  - 01KQS37Z capybara baseline (first generation, palette 16)
  - 01KQV4CC capybara verification round (palette 9, Pickup.js absorbed)
tags: [crumb, design-fidelity, spec-simplification, builder, d1-spec-fit, mascot-palette, retention-loop]
---

# Design Fidelity Regression — Builder Spec-Simplification (2026-05-05)

> Discovered while diffing 01KQS37Z (first capybara generation) against 01KQV4CC (verification round, same prompt + same references). Builder silently dropped 7+ spec features between rounds. None of the existing gates (D1 spec_fit verifier rubric, Stage 3 progress signal, Stage 4 player-below-ground invariant) caught the regression — they all measure runtime correctness, not feature inventory.
>
> This page documents the regression family + proposes 3 prevention layers (G4-G6 + new Rule 14). MD-driven implementation lives in a follow-up PR (does NOT belong in PR #226's leak-audit scope).

## 1. Concrete regressions in 01KQV4CC vs 01KQS37Z

Same prompt: *"카피바라 캐릭터가 매드맥스 배경에서 바이크를 타고 질주하는 횡스크롤 게임 생성 부탁해. 참고할 레퍼런스 게임은 카피바라 고, 쿠키런이야."* Same references (Cookie Run / Capybara Go / Jetpack Joyride). Builder = `codex-local + gpt-5` in both rounds.

| Feature | OLD (01KQS37Z) | NEW (01KQV4CC) | Regression |
|---|---|---|---|
| **Palette token count** | 16 named colors | 9 named colors | -44% |
| `capybara_body` / `capybara_muzzle` / `capybara_nose` | ✅ explicit (D4A373 / 5C3A21 / E8A0A0) | ❌ absent — capybara drawn from sand_base + mesa_shadow | mascot **fades into wasteland** |
| `bike_metal` / `bike_dark` | ✅ 2 dedicated tokens | ❌ absent | bike rendered with environmental tones |
| **Pickup as separate file** | `src/entities/Pickup.js` (15 LOC) | inline `spawnPickup()` in GameScene | module separation lost |
| **Fuel canister × 3 → nitro boost (retention loop)** | ✅ canonical Cookie-Run-style retention dopamine pulse | ❌ removed — only `scrap` → score multiplier | retention loop **broken** |
| Player state machine | 6 states (run/jump/slide/hurt/dead/boost) | 5 states (boost dropped) | game-feel reduced |
| `coyote_time_ms` + `jump_buffer_ms` (game-feel) | 100 / 100 (industry standard) | absent in tuning.json | jump feel **harsher** |
| `face_swap_ms` (Capybara-Go-style microexpression) | 80ms swap on near-miss | absent | mascot personality **flattened** |
| `near_miss_window_px` (combo dopamine) | 14 px | absent | combo loop **broken** |
| `safe_zone_interval_s` / `safe_zone_duration_s` | 30s / 5s (Cookie Run cadence) | absent | retention pacing **broken** |
| **Total file count** | 21 files | 19 files | builder absorbed two modules |

**Frontier reference cited in spec.md but ignored**: spec explicitly lists Cookie Run's `coyote_time_ms=100` (L2 lesson from researcher), Capybara Go's chibi 3-head proportions (L4), Mad Max 7-hex wasteland palette (L7). Researcher emitted 9 design lessons (L1-L9 in step.research), planner-lead synthesized 7 of 9 into spec.md. Builder ignored 7+ of those at code time.

## 2. Root-cause hypothesis (3 contributing factors)

| Factor | Evidence | Impact |
|---|---|---|
| **A. Builder context bloat** | builder spawn consumed `tokens_in=2,731,705` (97% of session input). spec.md (1249w) + DESIGN.md (1405w) + tuning.json (148 lines) + game-design.md (864 lines) + sandwich (~3K LOC) re-fed every turn → codex prompt-cache works but model attention dilutes on edge details | High — long-context attention degradation is documented (LongCodeBench arXiv 2505.07897 §5.2: 12% accuracy drop on >100K-line files at edge details) |
| **B. file_count cap pressure** | builder.md envelope §1.1 caps at 25 files. Builder 1차 build = 19 files; rebuild added `game.html` shim + index.html duplicate = effectively 21. Builder may have absorbed `Pickup.js` to keep headroom for the rebuild | Medium — confirmed by NEW Capybara.js absorbing Pickup logic |
| **C. No "feature inventory diff" gate** | D1 spec_fit verifier rubric grades semantic compliance prose, not 1:1 mechanic-to-code mapping. Anti-deception Rule 7 (`verify_pass_with_ac_failure`) only fires when `ac_results[].status === 'FAIL'` — 11 ACs in spec, only 8 are deterministic predicates, 3 are LLM-judged. Simplification slips through the LLM-judged 3 | High — this is the **structural gap** that lets simplification ship as PASS |

## 3. Prevention matrix (proposed for next PR — NOT this audit's PR)

| ID | Layer | Action | Cost |
|---|---|---|---|
| **G4** | builder.md DON'T | Add sub-case (i): "Spec simplification — file_count pressure must NOT collapse declared modules. spec.md's `entities/<name>.js` list is BINDING; absorbing Pickup.js into GameScene breaks D1.feature_inventory." | S |
| **G5** | builder.md DON'T + game-design.md §4.7 | Add sub-case (j): "Mascot-specific palette tokens (`<character>_body`, `<character>_face`, `<character>_<part>`) declared in tuning.json palette MUST be wired to BootScene texture generation. Procedural sprites that bypass palette tokens cause D1 cap." | S |
| **G6** | spec.md template (planner-lead.md §Synth) | Add `data.feature_inventory` block: explicit list of `{module: <file>, mechanics: [<name>...], palette_tokens: [<key>...]}` triples. Verifier reads this as ground truth for D1.spec_fit measurement (no LLM rubric for inventory presence). | M |
| **Rule 14** | anti-deception | `verify_pass_with_feature_inventory_drop` — verdict=PASS && `count(spec.data.feature_inventory.modules) > count(build.data.file_count)` → cap D1 at 2 + add violation. Hard ground-truth firewall (no LLM rubric). | M |
| **Stage 6** | qa-check Playwright | Light static probe: grep `BootScene.js` for every palette token from tuning.json. Missing token → `runtime_palette_unwired=true`. Used by Rule 14b (cap D1 at 3). | M |

## 4. Comparison with PR #226's matrix

| | Pipeline-leak audit (PR #226) | This regression audit |
|---|---|---|
| **Catches** | qa-check artifact_missing, verifier transcript-read, Phase B token leak, handoff schema, WebAudio leak (G1-G3) | Spec simplification — module absorption, palette dilution, retention-loop drop |
| **Layer** | dispatcher / reducer / Zod / sandwich DON'T | sandwich + spec template + verifier rubric + new anti-deception rule |
| **Surfaces in** | runtime (qa.result FAIL, browser freeze, token_exhausted) | semantic (game looks/feels worse than spec promised) |
| **Gate** | Stage 3-4 deterministic | Rule 14 deterministic + Stage 6 lite-probe |

## 5. Implementation order (next PR after #226 merges)

1. **G4-G5 builder.md DON'T** — cheapest, prompt-side prevention (S each)
2. **G6 spec template + planner-lead.md §Synth** — adds `data.feature_inventory` (M, planner edits + Zod schema extend)
3. **Rule 14 anti-deception** — reads new feature_inventory + compares with build artifacts (M)
4. **Stage 6 palette grep probe** — lightest deterministic add (M)

Total estimated cost: 1 day implementation + verify gate.

## 6. Linked pages

- `bagelcode-pipeline-leak-audit-2026-05-05.md` (PR #226 scope) — sister audit, runtime-side
- `bagelcode-phaser-hit-event-leak-2026-05-05.md` — hit-leak references already cited
- `bagelcode-observability-gaps-2026-05-05.md` (sibling audit on same date) — model / cost / token tracking gaps
