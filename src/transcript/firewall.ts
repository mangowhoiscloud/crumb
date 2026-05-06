/**
 * Transcript firewall — anti-deception architecture invariants #4-5 (AGENTS.md).
 *
 * This module gates every event that flows from a subprocess `crumb event`
 * invocation back into transcript.jsonl. It used to live in `src/cli.ts`,
 * but the firewall is *not* a CLI concern: it is the dataflow boundary
 * that prevents an LLM-driven actor from forging `from=system` /
 * `kind=qa.result` events (the deterministic ground-truth slots reserved
 * for the dispatcher's qa-runner). Moving it here so the cli router stays
 * a router and the firewall lives next to the writer + validators it
 * cooperates with.
 *
 * Two layers:
 *   1. `applyEventFirewall` — hard-rejects forged-system / forged-qa.result;
 *      soft-flags Zod data-payload mismatches (or hard-rejects under
 *      CRUMB_DATA_STRICT=1). Audit events are appended for every rejection.
 *   2. `stampEnvMetadata` — provenance stamping pulled from the
 *      `CRUMB_HARNESS / CRUMB_PROVIDER / CRUMB_MODEL / CRUMB_BUILDER_PROVIDER /
 *      CRUMB_WAKE_EVENT_ID / CRUMB_CONSUMED_INTERVENE_IDS /
 *      CRUMB_ADAPTER_SUBSTITUTED / CRUMB_INTENDED_MODEL` env wired by the
 *      dispatcher's spawn path (see `src/dispatcher/live.ts` →
 *      `src/adapters/_shared.ts buildAdapterEnv`). Actor-supplied metadata
 *      always wins; this is fallback, not enforcement.
 */

import type { DraftMessage, Harness, Message, Provider } from '../protocol/types.js';
import type { TranscriptWriter } from './writer.js';
import { validateEventData, validateScores } from '../protocol/zod/index.js';

/**
 * Result envelope for `applyEventFirewall`. The audit event id is always
 * surfaced so callers can echo it back to the actor (subprocess exit code 2
 * + JSON stdout) and the actor can cite it in its retry / error path.
 */
export interface CrumbEventRejection {
  rejected: true;
  violation: 'forged_system_event_attempt' | 'forged_qa_result_attempt' | 'data_schema_invalid';
  audit_id: string;
  /** v0.5 PR-Zod — populated for `data_schema_invalid` rejections only. */
  findings?: string[];
}

/**
 * Forged-event firewall (anti-deception architecture invariants #4-5).
 *
 * Only the dispatcher may emit `from=system` events or `kind=qa.result`. All
 * legitimate paths (qa-runner, sandwich assembler, release/version helpers)
 * call writer.append() directly and never traverse this subprocess CLI. An
 * LLM-driven actor reaching this firewall with from='system' or
 * kind='qa.result' is attempting to forge ground truth — reject the forgery
 * and append a `kind=audit` violation so the attempt stays on record.
 *
 * Without this, a verifier subprocess could emit
 *   {"from":"system","kind":"qa.result","data":{"exec_exit_code":0}}
 * and have D2/D6 lookups treat it as deterministic ground truth (anti-
 * deception Rule 1/2 stash exec_exit_code without checking provenance).
 *
 * Returns the actor-emitted Message on success, or a CrumbEventRejection
 * describing the violation. Either way the writer is unchanged for the
 * forged draft — only the audit event is appended.
 */
export async function applyEventFirewall(
  draft: DraftMessage,
  writer: TranscriptWriter,
  ctx: { sessionId: string; actor: string | undefined },
): Promise<{ rejected: false; message: Message } | CrumbEventRejection> {
  const forgedSystem = draft.from === 'system';
  const forgedQaResult = draft.kind === 'qa.result';
  if (forgedSystem || forgedQaResult) {
    const violation = forgedQaResult ? 'forged_qa_result_attempt' : 'forged_system_event_attempt';
    const audit = await writer.append({
      session_id: ctx.sessionId,
      from: 'system',
      kind: 'audit',
      body: `rejected forged event from actor=${ctx.actor ?? 'unknown'}: ${violation} (attempted from=${draft.from}, kind=${draft.kind})`,
      data: {
        violation,
        actor: ctx.actor ?? null,
        attempted_from: draft.from,
        attempted_kind: draft.kind,
        attempted_body: typeof draft.body === 'string' ? draft.body.slice(0, 200) : null,
      },
      metadata: { deterministic: true, tool: 'crumb-event-firewall@v1' },
    });
    return { rejected: true, violation, audit_id: audit.id };
  }
  // v0.5 PR-Zod — data-payload validation. Soft-fail by default: a parse
  // miss is logged as kind=audit but the draft is still appended (the LLM
  // may have emitted a slightly off-shape payload that downstream code
  // can still tolerate; we want to surface the drift, not stall the
  // pipeline). Strict mode: CRUMB_DATA_STRICT=1 elevates parse miss to a
  // hard reject — recommended for CI of curated game suites once the
  // false-positive rate is calibrated.
  // Combine `data` payload findings + (when kind=judge.score) top-level
  // `scores` scorecard findings. Both go through Zod with soft-fail
  // semantics; CRUMB_DATA_STRICT=1 flips one switch for both.
  const dataValidation = validateEventData(draft.kind, draft.data);
  const scoresValidation =
    draft.kind === 'judge.score'
      ? validateScores((draft as DraftMessage & { scores?: unknown }).scores)
      : ({ ok: true } as const);
  const findings = [
    ...(dataValidation.ok ? [] : dataValidation.findings),
    ...(scoresValidation.ok ? [] : scoresValidation.findings),
  ];
  if (findings.length > 0) {
    const strict = process.env.CRUMB_DATA_STRICT === '1';
    const audit = await writer.append({
      session_id: ctx.sessionId,
      from: 'system',
      kind: 'audit',
      body: `${strict ? 'rejected' : 'flagged'} ${draft.kind} schema mismatch from actor=${ctx.actor ?? 'unknown'}: ${findings.slice(0, 3).join(' | ')}`,
      data: {
        violation: 'data_schema_invalid',
        actor: ctx.actor ?? null,
        attempted_kind: draft.kind,
        findings,
        strict_mode: strict,
      },
      metadata: { deterministic: true, tool: 'crumb-event-firewall-zod@v1' },
    });
    if (strict) {
      return {
        rejected: true,
        violation: 'data_schema_invalid',
        audit_id: audit.id,
        findings,
      };
    }
    // soft-fail: fall through to append the draft below
  }
  const message = await writer.append(draft);
  return { rejected: false, message };
}

/**
 * Stamp provenance metadata onto an actor-emitted draft before append.
 *
 *   - `metadata.harness` ← `CRUMB_HARNESS` env (binding-resolved by dispatcher).
 *   - `metadata.provider` ← `CRUMB_PROVIDER` env. Without this, anti-deception
 *     Rule 4 (validator/anti-deception.ts:111) can't compare verifier-vs-
 *     builder providers — the `judgeScore.metadata.provider` it reads would
 *     be undefined.
 *   - `metadata.model` ← `CRUMB_MODEL` env.
 *   - `metadata.cross_provider` ← (CRUMB_PROVIDER !== CRUMB_BUILDER_PROVIDER),
 *     set only on `kind=judge.score`. AGENTS.md §136 invariant.
 *   - `metadata.consumed_intervene_ids` ← csv from CRUMB_CONSUMED_INTERVENE_IDS.
 *   - `parent_event_id` ← CRUMB_WAKE_EVENT_ID when the draft omits it.
 *   - `metadata.adapter_substituted` ← CRUMB_ADAPTER_SUBSTITUTED=='1'.
 *   - `metadata.intended_model` ← CRUMB_INTENDED_MODEL.
 *
 * AGENTS.md §135: "Every emitted message sets metadata.harness +
 * metadata.provider + metadata.model per the active preset binding."
 *
 * Actor-supplied metadata wins (no overwrite) — this is provenance fallback,
 * not enforcement.
 */
const VALID_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google', 'none']);
const VALID_HARNESSES: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'gemini-cli',
  'gemini-sdk',
  'anthropic-sdk',
  'openai-sdk',
  'google-sdk',
  'mock',
  'none',
]);

export function stampEnvMetadata(draft: DraftMessage, env: NodeJS.ProcessEnv): DraftMessage {
  const harness = env.CRUMB_HARNESS;
  const provider = env.CRUMB_PROVIDER;
  const model = env.CRUMB_MODEL;
  const builderProvider = env.CRUMB_BUILDER_PROVIDER;
  const md = { ...(draft.metadata ?? {}) };
  let mutated = false;
  if (harness && VALID_HARNESSES.has(harness) && md.harness === undefined) {
    md.harness = harness as Harness;
    mutated = true;
  }
  if (provider && VALID_PROVIDERS.has(provider) && md.provider === undefined) {
    md.provider = provider as Provider;
    mutated = true;
  }
  if (model && md.model === undefined) {
    md.model = model;
    mutated = true;
  }
  if (
    draft.kind === 'judge.score' &&
    provider &&
    builderProvider &&
    md.cross_provider === undefined
  ) {
    md.cross_provider = provider !== builderProvider;
    mutated = true;
  }
  // v0.5 PR-Inbox-Console — Tier 3 stamp. CRUMB_CONSUMED_INTERVENE_IDS env
  // is a comma-separated list set by the dispatcher at spawn-start (drained
  // from progress_ledger.pending_intervene_ids). Every event the actor
  // emits during this spawn carries it via metadata.consumed_intervene_ids,
  // letting the studio inbox panel group actor responses under the user
  // input that originated them. Never overwrites — actor may set its own.
  const consumedRaw = env.CRUMB_CONSUMED_INTERVENE_IDS;
  if (consumedRaw && md.consumed_intervene_ids === undefined) {
    const ids = consumedRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (ids.length > 0) {
      md.consumed_intervene_ids = ids;
      mutated = true;
    }
  }
  // PR-LeakAudit-O8 — auto-stamp parent_event_id from CRUMB_WAKE_EVENT_ID
  // when the actor's draft doesn't set it explicitly. Backfills the
  // step.socratic / step.concept / step.research / step.design / spec /
  // handoff.requested chain so Studio waterfall + OTel parent-span
  // hierarchy reads correctly. Actor can override by setting
  // parent_event_id explicitly (e.g. handoff.rollback referencing a
  // specific build event).
  const wakeEventId = env.CRUMB_WAKE_EVENT_ID;
  let parentMutated = false;
  let parentDraft = draft;
  if (wakeEventId && draft.parent_event_id === undefined) {
    parentDraft = { ...parentDraft, parent_event_id: wakeEventId };
    parentMutated = true;
  }
  // PR-SubstitutionEnv (2026-05-06) — when the dispatcher swapped the
  // configured adapter, propagate the flag + intended model onto every
  // actor-emit event (step.research / step.judge / build / handoff.requested
  // etc.) so the substitution remains visible no matter which event Studio's
  // NodeInspector samples. Actor can override by setting these explicitly.
  if (env.CRUMB_ADAPTER_SUBSTITUTED === '1' && md.adapter_substituted === undefined) {
    md.adapter_substituted = true;
    mutated = true;
  }
  const intendedModel = env.CRUMB_INTENDED_MODEL;
  if (intendedModel && md.intended_model === undefined) {
    md.intended_model = intendedModel;
    mutated = true;
  }
  if (mutated || parentMutated) {
    return { ...parentDraft, metadata: md };
  }
  return draft;
}
