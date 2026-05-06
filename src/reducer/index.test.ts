import { describe, expect, it } from 'vitest';

import { reduce } from './index.js';
import { initialState } from '../state/types.js';
import type { Message } from '../protocol/types.js';
import type { Effect } from '../effects/types.js';
import { FOLLOW_BINDING_ADAPTER } from '../effects/types.js';
import { fixedMessage } from '../test-helpers/fixtures.js';

const fixed = (overrides: Partial<Message>): Message => fixedMessage(overrides, 'goal');

/**
 * v0.5 PR-Inbox-Console — every user.* event now produces a `kind=ack`
 * append effect (Tier 1 immediate ack). Existing tests that assert on
 * `effects.toHaveLength(N)` were authored before this addition; this
 * helper filters out the ack so the rest of the assertion surface stays
 * structurally identical. Tests that specifically want to assert about
 * the ack still see it via the unfiltered effects array.
 */
const nonAckEffects = (effects: Effect[]): Effect[] =>
  effects.filter((e) => !(e.type === 'append' && e.message.kind === 'ack'));

describe('reducer', () => {
  it('routes goal → spawn(planner-lead, claude-local)', () => {
    const s0 = initialState('sess-test');
    const goal = fixed({ kind: 'goal', body: 'match-3 game' });
    const { state, effects } = reduce(s0, goal);

    expect(state.task_ledger.goal).toBe('match-3 game');
    expect(state.task_ledger.facts).toHaveLength(1);
    expect(state.progress_ledger.next_speaker).toBe('planner-lead');
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
      adapter: 'claude-local',
      sandwich_appends: [],
    });
    // v0.3.0: planner-lead spawn carries the goal as kickoff prompt to avoid
    // ambiguous "awaiting input" stalls (run 01KQMCCR6M observability finding).
    expect((effects[0] as { prompt?: string }).prompt).toContain('match-3 game');
    expect((effects[0] as { prompt?: string }).prompt).toContain('Begin your turn');
  });

  it('v0.4: goal.data.genre_profile + persistence_profile populate task_ledger', () => {
    const s0 = initialState('sess-test');
    const goal = fixed({
      kind: 'goal',
      body: 'megaman-style platformer',
      data: { genre_profile: 'sidescroll-2d', persistence_profile: 'local-only' },
    });
    const { state } = reduce(s0, goal);
    expect(state.task_ledger.genre_profile).toBe('sidescroll-2d');
    expect(state.task_ledger.persistence_profile).toBe('local-only');
  });

  it('v0.4: invalid genre_profile is rejected at reducer (defensive — CLI validates first)', () => {
    const s0 = initialState('sess-test');
    const goal = fixed({
      kind: 'goal',
      body: 'whatever',
      data: { genre_profile: 'not-a-real-profile' },
    });
    const { state } = reduce(s0, goal);
    expect(state.task_ledger.genre_profile).toBeUndefined();
  });

  it('v0.4: goal without profile data leaves task_ledger profiles undefined (auto-detect path)', () => {
    const s0 = initialState('sess-test');
    const goal = fixed({ kind: 'goal', body: 'plain goal' });
    const { state } = reduce(s0, goal);
    expect(state.task_ledger.genre_profile).toBeUndefined();
    expect(state.task_ledger.persistence_profile).toBeUndefined();
  });

  it('v0.4 Phase 7: build → qa_check effect carries persistence_profile from task_ledger', () => {
    const s0 = initialState('sess-test');
    s0.task_ledger.persistence_profile = 'edge-orm';
    const build = fixed({
      id: '01H0000000000000000000000P',
      from: 'builder',
      kind: 'build',
      artifacts: [{ path: 'artifacts/game.html', sha256: 'a'.repeat(64), role: 'src' }],
    });
    const { effects } = reduce(s0, build);
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      type: 'qa_check',
      persistence_profile: 'edge-orm',
    });
  });

  it('v0.4 Phase 7: build without persistence_profile omits the field (un-flagged session)', () => {
    const s0 = initialState('sess-test');
    const build = fixed({
      id: '01H0000000000000000000000Q',
      from: 'builder',
      kind: 'build',
      artifacts: [{ path: 'artifacts/game.html', sha256: 'a'.repeat(64), role: 'src' }],
    });
    const { effects } = reduce(s0, build);
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({ type: 'qa_check' });
    expect((effects[0] as { persistence_profile?: unknown }).persistence_profile).toBeUndefined();
  });

  it('PR-SentinelExtend: routes spec → spawn(builder, @ambient) so dispatcher follows binding instead of forcing codex-local', () => {
    const s0 = initialState('sess-test');
    const spec = fixed({
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1', 'ac2', 'ac3'] },
    });
    const { state, effects } = reduce(s0, spec);

    expect(state.task_ledger.acceptance_criteria).toEqual(['ac1', 'ac2', 'ac3']);
    expect(state.task_ledger.facts).toHaveLength(3);
    expect(effects).toEqual([
      { type: 'spawn', actor: 'builder', adapter: FOLLOW_BINDING_ADAPTER, sandwich_appends: [] },
    ]);
  });

  it('v0.1: routes build → qa_check effect (deterministic, no LLM spawn)', () => {
    const s0 = initialState('sess-test');
    const build = fixed({
      id: '01H0000000000000000000000B',
      from: 'builder',
      kind: 'build',
      artifacts: [{ path: 'artifacts/game.html', sha256: 'a'.repeat(64), role: 'src' }],
    });
    const { effects } = reduce(s0, build);

    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      type: 'qa_check',
      artifact: 'artifacts/game.html',
      build_event_id: '01H0000000000000000000000B',
      artifact_sha256: 'a'.repeat(64),
    });
  });

  it('PR-SentinelExtend: routes qa.result → spawn(verifier, @ambient) so dispatcher follows binding (gemini-cli for cross-provider self-bias mitigation)', () => {
    const s0 = initialState('sess-test');
    const qaResult = fixed({
      id: '01H0000000000000000000000C',
      from: 'system',
      kind: 'qa.result',
      data: { exec_exit_code: 0, lint_passed: true },
      metadata: { deterministic: true, tool: 'qa-check-effect@v1' },
    });
    const { state, effects } = reduce(s0, qaResult);

    expect(state.progress_ledger.next_speaker).toBe('verifier');
    expect(effects).toEqual([
      { type: 'spawn', actor: 'verifier', adapter: FOLLOW_BINDING_ADAPTER, sandwich_appends: [] },
    ]);
  });

  it('routes spec → builder with claude-local adapter when codex circuit OPEN', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
    };
    const spec = fixed({
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1'] },
    });
    const { effects } = reduce(s0, spec);

    expect(effects[0]).toMatchObject({
      type: 'spawn',
      actor: 'builder',
      adapter: 'claude-local',
    });
  });

  it('routes verify.result PASS → done', () => {
    // Invariant #5: PASS without a preceding qa.result with exec_exit_code=0 is
    // anti-deception flagged. Stash a clean qa.result first to model the real flow.
    const s0 = initialState('sess-test');
    s0.last_qa_result = { build_event_id: 'b1', exec_exit_code: 0 };
    const verify = fixed({
      from: 'builder',
      kind: 'verify.result',
      scores: { aggregate: 25, verdict: 'PASS' },
    });
    const { state, effects } = reduce(s0, verify);

    expect(state.done).toBe(true);
    expect(state.progress_ledger.score_history).toHaveLength(1);
    expect(effects).toEqual([{ type: 'done', reason: 'verdict_pass' }]);
  });

  it('anti-deception: PASS without qa.result → audit emitted, verdict downgraded', () => {
    // Architecture invariant #5: judge.score with verdict=PASS but no qa.result
    // (or exec_exit_code !== 0) MUST be anti-deception flagged. The reducer
    // appends a kind=audit event AND downgrades verdict to FAIL for routing.
    const s0 = initialState('sess-test'); // no last_qa_result
    const judge = fixed({
      id: '01H0000000000000000000000J',
      from: 'verifier',
      kind: 'judge.score',
      scores: {
        D1: { score: 4, source: 'verifier-llm' },
        D2: { score: 5, source: 'qa-check-effect' },
        D3: { score: 4, source: 'verifier-llm' },
        D4: { score: 5, source: 'reducer-auto' },
        D5: { score: 4, source: 'verifier-llm' },
        D6: { score: 4, source: 'qa-check-effect' },
        aggregate: 26,
        verdict: 'PASS',
      },
    });
    const { state, effects } = reduce(s0, judge);

    const auditEffect = effects.find((e) => e.type === 'append');
    expect(auditEffect).toMatchObject({
      type: 'append',
      message: {
        from: 'validator',
        kind: 'audit',
        parent_event_id: '01H0000000000000000000000J',
        metadata: { deterministic: true, tool: 'anti-deception@v1' },
      },
    });
    // PASS gets downgraded — not done, no done effect.
    expect(state.done).toBe(false);
    expect(effects.some((e) => e.type === 'done')).toBe(false);
  });

  it('anti-deception: PASS with exec_exit_code=1 → D2 forced to 0, FAIL', () => {
    const s0 = initialState('sess-test');
    s0.last_qa_result = { build_event_id: 'b1', exec_exit_code: 1 };
    const judge = fixed({
      id: '01H0000000000000000000000K',
      from: 'verifier',
      kind: 'judge.score',
      scores: {
        D1: { score: 4, source: 'verifier-llm' },
        D2: { score: 5, source: 'qa-check-effect' }, // verifier lied
        aggregate: 26,
        verdict: 'PASS',
      },
    });
    const { effects } = reduce(s0, judge);
    const auditEffect = effects.find((e) => e.type === 'append');
    expect(auditEffect).toBeDefined();
    if (auditEffect && auditEffect.type === 'append') {
      const violations = auditEffect.message.metadata?.audit_violations ?? [];
      expect(violations).toContain('verify_pass_without_exec_zero');
    }
  });

  it('anti-deception: clean qa.result before judge.score does NOT emit audit', () => {
    const s0 = initialState('sess-test');
    s0.last_qa_result = { build_event_id: 'b1', exec_exit_code: 0 };
    const judge = fixed({
      from: 'verifier',
      kind: 'judge.score',
      scores: {
        D1: { score: 5, source: 'verifier-llm' },
        D2: { score: 5, source: 'qa-check-effect' },
        D3: { score: 4, source: 'verifier-llm' },
        D4: { score: 5, source: 'reducer-auto' },
        D5: { score: 4, source: 'verifier-llm' },
        D6: { score: 4, source: 'qa-check-effect' },
        aggregate: 27,
        verdict: 'PASS',
      },
    });
    const { effects } = reduce(s0, judge);
    expect(effects.some((e) => e.type === 'append')).toBe(false);
    expect(effects.some((e) => e.type === 'done')).toBe(true);
  });

  it('anti-deception: step.research.video event ids tracked in state', () => {
    const s0 = initialState('sess-test');
    const v1 = fixed({
      id: '01H000000000000000000000V1',
      from: 'researcher',
      kind: 'step.research.video',
    });
    const v2 = fixed({
      id: '01H000000000000000000000V2',
      from: 'researcher',
      kind: 'step.research.video',
    });
    const s1 = reduce(s0, v1).state;
    const s2 = reduce(s1, v2).state;
    expect(s2.research_video_evidence_ids).toEqual([
      '01H000000000000000000000V1',
      '01H000000000000000000000V2',
    ]);
  });

  it('routes verify.result FAIL deviation=Critical → rollback to planner-lead', () => {
    // PR-G2 — only Critical deviations rollback to planner. Important / Minor
    // (default) respawn the builder with the verifier feedback as a one-shot
    // sandwich_append. Tests for Important/Minor are below.
    const s0 = initialState('sess-test');
    const verify = fixed({
      from: 'verifier',
      kind: 'verify.result',
      scores: {
        aggregate: 12,
        verdict: 'FAIL',
        feedback: 'AC#3 broken',
        deviation: { type: 'Critical' },
      },
    });
    const { state, effects } = reduce(s0, verify);

    expect(state.done).toBe(false);
    expect(effects[0]).toMatchObject({
      type: 'rollback',
      to: 'planner-lead',
      feedback: 'AC#3 broken',
    });
  });

  it('routes verify.result FAIL deviation=Important → respawn builder w/ sandwich_append', () => {
    // PR-G2 — tightly-scoped fixes (e.g. "missing entry redirector") should
    // not burn a full plan-cycle. Builder respawns with verifier feedback +
    // suggested_change injected as a one-shot sandwich_append.
    const s0 = initialState('sess-test');
    const verify = fixed({
      from: 'verifier',
      kind: 'verify.result',
      scores: {
        aggregate: 14,
        verdict: 'FAIL',
        feedback: 'qa-check expects artifacts/game.html',
        deviation: { type: 'Important' },
        suggested_change: 'Add a 1-line redirector at artifacts/game.html',
      },
    });
    const { state, effects } = reduce(s0, verify);

    expect(state.done).toBe(false);
    expect(effects[0]).toMatchObject({ type: 'spawn', actor: 'builder' });
    const append = state.task_ledger.facts.find(
      (f) => f.category === 'sandwich_append' && f.target_actor === 'builder',
    );
    expect(append).toBeDefined();
    expect(append!.text).toContain('Important');
    expect(append!.text).toContain('redirector');
  });

  it('routes verify.result FAIL with no deviation field → defaults to Important (builder respawn)', () => {
    const s0 = initialState('sess-test');
    const verify = fixed({
      from: 'verifier',
      kind: 'verify.result',
      scores: { aggregate: 12, verdict: 'FAIL', feedback: 'AC#3 broken' },
    });
    const { effects } = reduce(s0, verify);
    expect(effects[0]).toMatchObject({ type: 'spawn', actor: 'builder' });
  });

  it('routes verify.result FAIL with builder circuit OPEN → audit(adapter_swapped) + respawn builder on claude-local', () => {
    // PR-Prune-2: builder-fallback removed. Circuit OPEN now swaps the
    // builder's adapter to claude-local instead of spawning a separate
    // fallback actor. The state mutation sets adapter_override.builder so
    // every subsequent builder spawn picks up the swap deterministically.
    //
    // from='verifier' (not 'builder') matters: the reducer's circuit-breaker
    // recovery branch resets the failure streak on any non-error event from
    // the actor whose breaker is OPEN. A verify.result emitted by builder
    // would reset builder's breaker before this case runs. The real flow has
    // verifier emit verify.result/judge.score, so the test mirrors that.
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01H0000000000000000000099A',
    };
    const verify = fixed({
      from: 'verifier',
      kind: 'verify.result',
      scores: { aggregate: 12, verdict: 'FAIL', feedback: 'AC#3 broken' },
    });
    const { state, effects } = reduce(s0, verify);

    // adapter_override.builder is now set so future spawns pick claude-local.
    expect(state.progress_ledger.adapter_override['builder']).toBe('claude-local');

    // Expect: append(audit adapter_swapped) FIRST, then spawn(builder).
    // Order matters — the audit must land on the transcript before the spawn so
    // the respawned builder subprocess actually sees it on read.
    const audit = effects.find((e) => e.type === 'append');
    const spawn = effects.find((e) => e.type === 'spawn');
    expect(audit).toBeDefined();
    expect(spawn).toBeDefined();
    expect(effects.indexOf(audit!)).toBeLessThan(effects.indexOf(spawn!));
    if (audit?.type !== 'append') throw new Error('unreachable');
    expect(audit.message).toMatchObject({
      from: 'system',
      kind: 'audit',
      data: {
        event: 'adapter_swapped',
        actor: 'builder',
        reason: 'builder_circuit_open',
        consecutive_failures: 3,
        last_failure_id: '01H0000000000000000000099A',
        new_adapter: 'claude-local',
      },
    });
    expect(audit.message.metadata).toMatchObject({
      deterministic: true,
      tool: 'reducer-adapter-swap@v1',
    });
    expect(spawn).toMatchObject({
      type: 'spawn',
      actor: 'builder',
      adapter: 'claude-local',
    });
  });

  it('verify.result PARTIAL → hook(partial)', () => {
    const s0 = initialState('sess-test');
    const verify = fixed({
      from: 'builder',
      kind: 'verify.result',
      scores: { aggregate: 20, verdict: 'PARTIAL' },
    });
    const { effects } = reduce(s0, verify);

    expect(effects[0]).toMatchObject({ type: 'hook', kind: 'partial' });
  });

  it('adaptive stop fires when score variance < 1.0 over 2 rounds', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.score_history = [{ msg_id: 'm1', aggregate: 22, verdict: 'PARTIAL' }];
    const verify = fixed({
      from: 'builder',
      kind: 'verify.result',
      scores: { aggregate: 22.3, verdict: 'PARTIAL' },
    });
    const { state, effects } = reduce(s0, verify);

    expect(state.done).toBe(true);
    expect(effects).toEqual([{ type: 'done', reason: 'adaptive_stop' }]);
  });

  it('error from builder trips circuit breaker after 3 failures', () => {
    let state = initialState('sess-test');
    for (let i = 0; i < 3; i++) {
      const err = fixed({
        id: `01H000000000000000000000${i}A`,
        from: 'builder',
        kind: 'error',
      });
      state = reduce(state, err).state;
    }
    expect(state.progress_ledger.circuit_breaker['builder']?.state).toBe('OPEN');
  });

  it('PR-Prune-3: builder circuit OPEN transition immediately sets adapter_override.builder=claude-local', () => {
    // Without the override set at the OPEN transition, the next spec→builder
    // spawn picks claude-local via pickAdapter's defensive heuristic but the
    // FAIL handler's "swap exhausted" guard (which checks adapter_override)
    // takes one redundant respawn cycle before terminating.
    let state = initialState('sess-test');
    expect(state.progress_ledger.adapter_override['builder']).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      const err = fixed({
        id: `01H000000000000000000000${i}A`,
        from: 'builder',
        kind: 'error',
      });
      state = reduce(state, err).state;
    }
    expect(state.progress_ledger.circuit_breaker['builder']?.state).toBe('OPEN');
    expect(state.progress_ledger.adapter_override['builder']).toBe('claude-local');
  });

  it('PR-CircuitOpenAutoRespawn: 3rd builder error fires audit + auto-respawn(builder) effect with override adapter', () => {
    // Closes the wedge gap from session 01KQYX8VPWXX7G5CZ2SYTFGJVK.
    // Pre-PR after circuit OPEN the reducer set adapter_override but emitted
    // no spawn — wedge until external trigger (spec.update / user.intervene).
    let state = initialState('sess-test');
    let lastEffects: Effect[] = [];
    for (let i = 0; i < 3; i++) {
      const err = fixed({
        id: `01H0000000000000000000A${i}A`,
        from: 'builder',
        kind: 'error',
      });
      const r = reduce(state, err);
      state = r.state;
      lastEffects = r.effects;
    }
    expect(state.progress_ledger.circuit_breaker['builder']?.state).toBe('OPEN');
    expect(state.progress_ledger.adapter_override['builder']).toBe('claude-local');
    // 3rd error (the OPEN transition) fires BOTH:
    //   - kind=audit body=circuit_open_auto_respawn (observability)
    //   - spawn(builder, adapter=claude-local via override) (recovery)
    const audit = lastEffects.find(
      (e) =>
        e.type === 'append' &&
        e.message.kind === 'audit' &&
        /circuit_open_auto_respawn/.test(e.message.body ?? ''),
    );
    expect(audit, 'circuit_open_auto_respawn audit not emitted').toBeDefined();
    const respawn = lastEffects.find(
      (e) => e.type === 'spawn' && (e as { actor: string }).actor === 'builder',
    );
    expect(respawn, 'auto-respawn(builder) not emitted').toBeDefined();
    expect((respawn as { adapter: string }).adapter).toBe('claude-local');
  });

  it('PR-CircuitOpenAutoRespawn: 4th builder error (already OPEN) does NOT fire another respawn', () => {
    // Idempotency guard — the auto-respawn fires ONLY on the CLOSED → OPEN
    // edge, not on subsequent errors while OPEN. Otherwise an actor that
    // keeps failing under the override adapter would loop forever.
    let state = initialState('sess-test');
    for (let i = 0; i < 3; i++) {
      const err = fixed({
        id: `01H0000000000000000000B${i}A`,
        from: 'builder',
        kind: 'error',
      });
      state = reduce(state, err).state;
    }
    // 4th error while already OPEN
    const r4 = reduce(
      state,
      fixed({ id: '01H0000000000000000000B4A', from: 'builder', kind: 'error' }),
    );
    const respawn = r4.effects.find(
      (e) => e.type === 'spawn' && (e as { actor: string }).actor === 'builder',
    );
    expect(respawn, '4th-error respawn should NOT fire (already OPEN)').toBeUndefined();
  });

  it('PR-Prune-3: builder error after circuit already OPEN does NOT re-set adapter_override', () => {
    // Guards against accidentally clobbering a user-set override during a
    // sustained outage. We only set it on the CLOSED→OPEN transition.
    let state = initialState('sess-test');
    state.progress_ledger.adapter_override['builder'] = 'mock';
    for (let i = 0; i < 4; i++) {
      const err = fixed({
        id: `01H000000000000000000000${i}A`,
        from: 'builder',
        kind: 'error',
      });
      state = reduce(state, err).state;
    }
    expect(state.progress_ledger.circuit_breaker['builder']?.state).toBe('OPEN');
    // override preserved — we only auto-set when adapter_override was empty
    expect(state.progress_ledger.adapter_override['builder']).toBe('mock');
  });

  it('user.intervene records constraint without changing speaker', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.next_speaker = 'builder';
    const intervene = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'use only red/green palette',
    });
    const { state, effects } = reduce(s0, intervene);

    expect(state.task_ledger.facts.some((f) => f.category === 'constraint')).toBe(true);
    expect(state.progress_ledger.next_speaker).toBe('builder');
    expect(nonAckEffects(effects)).toEqual([]);
  });

  it('determinism: replaying same events produces same state', () => {
    const events: Message[] = [
      fixed({ kind: 'goal', body: 'g' }),
      fixed({
        id: '01H0000000000000000000001A',
        from: 'planner-lead',
        kind: 'spec',
        data: { acceptance_criteria: ['ac'] },
      }),
      fixed({
        id: '01H0000000000000000000002A',
        from: 'builder',
        kind: 'verify.result',
        scores: { aggregate: 25, verdict: 'PASS' },
      }),
    ];
    const replay = (): ReturnType<typeof reduce>['state'] => {
      let s = initialState('sess-test');
      for (const e of events) s = reduce(s, e).state;
      return s;
    };
    const a = replay();
    const b = replay();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  // v0.2.0 G1 — 5 user.* event reducer completeness (LangGraph interrupt+Command pattern)

  it('v0.2.0 G1: user.pause sets progress_ledger.paused=true and emits hook', () => {
    const s0 = initialState('sess-test');
    const pause = fixed({ from: 'user', kind: 'user.pause', body: 'lunch break' });
    const { state, effects } = reduce(s0, pause);

    expect(state.progress_ledger.paused).toBe(true);
    const filtered = nonAckEffects(effects);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ type: 'hook', kind: 'confirm' });
  });

  it('v0.2.0 G1: while paused, spawn effects are demoted to hook (LangGraph interrupt)', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused = true;
    const spec = fixed({
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1', 'ac2', 'ac3'] },
    });
    const { effects } = reduce(s0, spec);

    // Would have been spawn(builder); paused demotes to hook.
    expect(effects.every((e) => e.type !== 'spawn')).toBe(true);
    expect(effects.find((e) => e.type === 'hook')).toMatchObject({
      type: 'hook',
      data: { actor: 'builder', queued: true, paused: true },
    });
  });

  it('v0.2.0 G1: user.resume clears paused and re-spawns the queued next_speaker', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused = true;
    s0.progress_ledger.next_speaker = 'builder';
    const resume = fixed({ from: 'user', kind: 'user.resume' });
    const { state, effects } = reduce(s0, resume);

    expect(state.progress_ledger.paused).toBe(false);
    expect(effects.find((e) => e.type === 'spawn')).toMatchObject({
      type: 'spawn',
      actor: 'builder',
    });
  });

  it('v0.2.0 G1: user.approve promotes most recent PARTIAL verdict to done', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.score_history.push({
      msg_id: '01H0000000000000000000PART',
      aggregate: 19,
      verdict: 'PARTIAL',
    });
    const approve = fixed({ from: 'user', kind: 'user.approve' });
    const { state, effects } = reduce(s0, approve);

    expect(state.done).toBe(true);
    const filtered = nonAckEffects(effects);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ type: 'done' });
    expect((filtered[0] as { reason: string }).reason).toContain('user_approve_partial');
  });

  // v0.2.0 G3 — actor-targeted intervention (AutoGen UserProxyAgent + GroupChatManager pattern)

  it('v0.2.0 G3: user.intervene with target_actor tags the fact with @<actor>', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: '콤보 보너스 좀 더 짧게',
      data: { target_actor: 'planner-lead' },
    });
    const { state } = reduce(s0, ev);
    expect(state.task_ledger.facts).toHaveLength(1);
    expect(state.task_ledger.facts[0].text).toContain('@planner-lead');
    expect(state.task_ledger.facts[0].text).toContain('콤보 보너스 좀 더 짧게');
  });

  it('PR-G7-A: @<actor> body shorthand spawns the actor with body as prompt', () => {
    // Live session 01KQNAK1 inbox had 5 of 6 lines as `@builder ...` shorthand.
    // Old behavior recorded a fact and dropped — actor never woke up. New
    // behavior treats target_actor + body (with no other intent fields) as an
    // explicit spawn request.
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'codex 쓰지 말고 claude-local 사용해',
      data: { target_actor: 'builder' },
    });
    const { state, effects } = reduce(s0, ev);
    expect(state.progress_ledger.next_speaker).toBe('builder');
    const filtered = nonAckEffects(effects);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ type: 'spawn', actor: 'builder' });
    expect((filtered[0] as { prompt?: string }).prompt).toContain('codex');
  });

  it('PR-G7-A: @<actor> shorthand respects per-actor pause (no spawn)', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused_actors = ['builder'];
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'do it',
      data: { target_actor: 'builder' },
    });
    const { effects } = reduce(s0, ev);
    expect(nonAckEffects(effects)).toHaveLength(0);
  });

  it('PR-G7-A: @<actor> shorthand does NOT spawn when sandwich_append is set (append-only intent)', () => {
    // sandwich_append is the long-lived note pattern; target_actor scopes the
    // append. We must not double-fire (append + spawn) for that intent.
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: {
        target_actor: 'builder',
        sandwich_append: 'always use Phaser.Scale.FIT',
      },
    });
    const { effects } = reduce(s0, ev);
    expect(nonAckEffects(effects)).toHaveLength(0);
  });

  it('PR-G2: handoff.rollback Important → spawn(builder) w/ suggested_change as sandwich_append', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'verifier',
      kind: 'handoff.rollback',
      data: {
        deviation: { type: 'Important' },
        suggested_change: 'Add artifacts/game.html redirector',
      },
    });
    const { state, effects } = reduce(s0, ev);
    expect(effects[0]).toMatchObject({ type: 'spawn', actor: 'builder' });
    const append = state.task_ledger.facts.find(
      (f) => f.category === 'sandwich_append' && f.target_actor === 'builder',
    );
    expect(append?.text).toContain('redirector');
  });

  it('PR-G2: handoff.rollback Critical → spawn(planner-lead)', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'verifier',
      kind: 'handoff.rollback',
      data: { deviation: { type: 'Critical' }, suggested_change: 'AC1 contradicts AC3' },
    });
    const { state, effects } = reduce(s0, ev);
    expect(state.progress_ledger.next_speaker).toBe('planner-lead');
    expect(effects[0]).toMatchObject({ type: 'spawn', actor: 'planner-lead' });
  });

  // v0.2.0 G6 — LangGraph Command(goto/update) pattern

  it('v0.2.0 G6: user.intervene with goto forces next_speaker and spawns', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'redo from spec',
      data: { goto: 'planner-lead' },
    });
    const { state, effects } = reduce(s0, ev);
    expect(state.progress_ledger.next_speaker).toBe('planner-lead');
    expect(effects.find((e) => e.type === 'spawn')).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
      prompt: 'redo from spec',
    });
  });

  it('v0.2.0 G6: user.intervene with swap updates adapter_override (Paperclip swap pattern)', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { swap: { from: 'builder', to: 'mock' } },
    });
    const { state } = reduce(s0, ev);
    expect(state.progress_ledger.adapter_override.builder).toBe('mock');
  });

  it('v0.2.0 G6: user.intervene with reset_circuit clears the named breaker', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker.builder = {
      state: 'OPEN',
      consecutive_failures: 3,
    };
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { reset_circuit: 'builder' },
    });
    const { state } = reduce(s0, ev);
    expect(state.progress_ledger.circuit_breaker.builder).toBeUndefined();
  });

  // v0.4.2 — /cancel mid-spawn (R2)

  it('v0.4.2: user.intervene with data.cancel=<actor> emits cancel_spawn effect', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'taking too long',
      data: { cancel: 'builder' },
    });
    const { effects } = reduce(s0, ev);
    expect(effects.some((e) => e.type === 'cancel_spawn')).toBe(true);
    const cancel = effects.find((e) => e.type === 'cancel_spawn') as {
      type: 'cancel_spawn';
      actor: string;
      reason: string;
    };
    expect(cancel.actor).toBe('builder');
    expect(cancel.reason).toContain('taking too long');
  });

  it("v0.4.2: user.intervene with data.cancel='all' emits cancel_spawn for all", () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { cancel: 'all' },
    });
    const { effects } = reduce(s0, ev);
    const cancel = effects.find((e) => e.type === 'cancel_spawn') as
      | { type: 'cancel_spawn'; actor: string; reason: string }
      | undefined;
    expect(cancel).toBeDefined();
    expect(cancel!.actor).toBe('all');
  });

  // v0.2.0 G5 — per-actor pause (Paperclip "pause any agent" pattern)

  it('v0.2.0 G5: user.pause with data.actor adds to paused_actors only', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.pause',
      data: { actor: 'builder' },
    });
    const { state } = reduce(s0, ev);
    expect(state.progress_ledger.paused).toBe(false);
    expect(state.progress_ledger.paused_actors).toContain('builder');
  });

  it("v0.2.0 G5: per-actor pause demotes only that actor's spawn (others continue)", () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused_actors = ['builder'];
    // spec event would normally spawn builder
    const spec = fixed({
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1', 'ac2', 'ac3'] },
    });
    const { effects } = reduce(s0, spec);
    expect(effects.find((e) => e.type === 'spawn')).toBeUndefined();
    const hook = effects.find((e) => e.type === 'hook') as
      | { data?: { scope?: string } }
      | undefined;
    expect(hook?.data?.scope).toBe('actor');
  });

  it('v0.2.0 G5: per-actor pause does NOT block a different actor', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused_actors = ['builder']; // builder is paused...
    // ...but goal would spawn planner-lead, not builder
    const goal = fixed({ from: 'user', kind: 'goal', body: 'match-3' });
    const { effects } = reduce(s0, goal);
    expect(effects.find((e) => e.type === 'spawn')).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
    });
  });

  it('v0.2.0 G5: user.resume with data.actor removes only that actor from paused_actors', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused_actors = ['builder', 'verifier'];
    const ev = fixed({
      from: 'user',
      kind: 'user.resume',
      data: { actor: 'builder' },
    });
    const { state } = reduce(s0, ev);
    expect(state.progress_ledger.paused_actors).toEqual(['verifier']);
  });

  it('v0.2.0 G5: user.resume without data clears global AND all per-actor pauses', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.paused = true;
    s0.progress_ledger.paused_actors = ['builder', 'verifier'];
    s0.progress_ledger.next_speaker = 'verifier';
    const ev = fixed({ from: 'user', kind: 'user.resume' });
    const { state, effects } = reduce(s0, ev);
    expect(state.progress_ledger.paused).toBe(false);
    expect(state.progress_ledger.paused_actors).toEqual([]);
    expect(effects.find((e) => e.type === 'spawn')).toMatchObject({
      type: 'spawn',
      actor: 'verifier',
    });
  });

  // v0.2.0 G4 — sandwich override (user.intervene with data.sandwich_append)

  it('v0.2.0 G4: user.intervene with sandwich_append records a sandwich_append fact', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'context drift',
      data: { sandwich_append: 'Always emit kind=note before kind=verify.result.' },
    });
    const { state } = reduce(s0, ev);
    const appends = state.task_ledger.facts.filter((f) => f.category === 'sandwich_append');
    expect(appends).toHaveLength(1);
    expect(appends[0].text).toBe('Always emit kind=note before kind=verify.result.');
    expect(appends[0].target_actor).toBeUndefined();
  });

  it('v0.2.0 G4: sandwich_append with target_actor scopes to that actor only', () => {
    const s0 = initialState('sess-test');
    // Append scoped to builder
    const ev1 = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: {
        target_actor: 'builder',
        sandwich_append: 'Use Phaser 3.80 only.',
      },
    });
    const { state: s1 } = reduce(s0, ev1);
    // Now spawn builder via spec
    const spec = fixed({
      id: '01H0000000000000000000000B',
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1'] },
    });
    const { effects } = reduce(s1, spec);
    const spawn = effects.find((e) => e.type === 'spawn') as
      | { sandwich_appends?: { source_id: string; text: string }[]; actor: string }
      | undefined;
    expect(spawn?.actor).toBe('builder');
    expect(spawn?.sandwich_appends).toHaveLength(1);
    expect(spawn?.sandwich_appends?.[0].text).toBe('Use Phaser 3.80 only.');
  });

  it('v0.2.0 G4: sandwich_append targeted to builder is NOT included in verifier spawn', () => {
    const s0 = initialState('sess-test');
    const ev1 = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: {
        target_actor: 'builder',
        sandwich_append: 'builder-only note',
      },
    });
    const { state: s1 } = reduce(s0, ev1);
    // qa.result spawns verifier
    const qa = fixed({
      id: '01H0000000000000000000000C',
      from: 'system',
      kind: 'qa.result',
      data: { exec_exit_code: 0, lint_passed: true },
      metadata: { deterministic: true, tool: 'qa-check-effect@v1' },
    });
    const { effects } = reduce(s1, qa);
    const spawn = effects.find((e) => e.type === 'spawn') as
      | { sandwich_appends?: { source_id: string; text: string }[]; actor: string }
      | undefined;
    expect(spawn?.actor).toBe('verifier');
    expect(spawn?.sandwich_appends).toEqual([]);
  });

  it('v0.2.0 G4: untargeted sandwich_append applies to every actor spawn', () => {
    const s0 = initialState('sess-test');
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { sandwich_append: 'global rule applies everywhere' },
    });
    const { state: s1 } = reduce(s0, ev);
    // Spawn builder
    const spec = fixed({
      id: '01H0000000000000000000000B',
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1'] },
    });
    const r1 = reduce(s1, spec);
    const builderSpawn = r1.effects.find((e) => e.type === 'spawn') as
      | { sandwich_appends?: { source_id: string; text: string }[] }
      | undefined;
    expect(builderSpawn?.sandwich_appends).toHaveLength(1);

    // Spawn verifier
    const qa = fixed({
      id: '01H0000000000000000000000C',
      from: 'system',
      kind: 'qa.result',
      data: { exec_exit_code: 0, lint_passed: true },
      metadata: { deterministic: true, tool: 'qa-check-effect@v1' },
    });
    const r2 = reduce(r1.state, qa);
    const verifierSpawn = r2.effects.find((e) => e.type === 'spawn') as
      | { sandwich_appends?: { source_id: string; text: string }[] }
      | undefined;
    expect(verifierSpawn?.sandwich_appends).toHaveLength(1);
    expect(verifierSpawn?.sandwich_appends?.[0].text).toBe('global rule applies everywhere');
  });

  it('v0.2.0 G4: multiple sandwich_appends accumulate in order', () => {
    const s0 = initialState('sess-test');
    const ev1 = fixed({
      id: '01H0000000000000000000001A',
      from: 'user',
      kind: 'user.intervene',
      data: { target_actor: 'builder', sandwich_append: 'first' },
    });
    const { state: s1 } = reduce(s0, ev1);
    const ev2 = fixed({
      id: '01H0000000000000000000002A',
      from: 'user',
      kind: 'user.intervene',
      data: { target_actor: 'builder', sandwich_append: 'second' },
    });
    const { state: s2 } = reduce(s1, ev2);
    const spec = fixed({
      id: '01H0000000000000000000003A',
      from: 'planner-lead',
      kind: 'spec',
      data: { acceptance_criteria: ['ac1'] },
    });
    const { effects } = reduce(s2, spec);
    const spawn = effects.find((e) => e.type === 'spawn') as
      | { sandwich_appends?: { source_id: string; text: string }[] }
      | undefined;
    expect(spawn?.sandwich_appends).toHaveLength(2);
    expect(spawn?.sandwich_appends?.[0].text).toBe('first');
    expect(spawn?.sandwich_appends?.[1].text).toBe('second');
  });

  it('v0.2.0 G1: user.approve is no-op when last verdict was PASS or absent', () => {
    const s0 = initialState('sess-test');
    // No score_history
    const approve1 = fixed({ from: 'user', kind: 'user.approve' });
    const r1 = reduce(s0, approve1);
    expect(r1.state.done).toBe(false);
    expect(nonAckEffects(r1.effects)).toHaveLength(0);

    // PASS history
    const s1 = initialState('sess-test');
    s1.progress_ledger.score_history.push({
      msg_id: '01H0000000000000000000PASS',
      aggregate: 28,
      verdict: 'PASS',
    });
    const approve2 = fixed({ from: 'user', kind: 'user.approve' });
    const r2 = reduce(s1, approve2);
    expect(nonAckEffects(r2.effects)).toHaveLength(0);
  });

  it('resets circuit breaker on successful event from previously-failing actor', () => {
    // Simulate the breaker having opened on builder after 3 consecutive errors.
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01H0000000000000000000000F',
    };
    // A non-error event from builder (a successful build) should close the breaker.
    const build = fixed({
      id: '01H0000000000000000000000C',
      from: 'builder',
      kind: 'build',
      artifacts: [{ path: 'artifacts/game.html', sha256: 'a'.repeat(64), role: 'src' }],
    });
    const { state } = reduce(s0, build);
    const breaker = state.progress_ledger.circuit_breaker['builder'];
    expect(breaker).toBeDefined();
    expect(breaker?.state).toBe('CLOSED');
    expect(breaker?.consecutive_failures).toBe(0);
    // last_failure_id is preserved for audit / debugging.
    expect(breaker?.last_failure_id).toBe('01H0000000000000000000000F');
  });

  it('does not touch the breaker if no prior failures recorded', () => {
    const s0 = initialState('sess-test');
    const build = fixed({
      id: '01H0000000000000000000000D',
      from: 'builder',
      kind: 'build',
      artifacts: [{ path: 'artifacts/game.html', sha256: 'a'.repeat(64), role: 'src' }],
    });
    const { state } = reduce(s0, build);
    expect(state.progress_ledger.circuit_breaker['builder']).toBeUndefined();
  });

  // OpenHands #5500 regression — a chatty user must not mask a broken actor.
  // Cross-frontier evidence: All-Hands-AI/OpenHands #5500 + #5480 documented
  // a stuck-detector that *did* count user messages as activity, locking
  // users out of recovery flows. See
  // wiki/references/bagelcode-nl-intervention-12-systems-2026-05-02.md §4.1
  // (steal: stuck-detector excludes user.* events).

  it('OpenHands #5500: user.intervene does not reset an OPEN circuit breaker', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01H0000000000000000000000F',
    };
    const intervene = fixed({
      id: '01H0000000000000000000000U',
      from: 'user',
      kind: 'user.intervene',
      body: 'try harder',
    });
    const { state } = reduce(s0, intervene);
    const breaker = state.progress_ledger.circuit_breaker['builder'];
    expect(breaker?.state).toBe('OPEN');
    expect(breaker?.consecutive_failures).toBe(3);
    expect(breaker?.last_failure_id).toBe('01H0000000000000000000000F');
  });

  it('OpenHands #5500: user.* events never increment stuck_count', () => {
    const s0 = initialState('sess-test');
    expect(s0.progress_ledger.stuck_count).toBe(0);
    const events = [
      fixed({ id: '01H0000000000000000000U01', from: 'user', kind: 'user.intervene', body: 'a' }),
      fixed({ id: '01H0000000000000000000U02', from: 'user', kind: 'user.veto', body: 'b' }),
      fixed({ id: '01H0000000000000000000U03', from: 'user', kind: 'user.pause' }),
      fixed({ id: '01H0000000000000000000U04', from: 'user', kind: 'user.resume' }),
    ];
    let s = s0;
    for (const e of events) s = reduce(s, e).state;
    expect(s.progress_ledger.stuck_count).toBe(0);
  });

  // researcher actor routing — pickAdapter('researcher') routes by
  // goal.data.video_refs presence:
  //   - has video (Stage 1) → 'gemini-sdk' (Gemini API structured fileData.fileUri
  //     Part — gemini-cli has no video pipeline per ai.google.dev grounding
  //     2026-05-05; Issue #1691 unimplemented; urlContext excludes YouTube. The
  //     SDK is the only honest D5-grounded path, scope-limited to video Part
  //     construction).
  //   - no video / Stage 2 synthesis → FOLLOW_BINDING_ADAPTER ('@ambient'),
  //     PR-ResearcherStage2Binding (2026-05-06). The dispatcher resolves the
  //     sentinel to preset.actors.researcher.harness (or claude-local fallback)
  //     without flagging substitution. Pre-fix Stage 2 returned 'claude-local'
  //     which silently overrode any non-claude researcher binding.

  it('PR-ResearcherStage2Binding: handoff.requested(to=researcher) with no video_refs → spawn(researcher, @ambient sentinel) so dispatcher follows binding', () => {
    const s0 = initialState('sess-test');
    // No prior goal → goal_has_video_refs stays false (initial state default).
    const handoff = fixed({
      from: 'planner-lead',
      kind: 'handoff.requested',
      to: 'researcher',
      data: { phase: 'A', concept_id: '01H0000000000000000000CONC' },
    });
    const { state, effects } = reduce(s0, handoff);

    expect(state.progress_ledger.next_speaker).toBe('researcher');
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      type: 'spawn',
      actor: 'researcher',
      adapter: FOLLOW_BINDING_ADAPTER,
    });
  });

  it('handoff.requested(to=researcher) with video_refs → spawn(researcher, gemini-sdk) carrying video_refs', () => {
    let s = initialState('sess-test');
    // Prime state via a goal event that carries video_refs.
    const goal = fixed({
      kind: 'goal',
      body: 'match-3 with reference videos',
      data: {
        video_refs: ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/shorts/xyz'],
      },
    });
    s = reduce(s, goal).state;
    expect(s.goal_has_video_refs).toBe(true);
    // PR-VideoFlow — actual URL list is preserved on state, not just the boolean.
    expect(s.goal_video_refs).toEqual([
      'https://www.youtube.com/watch?v=abc',
      'https://www.youtube.com/shorts/xyz',
    ]);
    const handoff = fixed({
      id: '01H0000000000000000000HND',
      from: 'planner-lead',
      kind: 'handoff.requested',
      to: 'researcher',
    });
    const { effects } = reduce(s, handoff);
    // PR-VideoFlow-Round2 — spawn effect carries the URL list so the
    // dispatcher passes it to SpawnRequest.videoRefs, and the gemini-sdk
    // adapter constructs `Part(fileData.fileUri)` per video — the only path
    // that produces grounded D5 evidence (gemini-cli has no video pipeline).
    expect(effects[0]).toMatchObject({
      type: 'spawn',
      actor: 'researcher',
      adapter: 'gemini-sdk',
      video_refs: ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/shorts/xyz'],
    });
  });

  it('handoff.requested(to=researcher) without video_refs → spawn omits video_refs (text-only path) + emits @ambient sentinel', () => {
    const s0 = initialState('sess-test');
    expect(s0.goal_video_refs).toEqual([]);
    expect(s0.goal_has_video_refs).toBe(false);
    const handoff = fixed({
      from: 'planner-lead',
      kind: 'handoff.requested',
      to: 'researcher',
    });
    const { effects } = reduce(s0, handoff);
    const spawn = effects.find((e) => e.type === 'spawn');
    expect(spawn).toMatchObject({
      type: 'spawn',
      actor: 'researcher',
      adapter: FOLLOW_BINDING_ADAPTER,
    });
    // The undefined-then-spread preserves no key on the effect.
    expect(spawn && 'video_refs' in spawn).toBe(false);
  });

  // ── PR-OptB-ResearchPlan (2026-05-06) — Magentic-One Task Ledger pattern ──

  it('PR-OptB-ResearchPlan: handoff(from=researcher, to=researcher, stage=video-extraction-complete) → spawn planner-lead Phase 1.5 with phase_hint', () => {
    let s = initialState('sess-test');
    // Prime: goal with video_refs + Stage 1 already emitted step.research.video × 1.
    s = reduce(
      s,
      fixed({
        kind: 'goal',
        body: 'pitch with video',
        data: { video_refs: ['https://www.youtube.com/watch?v=abc'] },
      }),
    ).state;
    s = reduce(
      s,
      fixed({
        id: '01H0000000000000000000VID',
        from: 'researcher',
        kind: 'step.research.video',
        body: 'mechanic extracted',
      }),
    ).state;
    // gemini-sdk Stage 1 emits this handoff to signal "video Part construction
    // done, kick off Stage 2". Pre-PR this fell into the unrouted-note default
    // and the session wedged. Post-PR the reducer routes to planner Phase 1.5.
    const handoff = fixed({
      from: 'researcher',
      kind: 'handoff.requested',
      to: 'researcher',
      data: {
        stage: 'video-extraction-complete',
        evidence_count: 1,
        evidence_refs: ['01H0000000000000000000VID'],
      },
    });
    const { state, effects } = reduce(s, handoff);

    expect(state.progress_ledger.next_speaker).toBe('planner-lead');
    expect(state.progress_ledger.phase_b_pending_research_plan).toBe(true);
    const spawn = effects.find((e) => e.type === 'spawn');
    expect(spawn).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
      phase_hint: 'research-plan',
    });
  });

  it('PR-OptB-ResearchPlan: step.research_plan from planner-lead → stash on task_ledger + spawn researcher with plan inline-appended to sandwich', () => {
    let s = initialState('sess-test');
    // Prime: goal with video_refs + Stage 1 step.research.video + handoff →
    // simulating the reducer stashed Phase 1.5 state.
    s = reduce(
      s,
      fixed({
        kind: 'goal',
        body: 'pitch',
        data: { video_refs: ['https://www.youtube.com/watch?v=abc'] },
      }),
    ).state;
    s = reduce(
      s,
      fixed({
        id: '01H0000000000000000000VID',
        from: 'researcher',
        kind: 'step.research.video',
        body: 'extracted',
      }),
    ).state;

    const planEvent = fixed({
      id: '01H0000000000000000000PLN',
      from: 'planner-lead',
      kind: 'step.research_plan',
      body: 'plan for 레바의 모험',
      data: {
        named_game: '레바의 모험',
        named_game_evidence_ref: '01H0000000000000000000VID',
        web_searches: [
          { domain: 'namu.wiki', query: '레바의 모험 스테이지', max_hits: 3 },
          { domain: 'youtube.com', query: '레바의 모험 보스', max_hits: 2 },
        ],
        wiki_reads: ['[[bagelcode-mobile-game-tech-2026]]§Phaser-3.80'],
        stop_when: {
          reference_games: 3,
          design_lessons: 3,
          evidence_refs_per_lesson: '>=1',
          named_game_weight_in_first_ref: '>=0.7',
        },
        budget: { max_total_searches: 7, max_total_reads: 5 },
      },
    });
    const { state, effects } = reduce(s, planEvent);

    // task_ledger stashed the plan
    expect(state.task_ledger.research_plan).toMatchObject({
      plan_id: '01H0000000000000000000PLN',
      named_game: '레바의 모험',
      named_game_evidence_ref: '01H0000000000000000000VID',
    });
    expect(state.progress_ledger.phase_b_pending_research_plan).toBe(false);

    // Spawn researcher with the plan inlined in sandwich_appends
    const spawn = effects.find((e) => e.type === 'spawn');
    expect(spawn).toMatchObject({
      type: 'spawn',
      actor: 'researcher',
      adapter: FOLLOW_BINDING_ADAPTER, // PR #262 sentinel honored
    });
    const planAppend = (
      spawn as { sandwich_appends?: Array<{ source_id: string; text: string }> }
    ).sandwich_appends?.find((a) => a.source_id === '01H0000000000000000000PLN');
    expect(planAppend).toBeDefined();
    expect(planAppend?.text).toContain('## Locked research plan');
    expect(planAppend?.text).toContain('namu.wiki');
    expect(planAppend?.text).toContain('레바의 모험');
    expect(planAppend?.text).toContain('Anti-deception Rule 11');
    // video_refs still attached so resolvePromptWithVideoRefs stamps URLs in prompt body
    expect((spawn as { video_refs?: string[] }).video_refs).toEqual([
      'https://www.youtube.com/watch?v=abc',
    ]);
  });

  it('PR-OptB-Hardening: empty plan (zero web_searches AND zero wiki_reads) → audit emit + re-spawn planner Phase 1.5, NO researcher spawn', () => {
    let s = initialState('sess-test');
    s = reduce(
      s,
      fixed({
        kind: 'goal',
        body: 'pitch',
        data: { video_refs: ['https://www.youtube.com/watch?v=abc'] },
      }),
    ).state;
    s = reduce(
      s,
      fixed({
        id: '01H0000000000000000000VID',
        from: 'researcher',
        kind: 'step.research.video',
        body: 'extracted',
      }),
    ).state;
    const emptyPlan = fixed({
      id: '01H0000000000000000000PLN',
      from: 'planner-lead',
      kind: 'step.research_plan',
      body: 'plan',
      data: {
        named_game: null,
        named_game_evidence_ref: null,
        web_searches: [],
        wiki_reads: [],
        stop_when: {
          reference_games: 3,
          design_lessons: 3,
          evidence_refs_per_lesson: '>=1',
          named_game_weight_in_first_ref: 'none',
        },
        budget: { max_total_searches: 7, max_total_reads: 5 },
      },
    });
    const { state, effects } = reduce(s, emptyPlan);

    expect(state.task_ledger.research_plan).toBeUndefined();
    const audit = effects.find((e) => e.type === 'append' && e.message.kind === 'audit');
    expect(audit).toBeDefined();
    expect((audit as { message: { body: string } }).message.body).toContain('research_plan_empty');
    const respawn = effects.find((e) => e.type === 'spawn');
    expect(respawn).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
      phase_hint: 'research-plan',
    });
  });

  it('PR-OptB-ResearchPlan: step.research case captures evidence_refs flat union into state.last_research_evidence_refs_cited', () => {
    const s0 = initialState('sess-test');
    const research = fixed({
      from: 'researcher',
      kind: 'step.research',
      body: 'synthesis',
      data: {
        reference_games: [
          {
            name: '레바의 모험',
            evidence_refs: ['01H0000000000000000000VID', 'https://namu.wiki/w/레바의_모험'],
          },
          { name: 'Hollow Knight', evidence_refs: ['https://youtube.com/watch?v=abc'] },
        ],
        design_lessons: [
          { lesson: 'combo window', evidence_refs: ['01H0000000000000000000VID'] },
          { lesson: 'palette', evidence_refs: ['https://wikipedia.org/wiki/16-bit'] },
        ],
      },
    });
    const { state } = reduce(s0, research);
    expect(state.last_research_evidence_refs_cited).toEqual([
      '01H0000000000000000000VID',
      'https://namu.wiki/w/레바의_모험',
      'https://youtube.com/watch?v=abc',
      '01H0000000000000000000VID',
      'https://wikipedia.org/wiki/16-bit',
    ]);
  });

  it('PR-ResearcherStage2Binding: Stage 2 (video_refs present + evidence already captured) → @ambient sentinel so dispatcher follows binding instead of forcing claude-local', () => {
    let s = initialState('sess-test');
    // Goal with video_refs — Stage 1 candidate.
    const goal = fixed({
      kind: 'goal',
      body: 'match-3 with video reference',
      data: { video_refs: ['https://www.youtube.com/watch?v=abc'] },
    });
    s = reduce(s, goal).state;
    expect(s.goal_has_video_refs).toBe(true);
    // Simulate Stage 1 already complete: a step.research.video event was
    // emitted, populating research_video_evidence_ids. pickAdapter must
    // route Stage 2 (synthesis) to the sentinel, NOT 'claude-local'.
    const videoEv = fixed({
      id: '01H0000000000000000000VID',
      from: 'researcher',
      kind: 'step.research.video',
      body: 'mechanic A extracted',
      data: { ref: 'https://www.youtube.com/watch?v=abc', mechanics_extracted: [] },
    });
    s = reduce(s, videoEv).state;
    expect(s.research_video_evidence_ids).toContain('01H0000000000000000000VID');

    // Now a follow-up handoff(to=researcher) for synthesis.
    const handoff = fixed({
      id: '01H0000000000000000000HND',
      from: 'planner-lead',
      kind: 'handoff.requested',
      to: 'researcher',
    });
    const { effects } = reduce(s, handoff);
    const spawn = effects.find((e) => e.type === 'spawn');
    expect(spawn).toMatchObject({
      type: 'spawn',
      actor: 'researcher',
      adapter: FOLLOW_BINDING_ADAPTER,
    });
  });

  it('goal.data.video_refs filters non-string + empty entries before storing', () => {
    const s0 = initialState('sess-test');
    const goal = fixed({
      kind: 'goal',
      body: 'match-3',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data: { video_refs: ['https://valid', '', null as any, 42 as any, 'https://also'] },
    });
    const { state } = reduce(s0, goal);
    expect(state.goal_has_video_refs).toBe(true);
    expect(state.goal_video_refs).toEqual(['https://valid', 'https://also']);
  });

  it('v0.4: handoff.requested(to=other) emits a note (no routing change)', () => {
    const s0 = initialState('sess-test');
    const handoff = fixed({
      from: 'builder',
      kind: 'handoff.requested',
      to: 'coordinator',
    });
    const { state, effects } = reduce(s0, handoff);

    // Routing is still not changed (next_speaker stays null) — but a kind=note
    // append effect is now produced for observability so silent stalls become
    // visible warnings in the transcript.
    expect(state.progress_ledger.next_speaker).toBe(null);
    expect(effects).toHaveLength(1);
    expect(effects[0]!.type).toBe('append');
    const appendEff = effects[0] as {
      type: 'append';
      message: { kind: string; data?: { event?: string } };
    };
    expect(appendEff.message.kind).toBe('note');
    expect(appendEff.message.data?.event).toBe('handoff_unrouted');
  });

  it('v0.3.0: step.research from researcher → resume planner-lead for phase B', () => {
    const s0 = initialState('sess-test');
    const research = fixed({
      from: 'researcher',
      kind: 'step.research',
      body: 'synthesis from 2 video evidence events',
      data: { evidence_kind: 'video' },
    });
    const { state, effects } = reduce(s0, research);

    expect(state.progress_ledger.next_speaker).toBe('planner-lead');
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      type: 'spawn',
      actor: 'planner-lead',
    });
  });

  it('v0.3.0: step.research from planner-lead (legacy inline) is a no-op', () => {
    const s0 = initialState('sess-test');
    const research = fixed({
      from: 'planner-lead',
      kind: 'step.research',
      body: 'pre-v0.3.0 inline-read marker',
    });
    const { state, effects } = reduce(s0, research);

    // Backwards-compat: pre-v0.3.0 transcripts where planner-lead emitted
    // step.research as an inline marker must NOT trigger a phase-B spawn.
    expect(state.progress_ledger.next_speaker).toBe(null);
    expect(effects).toHaveLength(0);
  });

  // ────────────────────────────────────────────────────────────────────
  // v0.4 P1 #6 + #7: circuit breaker dead-end termination
  // ────────────────────────────────────────────────────────────────────

  it('v0.4 P1 #6: judge.score FAIL with builder OPEN AND adapter already swapped to claude-local → done(builder_circuit_open)', () => {
    // PR-Prune-2: replaces the prior "builder + builder-fallback both OPEN" guard.
    // Once adapter_override.builder is already claude-local, there's no further
    // adapter to fall back to — terminate.
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01HBLDFAIL',
    };
    s0.progress_ledger.adapter_override['builder'] = 'claude-local';
    const judge = fixed({
      from: 'verifier',
      kind: 'judge.score',
      scores: { verdict: 'FAIL', aggregate: 4.2, audit_violations: [] },
    });
    const { state, effects } = reduce(s0, judge);

    expect(state.done).toBe(true);
    const doneEff = effects.find((e) => e.type === 'done') as { type: 'done'; reason: string };
    expect(doneEff).toBeDefined();
    expect(doneEff.reason).toBe('builder_circuit_open');
    // No spawn effect should slip through.
    expect(effects.find((e) => e.type === 'spawn')).toBeUndefined();
  });

  it('v0.4 P1 #6: judge.score FAIL with only builder OPEN, no override yet → adapter swap + respawn builder', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['builder'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01HBLDFAIL',
    };
    const judge = fixed({
      from: 'verifier',
      kind: 'judge.score',
      scores: { verdict: 'FAIL', aggregate: 4.2, audit_violations: [] },
    });
    const { state, effects } = reduce(s0, judge);

    expect(state.done).toBe(false);
    expect(state.progress_ledger.adapter_override['builder']).toBe('claude-local');
    const spawn = effects.find((e) => e.type === 'spawn') as { type: 'spawn'; actor: string };
    expect(spawn).toBeDefined();
    expect(spawn.actor).toBe('builder');
  });

  it('v0.4 P1 #7: qa.result with verifier OPEN → done(verifier_unavailable)', () => {
    const s0 = initialState('sess-test');
    s0.progress_ledger.circuit_breaker['verifier'] = {
      state: 'OPEN',
      consecutive_failures: 3,
      last_failure_id: '01HVERIFFAIL',
    };
    const qa = fixed({
      from: 'system',
      kind: 'qa.result',
      data: { exec_exit_code: 0, build_event_id: '01HBUILD' },
    });
    const { state, effects } = reduce(s0, qa);

    expect(state.done).toBe(true);
    const doneEff = effects.find((e) => e.type === 'done') as { type: 'done'; reason: string };
    expect(doneEff).toBeDefined();
    expect(doneEff.reason).toBe('verifier_unavailable');
    // No spawn-verifier effect should slip through.
    expect(effects.find((e) => e.type === 'spawn')).toBeUndefined();
  });

  // ─── v0.5 PR-Inbox-Console — Tier 1 ack + Tier 3 consumed_intervene_ids ──

  it('v0.5 Tier 1: every user.* event emits a kind=ack append with metadata.ack_for', () => {
    for (const kind of [
      'user.intervene',
      'user.pause',
      'user.resume',
      'user.approve',
      'user.veto',
    ] as const) {
      const s = initialState('sess-test');
      const ev = fixed({ from: 'user', kind, body: kind === 'user.veto' ? '' : 'do thing' });
      const { effects } = reduce(s, ev);
      const ack = effects.find(
        (e): e is Extract<Effect, { type: 'append' }> =>
          e.type === 'append' && e.message.kind === 'ack',
      );
      expect(ack, `${kind} should emit kind=ack`).toBeDefined();
      expect(ack!.message.from).toBe('system');
      expect(ack!.message.metadata).toMatchObject({
        ack_for: ev.id,
        deterministic: true,
        tool: 'inbox-ack@v1',
      });
      // Ack body is non-empty + deterministic (pure function of event).
      expect(typeof ack!.message.body).toBe('string');
      expect(ack!.message.body!.length).toBeGreaterThan(0);
    }
  });

  it('v0.5 Tier 1: ackBodyFor uses event.data fields (target_actor / goto / swap / cancel)', () => {
    const s0 = initialState('sess-test');
    // /goto verifier — ack body carries the actor name.
    const goto = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { goto: 'verifier' },
    });
    const ack1 = reduce(s0, goto).effects.find(
      (e) => e.type === 'append' && e.message.kind === 'ack',
    ) as Extract<Effect, { type: 'append' }>;
    expect(ack1.message.body).toBe('goto verifier');

    // @builder body — sandwich_append on next spawn is the routed effect,
    // ack body confirms the append intent.
    const sw = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'use red palette',
      data: { target_actor: 'builder', sandwich_append: 'use red palette' },
    });
    const ack2 = reduce(s0, sw).effects.find(
      (e) => e.type === 'append' && e.message.kind === 'ack',
    ) as Extract<Effect, { type: 'append' }>;
    expect(ack2.message.body).toContain('appended to next');
    expect(ack2.message.body).toContain('@builder');

    // /swap builder=mock — ack body shows from→to.
    const swap = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { swap: { from: 'builder', to: 'mock' } },
    });
    const ack3 = reduce(s0, swap).effects.find(
      (e) => e.type === 'append' && e.message.kind === 'ack',
    ) as Extract<Effect, { type: 'append' }>;
    expect(ack3.message.body).toBe('swapped builder → mock');

    // /cancel @builder — ack body confirms target.
    const cancel = fixed({
      from: 'user',
      kind: 'user.intervene',
      data: { cancel: 'builder' },
    });
    const ack4 = reduce(s0, cancel).effects.find(
      (e) => e.type === 'append' && e.message.kind === 'ack',
    ) as Extract<Effect, { type: 'append' }>;
    expect(ack4.message.body).toBe('cancelled @builder');

    // /pause @planner-lead — ack body uses the actor pause scope.
    const pause = fixed({
      from: 'user',
      kind: 'user.pause',
      data: { actor: 'planner-lead' },
    });
    const ack5 = reduce(s0, pause).effects.find(
      (e) => e.type === 'append' && e.message.kind === 'ack',
    ) as Extract<Effect, { type: 'append' }>;
    expect(ack5.message.body).toBe('paused @planner-lead');
  });

  it('v0.5 Tier 2: /ask <enum> emits kind=note with metadata.in_reply_to', () => {
    const s = initialState('sess-test');
    s.progress_ledger.session_started_at = '2026-05-04T02:50:00.000Z';
    const ask = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: '/ask status',
      data: { ask: 'status' },
    });
    const { effects } = reduce(s, ask);
    const note = effects.find(
      (e): e is Extract<Effect, { type: 'append' }> =>
        e.type === 'append' && e.message.kind === 'note',
    );
    expect(note).toBeDefined();
    expect(note!.message.from).toBe('system');
    expect(note!.message.metadata).toMatchObject({
      in_reply_to: ask.id,
      tool: 'ask-formatter@v1',
      deterministic: true,
    });
    // Body is a state snapshot — must contain "session" prefix from formatStatus.
    expect(note!.message.body).toContain('session');
  });

  it('v0.5 Tier 2: invalid /ask query produces ack but no note', () => {
    const s = initialState('sess-test');
    const ask = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: '/ask whatever',
      data: { ask_invalid: 'whatever' }, // inbox parser routes non-enum here
    });
    const { effects } = reduce(s, ask);
    const note = effects.find((e) => e.type === 'append' && e.message.kind === 'note');
    expect(note).toBeUndefined();
    // But ack still fires.
    const ack = effects.find((e) => e.type === 'append' && e.message.kind === 'ack');
    expect(ack).toBeDefined();
  });

  it('v0.5 Tier 3: user.* push pending_intervene_ids; spawn drains onto first SpawnEffect', () => {
    let s = initialState('sess-test');
    // Fire a user.intervene that targets the builder shorthand path
    // (PR-G7-A: target_actor + body + no other ops → spawn that actor).
    const ev = fixed({
      from: 'user',
      kind: 'user.intervene',
      body: 'use codex-local',
      data: { target_actor: 'builder' },
    });
    const r = reduce(s, ev);
    s = r.state;
    // Drain happened: pending list is empty after the reduction.
    expect(s.progress_ledger.pending_intervene_ids).toEqual([]);
    // SpawnEffect carries consumed_intervene_ids = [ev.id].
    const spawn = r.effects.find(
      (e): e is Extract<Effect, { type: 'spawn' }> => e.type === 'spawn',
    );
    expect(spawn).toBeDefined();
    expect(spawn!.consumed_intervene_ids).toEqual([ev.id]);
  });

  it('v0.5 Tier 3: user.* without spawn keeps pending_intervene_ids set for next spawn', () => {
    let s = initialState('sess-test');
    // /pause @builder — no spawn effect produced; pending_intervene_ids
    // accumulates so the *next* spawn (e.g. user.resume → re-spawn the
    // queued actor) gets credit.
    const pause = fixed({
      from: 'user',
      kind: 'user.pause',
      data: { actor: 'builder' },
    });
    const r = reduce(s, pause);
    s = r.state;
    expect(s.progress_ledger.pending_intervene_ids).toEqual([pause.id]);
    // No spawn this turn; ack still fires.
    expect(r.effects.some((e) => e.type === 'spawn')).toBe(false);
    expect(r.effects.some((e) => e.type === 'append' && e.message.kind === 'ack')).toBe(true);
  });

  // PR-LeakAudit P1 + GAP-3 (audit) — artifact.created accepts BOTH
  // envelope `artifacts:[]` form AND `data: {path, sha256}` form, with
  // dedupe across the two when both reference the same path. Pre-fix the
  // reducer only read envelope, so a builder emitting via data.path left
  // task_ledger.artifacts empty → pickEntry() returned undefined →
  // qa.result FAIL `artifact_missing` (01KQV4CC capybara session).
  describe('artifact.created — P1/GAP-3 ingestion', () => {
    it('ingests envelope form (canonical sandwich emit shape)', () => {
      let s = initialState('sess-test');
      const ev = fixed({
        from: 'builder',
        kind: 'artifact.created',
        artifacts: [{ path: 'artifacts/game/index.html', sha256: 'a'.repeat(64) }],
      });
      s = reduce(s, ev).state;
      expect(s.task_ledger.artifacts).toEqual([
        { path: 'artifacts/game/index.html', sha256: 'a'.repeat(64) },
      ]);
    });

    it('ingests data form (Zod ArtifactCreatedDataSchema shape)', () => {
      let s = initialState('sess-test');
      const ev = fixed({
        from: 'builder',
        kind: 'artifact.created',
        data: { path: 'artifacts/game/index.html', sha256: 'b'.repeat(64) },
      });
      s = reduce(s, ev).state;
      expect(s.task_ledger.artifacts).toEqual([
        { path: 'artifacts/game/index.html', sha256: 'b'.repeat(64) },
      ]);
    });

    it('dedupes when envelope + data emit the same path (envelope wins)', () => {
      let s = initialState('sess-test');
      const ev = fixed({
        from: 'builder',
        kind: 'artifact.created',
        artifacts: [{ path: 'artifacts/game/index.html', sha256: 'a'.repeat(64) }],
        data: { path: 'artifacts/game/index.html', sha256: 'b'.repeat(64) },
      });
      s = reduce(s, ev).state;
      // One push, not two — file_count Rule 8 stays consistent.
      expect(s.task_ledger.artifacts).toHaveLength(1);
      // Envelope sha256 wins (it's the canonical SoT per builder.md).
      expect(s.task_ledger.artifacts[0]?.sha256).toBe('a'.repeat(64));
    });

    it('dedupes within an envelope array of duplicate paths', () => {
      let s = initialState('sess-test');
      const ev = fixed({
        from: 'builder',
        kind: 'artifact.created',
        artifacts: [
          { path: 'artifacts/game/index.html', sha256: 'a'.repeat(64) },
          { path: 'artifacts/game/index.html', sha256: 'a'.repeat(64) }, // dup
          { path: 'artifacts/game/sw.js', sha256: 'c'.repeat(64) },
        ],
      });
      s = reduce(s, ev).state;
      expect(s.task_ledger.artifacts).toHaveLength(2);
      expect(s.task_ledger.artifacts.map((a) => a.path)).toEqual([
        'artifacts/game/index.html',
        'artifacts/game/sw.js',
      ]);
    });
  });
});
