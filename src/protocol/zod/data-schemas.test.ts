/**
 * Zod data-schema unit tests (v0.5 PR-Zod).
 *
 * Pins the per-kind contract so a schema change can't silently widen.
 * Keep these focused — full-coverage parse tests live in the producer
 * tests (qa-check.test.ts, reducer/index.test.ts).
 */

import { describe, expect, it } from 'vitest';

import {
  ArtifactCreatedDataSchema,
  BuildEventDataSchema,
  ControlsSchema,
  HandoffRequestedDataSchema,
  HandoffRollbackDataSchema,
  QaResultDataSchema,
  SpecEventDataSchema,
  StepJudgeDataSchema,
  StepResearchDataSchema,
  UserInterveneDataSchema,
  VerifyResultDataSchema,
  validateEventData,
  validateScores,
} from './data-schemas.js';

describe('ControlsSchema', () => {
  it('accepts the canonical spec/build shape', () => {
    const r = ControlsSchema.safeParse({ start: ['Space', 'Enter'], pointer_fallback: true });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.start).toEqual(['Space', 'Enter']);
  });

  it('defaults `start: []` when absent — direct-boot zero-input contract', () => {
    const r = ControlsSchema.safeParse({});
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.start).toEqual([]);
  });

  it('rejects a non-array `start`', () => {
    const r = ControlsSchema.safeParse({ start: 'Space' });
    expect(r.success).toBe(false);
  });
});

describe('SpecEventDataSchema', () => {
  it('requires acceptance_criteria of length ≥ 3 (anti-deception parity)', () => {
    const ok = SpecEventDataSchema.safeParse({
      acceptance_criteria: ['AC1', 'AC2', 'AC3'],
      controls: { start: ['Space'] },
    });
    expect(ok.success).toBe(true);

    const fail = SpecEventDataSchema.safeParse({
      acceptance_criteria: ['AC1', 'AC2'],
      controls: { start: [] },
    });
    expect(fail.success).toBe(false);
  });
});

describe('BuildEventDataSchema', () => {
  it('accepts a fully-populated build payload', () => {
    const r = BuildEventDataSchema.safeParse({
      phaser_version: '3.80.1',
      file_count: 17,
      loc_own_code: 54000,
      persistence: 'none',
      ac_addressed: ['AC1', 'AC2'],
      controls: { start: ['Space'], pointer_fallback: true },
    });
    expect(r.success).toBe(true);
  });

  it('accepts a minimal/empty build payload (every field optional)', () => {
    const r = BuildEventDataSchema.safeParse({});
    expect(r.success).toBe(true);
  });

  it('rejects an invalid persistence value', () => {
    const r = BuildEventDataSchema.safeParse({ persistence: 'redis' });
    expect(r.success).toBe(false);
  });
});

describe('QaResultDataSchema', () => {
  it('accepts the v0.5 PR-RuntimeSmoke fields', () => {
    const r = QaResultDataSchema.safeParse({
      exec_exit_code: 0,
      runtime_progress: 'stalled',
      runtime_resource_delta: { displayListDelta: 120, tweenDelta: 60, leakSuspected: true },
    });
    expect(r.success).toBe(true);
  });

  it('rejects an unknown runtime_progress enum value', () => {
    const r = QaResultDataSchema.safeParse({
      exec_exit_code: 0,
      runtime_progress: 'partly-ok',
    });
    expect(r.success).toBe(false);
  });
});

describe('HandoffRequestedDataSchema', () => {
  // PR-LeakAudit P4 — `to` lives on the ENVELOPE, not in `data`. Pre-fix the
  // schema required `data.to`; that contradicted the canonical emit form
  // (`{kind:"handoff.requested", to:"builder", data:{...}}`) and produced
  // 3+ false-positive audit entries per session (01KQV4CC). Validation of
  // `to` is now ajv envelope's job; this schema validates the descriptive
  // metadata under `data` (next_expected / payload / summary).
  it('accepts an empty data block (the canonical case — `to` lives on envelope)', () => {
    expect(HandoffRequestedDataSchema.safeParse({}).success).toBe(true);
  });

  it('accepts descriptive payload fields', () => {
    const r = HandoffRequestedDataSchema.safeParse({
      next_expected: 'qa.result',
      payload: { artifact_root: 'artifacts/game/' },
      summary: 'spec sealed',
    });
    expect(r.success).toBe(true);
  });

  it('passthrough preserves unknown fields (forward-compat)', () => {
    const r = HandoffRequestedDataSchema.safeParse({
      next_expected: 'qa.result',
      future_field: 'whatever',
    });
    expect(r.success).toBe(true);
  });
});

describe('ArtifactCreatedDataSchema', () => {
  it('accepts canonical artifact entry (data form)', () => {
    const r = ArtifactCreatedDataSchema.safeParse({
      path: 'artifacts/spec.md',
      sha256: 'd5152a85'.padEnd(64, '0'),
      bytes: 8977,
      role: 'spec',
    });
    expect(r.success).toBe(true);
  });

  // GAP-7 (PR-LeakAudit audit) — envelope-only emit leaves data empty.
  // Pre-fix this case produced a false-positive `artifact.created_data_schema_invalid`
  // audit on every envelope emit. Now: empty data parses cleanly.
  it('accepts an empty data block (envelope-only emit form)', () => {
    expect(ArtifactCreatedDataSchema.safeParse({}).success).toBe(true);
  });

  it('rejects an unknown role', () => {
    const r = ArtifactCreatedDataSchema.safeParse({
      path: 'foo.md',
      sha256: 'a'.repeat(64),
      role: 'unknown-role',
    });
    expect(r.success).toBe(false);
  });
});

describe('StepResearchDataSchema', () => {
  it('requires reference_games[] non-empty', () => {
    const fail = StepResearchDataSchema.safeParse({
      reference_games: [],
      design_lessons: [],
    });
    expect(fail.success).toBe(false);

    const ok = StepResearchDataSchema.safeParse({
      reference_games: [{ name: 'Cookie Run', key_pattern: 'auto-runner' }],
      design_lessons: [{ id: 'L1', lesson: 'jump apex 280-340ms' }],
    });
    expect(ok.success).toBe(true);
  });
});

describe('StepJudgeDataSchema', () => {
  it('requires step ∈ {grader, critic, defender, regrader}', () => {
    const ok = StepJudgeDataSchema.safeParse({ step: 'grader' });
    expect(ok.success).toBe(true);

    const fail = StepJudgeDataSchema.safeParse({ step: 'reviewer' });
    expect(fail.success).toBe(false);
  });
});

describe('VerifyResultDataSchema', () => {
  it('requires verdict', () => {
    const ok = VerifyResultDataSchema.safeParse({
      verdict: 'PASS',
      aggregate: 28,
    });
    expect(ok.success).toBe(true);

    const fail = VerifyResultDataSchema.safeParse({ aggregate: 28 });
    expect(fail.success).toBe(false);
  });
});

describe('HandoffRollbackDataSchema', () => {
  it('requires verdict + feedback', () => {
    const ok = HandoffRollbackDataSchema.safeParse({
      verdict: 'FAIL',
      feedback: 'phaser_booted=false; respawn builder',
      deviation: { type: 'Important', suggested_change: 'guard playMotion' },
    });
    expect(ok.success).toBe(true);

    const fail = HandoffRollbackDataSchema.safeParse({ verdict: 'FAIL' });
    expect(fail.success).toBe(false);
  });
});

describe('UserInterveneDataSchema', () => {
  it('accepts assorted intervention shapes', () => {
    expect(UserInterveneDataSchema.safeParse({ text: 'fix the jump' }).success).toBe(true);
    expect(
      UserInterveneDataSchema.safeParse({ swap: { from: 'builder', to: 'claude-local' } }).success,
    ).toBe(true);
    expect(UserInterveneDataSchema.safeParse({ approve: true }).success).toBe(true);
    expect(UserInterveneDataSchema.safeParse({}).success).toBe(true);
  });
});

describe('validateEventData (cli.ts firewall hook)', () => {
  it('returns ok=true for unknown kinds (passthrough)', () => {
    expect(validateEventData('note', { anything: 'goes' })).toEqual({ ok: true });
  });

  it('returns ok=true for known kinds with absent data', () => {
    expect(validateEventData('build', undefined)).toEqual({ ok: true });
    expect(validateEventData('build', null)).toEqual({ ok: true });
  });

  it('returns ok=false with findings for malformed data', () => {
    const r = validateEventData('build', { persistence: 'redis' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.findings.length).toBeGreaterThan(0);
      expect(r.findings[0]).toContain('build_data_schema_invalid');
    }
  });
});

describe('validateScores (kind=judge.score scorecard)', () => {
  // PR-Verifier-Schema (2026-05-05): the verifier-llm fields D1/D3/D5 +
  // aggregate + verdict MUST be present. The qa-check-effect (D2/D6) and
  // reducer-auto (D4) fields stay optional — the reducer fills them in.
  // Pre-PR the schema was permissive; sessions silently emitted scorecards
  // with no `scores` object at all and Studio relied on body-text fallback
  // parsing (PR #235). This test pins the upstream contract.
  it('accepts a complete scorecard with D1/D3/D5 + aggregate + verdict', () => {
    const r = validateScores({
      D1: { score: 4, source: 'verifier-llm' },
      D3: { score: 3, source: 'verifier-llm' },
      D5: { score: 4, source: 'verifier-llm' },
      aggregate: 22,
      verdict: 'PASS',
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a scorecard missing D1 (verifier-llm field)', () => {
    const r = validateScores({
      D3: { score: 3, source: 'verifier-llm' },
      D5: { score: 4, source: 'verifier-llm' },
      aggregate: 18,
      verdict: 'PARTIAL',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.findings.some((f) => f.includes('D1'))).toBe(true);
    }
  });

  it('rejects a scorecard missing aggregate or verdict', () => {
    const noAgg = validateScores({
      D1: { score: 4, source: 'verifier-llm' },
      D3: { score: 3, source: 'verifier-llm' },
      D5: { score: 4, source: 'verifier-llm' },
      verdict: 'PASS',
    });
    expect(noAgg.ok).toBe(false);
    const noVerdict = validateScores({
      D1: { score: 4, source: 'verifier-llm' },
      D3: { score: 3, source: 'verifier-llm' },
      D5: { score: 4, source: 'verifier-llm' },
      aggregate: 22,
    });
    expect(noVerdict.ok).toBe(false);
  });

  it('accepts a scorecard with D2/D4/D6 (lookup fields) absent — reducer fills these', () => {
    const r = validateScores({
      D1: { score: 5, source: 'verifier-llm' },
      D3: { score: 4, source: 'verifier-llm' },
      D5: { score: 5, source: 'verifier-llm' },
      aggregate: 28,
      verdict: 'PASS',
    });
    expect(r.ok).toBe(true);
  });

  it('returns ok=true for absent scores object (validator handles upstream)', () => {
    expect(validateScores(undefined)).toEqual({ ok: true });
    expect(validateScores(null)).toEqual({ ok: true });
  });
});
