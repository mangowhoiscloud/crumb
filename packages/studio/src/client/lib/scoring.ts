/**
 * Scorecard derivation — pure functions over judge.score / verify.result events.
 *
 * Per migration plan §17.3 #2 + AGENTS.md invariant 4: the dimension keys
 * (D1-D6), human labels, and source-attribution badges live in
 * `packages/studio/src/server/types.ts` — Studio-local mirror of
 * `src/protocol/types.ts` per §17.2 decoupling. Panels MUST import here
 * and never re-declare; lint catches drift.
 *
 * v1 reference: `packages/studio/src/client/studio.js` lines 988-1167
 * (renderScorecard / sumDims / deriveSanitizeNote / renderRadar). Behavior
 * is preserved verbatim; rendering is moved to React in panels/Scorecard.tsx.
 */

import {
  DIMENSIONS,
  DIMENSION_LABELS,
  type Dimension,
  type ScoreSource,
  type Verdict,
} from '../../server/types';
import type { TranscriptEvent } from '../hooks/useTranscriptStream';

export interface DimRecord {
  key: Dimension;
  name: string;
  score: number | null;
  source: ScoreSource | null;
  sanitized: { note: string } | null;
}

export interface JudgeSnapshot {
  event: TranscriptEvent;
  scores: Record<string, unknown>;
  aggregate: number | null;
  verdict: Verdict | null;
  records: DimRecord[];
  violations: string[];
  /**
   * PR #235 — true when this snapshot is from a step.judge sub-step OR
   * any dim score was recovered from body-text parse (structured
   * .scores.D*.score was null). Scorecard renders partial snapshots with
   * a visual hint (dotted radar / "Grader…" label / muted ink) so the
   * user knows numbers may shift before final judge.score lands.
   */
  partial: boolean;
}

interface RawDim {
  score?: number;
  source?: ScoreSource;
}

/** Filter rolling window for judge.score / verify.result, oldest-first. */
export function extractJudgeEvents(events: TranscriptEvent[]): TranscriptEvent[] {
  return events.filter((e) => e.kind === 'judge.score' || e.kind === 'verify.result');
}

/**
 * PR #235 (2026-05-05) — also surface CourtEval intermediate sub-step events
 * (Grader / Critic / Defender / Re-grader, all kind='step.judge') so the
 * Scorecard radar updates as each sub-step lands instead of waiting for the
 * final judge.score that only fires after all 4 steps complete (~30-60s).
 *
 * Returns judge.score / verify.result / step.judge oldest-first. Stage-2 of
 * Crumb deep-dive ritual: live transcript 01KQVSE9PC confirmed step.judge
 * fires 4× before judge.score; user reported Scorecard sat blank during that
 * window because the original filter ignored step.judge.
 */
export function extractScoringEvents(events: TranscriptEvent[]): TranscriptEvent[] {
  return events.filter(
    (e) => e.kind === 'judge.score' || e.kind === 'verify.result' || e.kind === 'step.judge',
  );
}

/**
 * Body-text fallback parser for events where .scores fields are null.
 * Live smoke 01KQVSE9PC observed: verifier emits human-readable score
 * descriptions in body ("D1=2 (Rule 6 floor); D3_llm=3.0 (critic prevailed)")
 * but leaves .scores.D1.score / .scores.aggregate as null. Anti-deception
 * audit `verify.result_data_schema_invalid: scores.D1 — Expected object`
 * fires correctly, but the user-facing radar still ends up empty.
 *
 * This parser scans the body text for patterns like `D1=<num>`, `D2=<num>`,
 * etc., returning a partial RawDim map. Caller layers structured scores on
 * top so explicit fields always win over body parse — pure recovery path.
 */
export function parseScoresFromBody(
  body: string | undefined | null,
): Partial<Record<Dimension, RawDim>> {
  const out: Partial<Record<Dimension, RawDim>> = {};
  if (!body) return out;
  for (const d of DIMENSIONS) {
    // Accept `D1=2` / `D1: 2` / `D1=2.5` / `D1_llm=3` (treat _llm as the dim
    // since the LLM-component is what verifier emits in body).
    const re = new RegExp(`\\b${d}(?:_llm)?\\s*[=:]\\s*(\\d+(?:\\.\\d+)?)`, 'i');
    const m = body.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) out[d] = { score: n, source: 'verifier-llm' };
    }
  }
  return out;
}

/**
 * Optional aggregate parse from body. Looks for `aggregate <N>` /
 * `aggregate=<N>` / `<N>/30`. Returns null when no pattern matched.
 */
export function parseAggregateFromBody(body: string | undefined | null): number | null {
  if (!body) return null;
  const m =
    body.match(/aggregate(?:\s*[=:]\s*|\s+)(\d+(?:\.\d+)?)/i) ??
    body.match(/(\d+(?:\.\d+)?)\s*\/\s*30\b/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Optional verdict parse from body. */
export function parseVerdictFromBody(body: string | undefined | null): Verdict | null {
  if (!body) return null;
  const m = body.match(/\bverdict\s*[=:]?\s*(PASS|PARTIAL|FAIL|REJECT)\b/i);
  if (m && m[1]) return m[1].toUpperCase() as Verdict;
  // body sometimes leads with a bare verdict word like "FAIL — ..."
  const lead = body.match(/^(PASS|PARTIAL|FAIL|REJECT)\b/i);
  if (lead && lead[1]) return lead[1].toUpperCase() as Verdict;
  return null;
}

/**
 * Per-rule sanitize note (v1 deriveSanitizeNote port).
 * Returns null when no anti-deception rule altered this dim.
 */
export function deriveSanitizeNote(dim: Dimension, violations: string[]): { note: string } | null {
  if (violations.length === 0) return null;
  if (dim === 'D2') {
    if (violations.includes('verify_pass_without_exec_zero')) return { note: 'forced 0 (Rule 1)' };
    if (violations.includes('verifier_overrode_d2_ground_truth'))
      return { note: 'forced to qa (Rule 2)' };
  }
  if (dim === 'D4' && violations.includes('verifier_overrode_d4_ground_truth')) {
    return { note: 'forced to auto (Rule 3)' };
  }
  if (
    (dim === 'D1' || dim === 'D3' || dim === 'D5') &&
    violations.includes('self_bias_score_discounted')
  ) {
    return { note: '−15% self-bias' };
  }
  if (dim === 'D5' && violations.includes('researcher_video_evidence_missing')) {
    return { note: 'forced 0 (Rule 5)' };
  }
  if (dim === 'D1' && violations.includes('verify_pass_with_ac_failure')) {
    return { note: 'cap 2 (Rule 7)' };
  }
  return null;
}

/**
 * Build per-dim records (score + source + sanitize note) from a judge event.
 *
 * PR #235: structured `.scores.D*.score` fields take priority; when missing
 * (verifier emitted body-text only, common in 01KQVSE9PC-style failures),
 * fall back to body parser. Final judge.score events still rely on the
 * full structured shape — body parse is recovery-only, not the canonical
 * source. `partial: true` is set when ANY dim came from body parse so
 * Scorecard can render a "in-progress" visual hint.
 */
export function buildJudgeSnapshot(event: TranscriptEvent): JudgeSnapshot {
  const scores = (event.scores ?? {}) as Record<string, unknown>;
  const dataRaw = (event.data ?? {}) as Record<string, unknown>;
  const violations = ((scores.audit_violations as string[] | undefined) ??
    (dataRaw.audit_violations as string[] | undefined) ??
    []) as string[];
  const bodyParsed = parseScoresFromBody(event.body);
  let usedBodyFallback = false;
  const records: DimRecord[] = DIMENSIONS.map((d) => {
    const dim = scores[d] as RawDim | undefined;
    let score = typeof dim?.score === 'number' ? dim.score : null;
    let source: ScoreSource | null = dim?.source ?? null;
    if (score === null && bodyParsed[d]?.score !== undefined) {
      score = bodyParsed[d].score!;
      source = bodyParsed[d].source ?? 'verifier-llm';
      usedBodyFallback = true;
    }
    return {
      key: d,
      name: DIMENSION_LABELS[d],
      score,
      source,
      sanitized: deriveSanitizeNote(d, violations),
    };
  });
  const aggregate =
    typeof scores.aggregate === 'number'
      ? (scores.aggregate as number)
      : (parseAggregateFromBody(event.body) ?? records.reduce((a, r) => a + (r.score ?? 0), 0));
  const verdict = (scores.verdict as Verdict | undefined) ?? parseVerdictFromBody(event.body);
  // step.judge events are partial by definition (intermediate sub-step).
  const partial = event.kind === 'step.judge' || usedBodyFallback;
  return { event, scores, aggregate, verdict, records, violations, partial };
}

/** Per-dim score series across all rounds (oldest → newest). For sparklines. */
export function dimSeries(events: TranscriptEvent[]): Record<Dimension, number[]> {
  const out = {} as Record<Dimension, number[]>;
  for (const d of DIMENSIONS) out[d] = [];
  for (const e of events) {
    const scores = (e.scores ?? {}) as Record<string, unknown>;
    for (const d of DIMENSIONS) {
      const dim = scores[d] as RawDim | undefined;
      if (typeof dim?.score === 'number') out[d].push(dim.score);
    }
  }
  return out;
}

/** Tone token name for a verdict (consumed via `var(--tone-${tone})`). */
export function verdictTone(v: Verdict | null): 'pass' | 'partial' | 'fail' | 'pending' {
  if (v === 'PASS') return 'pass';
  if (v === 'PARTIAL') return 'partial';
  if (v === 'FAIL' || v === 'REJECT') return 'fail';
  return 'pending';
}
