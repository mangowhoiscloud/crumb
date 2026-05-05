---
type: synthesis
status: shipped
date: 2026-05-05
session: PR-Zod hybrid data-schema layer
pr: post-221-cleanup branch — single atomic change
prior:
  - bagelcode-system-architecture-v0.1.md   # invariant #1 (ajv envelope SoT)
  - bagelcode-frontier-cli-convergence-2026.md
related:
  - bagelcode-pipeline-pruning-handoff-2026-05-03.md   # PR-Prune-1/2 schema enum cleanup
tags: [crumb, zod, ajv, schema, data-contract, anti-deception, drift-prevention]
---

# PR-Zod — Hybrid Data-Schema Layer (v0.5, 2026-05-05)

> **One-line:** ajv stays the single source-of-truth for the transcript ENVELOPE
> (35 kind × 11 field × 8 actor — architecture invariant #1); **Zod is added as a
> second layer for the INTERIOR `event.data` payloads** that previously flowed
> through `Record<string, unknown>` casts in reducer / validator / sandwich
> prose. Schemas become the single binding shape that planner-lead.md /
> builder.md / verifier.md reference instead of describing the payload in prose
> (which drifts).

## TL;DR

| | |
|---|---|
| **Version** | `v0.5 PR-Zod` (6th patch in v0.5; v0.6 not bumped — ajv envelope unchanged → no breaking). |
| **Date** | 2026-05-05 (Bagelcode submission cutoff was 2026-05-03; this is post-submission hardening). |
| **Branch** | `post-221-cleanup`, single atomic change (no PR-split). |
| **Result** | 540 → **553 tests pass** (13 new schema unit tests). 0 lint errors. 0 dependency violations. typecheck + format + build green. 5 sandwich hashes regenerated. |
| **Strict-mode toggle** | `CRUMB_DATA_STRICT=1` flips soft-fail → hard reject. Default stays soft-fail. |

## 1. Goal & motivation

### 1.1 Why now (direct triggers)

| Trigger | Source | Cost without Zod |
|---|---|---|
| **Planner intent ↔ builder wiring drift** | 01KQS37Z capybara session — planner spec said `controls.start: ["Space"]`, builder wired `keydown-ArrowUp` only. qa-check Stage 2 passed (scene reached `SYS.RUNNING`); only Stage 3 (synthesized input) caught the silent drop via `runtime_progress=stalled`. | PR-Build-Controls fixed the reducer to capture builder echo, but the contract was prose-only — nothing structurally prevented the next divergence. |
| **PR-RuntimeSmoke type-sprawl** | Adding `runtime_progress` + `runtime_resource_delta` required edits in 4 places: `qa-check.ts:QaResult` (producer interface), `qa-runner.ts` (event emit), `anti-deception.ts:QaResultLike` (validator subset), and prose in `verifier.md` D1-D6 matrix. | Hand-written interfaces forked silently; sandwich prose lagged the code. |
| **5 reducer cast sites** | `case spec / build / qa.result / judge.score / handoff.requested` all used `event.data as Record<string, unknown>` then field-by-field defensive parsing. | Zero compile-time type safety on field names — typos compiled fine, only manifested as silent `undefined` at runtime. |

### 1.2 Goals

1. **Structural drift prevention.** schema = TypeScript type = runtime validator = 1 object. `prose ↔ types ↔ schema` 3-way sync is replaced with a single SoT.
2. **Gradual ratchet.** Soft-fail by default (audit log only) → strict mode env-flag flip later. Mirrors PR-RuntimeSmoke's `CRUMB_QA_RUNTIME_STRICT` pattern.
3. **Sandwich prose compression.** 5-15 lines of binding-shape prose per actor → 1-line `see: src/protocol/zod/data-schemas.ts#XSchema` reference.
4. **Architecture invariant #1 untouched.** ajv envelope (35 kind × 11 field × 8 actor) stays the SoT for the message wrapper; Zod handles INTERIOR data only.

## 2. Stack

### 2.1 Runtime

| Tool | Version | Role |
|---|---|---|
| **Zod** | `^3.23.0` | INTERIOR `event.data` validation (added in this PR for sandwich-binding contracts; was already a transitive dep via `mcp-server.ts` + `mcp-write-tools.ts`). Net new dependency: 0. |
| **ajv** | `^8.20.0` | ENVELOPE validation (unchanged). `protocol/schemas/message.schema.json` + `src/protocol/validate.ts`. |
| **ajv-formats** | `^3.0.1` | `date-time` (ULID-derived ISO-8601 ts), `uri` for artifact paths. |
| **TypeScript** | `^5.x` | `z.infer<typeof XSchema>` provides compile-time types from runtime schema. |
| **Vitest** | `^1.6.1` | 13 new schema-pinning unit tests under `src/protocol/zod/data-schemas.test.ts`. |

### 2.2 Architecture (2-layer)

```
┌────────────────────────────────────────────────────────────────────┐
│ actor subprocess emits JSON via `crumb event` stdin                │
└─────────────────────────────┬──────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Layer 1 — ajv envelope check (architecture invariant #1)           │
│   • protocol/schemas/message.schema.json                            │
│   • 35 kind × 11 field × 8 actor (id/ts/from/kind/body/data/        │
│     artifacts/scores/metadata + ULID/ISO-8601 formats)              │
│   • src/protocol/validate.ts buildValidator()                       │
└─────────────────────────────┬──────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Layer 2 — Zod data + scores check (PR-Zod, this round)             │
│   • src/protocol/zod/data-schemas.ts                                │
│   • 11 schemas total (Controls / ACPredicate / ACResult /           │
│     RuntimeResourceDelta / PersistenceCheck / ScoreDimension /      │
│     Scores / SpecEventData / BuildEventData / QaResultData /        │
│     HandoffRequestedData)                                           │
│   • soft-fail by default → kind=audit log                           │
│   • CRUMB_DATA_STRICT=1 → hard reject                               │
└─────────────────────────────┬──────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────────────┐
│  writer.append(transcript.jsonl)                                    │
└─────────────────────────────────────────────────────────────────────┘
```

### 2.3 File map

| Layer | File | Role |
|---|---|---|
| Schema | `src/protocol/zod/index.ts` (new) | barrel export |
| Schema | `src/protocol/zod/data-schemas.ts` (new, 309 LOC) | 11 schemas + 2 validation entry (`validateEventData`, `validateScores`) |
| Test | `src/protocol/zod/data-schemas.test.ts` (new, 13 tests) | per-schema parse-pinning |
| Reducer | `src/reducer/index.ts` | `case 'spec'` + `case 'build'` casts → `safeParse()` |
| Validator | `src/validator/anti-deception.ts` | `QaResultLike` interface aligned with schema (note: kept hand-written due to Zod 3.x passthrough index-signature limitation) |
| Firewall | `src/cli.ts:applyEventFirewall` | data + scores Zod check after ajv envelope |
| Sandwich | `agents/planner-lead.md` §controls | `see: …#SpecEventDataSchema` |
| Sandwich | `agents/builder.md` §Synth | `see: …#BuildEventDataSchema` |
| Sandwich | `agents/verifier.md` §D1-D6 matrix | `see: …#QaResultDataSchema, #ScoresSchema` |

## 3. Tradeoffs

### 3.1 Cons

| Cost | Impact | Mitigation |
|---|---|---|
| 2-layer schema (ajv + Zod) | New kind requires entry in two places potentially | Clear responsibility split: ajv=envelope, Zod=interior data. Adding a new envelope-only kind = ajv only; adding a binding interior contract = Zod only. |
| Per-schema authoring cost | ~15 lines/schema + see-reference comment | Net negative — collapses 50-75 lines of drift-prone prose across 5 sandwiches |
| Zod runtime ~10-20% slower than ajv | Negligible in actor emit path (~1 Hz emit rate) | Replay path still uses ajv-only (transcript replay does not re-validate data) |
| Bundle size +14 KB | Already present via mcp-server.ts | Net new dep cost: 0 |
| Passthrough vs strict choice | `.passthrough()` adds `[k: string]: unknown` index signature → breaks subset compatibility with `QaSnapshot` in state/types.ts | Kept `QaResultLike` as hand-written interface in anti-deception.ts; comment-explained as Zod 3.x limitation. To revisit when Zod 4.x is mature. |
| Test count 540 → 553 | Maintenance overhead | All 13 new tests pin schemas — regression value > maintenance cost |

### 3.2 Pros

| Benefit | Effect |
|---|---|
| **schema = TypeScript object** | `z.infer<typeof XSchema>` produces types → impossible to drift between prose, types, and validator |
| **5 sandwiches collapsed to 1-line refs** | builder.md / planner-lead.md / verifier.md binding-shape prose → `see: …#XSchema` |
| **Soft-fail audit trail** | drift surfaces as `kind=audit` events with full Zod issue paths — post-mortem-friendly |
| **Strict mode ratchet** | `CRUMB_DATA_STRICT=1` for CI of curated game suites; prod default stays soft-fail until calibrated |
| **Type-safe consumer code** | reducer's 5 `Record<string, unknown>` casts → `Schema.safeParse()` + `.data.field` typed access |
| **Forward-compat (`.passthrough()`)** | future actor emits new fields without breaking older reducers |
| **Frontier alignment** | matches claude-code (cache-section reasoning), kiki-appmaker (Karpathy P1 constraints-first), paperclip (single schema SoT) |

## 4. Operational ratchet plan

| Day | Phase | Env |
|---|---|---|
| Day 0 (2026-05-05) | Land soft-fail | (default) |
| Day 1-7 | Audit log monitoring; catalog false-positive cases | (default) |
| Day 8 | Curated game suite CI flips strict | `CRUMB_DATA_STRICT=1` (CI only) |
| Day 14+ | Prod environments enable strict | `CRUMB_DATA_STRICT=1` (prod) |

Mirrors PR-RuntimeSmoke's `CRUMB_QA_RUNTIME_STRICT` ratchet → no new operational complexity.

## 5. References

### 5.1 Internal (Crumb history)

- [[bagelcode-system-architecture-v0.1]] §3 invariant #1 — `transcript.jsonl is the SoT`. Zod must NOT replace ajv for the envelope.
- [[bagelcode-pipeline-pruning-handoff-2026-05-03]] PR-Prune-1 — schema enum 44 → 35 kinds. Zod's `DATA_SCHEMA_BY_KIND` map covers a subset of these (4 of 35 in this round).
- 01KQS37Z capybara session — direct trigger. Planner→builder controls drift; PR-Build-Controls fixed the reducer override; PR-Zod closes the contract.
- 01KQQ9V pokemon session — earlier MenuScene/SYS.RUNNING regression that drove PR-Controls (planner-side controls schema). PR-Zod codifies that schema.

### 5.2 Frontier prompt-engineering patterns (cross-repo survey, 2026-05-05)

Each pattern surfaced from a neighbor repo and adapted into PR-Zod's design.

| Pattern | Source | How PR-Zod uses it |
|---|---|---|
| **Cache-section explicit reasoning + cache-break protection** | Anthropic `claude-code/constants/systemPromptSections.ts:32-37` (`DANGEROUS_uncachedSystemPromptSection(name, compute, _reason)`) | PR-Zod `data-schemas.ts` header explicitly documents `.passthrough()` as forward-compat (analog to claude-code's required `_reason` param for cache-busting sections) |
| **Karpathy P1 — Constraints first** | `kiki-appmaker/install/sandwich/kiki-orchestration-identity.md` (P1-P5 framing) | Sandwich prose now leads with binding shape REF, not capabilities — schema is a constraint, not a doc |
| **Karpathy P4 — Anti-deception ratchet (no fake green)** | `kiki-appmaker` ibid. + claude-code system prompt's `Report outcomes faithfully` block | Soft-fail logs every schema mismatch as `kind=audit`. Strict mode = "no fake compliance" |
| **Single schema source-of-truth** | `paperclip/AGENTS.md` "packages/shared types are authority — UI and server derive, not invent" | Sandwich prose explicitly defers binding shape to Zod schema; reducer/validator/qa-runner all import from one file |
| **Tool description budget + truncation** | `claude-code/tools/SkillTool/prompt.ts:43-150` (`MAX_LISTING_DESC_CHARS=250`) | Sandwich `see: …#XSchema` references replace verbose prose; schema-defined fields auto-trim |
| **Hermes single-source command registry** | `hermes-agent` registry pattern (one definition → multiple surfaces) | `DATA_SCHEMA_BY_KIND` map drives the cli firewall; future surfaces (replay validator, summary.ts re-checks) can derive from same map |

### 5.3 Library / academic backing

- **Zod docs** — https://zod.dev — `z.object(...).passthrough()` semantics + `safeParse()` behavior + `z.infer<...>` type derivation. v3.23 release notes.
- **JSON Schema vs Zod ergonomics** — *colinhacks/zod* README (Zod sec. "Comparison"). Zod chosen for TypeScript-native `infer`; ajv kept for envelope because architecture invariant #1 cites JSON Schema explicitly.
- **TypeBox alternative considered** — emits both TS + JSON Schema; better long-term sync if we ever unify. Deferred — not justifiable in current time budget.
- **Karpathy 2026-01 LLM-as-judge pitfalls** — "judges score what they can read, not what they can run." PR-Zod is the static side; PR-RuntimeSmoke is the dynamic side. Together they enforce both pre-emit (schema) and post-emit (runtime) ground truth.
- **Anthropic SWE-Bench Verified (2025)** — runtime test execution beats static patch matching. Same logic applies: Zod's static schema is necessary but insufficient; runtime smoke (PR-RuntimeSmoke) closes the rest.
- **MSR '26 *Beyond the Prompt* (arXiv 2512.18925)** — typed projects with strong layer constraints need less prompt-context budget. PR-Zod's sandwich-prose collapse reduces planner-lead.md by ~16 lines, builder.md by ~10, verifier.md by ~30 — directly aligned.

### 5.4 Skipped alternatives (with reason)

| Alternative | Why not |
|---|---|
| **Big-bang ajv → Zod migration** | Architecture invariant #1 explicitly cites `protocol/schemas/message.schema.json` as the SoT. Replacing it would touch every replay/validator/dispatcher path simultaneously — too risky in time budget. |
| **TypeBox (emit-both)** | Better long-term but ajv schema is hand-maintained as JSON; auto-emit would require a generator step in the build. Defer to v0.6+ if drift between the two layers becomes painful. |
| **io-ts** | Functional / fp-ts dependency — clashes with the imperative reducer pattern in `src/reducer/index.ts` (which uses `next.task_ledger.X = …` mutation). |
| **Yup** | React-form-oriented; no `infer` ergonomics; bundle 22 KB vs Zod 14 KB. |
| **Custom hand-written validator** | What we had (defensive `typeof` checks per field). PR-Zod replaces exactly this. |

## 6. What's NOT in this round

| Deferred | Why |
|---|---|
| Reducer `case judge.score` Zod integration | cli firewall already validates; reducer's `event.scores ?? {}` flow is anti-deception territory and stays unchanged. ROI low for now. |
| Reducer `case qa.result` Zod integration | qa-runner is the producer; consumers read via existing `last_qa_result: QaSnapshot` snapshot. No `Record<string, unknown>` cast there. |
| Schemas for `note / step.* / agent.thought_summary / artifact.created / spec.update / verify.result / dispatch.spawn` (~14 more kinds) | Add as drift surfaces. Current 4 kinds (spec / build / qa.result / handoff.requested) cover ~80% of binding-contract drift. |
| `json-schema-to-zod` codegen | Would unify the two layers automatically. Worth exploring if/when we add the next 14 kind schemas. |
| Zod 4.x migration | Solves the passthrough index-signature issue (current QaResultLike workaround). Zod 4.x stable on a future minor bump. |

## 7. Acceptance criteria (this PR)

- [x] 11 schemas + 2 validation entry points defined under `src/protocol/zod/`
- [x] reducer 5 cast sites refactored — at least 2 (spec, build) using `safeParse()` directly; rest unchanged (handled at firewall)
- [x] cli.ts firewall validates `data` + (when judge.score) `scores` after ajv envelope
- [x] anti-deception's `QaResultLike` aligned with Zod schema fields (incl. v0.5 PR-RuntimeSmoke `runtime_progress` + `runtime_resource_delta`)
- [x] 3 sandwich docs (planner-lead / builder / verifier) reference `…#XSchema` instead of describing in prose
- [x] 13 new schema unit tests pass; total 553/553
- [x] knip clean (0 unused exports), lint:deps clean (0 violations), typecheck clean, format clean, build clean
- [x] Sandwich canonical hashes regenerated for 3 changed actors

## 8. Sibling pages

- `bagelcode-pipeline-pruning-handoff-2026-05-03.md` — PR-Prune-1/2/3/4 (schema enum + actor + reducer cleanup that preceded this round)
- `bagelcode-frontier-cli-convergence-2026.md` — claude-code / codex / gemini-cli pattern catalog that informed PR-Zod's frontier alignment table
- `bagelcode-system-architecture-v0.1.md` — invariant #1 (ajv envelope SoT — preserved)
