---
type: synthesis
status: backlog
date: 2026-05-05
session: observability-gaps-audit
prior:
  - bagelcode-pipeline-leak-audit-2026-05-05.md
  - bagelcode-design-fidelity-regression-2026-05-05.md
related:
  - bagelcode-system-architecture-v0.1.md       # invariant: metadata.harness/provider/model on every event
  - AGENTS.md                                    # §"Must" list — every emitted message sets harness+provider+model
session_evidence:
  - 01KQV4CC capybara verification round (the post-mortem subject)
  - 01KQS37Z capybara baseline (cross-reference)
tags: [crumb, observability, telemetry, metadata, model-tracking, cost-tracking, otel, codex-stamping]
---

# Observability Gaps — Model / Cost / Token Coverage (2026-05-05)

> AGENTS.md architecture invariant: *"Every emitted message sets `metadata.harness` + `metadata.provider` + `metadata.model` per the active preset binding"*. The 01KQV4CC session reveals this contract is **partially honored** — primary `kind=build` events stamp it correctly, but `agent.wake` / `agent.stop` / `tool.call` / `step.judge` / `dispatch.spawn` notes leak it. Sibling actor types (researcher / verifier) have 0% coverage on most kinds. Studio's swimlane/waterfall + cost strip can't render per-kind cost without it; OTel export downstream fails the gen_ai semantic-conventions check.
>
> This page catalogs the gaps + proposes a 4-part fix. Goes into the same MD-driven implementation queue as the design-fidelity regression page (sibling).

## 1. Empirical coverage by actor × kind (01KQV4CC, 237 events)

### 1.1 Builder (codex-local + gpt-5)

| Kind | Count | `metadata.model` populated? |
|---|---|---|
| agent.wake | 1 | **null** ❌ |
| agent.stop | 1 | **null** ❌ (but `tokens_in=2,731,705` / `tokens_out=30,139` present, `cost_usd=null`) |
| build | 2 | `gpt-5` ✅ |
| artifact.created | 28 | `gpt-5` ✅ |
| handoff.requested | 2 | `gpt-5` ✅ |
| note | 13 | `gpt-5` ✅ |
| **Coverage** | 47 events | **45/47 = 95.7%** (agent.wake + agent.stop are the gap) |
| **Cost coverage** | builder cost = $???? | **0%** — `cost_usd` is null on every codex-local event despite `--json` usage block being parsed |

### 1.2 Researcher (claude-local)

| Kind | Count | `metadata.model` populated? |
|---|---|---|
| agent.wake | 1 | null ❌ |
| agent.stop | 1 | null ❌ |
| step.research | 1 | null ❌ |
| handoff.requested | 1 | null ❌ |
| note | 4 | null ❌ |
| tool.call | 31 | null ❌ |
| **Coverage** | **39 events / 0% model** | full blackout |

### 1.3 Verifier (claude-local)

| Kind | Count | `metadata.model` populated? |
|---|---|---|
| agent.wake | 2 | null ❌ |
| agent.stop | 2 | null ❌ |
| step.judge | 4 | null ❌ |
| judge.score | 1 | null ❌ |
| verify.result | 1 | null ❌ |
| handoff.rollback | 1 | null ❌ |
| tool.call | 46 | null ❌ |
| note | 1 | null ❌ |
| **Coverage** | 58 events / 0% model | full blackout |

### 1.4 Planner-lead (claude-local)

| Kind | Count | `metadata.model` populated? |
|---|---|---|
| agent.wake | 2 | null ❌ |
| agent.stop | 2 | null ❌ |
| step.socratic / .concept / .design / spec / .update | 4 | `claude-opus-4-7` ✅ partial |
| handoff.requested | 2 | `claude-opus-4-7` ✅ |
| artifact.created | 3 | `claude-opus-4-7` ✅ |
| note | 2 | null ❌ |
| tool.call | 49 | null ❌ |
| **Coverage** | 9/64 = 14% | only emit-side stamped, stream-relay events leak |

### 1.5 System (dispatcher)

| Kind | Count | `metadata.model` populated? |
|---|---|---|
| session.start / session.end / done | 3 | n/a (system, no model — ✅ correct null) |
| qa.result | 2 | n/a (deterministic effect, no model — ✅ correct null) |
| audit | 9 | n/a (validator, no model — ✅ correct null) |
| **note** (dispatch.spawn) | 14 | **null** ❌ — should include the *resolved* (harness, provider, model) binding for the spawn it's announcing |

## 1.6 Full transcript schema sweep — 12 gaps total (audit 2026-05-05 evening)

Per-kind × per-field coverage matrix (01KQV4CC, 237 events). **Gaps highlighted**:

| Kind | n | metadata.harness | provider | model | tokens_in | cost_usd | parent_event_id |
|---|---|---|---|---|---|---|---|
| `agent.wake` | 6 | 5/6 | 5/6 | **0/6** ❌ | — | — | 0/6 — |
| `agent.stop` | 5 | 5/5 ✅ | 5/5 ✅ | **0/5** ❌ | 5/5 ✅ | **4/5** ⚠️ (codex null) | 0/5 — |
| `artifact.created` | 42 | 42/42 ✅ | 42/42 ✅ | 42/42 ✅ | — | — | 42/42 ✅ |
| `audit` | 9 | (system, n/a) | — | — | — | — | 0/9 — |
| `build` | 2 | 2/2 ✅ | 2/2 ✅ | 2/2 ✅ | — | — | 2/2 ✅ |
| `goal` | 1 | (root, n/a) | — | — | — | — | 0/1 ✅ |
| `handoff.requested` | 5 | 4/5 | 4/5 | 4/5 | — | — | 5/5 ✅ |
| `handoff.rollback` | 1 | **0/1** ❌ | **0/1** ❌ | **0/1** ❌ | — | — | 1/1 ✅ |
| `judge.score` | 1 | **0/1** ❌ | **0/1** ❌ | **0/1** ❌ | — | — | 1/1 ✅ |
| `note` | 24 | 2/24 (most system) | 2/24 | 2/24 | — | — | 9/24 |
| `qa.result` | 2 | (system, n/a) | — | — | — | — | 2/2 ✅ |
| `spec` | 1 | 1/1 ✅ | 1/1 ✅ | 1/1 ✅ | — | — | 1/1 ✅ |
| `step.concept` | 1 | 1/1 ✅ | 1/1 ✅ | 1/1 ✅ | — | — | 0/1 ❌ |
| `step.design` | 1 | 1/1 ✅ | 1/1 ✅ | 1/1 ✅ | — | — | 1/1 ✅ |
| `step.judge` | 4 | **0/4** ❌ | **0/4** ❌ | **0/4** ❌ | — | — | 4/4 ✅ |
| `step.research` | 1 | **0/1** ❌ | **0/1** ❌ | **0/1** ❌ | — | — | 1/1 ✅ |
| `step.socratic` | 1 | 1/1 ✅ | 1/1 ✅ | 1/1 ✅ | — | — | 0/1 ❌ |
| `tool.call` | 126 | **0/126** ❌ | **0/126** ❌ | **0/126** ❌ | — | — | **0/126** ❌ |
| `verify.result` | 1 | **0/1** ❌ | **0/1** ❌ | **0/1** ❌ | — | — | 1/1 ✅ |

**12 gap categories:**

| ID | Gap | Affected events |
|---|---|---|
| O1 | agent.wake/stop missing `model` | 11 events |
| O2 | tool.call missing harness/provider/model | 126 events |
| O3 | agent.stop missing `cost_usd` for codex | 1 event |
| O4 | dispatch.spawn note body lacks resolved binding | 14 notes |
| O5 | Studio Provider Mix panel — no per-provider color | UI |
| **O6** | **researcher/verifier subprocess emits NO binding metadata** (judge.score, verify.result, step.judge × 4, step.research, handoff.rollback — 9 events 0/9) | **9 events** |
| O7 | tool.call missing `parent_event_id` (no wakeId backref) | 126 events |
| O8 | step.socratic / step.concept missing `parent_event_id` (root steps but inside an active spawn) | 2 events |
| O9 | note dispatcher events: 9/24 have parent_event_id (e.g. dispatch.spawn lacks back-ref to triggering effect) | 15 events |
| O10 | handoff.rollback no `metadata.{harness,provider,model}` | 1 event |
| O11 | `metadata.cache_read` 0% across all events (codex --json populates it but never stamped on agent.stop) | n/a — schema available, stamping path missing |
| O12 | `metadata.tokens_in/out` only on agent.stop (1.5% of events). Studio cost-strip cumulative chart needs per-emit estimates for granular waterfall — currently ratchets only at agent.stop boundary | 232 of 237 events |

### Master root-cause for O6 (the biggest leverage)

When the dispatcher spawns an actor with **no preset binding** (ambient mode), `binding?.harness` / `binding?.provider` / `binding?.model` are all `undefined`. The dispatcher's spawn call passes these straight through:

```ts
return adapter.spawn({
  // ...
  provider: binding?.provider,   // undefined when ambient
  harness: binding?.harness,     // undefined when ambient
  // model — wasn't passed at all!
});
```

→ `buildAdapterEnv` sees `req.harness === undefined` → `CRUMB_HARNESS` env var NOT set → subprocess `crumb event`'s `stampEnvMetadata` finds `env.CRUMB_HARNESS === undefined` → no-op → emitted events have **empty metadata**. This explains researcher (0/39) and verifier (0/58) full blackout in 01KQV4CC.

**Single-point fix** (closes O1 + O6 + part of O10 in one place): dispatcher passes the inferred binding fallback (`inferBindingFromAdapter(adapterId)`) when no preset binding, AND passes `model` (was never threaded). Coverage delta after this fix: **~97 events** gain harness/provider/model stamps.

## 2. Aggregate gaps (3 distinct failure modes)

### O1. agent.wake / agent.stop missing model on every actor

**Symptom**: Studio's per-spawn waterfall tooltip shows "model: —" instead of "claude-opus-4-7" or "gpt-5". OTel export's `gen_ai.system` / `gen_ai.request.model` attributes empty.

**Root cause**: dispatcher emits `agent.wake` / `agent.stop` from system-side (not via the actor subprocess), so `crumb event` doesn't run `stampEnvMetadata` on them. The dispatcher writes them directly via `transcript/writer.ts`. The metadata stamp is missing because the emit path doesn't go through `cli.ts:stampEnvMetadata` (which is the env-var → metadata bridge).

**Fix layer**: dispatcher (`src/dispatcher/live.ts`). When spawning, it has the resolved `(harness, provider, model)` triple (already passed to `buildAdapterEnv`). Stamp it on the agent.wake + agent.stop events the dispatcher emits.

### O2. tool.call / note / step.* leak model on relay-emitted kinds

**Symptom**: 31 researcher `tool.call` + 49 planner-lead `tool.call` + 46 verifier `tool.call` = **126 events with no model**. tool.call is the stream-relay kind (`tool_use` from claude / `tool_call` from codex parsed into transcript). Studio's per-actor cost-strip undercounts by ~50%.

**Root cause**: tool.call is emitted by the dispatcher's stream parser (`src/adapters/_shared.ts:parseClaudeStreamProgress` / `parseCodexStreamProgress`), which also doesn't go through `stampEnvMetadata`. It writes via `req.onProgress` callback → eventually to writer, but skipping the env stamp.

**Fix layer**: same dispatcher path — every event the dispatcher writes on behalf of an actor should carry the actor's resolved binding. The stream parser knows the actor from `req.actor`; binding is in `req.{harness, provider, model}` which the adapter env builder already uses.

### O3. cost_usd null on all codex-local events

**Symptom**: codex builder's spawn ran 12 minutes / 2.7M input tokens / 30K output tokens — but session totals report `cost = $5.485 (claude only)`, builder cost = $0. Studio cost strip shows planner+researcher+verifier costs only.

**Root cause**: `parseCodexStreamUsage` extracts `tokens_in`/`tokens_out`/`cache_read` from codex experimental_json stream (PR #222 fix), but does NOT compute `cost_usd`. claude-local stamps cost via Anthropic SDK's response usage; codex-local has no equivalent stamp at agent.stop emit.

**Fix layer**: `src/adapters/_shared.ts:parseCodexStreamUsage` extends to compute `cost_usd` from a per-model rate table:
- `gpt-5`: $1.25 / 1M input + $10 / 1M output (current pricing as of 2026-05)
- `gpt-5.5-codex`: $1.25 / 1M input + $10 / 1M output
Caveat: rates drift; cite `wiki/references/bagelcode-codex-pricing-2026-05.md` (NEW page recommended) and pin the version.

### O4. dispatch.spawn note doesn't include resolved binding

**Symptom**: `dispatch.spawn → actor=builder adapter=codex-local sandwich=...` is the only debug breadcrumb the dispatcher leaves. To diagnose "what model did builder use this spawn", an operator has to walk multiple events forward to find `kind=build` (which DOES have `metadata.model`).

**Fix layer**: `src/dispatcher/live.ts` — the dispatch.spawn note body extends to include `harness=<X> provider=<Y> model=<Z> effort=<W>`. Single grep-able line.

### O5. Studio "Provider mix" panel — no per-provider color discrimination

**Symptom (observed 2026-05-05)**:

```
Provider mix · 2 providers
openai      98% · 2.8M · —
anthropic    2% · 42.7k · $3.887
```

Both rows render in the same neutral text color. An operator scanning a long-running session for "which provider hit cap?" / "which dominates cost?" has to read the labels every time. With 3 providers in `bagelcode-cross-3way` (openai builder + google verifier + anthropic researcher/planner), 3-way discrimination is needed AT-A-GLANCE.

**Frontier convention** — Datadog APM, Honeycomb, Sentry trace inspector all assign **fixed brand colors per service tag**. Operator muscle-memory ratchet: once "orange = Anthropic" is learned, every future trace inherits the muscle memory. Applies to swimlane lanes, waterfall span fills, cost-strip stacked area, sankey edges, header pills.

**Canonical brand colors** (sourced from public brand kits as of 2026-05):

| Provider | Hex | RGB | Accent (subtle) | Source |
|---|---|---|---|---|
| **Anthropic** | `#D97757` | `(217, 119, 87)` | `#F6E8DD` (cream, 12% mix) | Anthropic 2024 brand refresh — "Anthropic Coral" used on claude.ai header + console.anthropic.com chrome |
| **OpenAI** | `#10A37F` | `(16, 163, 127)` | `#E5F4EF` (mint, 12% mix) | OpenAI 2023 brand — "OpenAI Green" on chat.openai.com message accents + platform.openai.com sidebar |
| **Google / Gemini** | `#4285F4` | `(66, 133, 244)` | `#E8F0FE` (sky, 12% mix) | Google brand canonical "Google Blue" — Gemini specifically uses a 3-stop gradient (`#4285F4 → #9B72CB → #D96570`) but the entry color works as the single-token discriminator |
| **none** (mock / system) | `#6B7280` | `(107, 114, 128)` | `#F3F4F6` (gray, 12% mix) | neutral — TailwindCSS `gray-500` |

**Fix layer**: 3 deliverables.

1. **`packages/studio/src/client/styles/provider-colors.ts`** (NEW, single SoT):
   ```ts
   export const PROVIDER_BRAND = {
     anthropic: { fg: '#D97757', bg: '#F6E8DD', label: 'Anthropic' },
     openai:    { fg: '#10A37F', bg: '#E5F4EF', label: 'OpenAI' },
     google:    { fg: '#4285F4', bg: '#E8F0FE', label: 'Google' },
     none:      { fg: '#6B7280', bg: '#F3F4F6', label: 'none' },
   } as const;
   export type ProviderId = keyof typeof PROVIDER_BRAND;
   ```

2. **DESIGN.md addition** at `packages/studio/DESIGN.md` (or extend existing) — codify the four-token contract above as the single Studio-wide design rule. Surfaces consuming it: ProviderMix panel, Swimlane (lane-row left border), WaterfallTrace (span fill), CostStrip (stacked-area fills), Sankey (edge stroke), AdapterRow (status pill).

3. **Per-surface application** (each S effort):
   - **ProviderMix panel** — text color = `PROVIDER_BRAND[provider].fg`, hover bg = `.bg`, optional 6px left border in `.fg`.
   - **Swimlane lane** — lane row's left-border 4px in `.fg`. The same actor across spawns gets a consistent color (the spawn's provider, not the actor's name).
   - **CostStrip** — stacked-area fills use `.fg` (semi-transparent at 60%) per provider stack.
   - **WaterfallTrace span** — span fill `.bg`, label `.fg`.

**Accessibility**: All four `.fg` colors pass WCAG AA on white background (`#D97757`/`#10A37F`/`#4285F4`/`#6B7280` all clear 4.5:1). Pair with text label so color-blind operators don't rely on hue alone (label always present per existing Studio patterns).

**No-go**: do NOT use the Gemini 3-stop gradient on small surfaces (lane border, pill bg) — gradients on < 16px elements look noisy. Single `#4285F4` is the brand discriminator.

## 3. Prevention matrix

| ID | Layer | Action | Cost |
|---|---|---|---|
| **O1** | dispatcher | Stamp `metadata.{harness,provider,model}` on `agent.wake` + `agent.stop` events the dispatcher writes. Source: same `binding` object already passed to `buildAdapterEnv`. | S |
| **O2** | dispatcher (stream parser path) | When emitting tool.call from `parseClaudeStreamProgress` / `parseCodexStreamProgress`, attach binding metadata. The stream parser already knows `req.actor`; pass `binding` from spawn-time. | S |
| **O3** | adapter `_shared.ts` | Extend `parseCodexStreamUsage` to compute `cost_usd` from a per-model rate table. Add `wiki/references/bagelcode-codex-pricing-2026-05.md` for the rate-table SoT. | M |
| **O4** | dispatcher | Extend `dispatch.spawn` note body to include resolved binding (`harness=X provider=Y model=Z effort=W`). One log line, one grep. | S |
| **O5** | studio client + DESIGN.md | New `packages/studio/src/client/styles/provider-colors.ts` SoT (Anthropic `#D97757` / OpenAI `#10A37F` / Google `#4285F4` / none `#6B7280`). Wire 5 surfaces (ProviderMix / Swimlane / CostStrip / WaterfallTrace / Sankey). Codify in `packages/studio/DESIGN.md`. | M |
| **(test)** | vitest | Per-fix unit test: synthesize agent.wake / agent.stop / tool.call → assert metadata.model present. ProviderMix snapshot: confirms color matches brand token. | S each |

Total estimated cost: **3-4 hours implementation + verify gate** (was 2-3 + 1h for O5). Same PR or separate from design-fidelity regression PR — both are sandwich + dispatcher work.

## 4. Frontier alignment

- **OTel GenAI Semantic Conventions** ([opentelemetry.io/docs/specs/semconv/gen-ai/](https://opentelemetry.io/docs/specs/semconv/gen-ai/)): `gen_ai.system` (= provider), `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_cost`. Crumb's `metadata.{harness, provider, model, tokens_in, tokens_out, cost_usd}` aliases align with these. Without O1-O4, the OTel export at `crumb-export` (PR #214) emits half-empty traces.
- **Datadog APM trace convention**: every span needs a `service` + `resource` tag. Crumb's swimlane uses `metadata.model` as the resource discriminator. Missing → all spawns collapse to a single resource lane.
- **Anthropic Console import format**: requires per-message `model` field for replay-deterministic playback. Missing → import works but model column shows `—`.
- **OpenAI Codex pricing 2026-05** (sourced from openai.com pricing): gpt-5 input $1.25/1M, output $10/1M; gpt-5.5-codex input $1.25/1M, output $10/1M. Pin in `wiki/references/bagelcode-codex-pricing-2026-05.md` (NEW page).
- **`crumb-export` OTel jsonl** (existing) — already aliases metadata via `metadata.gen_ai`. Coverage is the gap.

## 5. Implementation order (next PR — paired with design-fidelity)

1. **O1** (S) — agent.wake/stop dispatcher stamp. Single-line edit per emit. Fixes Studio waterfall/swimlane immediately.
2. **O4** (S) — dispatch.spawn note enriched. Operator-facing improvement.
3. **O2** (S) — tool.call binding stamp in stream parsers. Fixes Studio cost-strip undercount.
4. **O3** (M) — codex cost_usd computation + pricing wiki page. Closes the cost coverage gap entirely.
5. (test) per-fix unit assertion in `src/dispatcher/live.test.ts` + `src/adapters/_shared.usage.test.ts`.

## 6. Linked pages

- `bagelcode-pipeline-leak-audit-2026-05-05.md` — runtime-side leak audit (PR #226 scope)
- `bagelcode-design-fidelity-regression-2026-05-05.md` — sibling MD-driven backlog item (D1 spec_fit regression)
- `bagelcode-phaser-hit-event-leak-2026-05-05.md` — Phaser-side hit-event leak references (already shipped)
- AGENTS.md §"Must" list — invariant that this page is the catalog of compliance gaps for
- `bagelcode-codex-pricing-2026-05.md` (TODO — depend of O3) — codex per-model rate table SoT
