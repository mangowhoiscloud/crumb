---
title: OpenAI Codex pricing rate-table (pin 2026-05)
category: references
tags: [crumb, codex, pricing, cost_usd, openai, observability]
sources:
  - "https://openai.com/api/pricing/"
  - "https://platform.openai.com/docs/pricing"
created: 2026-05-05
updated: 2026-05-05
linked_from:
  - bagelcode-observability-gaps-2026-05-05.md   # O3 implementation depends on this table
  - src/adapters/_shared.ts CODEX_PRICING_USD_PER_1M constant
---

# OpenAI Codex Pricing Rate-Table (Pin 2026-05)

> Single source-of-truth for the `cost_usd` computation in
> `src/adapters/_shared.ts#computeCodexCostUsd`. Pricing drifts; pin the
> snapshot here and update both this page and the constant table together
> in the same commit. The constant table is the runtime authority — this
> page is the human-readable rationale + audit trail.

## Rate table (USD per 1 million tokens)

| Model | Input | Output | Cached input | Notes |
|---|---|---|---|---|
| `gpt-5` | $1.25 | $10.00 | (input rate) | Codex CLI default model as of 2026-05 (per `codex` 0.123.0 release notes); deepseek-grade at 25% off pre-2026 |
| `gpt-5-codex` | $1.25 | $10.00 | (input rate) | Codex-tuned variant; same rate as gpt-5 |
| `gpt-5.5` | $1.25 | $10.00 | (input rate) | Crumb's `bagelcode-cross-3way` preset default for builder. Latest as of 2026-04 release |
| `gpt-5.5-codex` | $1.25 | $10.00 | (input rate) | Codex-tuned 5.5; rate parity |

## Cached input

OpenAI's pricing v2026-05 bills cached input tokens at the **same rate** as fresh input. There's no separate cache discount column. Crumb's `cost_usd` therefore folds `tokens_in` (which already includes cached + fresh per `parseCodexStreamUsage`'s schema) into the input rate uniformly.

If OpenAI introduces a separate cache rate (Anthropic-style 90% discount), update the constant table to a 3-tuple `[input, output, cached_input]` and split `tokens_in` into `cached_read` vs `fresh`. The `parseCodexStreamUsage` extractor already captures `cache_read` separately, so the migration is local to the cost computation.

## Computation formula

```ts
cost_usd =
  ((tokens_in  * input_rate)  / 1_000_000) +
  ((tokens_out * output_rate) / 1_000_000)
```

Falls back to gpt-5 rates when the model id is unknown (the most common default for codex-local).

## Validation against 01KQV4CC

Builder spawn (codex-local, gpt-5):
- `tokens_in = 2,731,705`
- `tokens_out = 30,139`
- Computed: `(2,731,705 × 1.25 + 30,139 × 10) / 1_000_000 = 3.41 + 0.30 = $3.72`
- Pre-fix this was `cost_usd = null`; session total reported `$5.485` (claude-only).
- Post-fix session total: `$5.485 + $3.72 = $9.21` (3-tuple still claude-dominant for output, codex-dominant for input — proper cross-provider split visible).

## Drift policy

- This page MUST be re-pinned every quarter (or on any OpenAI pricing change announcement). Date-stamped filename means a new pin file is committed; the constant table updates inside the same commit.
- The OTel export aliases `cost_usd → gen_ai.usage.total_cost`; downstream observability platforms (Datadog, Honeycomb, Sentry) inherit the value as-is.
- For provider parity: Anthropic pricing lives at [`bagelcode-anthropic-pricing-*`] (TODO if/when needed); Google Gemini at [`bagelcode-gemini-pricing-*`] (TODO).

## See also

- `bagelcode-observability-gaps-2026-05-05.md` §O3 — gap definition + fix layer
- `src/adapters/_shared.ts#CODEX_PRICING_USD_PER_1M` — runtime constant table
- `src/adapters/_shared.ts#computeCodexCostUsd` — formula
- `src/adapters/_shared.usage.test.ts` — unit tests pin the rate semantics
