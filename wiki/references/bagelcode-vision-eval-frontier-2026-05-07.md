---
title: Vision-Grounded LLM Evaluation Frontier — 9 sources for screenshot-based UI/game judgment
category: references
tags: [bagelcode, vision-eval, multimodal, screenshot-grading, design2code, relook, opengame-bench, design-md, frontier, 2026]
sources:
  - "Design2Code — NAACL 2025 (aclanthology.org/2025.naacl-long.199) — 484 real-world webpages, multimodal LLM benchmark"
  - "ReLook — arXiv 2510.11498 (Oct 2025) — Vision-Grounded RL with MLLM Critic for Agentic Web Coding"
  - "WebCoderBench — arXiv 2601.02430 — 1,572 real user requirements, 24 metrics × 9 perspectives, Gemini-2.5-pro judge"
  - "OpenGame-Bench — arXiv 2604.18394 — engine-agnostic HTML5/Phaser/PixiJS evaluation via headless browser + screenshot"
  - "MLLM as a UI Judge — arXiv 2510.08783 — benchmark for predicting human perception of UIs"
  - "UICrit — arXiv 2407.08850 — UI critique dataset (10K human design critiques)"
  - "VideoGameQA-Bench — arXiv 2505.15952 — VLM-based video-game QA"
  - "Google DESIGN.md spec — github.com/google-labs-code/design.md (Stitch 2026-03)"
  - "Cursor Composer 2 — cursor.com/blog/composer-2 (2026-03) parallel agent lanes + visual diffs"
  - "VoltAgent awesome-design-md — github.com/VoltAgent/awesome-design-md — DESIGN.md collection per brand"
  - "Stitch Vibe Design — Google Developers Blog (developers.googleblog.com/stitch-a-new-way-to-design-uis)"
  - "Turing AI-UI eval — turing.com/case-study/evaluating-ai-generated-ui-designs — 250+ prompts visual rubric"
summary: >-
  9 frontier sources for vision-grounded LLM evaluation: rendering screenshot → multimodal judge →
  visual rubric. Design2Code / WebCoderBench / OpenGame-Bench cover the benchmark side; ReLook
  introduces vision-grounded RL with MLLM-in-the-loop critic + Forced Optimization (only improving
  revisions accepted); DESIGN.md is the Google Stitch-originated open spec for handing a design
  system to coding agents (YAML tokens + Markdown prose). Together these form the academic +
  production backbone for Crumb's planned vision-D5 verifier (L2) and DESIGN.md-grade spec
  prompt enrichment.
provenance:
  extracted: 0.55
  inferred: 0.40
  ambiguous: 0.05
created: 2026-05-07
updated: 2026-05-07
---

# Vision-Grounded LLM Evaluation — 9 frontier sources

> Academic + production backbone for Crumb's **vision-D5 verifier** (L2 in the quality-lift sequence) and the **DESIGN.md / game-design.md prompt enrichment** the user is planning. Pre-PR Crumb's `agents/verifier.md` reads `qa.result.screenshot_path` only as a "blank or not" probe; the multimodal LLM (Gemini 3.1 Pro / Claude Opus vision) does NOT actually receive the rendered pixels for D5 grading. This page compiles the frontier landscape that justifies and shapes the upgrade.

Companion pages:
- [[bagelcode-llm-judge-frontier-2026]] — text-only judge frontier (CourtEval / G-Eval / position bias / self-bias)
- [[bagelcode-system-architecture-v0.1]] §7 — current 3-layer scoring (verifier-llm / qa-check-effect / reducer-auto)
- [[bagelcode-pipeline-leak-audit-2026-05-05]] — observability gaps in current verifier
- [[bagelcode-scoring-ratchet-frontier-2026-05-02]] — autoresearch P3/P4 budget guardrails

---

## Why this matters for Crumb (4-layer leak diagnostic)

User feedback (2026-05-07): generated games — especially card games — look generic / AI-aesthetic. Root cause is a 4-layer leak (per [[bagelcode-pipeline-leak-audit-2026-05-05]] companion analysis):

| Layer | Pre-fix state | Where it leaks |
|---|---|---|
| Builder model | Codex (gpt-5.5-codex) hard-coded by the retired `cross-3way` preset | Codex < Opus 4.7 on HTML/CSS aesthetic prior |
| Builder context | text-only spec.md / DESIGN.md / tuning.json | No visual reference; builder generates from defaults |
| Researcher output | mechanic timestamps from video, no visual frames extracted | Visual identity (Hearthstone foil, Marvel Snap frame) lost |
| Verifier D5 | text-only CourtEval; reads `qa.result.screenshot_path` for "not blank" check | Aesthetic dim graded on prose volume + spec compliance, NOT pixels |

PR #274 closed Layer 1 (cross-3way removal → ambient default → Opus 4.7 on builder). PR #275 closed half of Layer 2 (9-axis Quality bar in builder.md sandwich). **Layer 4 — vision-grounded D5 verifier — is the next high-leverage cut**, and that is what these 9 frontier sources inform.

---

## 9 sources, grouped by role

### A. Benchmarks (4 sources)

| # | Source | Year / Venue | What it benchmarks | Direct relevance to Crumb |
|---|---|---|---|---|
| **A1** | **Design2Code** (Si et al, NAACL 2025) | 2025 NAACL | 484 real-world webpages → MLLM generates HTML/CSS → automatic eval (CLIP visual similarity + low-level appearance accuracy + fine-grained recall of visual elements) | ★★ Closest analog to Crumb's verifier task. Shows MLLM still lags humans on "recalling visual elements + correct layout designs." Tells us vision-D5 floor is ~50-60% human-agreement, not 95%. |
| **A2** | **WebCoderBench** (arXiv 2601.02430) | 2026-01 | 1,572 real user reqs × **24 fine-grained eval metrics × 9 perspectives**. Hybrid: rule-based + LLM-as-judge with Gemini-2.5-pro | ★★ Multi-dim judge → **+43.3% human agreement** vs single-dim, ties drop 28.5% → 8.5%. Rationale for breaking D5 into multi-axis (typography / color / layout / motion / on-genre) instead of one number. |
| **A3** | **OpenGame-Bench** (arXiv 2604.18394) | 2026-04 | **HTML5/Phaser/PixiJS** engine-agnostic eval. Headless browser → local HTTP server → at least one non-empty screenshot during automated play | ★★★ **Same engine target as Crumb** (Phaser 3.80). Confirms our qa-check-playwright stack is on the frontier path. "Valid run" definition (builds + serves + non-fatal + screenshot) directly maps to our D2/D6 ground truth. |
| **A4** | **VideoGameQA-Bench** (arXiv 2505.15952) | 2025-05 | VLM-based game QA — bug detection / visual artifact spotting / state recognition | ★ Caveat: VLMs "perform poorly at detecting fine details required for accurate scene understanding and parsing complex UI elements" — argues for **rubric-anchored prompts** rather than open-ended vision queries. |

### B. Vision-grounded RL (1 source — methodology landmark)

| # | Source | Year / Venue | Mechanism | Direct relevance to Crumb |
|---|---|---|---|---|
| **B1** | **ReLook** (Li, Zhang et al, arXiv 2510.11498) | Oct 2025 | Generate→Diagnose→Refine loop. **MLLM-as-tool critic** scores screenshots + emits actionable feedback. **Zero-reward rule** for invalid renders (anti-hacking). **Forced Optimization**: only accept revisions with monotonic improvement. **Inference-time decoupling**: critic-free self-edit cycle keeps latency comparable to base decoding | ★★★ **Direct architectural template** for Crumb's planned `VISUAL_REFINE` verdict + iteration loop (L3). The Forced Optimization rule prevents the "verifier flaps" failure mode (D5 oscillates, builder thrashes). The inference-time decoupling justifies our keeping the verifier expensive while the builder iteration stays cheap. |

### C. UI judges (2 sources)

| # | Source | Year / Venue | What it produces | Direct relevance to Crumb |
|---|---|---|---|---|
| **C1** | **MLLM as a UI Judge** (arXiv 2510.08783) | Oct 2025 | Benchmark for predicting **human perception** of UIs (aesthetic, usability, hierarchy). Compares closed/open MLLMs on perception-prediction accuracy | ★ Tells us *which* MLLMs are best at the perception task. Headline: GPT-5/Claude Opus/Gemini 3.x cluster around 0.65-0.70 Pearson with humans on aesthetic; open models lag. |
| **C2** | **UICrit** (arXiv 2407.08850) | 2024-07 | 10K human-written UI critique dataset (paired UI + critique text). Used to fine-tune MLLM critics | ★ Possible future fine-tune target if we ever train a Crumb-specific verifier head. Out of v0.1 scope; archive for v1. |

### D. Production tooling (3 sources — what frontier ships)

| # | Source | Year / Source | Mechanism | Direct relevance to Crumb |
|---|---|---|---|---|
| **D1** | **DESIGN.md spec** (Google Labs / Stitch, github.com/google-labs-code/design.md) | 2026-03 open-sourced | **YAML frontmatter (design tokens) + Markdown prose (rationale)**. Drop-in: any agent (Claude Code / Cursor / Copilot) reads at project root. "Token clarity + minimize hallucinations" | ★★★ **Direct upgrade path for `agents/specialists/game-design.md` and `artifacts/DESIGN.md`**. Token-prose split is more LLM-readable than our current freeform Markdown. Will inform game-design.md prompt enrichment. |
| **D2** | **Cursor Composer 2** (cursor.com/blog/composer-2) | 2026-03 | 200K token context, parallel agent lanes (refactor + test agents side-by-side, **visual diffs streaming into both**), browser/image-gen tools optional | ★ Validates the split-pane visual-feedback pattern. Crumb's Studio waterfall could surface a similar dual-lane (build vs verify) view. Out of vision-D5 scope; informs Studio L4. |
| **D3** | **Stitch Vibe Design** (developers.googleblog.com) | 2026-03 | Native Gemini multimodal: text-prompt OR screenshot-input → HTML/CSS production code. "Reasonably clean code output that gives developers a working starting point rather than a Figma file they need to translate manually" | ★★ Confirms screenshot-as-input is now production-ready (not research). Gemini 3.1 Pro spec note: *"native multimodal training particularly strong for screenshot debugging — paste a screenshot of a broken UI, it writes the CSS fix."* Direct fit for Crumb's verifier path. |

### E. Reference compilations (1 source — for L4)

| # | Source | What it is | Direct relevance to Crumb |
|---|---|---|---|
| **E1** | **VoltAgent awesome-design-md** (github.com/VoltAgent/awesome-design-md) | Curated DESIGN.md per brand (Spotify / Stripe / Linear / Notion etc.) — drop into a project, agent generates matching UI | ★★ Pre-built reference set for Crumb's L4 (`assets/visual-references/`). Instead of authoring our own card-game / casual / runner DESIGN.md from scratch, we can fork from this collection. |

---

## Crumb-specific design implications

### Implication 1 — vision-D5 sub-verifier (L2)
- **Pattern**: ReLook's MLLM-as-tool critic (B1).
- **Rubric**: WebCoderBench-style multi-dim (A2) — 5 axes matching builder.md Quality bar §1-9 (interactive states / motion easing / typography / palette / empty-loading-error / touch-target / whitespace / sound / card-frame DRY). Reduces single-number D5 ambiguity to per-axis 0-2 score.
- **Anti-hacking**: ReLook zero-reward rule. If `qa.result.screenshot_path` missing OR Playwright reported `runtime_invariants.player_below_ground=true`, vision-D5 = 0 mandatory (mirrors anti-deception Rule 12/13 floor caps).
- **Inference cost**: Decouple per ReLook — the verifier carries the multimodal cost, but the builder's iteration in `VISUAL_REFINE` mode (L3) only sees a text critique + screenshot reference, not another full multimodal call.

### Implication 2 — DESIGN.md / game-design.md upgrade (companion to L2)
- Convert `agents/specialists/game-design.md` from freeform Markdown to **DESIGN.md spec format** (D1):
  - YAML frontmatter for design tokens (palette / spacing / motion / typography)
  - Markdown prose for rationale + per-genre profile (casual-portrait / pixel-arcade / sidescroll-2d / flash-3d-arcade)
- Mirror the same upgrade for `artifacts/DESIGN.md` produced by planner-lead.
- Builder reads the YAML directly; verifier reads the Markdown rationale to ground D5 critique in declared design intent (not its own assumptions).

### Implication 3 — Reference UI library (L4)
- VoltAgent awesome-design-md (E1) as the seed. Fork the most relevant brand sets for casual game UI (Notion / Linear for typography, Spotify for color richness, Apple Music for motion).
- Add Crumb-specific game-genre DESIGN.md files: `assets/visual-references/card-game.md`, `casual-portrait.md`, `pixel-arcade.md`. Each pairs a YAML token block with a 1-2 screenshot reference image (Hearthstone, Balatro, Slay the Spire for card-game; Royal Match, Toon Blast for casual-portrait; Vampire Survivors, Brotato for pixel-arcade).
- Builder's sandwich auto-inlines the matching genre file when `state.task_ledger.genre_profile` is set.

### Implication 4 — Engine-agnostic eval gate (D2/D6 confirmation)
- OpenGame-Bench (A3) "valid run" definition = (builds + serves + no fatal + non-empty screenshot) is **byte-identical** to Crumb's qa-check-playwright Stage 1. Frontier-aligned by accident; cite this in the next anti-deception PR description as external validation.

### Implication 5 — Caveat for vision-LLM weaknesses (A4)
- VLMs lag on "fine details required for accurate scene understanding and parsing complex UI elements" (VideoGameQA-Bench finding).
- **Mitigation**: rubric-anchored prompts (5-axis structured form, not "rate this UI"). Matches G-Eval (CoT + form-filling) pattern from [[bagelcode-llm-judge-frontier-2026]].
- **Mitigation**: cross-check vision-D5 against text-D5; large divergence (> 1.5 score points) triggers `kind=audit body=vision_text_judge_divergence` for human review rather than silently picking one.

---

## Implementation matrix (mapping sources to PR scope)

| Crumb feature | Primary source | Secondary | PR target |
|---|---|---|---|
| L2 vision-D5 verifier | B1 ReLook (loop shape) | A2 WebCoderBench (multi-dim rubric) | feat/vision-d5-verifier |
| L3 VISUAL_REFINE loop | B1 ReLook (Forced Optimization) | D2 Cursor Composer 2 (visual diff UI) | feat/visual-refine-verdict |
| L4 reference UI library | E1 VoltAgent awesome-design-md | D1 Google DESIGN.md spec | feat/visual-references-pack |
| game-design.md → DESIGN.md format | D1 Google DESIGN.md | D3 Stitch Vibe Design | refactor/game-design-md-as-design-md |
| qa-check Stage 1 frontier validation | A3 OpenGame-Bench | A4 VideoGameQA-Bench (caveats) | docs/qa-check-frontier-citation |

---

## Open questions for L2 / L3 design

1. **Vision-D5 model choice**: Gemini 3.1 Pro (native multimodal, lowest latency for screenshot path per D3) vs Claude Opus 4.7 vision (highest aesthetic prior per C1) vs **dual judge consensus** (mirror multi-judge consensus 97-98% F1 from [[bagelcode-llm-judge-frontier-2026]]). Trade-off: latency × cost × bias-mitigation.
2. **VISUAL_REFINE iteration cap**: ReLook uses Forced Optimization with no fixed cap (only monotonic-improving accepted). Crumb should add 2-iteration hard cap to bound runaway (per [[bagelcode-budget-guardrails]] §"too_many_*").
3. **DESIGN.md migration scope**: rewrite `agents/specialists/game-design.md` as a DESIGN.md (token-prose split) wholesale, OR add a YAML frontmatter to the existing file as a backward-compatible upgrade. Wholesale is cleaner; backward-compat preserves git history.
4. **VLM fine-detail caveat**: A4 says VLMs miss fine UI details. For Phaser games (canvas-rendered, not DOM-inspectable), this matters more than for DOM-rendered web apps. Should the vision-D5 prompt force a specific zoom-in pattern (e.g. "zoom into the card frame for legibility check, then the full layout for hierarchy")? Open.

---

## Sources (URLs for re-verification)

- [Design2Code — ACL Anthology](https://aclanthology.org/2025.naacl-long.199/)
- [Design2Code — HuggingFace blog](https://huggingface.co/blog/mikelabs/design2code-benchmarking-multimodal-code-generatio)
- [ReLook — arXiv 2510.11498](https://arxiv.org/abs/2510.11498)
- [ReLook — Semantic Scholar](https://www.semanticscholar.org/paper/ReLook:-Vision-Grounded-RL-with-a-Multimodal-LLM-Li-Zhang/437a6d5f2e171a02423bd6deccfbeb562073d77f)
- [WebCoderBench — arXiv 2601.02430](https://arxiv.org/html/2601.02430v1)
- [OpenGame-Bench — arXiv 2604.18394](https://arxiv.org/html/2604.18394v1)
- [MLLM as a UI Judge — arXiv 2510.08783](https://arxiv.org/html/2510.08783v1)
- [UICrit — arXiv 2407.08850](https://arxiv.org/html/2407.08850v2)
- [VideoGameQA-Bench — arXiv 2505.15952](https://arxiv.org/html/2505.15952v1)
- [Google DESIGN.md spec — github.com/google-labs-code/design.md](https://github.com/google-labs-code/design.md)
- [VoltAgent awesome-design-md — github.com/VoltAgent](https://github.com/VoltAgent/awesome-design-md)
- [Stitch — Google Developers Blog](https://developers.googleblog.com/stitch-a-new-way-to-design-uis/)
- [Cursor Composer 2 launch](https://cursor.com/blog/composer-2)
- [Turing case study — 250-prompt visual rubric](https://www.turing.com/case-study/evaluating-ai-generated-ui-designs)
