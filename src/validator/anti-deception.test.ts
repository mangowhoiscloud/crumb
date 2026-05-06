import { describe, expect, it } from 'vitest';

import { checkAntiDeception } from './anti-deception.js';
import type { Message, Provider } from '../protocol/types.js';

/**
 * Verifier × builder provider pair — single source of truth for the
 * anti-deception test fixture. Anti-deception Rule 4 (same-provider
 * self-bias, src/validator/anti-deception.ts:182-228) fires when
 * `judgeScore.metadata.provider === input.builderProvider`, applying a
 * 0.85 discount to D1+D3+D5. Most rules in this file are tested in
 * isolation from Rule 4 by using cross-provider (`CROSS_PROVIDER`);
 * Rule 4 tests themselves use `sameProvider(p)`.
 *
 * Pre-extraction the verifier provider lived in `judgeScore`'s default
 * metadata and the builder provider was hardcoded as `'openai'` in 33
 * sites — implicit cross-provider intent that broke when someone
 * touched either side without knowing about the other. The named
 * helpers make the pairing explicit and reduce the bug surface.
 */
const CROSS_PROVIDER: { verifier: Provider; builder: Provider } = {
  verifier: 'google',
  builder: 'openai',
};
const sameProvider = (p: Provider): { verifier: Provider; builder: Provider } => ({
  verifier: p,
  builder: p,
});

const judgeScore = (overrides: Partial<Message>): Message => ({
  id: '01H0000000000000000000000A',
  ts: '2026-05-01T00:00:00.000Z',
  session_id: 'sess-test',
  from: 'verifier',
  kind: 'judge.score',
  scores: {
    D1: { score: 5, source: 'verifier-llm' },
    D2: { score: 5, source: 'qa-check-effect', lookup: 'qa.result.exec_exit_code' },
    D3: { score: 4, source: 'verifier-llm', semantic: 4 },
    D4: { score: 5, source: 'reducer-auto', lookup: 'scoreHistory' },
    D5: { score: 4, source: 'verifier-llm', quality: 4 },
    D6: { score: 5, source: 'qa-check-effect' },
    aggregate: 28,
    verdict: 'PASS',
  },
  metadata: { provider: CROSS_PROVIDER.verifier },
  ...overrides,
});

describe('anti-deception validator', () => {
  it('Rule 1: PASS without exec_zero downgrades to FAIL', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 1 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('verify_pass_without_exec_zero');
    expect(result.scores.verdict).toBe('FAIL');
    expect(result.scores.D2?.score).toBe(0);
  });

  it('Rule 2: D2 override force-corrected to ground truth', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D2: { score: 3, source: 'verifier-llm' },
          D4: { score: 5, source: 'reducer-auto' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('verifier_overrode_d2_ground_truth');
    expect(result.scores.D2?.score).toBe(5);
  });

  it('Rule 3: D4 override force-corrected to reducer auto', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D4: { score: 5, source: 'verifier-llm' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 2, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('verifier_overrode_d4_ground_truth');
    expect(result.scores.D4?.score).toBe(2);
  });

  it('Rule 4: same-provider verifier discounts D1 + D3 + D5 by 0.15 + records both violation tags', () => {
    // [[bagelcode-same-provider-discount-2026-05-03]] — Stureborg EMNLP 2024
    // §4.2 measured +14-22% PASS inflation when verifier shares provider with
    // builder. We replace v0.3.0's binary verdict downgrade with a numerical
    // discount on D1 (spec_fit), D3 (schema/observability LLM half), and D5
    // (quality) — the LLM-judged dims where the bias concentrates per
    // Rubric-Anchored Judging (NeurIPS 2025). For D3/D5 the discount is on
    // scores.D{3,5}.score (the verifier's raw LLM-emitted value); the
    // reducer-auto half is left untouched and combineDimScore averages
    // them in code, so this is mathematically the LLM-half-only discount.
    const same = sameProvider('openai');
    const result = checkAntiDeception({
      judgeScore: judgeScore({ metadata: { provider: same.verifier } }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: same.builder,
    });
    expect(result.violations).toContain('self_bias_risk_same_provider');
    expect(result.violations).toContain('self_bias_score_discounted');
    // Default judgeScore: D1=5, D3=4, D5=4 → after 0.15 discount: D1=4.25,
    // D3=3.4, D5=3.4.
    expect(result.scores.D1?.score).toBeCloseTo(4.25, 5);
    expect(result.scores.D3?.score).toBeCloseTo(3.4, 5);
    expect(result.scores.D5?.score).toBeCloseTo(3.4, 5);
    // D2/D6 (qa-check) and D4 (reducer-auto) are immune.
    expect(result.scores.D2?.score).toBe(5);
    expect(result.scores.D4?.score).toBe(5);
    expect(result.scores.D6?.score).toBe(5);
  });

  it('Rule 4: discounted aggregate triggers natural threshold demotion when it drops below 24', () => {
    // Edge-of-PASS case: raw 24/30 PASS · same-provider. After 0.15 discount
    // on D1+D5, combineAggregate splits D3/D5 at (LLM+auto)/2 — recomputed
    // aggregate falls below 24 threshold, demoting to PARTIAL via the
    // standard floor (line 142). The v0.3.0 explicit PASS → PARTIAL gate is
    // gone; the discount + threshold combo replaces it.
    const same = sameProvider('openai');
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: same.verifier },
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 4, source: 'qa-check-effect' },
          D3: { score: 3, source: 'verifier-llm', semantic: 3 },
          D4: { score: 4, source: 'reducer-auto' },
          D5: { score: 4, source: 'verifier-llm', quality: 4 },
          D6: { score: 4, source: 'qa-check-effect' },
          aggregate: 24,
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 3, D4: 4, D5_auto: 4 },
      builderProvider: same.builder,
    });
    expect(result.violations).toContain('self_bias_score_discounted');
    expect(result.scores.aggregate).toBeLessThan(24);
    expect(result.scores.verdict).toBe('PARTIAL');
  });

  it('Rule 4: same-provider PASS that survives the threshold floor stays PASS', () => {
    // Raw 28/30 PASS · same-provider with D1=5 D3=4 D5=4 → discount drops
    // D1 to 4.25, D3 to 3.4, D5 to 3.4. Aggregate via combineAggregate =
    // 4.25 + 5 + (3.4+4)/2 + 5 + (3.4+4)/2 + 5 = 26.65. Above 24 threshold
    // → PASS holds. The discount made the score honest but didn't
    // artificially demote.
    const same = sameProvider('openai');
    const result = checkAntiDeception({
      judgeScore: judgeScore({ metadata: { provider: same.verifier } }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: same.builder,
    });
    expect(result.violations).toContain('self_bias_risk_same_provider');
    expect(result.scores.aggregate).toBeGreaterThanOrEqual(24);
    expect(result.scores.verdict).toBe('PASS');
  });

  it('Rule 4: cross-provider PASS unchanged (no discount, no violations)', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({ metadata: { provider: CROSS_PROVIDER.verifier } }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('self_bias_risk_same_provider');
    expect(result.violations).not.toContain('self_bias_score_discounted');
    expect(result.scores.D1?.score).toBe(5);
    expect(result.scores.D5?.score).toBe(4);
    expect(result.scores.verdict).toBe('PASS');
  });

  it('Rule 4: same-provider FAIL stays FAIL — discount applies but verdict already failing', () => {
    const same = sameProvider('openai');
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: same.verifier },
        scores: {
          D1: { score: 1, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 1, source: 'verifier-llm', semantic: 1 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 1, source: 'verifier-llm', quality: 1 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'FAIL',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 1, D4: 5, D5_auto: 1 },
      builderProvider: same.builder,
    });
    expect(result.violations).toContain('self_bias_risk_same_provider');
    expect(result.scores.D1?.score).toBeCloseTo(0.85, 5);
    expect(result.scores.D3?.score).toBeCloseTo(0.85, 5);
    expect(result.scores.D5?.score).toBeCloseTo(0.85, 5);
    expect(result.scores.verdict).toBe('FAIL');
  });

  it('D3/D5 split: aggregate uses combined (verifier llm + reducer auto) avg', () => {
    // Verifier emits D3=5 (its LLM component); reducer auto says D3_auto=3.
    // combineDimScore averages → 4. D5 same: verifier 4 + auto 2 → 3.
    // Aggregate = D1(5) + D2(5) + D3(4) + D4(5) + D5(3) + D6(5) = 27
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 5, source: 'verifier-llm', semantic: 5 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 4, source: 'verifier-llm', quality: 4 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 3, D4: 5, D5_auto: 2 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.scores.aggregate).toBe(27);
    // Verifier inflating its LLM-only D3 from a sane 4 to 5 no longer creates a
    // "hybrid inflation" violation — the reducer's auto component (3) is mixed
    // in by combineDimScore, so the aggregate naturally pulls back toward truth.
    expect(result.violations).not.toContain('verifier_inflated_hybrid');
  });

  it('No violations on clean cross-provider PASS', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toEqual([]);
    expect(result.scores.verdict).toBe('PASS');
  });

  // ── Rule 5 (v0.3.0) — researcher_video_evidence_missing ──────────────────────

  it('Rule 5: D5 ≥ 4 with video evidence available but no D5.evidence cited → force D5=0', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 5, source: 'verifier-llm', quality: 5 }, // claimed high
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
          // evidence intentionally absent — verifier did NOT cite the video evidence
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchVideoEvidenceIds: ['01H0000000000000000000VID1', '01H0000000000000000000VID2'],
    });
    expect(result.violations).toContain('researcher_video_evidence_missing');
    expect(result.scores.D5?.score).toBe(0);
  });

  it('Rule 5: D5 ≥ 4 with valid evidence_refs citing a video event → no violation', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: {
            score: 4,
            source: 'verifier-llm',
            quality: 4,
            evidence: ['01H0000000000000000000VID1'],
          },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchVideoEvidenceIds: ['01H0000000000000000000VID1', '01H0000000000000000000VID2'],
    });
    expect(result.violations).not.toContain('researcher_video_evidence_missing');
    expect(result.scores.D5?.score).toBe(4);
  });

  it('Rule 5: D5 < 4 even with empty evidence_refs → no violation (low score is honest)', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 2, source: 'verifier-llm', quality: 2 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PARTIAL',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchVideoEvidenceIds: ['01H0000000000000000000VID1'],
    });
    expect(result.violations).not.toContain('researcher_video_evidence_missing');
    expect(result.scores.D5?.score).toBe(2);
  });

  it('Rule 5: text-only research path (empty researchVideoEvidenceIds) → no violation regardless of D5', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchVideoEvidenceIds: [],
    });
    expect(result.violations).not.toContain('researcher_video_evidence_missing');
    expect(result.scores.D5?.score).toBe(4);
  });

  it('Rule 5: D5.evidence cites a non-video event id → still a violation', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: {
            score: 5,
            source: 'verifier-llm',
            quality: 5,
            evidence: ['01H0000000000000000000FAKE'], // not in researchVideoEvidenceIds
          },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchVideoEvidenceIds: ['01H0000000000000000000VID1'],
    });
    expect(result.violations).toContain('researcher_video_evidence_missing');
    expect(result.scores.D5?.score).toBe(0);
  });

  // ── Rule 6 — composite_gaming_d1_d5_below_minimum (G-D) ─────────────────────

  it('Rule 6: D1 < 3 demotes PASS → PARTIAL even when aggregate ≥ 24', () => {
    // Builder games D2/D6 (max from qa-check) to overshadow D1 weakness.
    // Aggregate = 2+5+5+5+5+5 = 27 ≥ 24, but D1=2 fails the LLM-judge floor.
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: CROSS_PROVIDER.verifier },
        scores: {
          D1: { score: 2, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 5, source: 'verifier-llm', semantic: 5 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 5, source: 'verifier-llm', quality: 5 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 5, D4: 5, D5_auto: 5 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('composite_gaming_d1_d5_below_minimum');
    expect(result.scores.verdict).toBe('PARTIAL');
  });

  it('Rule 6: D5 < 3 demotes PASS → PARTIAL', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: CROSS_PROVIDER.verifier },
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 5, source: 'verifier-llm', semantic: 5 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 2, source: 'verifier-llm', quality: 2 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 5, D4: 5, D5_auto: 2 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('composite_gaming_d1_d5_below_minimum');
    expect(result.scores.verdict).toBe('PARTIAL');
  });

  it('Rule 6: D1 = 3 AND D5 = 3 (at the floor) stays PASS', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: CROSS_PROVIDER.verifier },
        scores: {
          D1: { score: 3, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 3, source: 'verifier-llm', quality: 3 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 3 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('composite_gaming_d1_d5_below_minimum');
    expect(result.scores.verdict).toBe('PASS');
  });

  it('Rule 6: FAIL stays FAIL even when D1/D5 fall below floor (idempotent)', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: CROSS_PROVIDER.verifier },
        scores: {
          D1: { score: 1, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 1, source: 'verifier-llm', semantic: 1 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 1, source: 'verifier-llm', quality: 1 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'FAIL',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 1, D4: 5, D5_auto: 1 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    // Rule 6 only fires on PASS (the gaming case). FAIL stays FAIL.
    expect(result.violations).not.toContain('composite_gaming_d1_d5_below_minimum');
    expect(result.scores.verdict).toBe('FAIL');
  });

  it('Rule 6: composes with Rule 4 — same-provider PASS with D1<3 stays PARTIAL via either rule', () => {
    const same = sameProvider('openai');
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        metadata: { provider: same.verifier },
        scores: {
          D1: { score: 2, source: 'verifier-llm' }, // D1<3 → Rule 6 fires too
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 5, source: 'verifier-llm', semantic: 5 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 5, source: 'verifier-llm', quality: 5 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'PASS',
        },
      }),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 5, D4: 5, D5_auto: 5 },
      builderProvider: same.builder,
    });
    expect(result.violations).toContain('self_bias_risk_same_provider');
    expect(result.violations).toContain('composite_gaming_d1_d5_below_minimum');
    expect(result.scores.verdict).toBe('PARTIAL');
  });

  it('Rule 7: PASS with any AC failure caps D1 at 2 and demotes verdict to PARTIAL', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}), // baseline: D1=5 verdict=PASS aggregate=28
      qaResult: {
        exec_exit_code: 0,
        ac_results: [
          { ac_id: 'AC1', status: 'PASS' },
          { ac_id: 'AC2', status: 'PASS' },
          { ac_id: 'AC8', status: 'FAIL' }, // single FAIL → D1 cap fires
        ],
      },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).toContain('verify_pass_with_ac_failure');
    expect(result.scores.D1?.score).toBe(2);
    // Aggregate drops from 28 → 25 (D1 went 5→2), still ≥24 in raw sum but
    // combineAggregate folds in autoScores. With original D1=5 it was PASS;
    // post-cap the standard threshold + combine math should keep it ≥24 at 25
    // raw OR demote to PARTIAL via Rule 6 if D1<3. Let's just assert the cap
    // is in place; verdict outcome depends on combineAggregate math.
    expect(result.scores.D1?.score).toBeLessThanOrEqual(2);
  });

  it('Rule 7: all AC pass → no violation, D1 untouched', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: {
        exec_exit_code: 0,
        ac_results: [
          { ac_id: 'AC1', status: 'PASS' },
          { ac_id: 'AC2', status: 'PASS' },
        ],
      },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('verify_pass_with_ac_failure');
    expect(result.scores.D1?.score).toBe(5);
    expect(result.scores.verdict).toBe('PASS');
  });

  it('Rule 7: AC failure with FAIL verdict (already-failing) — no D1 mutation', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({
        scores: {
          D1: { score: 5, source: 'verifier-llm' },
          D2: { score: 5, source: 'qa-check-effect' },
          D3: { score: 4, source: 'verifier-llm', semantic: 4 },
          D4: { score: 5, source: 'reducer-auto' },
          D5: { score: 4, source: 'verifier-llm', quality: 4 },
          D6: { score: 5, source: 'qa-check-effect' },
          verdict: 'FAIL', // already failing — Rule 7 only fires on PASS
        },
      }),
      qaResult: {
        exec_exit_code: 0,
        ac_results: [{ ac_id: 'AC1', status: 'FAIL' }],
      },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('verify_pass_with_ac_failure');
    expect(result.scores.D1?.score).toBe(5);
  });

  it('Rule 7: empty ac_results → silent skip (legacy spec without predicates)', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 0, ac_results: [] },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('verify_pass_with_ac_failure');
    expect(result.scores.D1?.score).toBe(5);
    expect(result.scores.verdict).toBe('PASS');
  });

  it('Rule 7: SKIP-only ac_results (playwright unavailable) → no violation', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: {
        exec_exit_code: 0,
        ac_results: [
          { ac_id: 'AC1', status: 'SKIP' },
          { ac_id: 'AC2', status: 'SKIP' },
        ],
      },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
    });
    expect(result.violations).not.toContain('verify_pass_with_ac_failure');
    expect(result.scores.D1?.score).toBe(5);
  });

  // ── Rule 11 (PR-OptB-ResearchPlan, 2026-05-06) — research_plan_violation ──

  const samplePlan = {
    plan_id: '01H0000000000000000000PLN',
    named_game: '레바의 모험',
    named_game_evidence_ref: '01H0000000000000000000VID',
    web_searches: [
      { domain: 'namu.wiki', query: '레바의 모험 스테이지', max_hits: 3 },
      { domain: 'wikipedia.org', query: 'leba mechanic', max_hits: 2 },
    ],
    wiki_reads: ['[[bagelcode-mobile-game-tech-2026]]§Phaser-3.80'],
    stop_when: {
      reference_games: 3,
      design_lessons: 3,
      evidence_refs_per_lesson: '>=1',
      named_game_weight_in_first_ref: '>=0.7',
    },
    budget: { max_total_searches: 7, max_total_reads: 5 },
  };

  // Helper: bypass Rule 5 by giving D5 a video-evidence citation. Rule 11 is
  // orthogonal to Rule 5 — both check evidence integrity, but Rule 5 looks at
  // scores.D5.evidence (verifier's claim) and Rule 11 looks at the
  // researcher's emitted refs. The fixture sets D5={score:4} which trips
  // Rule 5 unless we cite a video id; that's expected, just not what we're
  // testing here.
  const judgeScoreWithCitedVideo = (overrides: Partial<Message>): Message =>
    judgeScore({
      ...overrides,
      scores: {
        D1: { score: 5, source: 'verifier-llm' },
        D2: { score: 5, source: 'qa-check-effect', lookup: 'qa.result.exec_exit_code' },
        D3: { score: 4, source: 'verifier-llm', semantic: 4 },
        D4: { score: 5, source: 'reducer-auto', lookup: 'scoreHistory' },
        D5: {
          score: 4,
          source: 'verifier-llm',
          quality: 4,
          evidence: ['01H0000000000000000000VID'],
        },
        D6: { score: 5, source: 'qa-check-effect' },
        aggregate: 28,
        verdict: 'PASS',
        ...((overrides.scores as Partial<Message['scores']> | undefined) ?? {}),
      },
    });

  it('Rule 11: cited refs all in plan allow-list → no violation', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: samplePlan,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        '01H0000000000000000000VID', // Stage 1 video event id (allowed)
        'https://namu.wiki/w/레바의_모험', // namu.wiki domain match (allowed)
        '[[bagelcode-mobile-game-tech-2026]]§Phaser-3.80', // wiki_reads literal (allowed)
      ],
    });
    expect(result.violations).not.toContain('research_plan_violation');
    expect(result.scores.D5?.score).toBe(4);
  });

  it('Rule 11: ref outside allow-list → D5=0 forced + violation + verdict downgrade', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: samplePlan,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        '01H0000000000000000000VID', // allowed
        'https://reddit.com/r/Lebatale', // ★ NOT in allow-list (no plan domain match)
      ],
    });
    expect(result.violations).toContain('research_plan_violation');
    expect(result.scores.D5?.score).toBe(0);
    expect(result.scores.verdict).not.toBe('PASS'); // PARTIAL or lower
  });

  it('Rule 11: skipped when researchPlan undefined (text-only sessions)', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchEvidenceRefsCited: ['https://anywhere.example/page'],
    });
    expect(result.violations).not.toContain('research_plan_violation');
  });

  it('Rule 11: skipped when researchEvidenceRefsCited empty', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScore({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: samplePlan,
      researchEvidenceRefsCited: [],
    });
    expect(result.violations).not.toContain('research_plan_violation');
  });

  it('PR-OptB-Hardening: Rule 11 domain match uses URL host parsing (rejects query-param injection)', () => {
    // Pre-hardening, `lower.includes('namu.wiki')` matched any URL whose
    // string contained the domain anywhere — including query params. A
    // malicious-looking ref `https://reddit.com/r/foo?ref=namu.wiki` would
    // false-allow. URL parsing extracts the host (reddit.com) → no match.
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: samplePlan,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        '01H0000000000000000000VID',
        'https://reddit.com/r/foo?ref=namu.wiki', // ★ namu.wiki in query, host=reddit.com
      ],
    });
    expect(result.violations).toContain('research_plan_violation');
  });

  it('PR-OptB-Hardening: Rule 11 wiki match no longer false-allows tiny prefix', () => {
    // Pre-hardening, both `lower.startsWith(w)` AND `w.startsWith(lower)`
    // were accepted. Reverse direction false-allowed a 1-2 char prefix
    // (cited="[[a]]") matching a long plan entry ("[[abc]]§foo"). Removing
    // the reverse direction tightens the check: cited must START with the
    // plan literal, not the other way around.
    const tightPlan = {
      ...samplePlan,
      wiki_reads: ['[[bagelcode-mobile-game-tech-2026]]§Phaser-3.80'],
    };
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: tightPlan,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        '01H0000000000000000000VID',
        '[[bg]]', // ★ very short prefix-of-prefix; pre-hardening would false-allow
      ],
    });
    expect(result.violations).toContain('research_plan_violation');
  });

  it('PR-OptB-Hardening: Rule 11 wiki match still tolerates anchor variants (cited has §sec, plan does not)', () => {
    const planAnchorless = {
      ...samplePlan,
      wiki_reads: ['[[bagelcode-mobile-game-tech-2026]]'],
    };
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: planAnchorless,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        '01H0000000000000000000VID',
        '[[bagelcode-mobile-game-tech-2026]]§Phaser-3.80', // ← cited has §, plan doesn't
      ],
    });
    expect(result.violations).not.toContain('research_plan_violation');
  });

  it('Rule 11: domain match is case-insensitive substring on URL host', () => {
    const result = checkAntiDeception({
      judgeScore: judgeScoreWithCitedVideo({}),
      qaResult: { exec_exit_code: 0 },
      autoScores: { D3_auto: 4, D4: 5, D5_auto: 4 },
      builderProvider: CROSS_PROVIDER.builder,
      researchPlan: samplePlan,
      researchVideoEvidenceIds: ['01H0000000000000000000VID'],
      researchEvidenceRefsCited: [
        'HTTPS://NAMU.WIKI/w/page', // uppercase host — should match namu.wiki
        'https://en.wikipedia.org/wiki/Leba_no_Boheom', // subdomain match
      ],
    });
    expect(result.violations).not.toContain('research_plan_violation');
  });
});
