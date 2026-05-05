/**
 * Zod-based interior data-payload schemas (v0.5 PR-Zod).
 *
 * Hybrid layering:
 *   - ajv (`src/protocol/validate.ts` + `protocol/schemas/message.schema.json`)
 *     remains the single source-of-truth for the transcript ENVELOPE
 *     (35 kind × 11 field × 8 actor) per architecture invariant #1.
 *   - Zod schemas in this directory cover the INTERIOR `event.data` payloads
 *     that previously flowed through `Record<string, unknown>` casts in the
 *     reducer / validator / qa-runner. Each schema is the binding shape that
 *     planner-lead.md / builder.md / verifier.md reference instead of
 *     describing the payload shape in prose (which drifts).
 *
 * All schemas use `.passthrough()` so unknown fields propagate untouched —
 * forward-compat with future fields the actor may emit before the reducer
 * is updated to consume them.
 *
 * See `src/protocol/zod/data-schemas.ts` for the actual definitions.
 */

export * from './data-schemas.js';
