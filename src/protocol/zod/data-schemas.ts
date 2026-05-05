/**
 * Zod schemas for transcript event `data` payloads (v0.5 PR-Zod, hybrid layer).
 *
 * These schemas describe the BINDING shape of `event.data` for the 5 most
 * load-bearing kinds. The reducer (`src/reducer/index.ts`), validator
 * (`src/validator/anti-deception.ts`), qa-runner (`src/dispatcher/qa-runner.ts`),
 * and verifier sandwich (`agents/verifier.md`) all read `event.data` — without
 * a single source-of-truth, the prose drifts from the code. Zod closes that
 * loop: the schema IS the contract.
 *
 * Layer rules:
 *   - The transcript ENVELOPE (id / ts / from / kind / body / metadata —
 *     the 35 kind × 11 field invariant #1) stays under ajv via
 *     `protocol/schemas/message.schema.json`.
 *   - This file covers INTERIOR `data` payloads only.
 *   - All schemas are `.passthrough()` — unknown fields propagate without
 *     a parse error. Forward-compat: an actor on a newer version may emit
 *     a field the reducer doesn't yet consume; the line still validates.
 *   - Strict mode (`CRUMB_DATA_STRICT=1`) is honored at the consumer's
 *     discretion (cli.ts firewall, anti-deception); strict consumers may
 *     elevate `unknown_field` warnings to rejections.
 *
 * Authoring rules:
 *   - Mirror existing TypeScript interfaces (QaResult, Scores, etc.) so the
 *     `z.infer` output is compatible with current code paths.
 *   - When a sandwich asserts a field is BINDING, mark it `.required()` /
 *     non-optional here. When the sandwich says "MAY echo" or "informational",
 *     mark it `.optional()`.
 *   - Add a `// see: agents/X.md §Y` comment for every binding field so the
 *     audit trail from prose → schema is grep-able.
 */

import { z } from 'zod';

// ─────────────────────────────────────────────────────────────────────────
// Shared sub-schemas
// ─────────────────────────────────────────────────────────────────────────

/**
 * v0.5 PR-Controls / PR-Build-Controls — input mapping echoed by both
 * planner-lead (intent) and builder (binding wiring).
 *
 * Spec phase: planner-lead emits `spec.data.controls` as INTENT.
 * Build phase: builder echoes `build.data.controls` with what it ACTUALLY
 * wired; reducer overwrites task_ledger.controls with build-stage values.
 *
 * see: agents/planner-lead.md §controls, agents/builder.md §Synth,
 *      agents/specialists/game-design.md §4.5
 */
export const ControlsSchema = z
  .object({
    /** At least one synthesizable key for MenuScene advance, OR [] for direct boot. */
    start: z.array(z.string()).default([]),
    /** Whether `page.click('canvas')` is allowed as last-resort start synthesis. */
    pointer_fallback: z.boolean().optional(),
    /** Optional informational action map — builder may extend/override. */
    actions: z.record(z.string()).optional(),
  })
  .passthrough();

/**
 * v0.3.5 — per-AC deterministic predicate (planner-lead → qa-interactive).
 *
 * see: agents/specialists/game-design.md §AC-Predicate-Compile
 */
export const ACPredicateSchema = z
  .object({
    id: z.string(),
    intent: z.string(),
    predicate_js: z.string(),
    action_js: z.string().nullable().optional(),
    wait_ms: z.number().int().nonnegative().optional(),
    timeout_ms: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/**
 * v0.3.5 — per-AC predicate result (qa-interactive → qa.result.ac_results).
 * Ground truth for anti-deception Rule 7.
 */
export const ACResultSchema = z
  .object({
    ac_id: z.string(),
    status: z.enum(['PASS', 'FAIL', 'SKIP']),
    reason: z.string().optional(),
    runtime_ms: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/**
 * v0.5 PR-RuntimeSmoke — Stage 3 leak signal payload. See Rule 12.
 */
export const RuntimeResourceDeltaSchema = z
  .object({
    displayListDelta: z.number().int(),
    tweenDelta: z.number().int(),
    leakSuspected: z.boolean(),
  })
  .passthrough();

/**
 * v0.5 PR-Invariant — Stage 4 player-below-ground signal. See Rule 13.
 */
export const RuntimeInvariantsSchema = z
  .object({
    groundY: z.number().nullable(),
    minPlayerY: z.number(),
    playerBelowGround: z.boolean(),
  })
  .passthrough();

/**
 * v0.4 Phase 7 — per-profile persistence smoke result.
 */
export const PersistenceCheckSchema = z
  .object({
    profile: z.enum(['local-only', 'postgres-anon', 'edge-orm', 'firebase-realtime']).nullable(),
    status: z.enum(['ok', 'fail', 'partial', 'skipped']),
    findings: z.array(z.string()),
    runtime_ms: z.number().int().nonnegative(),
  })
  .passthrough();

// ─────────────────────────────────────────────────────────────────────────
// Score / verdict schemas (judge.score body)
// ─────────────────────────────────────────────────────────────────────────

/**
 * v0.1 D1-D6 source-of-truth matrix.
 * see: agents/verifier.md §D1–D6 Source-of-Truth Matrix
 */
export const ScoreDimensionSchema = z
  .object({
    score: z.number(),
    source: z.enum(['verifier-llm', 'qa-check-effect', 'reducer-auto']),
    lookup: z.string().optional(),
    evidence: z.array(z.string()).optional(),
    auto: z.number().optional(),
    semantic: z.number().optional(),
    quality: z.number().optional(),
  })
  .passthrough();

export const ScoresSchema = z
  .object({
    D1: ScoreDimensionSchema.optional(),
    D2: ScoreDimensionSchema.optional(),
    D3: ScoreDimensionSchema.optional(),
    D4: ScoreDimensionSchema.optional(),
    D5: ScoreDimensionSchema.optional(),
    D6: ScoreDimensionSchema.optional(),
    aggregate: z.number().optional(),
    verdict: z.enum(['PASS', 'PARTIAL', 'FAIL', 'REJECT']).optional(),
    feedback: z.string().optional(),
    courteval: z
      .object({
        grader_msg_id: z.string().optional(),
        critic_msg_id: z.string().optional(),
        defender_msg_id: z.string().optional(),
        regrader_msg_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    audit_violations: z.array(z.string()).optional(),
    deviation: z
      .object({ type: z.enum(['Critical', 'Important', 'Minor']).optional() })
      .passthrough()
      .optional(),
    suggested_change: z.string().optional(),
  })
  .passthrough();

/**
 * Stricter scorecard schema for the verifier's FINAL `kind=judge.score` event.
 *
 * Per the D1-D6 source-of-truth matrix (agents/verifier.md §"D1–D6 Source-of-Truth Matrix"):
 *   - D1 (spec_fit), D3 (observability LLM half), D5 (intervention LLM half) are
 *     `verifier-llm` — only the verifier knows these values; the reducer cannot
 *     reconstruct them. Missing → no scorecard at all.
 *   - D2 (exec), D6 (portability) are `qa-check-effect` — looked up from the prior
 *     `kind=qa.result`. The reducer can fill these in if the verifier omits them,
 *     so they remain OPTIONAL on the scorecard schema.
 *   - D4 (convergence) is `reducer-auto` — same reasoning, optional.
 *   - `aggregate` + `verdict` are required so downstream consumers
 *     (Studio Scorecard, summary aggregator, OTel export) can render without
 *     body-text fallback parsing (PR #235's body fallback was the patch for the
 *     missing-fields case; this schema is the upstream prevention).
 *
 * Soft-fail by default (CRUMB_DATA_STRICT=0): the audit event flags the gap and
 * lets the round continue. Strict mode rejects the event outright.
 */
export const JudgeScoreFinalScoresSchema = z
  .object({
    D1: ScoreDimensionSchema,
    D2: ScoreDimensionSchema.optional(),
    D3: ScoreDimensionSchema,
    D4: ScoreDimensionSchema.optional(),
    D5: ScoreDimensionSchema,
    D6: ScoreDimensionSchema.optional(),
    aggregate: z.number(),
    verdict: z.enum(['PASS', 'PARTIAL', 'FAIL', 'REJECT']),
    feedback: z.string().optional(),
    courteval: z
      .object({
        grader_msg_id: z.string().optional(),
        critic_msg_id: z.string().optional(),
        defender_msg_id: z.string().optional(),
        regrader_msg_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    audit_violations: z.array(z.string()).optional(),
    deviation: z
      .object({ type: z.enum(['Critical', 'Important', 'Minor']).optional() })
      .passthrough()
      .optional(),
    suggested_change: z.string().optional(),
  })
  .passthrough();

// ─────────────────────────────────────────────────────────────────────────
// 5 core kind=<X>.data schemas
// ─────────────────────────────────────────────────────────────────────────

/**
 * `kind=spec` data payload.
 *
 * Bindings (planner-lead.md):
 *   - `acceptance_criteria` ≥ 3 entries, all externally testable (anti-deception).
 *   - `controls` BINDING (PR-Controls) — at least `controls.start: []` for the
 *     direct-boot zero-input contract; non-empty list when MenuScene exists.
 *
 * see: agents/planner-lead.md §Synth, §controls, §AC-Predicate-Compile
 */
export const SpecEventDataSchema = z
  .object({
    acceptance_criteria: z.array(z.string()).min(3),
    controls: ControlsSchema,
    ac_predicates: z.array(ACPredicateSchema).optional(),
    genre_profile: z.string().optional(),
    persistence_profile: z
      .enum(['local-only', 'postgres-anon', 'edge-orm', 'firebase-realtime'])
      .optional(),
    open_questions: z.array(z.string()).optional(),
  })
  .passthrough();

/**
 * `kind=build` data payload.
 *
 * Bindings (builder.md §Synth):
 *   - `file_count` MUST equal the count of preceding `kind=artifact.created`
 *     events this spawn (Rule 8).
 *   - `loc_own_code` total bytes across the multi-file directory.
 *   - `persistence` ∈ {none, postgres}.
 *   - `controls` (PR-Build-Controls) BINDING when MenuScene exists; echo what
 *     keys you ACTUALLY wired. Reducer overwrites task_ledger.controls with
 *     this value, so qa-check Stage 2/3 synthesizes against builder reality,
 *     not planner intent.
 *
 * see: agents/builder.md §Synth, §controls echo
 */
export const BuildEventDataSchema = z
  .object({
    phaser_version: z.string().optional(),
    file_count: z.number().int().nonnegative().optional(),
    loc_own_code: z.number().int().nonnegative().optional(),
    persistence: z.enum(['none', 'postgres']).optional(),
    ac_addressed: z.array(z.string()).optional(),
    open_questions: z.array(z.string()).optional(),
    controls: ControlsSchema.optional(),
  })
  .passthrough();

/**
 * `kind=qa.result` data payload — the deterministic ground truth that anti-
 * deception Rules 1, 2, 7, 9, 11, 12 read. Mirrors the QaResult interface
 * in src/effects/qa-check.ts. The interface stays the producer contract;
 * this schema is the consumer contract used by reducer / validator /
 * verifier sandwich.
 *
 * see: agents/verifier.md §D1-D6 source-of-truth matrix,
 *      src/effects/qa-check.ts (producer)
 */
/**
 * Consumer schema: every field is `.optional()` so test fixtures and partial
 * qa.result records (e.g. timeout-fallback emit in qa-runner) parse without
 * failing. The producer-side strict shape lives in `src/effects/qa-check.ts`
 * `QaResult` interface — that's what qa-check.ts always emits in full.
 *
 * Anti-deception Rules 1/2/7/9/11/12 read these fields via optional chains;
 * only the FIELDS THAT EXIST gate the rule. A missing field never accidentally
 * triggers a rule.
 */
export const QaResultDataSchema = z
  .object({
    lint_passed: z.boolean().optional(),
    exec_exit_code: z.number().int().optional(),
    phaser_loaded: z.boolean().optional(),
    first_interaction: z.enum(['ok', 'fail', 'skipped']).optional(),
    artifact_sha256: z.string().optional(),
    runtime_ms: z.number().int().nonnegative().optional(),
    cross_browser_smoke: z.enum(['ok', 'fail', 'skipped']).optional(),
    pwa_offline_boot: z.enum(['ok', 'fail', 'skipped']).optional(),
    phaser_scene_running: z.boolean().optional(),
    phaser_booted: z.boolean().optional(),
    phaser_started_via_controls_fallback: z.boolean().optional(),
    juice_manager_present: z.boolean().optional(),
    juice_density: z.number().optional(),
    ac_results: z.array(ACResultSchema).optional(),
    ac_pass_count: z.number().int().nonnegative().optional(),
    ac_total: z.number().int().nonnegative().optional(),
    persistence_check: PersistenceCheckSchema.optional(),
    runtime_progress: z.enum(['ok', 'stalled', 'skipped']).optional(),
    runtime_resource_delta: RuntimeResourceDeltaSchema.optional(),
    runtime_invariants: RuntimeInvariantsSchema.optional(),
    loc_own_bytes: z.number().int().nonnegative().optional(),
    bundle_file_count: z.number().int().positive().optional(),
    lint_findings: z.array(z.string()).optional(),
  })
  .passthrough();

/**
 * Validate the verifier's `event.scores` shape on `kind=judge.score`. The
 * scorecard sits at the top level of the Message envelope (NOT under `data`),
 * so we expose a separate validator entry point. Soft-fail semantics match
 * `validateEventData`: returns findings; caller decides whether to gate.
 *
 * see: agents/verifier.md §Steps, §Re-grader; src/protocol/types.ts#Scores
 */
export function validateScores(scores: unknown): { ok: true } | { ok: false; findings: string[] } {
  if (scores === undefined || scores === null) return { ok: true };
  // Two-layer check: the strict scorecard contract first (D1/D3/D5/aggregate/
  // verdict required per source-of-truth matrix), then the permissive shape
  // for any extra fields. Issues are reported under one umbrella so the audit
  // event lists every missing dim in one go.
  const finalResult = JudgeScoreFinalScoresSchema.safeParse(scores);
  if (finalResult.success) return { ok: true };
  const findings = finalResult.error.issues.map(
    (i) => `judge_score_schema_invalid: ${i.path.join('.') || '<root>'} — ${i.message}`,
  );
  return { ok: false, findings };
}

/**
 * `kind=handoff.requested` data payload.
 *
 * **Important — `to` lives on the ENVELOPE, NOT in `data`** (per
 * `protocol/schemas/message.schema.json` Message.to field). The canonical
 * actor emit form is:
 *
 *   {"kind":"handoff.requested", "to":"builder", "data":{...}}
 *
 * NOT:
 *
 *   {"kind":"handoff.requested", "data":{"to":"builder"}}
 *
 * PR-LeakAudit P4 — pre-fix this schema required `data.to`, which
 * contradicted the envelope convention and produced 3+ false-positive
 * audit entries per session (01KQV4CC). The data payload is now
 * optional descriptive metadata only; envelope-level `to` validation
 * lives in the ajv envelope check (architecture invariant #1).
 *
 * see: agents/_event-protocol.md, agents/coordinator.md,
 *      protocol/schemas/message.schema.json
 */
export const HandoffRequestedDataSchema = z
  .object({
    next_expected: z.string().optional(),
    payload: z.record(z.unknown()).optional(),
    summary: z.string().optional(),
  })
  .passthrough();

// `kind=spec.update` shares SpecEventDataSchema (planner re-emits full spec
// on rollback / respec). Reducer's RESPEC_MAX gate tracks count separately.
// No alias — DATA_SCHEMA_BY_KIND points 'spec.update' directly at SpecEventDataSchema.

/**
 * `kind=artifact.created` data payload — emitted by every actor that writes
 * a file. Builder must emit one per file written this spawn (Rule 8). The
 * envelope's `artifacts: []` array carries the per-file details; this `data`
 * payload may carry a single mirror entry plus aggregate fields.
 *
 * Bindings:
 *   - `path` MUST be a relative path under the session dir.
 *   - `sha256` MUST match the on-disk content (qa-check verifies).
 *   - `role` ∈ {src, manifest, sw, icon, scene, entity, system, config, doc, screenshot, data}.
 *
 * see: agents/builder.md §Must, agents/specialists/game-design.md §1.1
 */
/**
 * GAP-7 (PR-LeakAudit audit) — `path` and `sha256` are NOT required because
 * an emitter may use the canonical envelope form
 * `{kind:"artifact.created", artifacts:[{path,sha256,role}]}`
 * which leaves `data` empty. Pre-fix the schema required `data.path` and
 * fired false-positive `artifact.created_data_schema_invalid` audits on
 * every envelope emit. Both forms are now valid:
 *   - envelope-only: `data` empty / absent
 *   - data-only:     `data.{path, sha256, ?bytes, ?role}`
 *   - both (legal):   reducer dedupes (see src/reducer/index.ts case 'artifact.created')
 */
export const ArtifactCreatedDataSchema = z
  .object({
    path: z.string().optional(),
    sha256: z.string().optional(),
    bytes: z.number().int().nonnegative().optional(),
    role: z
      .enum([
        'src',
        'manifest',
        'sw',
        'icon',
        'scene',
        'entity',
        'system',
        'config',
        'doc',
        'screenshot',
        'data',
        'spec',
        'design',
        'tuning',
      ])
      .optional(),
  })
  .passthrough();

/**
 * `kind=step.research` data payload — researcher synthesis output read by
 * planner-lead during step.design.
 *
 * Bindings:
 *   - `reference_games[]` — at least 1 reference, each with name + key_pattern.
 *   - `design_lessons[]` — each with `id` + `lesson` + `apply_as` (the
 *     binding builder reads). Anti-deception Rule 10 reads these to verify
 *     the builder actually wired the lesson.
 *
 * see: agents/researcher.md §Synth, agents/specialists/game-design.md §4
 */
export const ReferenceGameSchema = z
  .object({
    name: z.string(),
    studio: z.string().optional(),
    genre: z.string().optional(),
    key_pattern: z.string(),
    weight: z.number().min(0).max(1).optional(),
    evidence_refs: z.array(z.string()).optional(),
  })
  .passthrough();

export const DesignLessonSchema = z
  .object({
    id: z.string(),
    lesson: z.string(),
    apply_as: z.string().optional(),
    applicable_constraint: z.string().optional(),
    source: z.string().optional(),
    evidence_refs: z.array(z.string()).optional(),
  })
  .passthrough();

export const StepResearchDataSchema = z
  .object({
    reference_games: z.array(ReferenceGameSchema).min(1),
    design_lessons: z.array(DesignLessonSchema),
    weights: z.record(z.number()).optional(),
    evidence_summary: z
      .object({
        videos_analyzed: z.number().int().nonnegative().optional(),
        total_frames_observed: z.number().int().nonnegative().optional(),
        research_path: z.string().optional(),
      })
      .passthrough()
      .optional(),
    genre_proposal: z.string().optional(),
  })
  .passthrough();

/**
 * `kind=step.research.video` data payload — per-video evidence from gemini-sdk
 * frame sampling.
 *
 * Bindings:
 *   - `video_url` — YouTube URL or sandboxed local path (planner forwarded).
 *   - `mechanics[]` — observed mechanics with frame timestamps.
 *
 * see: agents/specialists/game-design.md §3 (video evidence schema)
 */
export const MechanicEvidenceSchema = z
  .object({
    mechanic_id: z.string(),
    frame_timestamps_ms: z.array(z.number().int()).optional(),
    description: z.string(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .passthrough();

export const StepResearchVideoDataSchema = z
  .object({
    video_url: z.string(),
    duration_ms: z.number().int().nonnegative().optional(),
    frames_sampled: z.number().int().nonnegative().optional(),
    mechanics: z.array(MechanicEvidenceSchema).optional(),
  })
  .passthrough();

/**
 * `kind=step.judge` data payload — one of 4 sub-step variants (grader / critic /
 * defender / regrader). Sub-step is the discriminator; payload shape varies.
 *
 * see: agents/verifier.md §Steps
 */
export const StepJudgeDataSchema = z
  .object({
    step: z.enum(['grader', 'critic', 'defender', 'regrader']),
    initial_scores: ScoresSchema.optional(),
    final_scores: ScoresSchema.optional(),
    challenges: z
      .array(z.object({ dim: z.string(), challenge: z.string() }).passthrough())
      .optional(),
    rebuttals: z
      .array(z.object({ dim: z.string(), rebuttal: z.string() }).passthrough())
      .optional(),
    adjustments: z.array(z.unknown()).optional(),
    scenario_steps: z.array(z.unknown()).optional(),
    scenario_steps_note: z.string().optional(),
  })
  .passthrough();

/**
 * `kind=verify.result` data payload — legacy alias of judge.score
 * (backwards-compat). Carries scores + verdict in a wrapped form.
 *
 * see: agents/verifier.md §Synth (Append in order: 1. step.judge regrader,
 *      2. judge.score, 3. verify.result, 4. handoff.requested)
 */
export const VerifyResultDataSchema = z
  .object({
    scores: ScoresSchema.optional(),
    aggregate: z.number().optional(),
    aggregate_max: z.number().optional(),
    verdict: z.enum(['PASS', 'PARTIAL', 'FAIL', 'REJECT']),
    judge_score_msg_id: z.string().optional(),
    deviation: z
      .object({
        type: z.enum(['Critical', 'Important', 'Minor']).optional(),
        summary: z.string().optional(),
        spec_ref: z.string().optional(),
        actual: z.string().optional(),
        suggested_change: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * `kind=handoff.rollback` data payload — emitted when verify.result is FAIL
 * with significant deviation. Routes back to planner-lead (Critical) or
 * respawns builder (Important / Minor) per code-review-protocol.md.
 *
 * see: agents/verifier.md (handoff.rollback path),
 *      skills/code-review-protocol.md (deviation taxonomy)
 */
export const HandoffRollbackDataSchema = z
  .object({
    verdict: z.enum(['PASS', 'PARTIAL', 'FAIL', 'REJECT']),
    judge_score_msg_id: z.string().optional(),
    feedback: z.string(),
    deviation: z
      .object({
        type: z.enum(['Critical', 'Important', 'Minor']),
        summary: z.string().optional(),
        spec_ref: z.string().optional(),
        actual: z.string().optional(),
        suggested_change: z.string(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * `kind=user.intervene` data payload — user input routed via TUI / inbox.txt /
 * `crumb event` JSON. Frontier alignment: LangGraph Command(goto/update={...}).
 *
 * Multiple discriminator-style sub-shapes carried via passthrough — the
 * coordinator's reducer parses based on which fields are present.
 *
 * see: agents/coordinator.md §user.intervene routing,
 *      wiki/synthesis/bagelcode-user-intervention-frontier-2026-05-02.md
 */
export const UserInterveneDataSchema = z
  .object({
    text: z.string().optional(),
    actor: z.string().optional(),
    swap: z.object({ from: z.string(), to: z.string() }).passthrough().optional(),
    append: z.string().optional(),
    note: z.string().optional(),
    redo: z.boolean().optional(),
    goto: z.string().optional(),
    pause: z.boolean().optional(),
    resume: z.boolean().optional(),
    approve: z.boolean().optional(),
    veto: z.boolean().optional(),
  })
  .passthrough();

// ─────────────────────────────────────────────────────────────────────────
// Per-kind dispatch (used by cli.ts firewall)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Map of kinds we currently validate to their data-payload schemas. Kinds
 * not in this map fall through (no data validation, ajv envelope check is
 * the only gate). Add to this map as new kinds get binding contracts.
 */
export const DATA_SCHEMA_BY_KIND = {
  spec: SpecEventDataSchema,
  'spec.update': SpecEventDataSchema,
  build: BuildEventDataSchema,
  'qa.result': QaResultDataSchema,
  'handoff.requested': HandoffRequestedDataSchema,
  'handoff.rollback': HandoffRollbackDataSchema,
  'verify.result': VerifyResultDataSchema,
  'artifact.created': ArtifactCreatedDataSchema,
  'step.research': StepResearchDataSchema,
  'step.research.video': StepResearchVideoDataSchema,
  'step.judge': StepJudgeDataSchema,
  'user.intervene': UserInterveneDataSchema,
} as const;

/**
 * Soft validation entry point — returns a list of human-readable findings
 * suitable for either lint_findings (qa.result) or audit_violations
 * (judge.score) or anti-deception logging. Never throws.
 */
export function validateEventData(
  kind: string,
  data: unknown,
): { ok: true } | { ok: false; findings: string[] } {
  const schema = (DATA_SCHEMA_BY_KIND as Record<string, z.ZodTypeAny>)[kind];
  if (!schema) return { ok: true };
  // Absence is OK — many kinds emit without `data` (e.g. handoff.requested
  // with just the `to` field on the envelope, build with body-only summary).
  // The schema validates STRUCTURE when data is present, never demands it.
  if (data === undefined || data === null) return { ok: true };
  const result = schema.safeParse(data);
  if (result.success) return { ok: true };
  const findings = result.error.issues.map(
    (i) => `${kind}_data_schema_invalid: ${i.path.join('.') || '<root>'} — ${i.message}`,
  );
  return { ok: false, findings };
}
