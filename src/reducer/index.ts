/**
 * Coordinator reducer — pure (state, event) → { state, effects }.
 * No I/O, no time, no randomness. Determinism is an iron constraint:
 * replay(transcript) MUST yield the same effect sequence as live execution.
 *
 * Routing rules mirror agents/coordinator.md §routing-rules.
 */

import { z } from 'zod';

import type { Actor, Message, Scores, Verdict } from '../protocol/types.js';
import type { CrumbState, ResearchPlan } from '../state/types.js';
import { isGenreProfile, isPersistenceProfile } from '../state/types.js';
import type { Effect } from '../effects/types.js';
import { FOLLOW_BINDING_ADAPTER } from '../effects/types.js';
import { checkAntiDeception } from '../validator/anti-deception.js';
import { buildAskResponseDraft } from '../helpers/ask-formatter.js';
import { ACPredicateSchema, ControlsSchema } from '../protocol/zod/index.js';

const STUCK_THRESHOLD = 5;
const ADAPTIVE_STOP_VARIANCE = 1.0;
const CIRCUIT_OPEN_AT = 3;

// v0.2.0 budget guardrails — hard caps. Wiki: bagelcode-budget-guardrails.md §"P0".
const RESPEC_MAX = 3; // max # of spec.update events before done(too_many_respec)
const VERIFY_MAX = 5; // max # of judge.score events before done(too_many_verify)
// v0.4.2 — token budget defaults raised 5×. Live session 01KQNEYQT53P5JFGD0944NBZ9D
// (Reba Berserker, multi-file PWA) consumed 111,951 tokens before the verifier
// could even wake — builder alone emitted ~53KB of code (17 files) which cost
// ~50K input + output tokens, blowing the 50K hard cap mid-build. The reducer
// then emitted done(token_exhausted) → state.done=true → coordinator's
// `if (state.done) return;` skipped every subsequent reduce, including the
// verifier's judge.score, which means anti-deception (validator) never fired
// for that session.
//
// New defaults: 250K hook, 300K hard. Sized for one full spec → multi-file
// build → qa_check → CourtEval verifier loop with ~30% headroom for a single
// adapter-swap respawn. CRUMB_TOKEN_BUDGET_HOOK / CRUMB_TOKEN_BUDGET_HARD
// env vars still override for short demos and CI.
const TOKEN_BUDGET_HOOK = Number(process.env.CRUMB_TOKEN_BUDGET_HOOK) || 250_000;
const TOKEN_BUDGET_HARD = Number(process.env.CRUMB_TOKEN_BUDGET_HARD) || 300_000;

// v0.2.0 ratchet (autoresearch P4 keep/revert) — score regression beyond this many
// aggregate points triggers done(ratchet_revert) to stop unbounded loops.
const RATCHET_REGRESSION_THRESHOLD = 2;

export interface ReduceResult {
  state: CrumbState;
  effects: Effect[];
}

// Single-file reducer is intentional. 2026 frontier evidence (LongCodeBench
// arXiv 2505.07897 + Karpathy nanochat / microgpt) shows that a coherent long
// single file outperforms equivalent functionality split across many small
// files for LLM editing accuracy — the cost is fan-out, not LoC. Splitting the
// 18-case switch into 18 files would convert single-file fan-out cost into
// 18-file fan-out cost. See wiki/synthesis/bagelcode-user-intervention-frontier-2026-05-02.md
// + wiki/references/bagelcode-nl-intervention-12-systems-2026-05-02.md §5.
// PR-Prune-3 split the judge.score case body into sanitizeJudgeScore() +
// routeOnVerdict() helpers below so the deepest hot path stays scannable.
// The umbrella reduce() complexity is dominated by switch-case breadth (18
// cases), which is the intentional fan-out shape; the disable below covers
// the whole-function metric only.
// eslint-disable-next-line sonarjs/cognitive-complexity
export function reduce(state: CrumbState, event: Message): ReduceResult {
  // Mutate a shallow clone — every nested update copies what it touches.
  const next: CrumbState = {
    ...state,
    last_message: event,
    task_ledger: { ...state.task_ledger },
    progress_ledger: {
      ...state.progress_ledger,
      step: state.progress_ledger.step + 1,
      circuit_breaker: { ...state.progress_ledger.circuit_breaker },
      adapter_override: { ...state.progress_ledger.adapter_override },
      score_history: [...state.progress_ledger.score_history],
    },
  };

  // Track the last active actor so user.veto can rebound to them.
  if (event.from !== 'user' && event.from !== 'coordinator' && event.from !== 'system') {
    next.progress_ledger.last_active_actor = event.from;
    // Circuit breaker recovery: a non-error event from this actor proves the
    // current spawn produced output, so reset the failure streak. Without
    // this the breaker is one-way — a single transient failure permanently
    // pins the actor to OPEN/fallback for the rest of the session.
    if (event.kind !== 'error') {
      const cur = next.progress_ledger.circuit_breaker[event.from];
      if (cur && cur.consecutive_failures > 0) {
        next.progress_ledger.circuit_breaker[event.from] = {
          state: 'CLOSED',
          consecutive_failures: 0,
          last_failure_id: cur.last_failure_id,
        };
      }
    }
  }

  const effects: Effect[] = [];

  // Phase B narrative-emit flags. Set unconditionally before the switch
  // so the corresponding kind cases don't have to remember to flag.
  // Consumed by autoNarrativeDebt() when assembling sandwich_appends.
  if (event.from === 'planner-lead' && event.kind === 'step.design') {
    next.progress_ledger.phase_b_step_design_seen = true;
  }

  // v0.5 PR-Inbox-Console — Tier 1 ack + Tier 3 pairing buffer.
  // Every user.* event gets:
  //   1. an immediate `kind=ack` emission (deterministic, anti-deception ignores)
  //      with metadata.ack_for=<event.id> so the studio inbox panel can show
  //      "✓ applied: <summary>" under the user's line within 50ms.
  //   2. its id pushed onto `progress_ledger.pending_intervene_ids` so the
  //      next spawn's emissions get tagged with metadata.consumed_intervene_ids,
  //      which the inbox panel uses to fold actor responses under the
  //      originating user input.
  // Done as a pre-switch hoist (one place) so all 5 user.* cases inherit it
  // without per-case duplication.
  if (
    event.kind === 'user.intervene' ||
    event.kind === 'user.veto' ||
    event.kind === 'user.approve' ||
    event.kind === 'user.pause' ||
    event.kind === 'user.resume'
  ) {
    next.progress_ledger.pending_intervene_ids = [
      ...next.progress_ledger.pending_intervene_ids,
      event.id,
    ];
    effects.push({
      type: 'append',
      message: {
        session_id: state.session_id,
        from: 'system',
        kind: 'ack',
        body: ackBodyFor(event),
        metadata: {
          visibility: 'public',
          deterministic: true,
          tool: 'inbox-ack@v1',
          ack_for: event.id,
        },
      },
    });

    // v0.5 PR-Inbox-Console — Tier 2. `/ask <enum>` lands as
    // user.intervene with `data.ask=<enum>`; the deterministic formatter
    // helper reads state and produces a one-line response. Emitted as
    // `kind=note + metadata.in_reply_to` so the studio inbox panel renders
    // it as the second line under the user's input.
    if (event.kind === 'user.intervene') {
      const draft = buildAskResponseDraft(next, event);
      if (draft) {
        effects.push({
          type: 'append',
          message: {
            session_id: state.session_id,
            ...draft,
          },
        });
      }
    }
  }

  switch (event.kind) {
    case 'session.start': {
      // Capture wall-clock start once (loop watchdog SIGTERMs after 30min).
      if (!next.progress_ledger.session_started_at) {
        next.progress_ledger.session_started_at = event.ts;
      }
      break;
    }

    // PR-VideoFlow-Round3 (2026-05-05): replay correctness for terminal
    // events. Pre-fix the reducer set `next.done=true` only at effect-emit
    // sites (verdict_pass / wall_clock_exhausted / etc); the resulting
    // `kind=done` / `kind=session.end` events the dispatcher writes to
    // transcript were silently no-op'd on replay. So `cmdResume --force`'s
    // `state.done` check after `reduce(state, event)` over the full
    // transcript saw `state.done=false` and never appended the kick
    // user.resume event, leaving wall_clock_exhausted sessions un-resumable
    // (smoke 01KQVSE9PC). Now: kind=done sets state.done=true so replay
    // accurately reflects terminal state, and cmdResume's force path fires.
    case 'done':
    case 'session.end': {
      next.done = true;
      // PR-Task61b — replay-derive budget_exhausted from the done event
      // body so the coordinator can distinguish a budget-cause done
      // (in-flight verifier should drain) from a verdict-cause done
      // (truly terminal). The body is set by the dispatcher's
      // `kind=done` writer to `effect.reason`; everything except
      // `verdict_pass` and `user_approve_partial*` is a budget cause.
      if (event.kind === 'done') {
        const reason = (event.body ?? '').trim();
        const isVerdictDone =
          reason === 'verdict_pass' || reason.startsWith('user_approve_partial');
        if (!isVerdictDone) next.budget_exhausted = true;
      }
      break;
    }

    case 'goal': {
      next.task_ledger.goal = event.body ?? '';
      next.task_ledger.facts.push({
        source_id: event.id,
        text: `user goal: ${event.body ?? ''}`,
        category: 'goal',
      });
      // PR-DropGeminiSdk: stash whether the goal carried video_refs so
      // pickAdapter('researcher') can route. true → gemini-local (gemini-cli
      // native YouTube URL + Gemini 3.1 Pro), false → claude-local / ambient
      // (LLM-driven text research). v0.3.0 originally routed video via the
      // gemini-sdk adapter; that adapter was removed and the harness is
      // silently rebound to gemini-local for any legacy preset reference.
      const goalData = (event.data ?? {}) as {
        video_refs?: unknown;
        genre_profile?: unknown;
        persistence_profile?: unknown;
      };
      const refs = Array.isArray(goalData.video_refs) ? goalData.video_refs : [];
      const cleanRefs = refs.filter((r): r is string => typeof r === 'string' && r.length > 0);
      next.goal_has_video_refs = cleanRefs.length > 0;
      next.goal_video_refs = cleanRefs;
      // v0.4: explicit profile pre-selection from CLI flags / Studio picker.
      // When absent, leave undefined so planner-lead resolves via researcher
      // proposal (genre) + leaderboard-marker trigger logic (persistence).
      // See agents/specialists/game-design.md §1.3 / §1.4.
      if (isGenreProfile(goalData.genre_profile)) {
        next.task_ledger.genre_profile = goalData.genre_profile;
      }
      if (isPersistenceProfile(goalData.persistence_profile)) {
        next.task_ledger.persistence_profile = goalData.persistence_profile;
      }
      next.progress_ledger.next_speaker = 'planner-lead';
      effects.push({
        type: 'spawn',
        actor: 'planner-lead',
        adapter: 'claude-local',
        // Pass the goal as the kickoff prompt. Without it, the adapter
        // falls back to a generic "continue" message and Claude sometimes
        // responds "awaiting goal input" instead of acting on the transcript.
        // Observed: run 01KQMCCR6M emitted only stdout="Planner-lead spawn
        // ready. Awaiting kind=goal" and exited 0 in 12s with no events.
        prompt: `User goal: ${event.body ?? ''}\n\nBegin your turn now per the system prompt — read $CRUMB_TRANSCRIPT_PATH for full context and execute step 1 (Socratic round).`,
        sandwich_appends: collectSandwichAppends(next, 'planner-lead'),
      });
      break;
    }

    case 'spec':
    case 'spec.update': {
      next.progress_ledger.phase_b_spec_seen = true;
      const ac = (event.data?.acceptance_criteria as string[] | undefined) ?? [];
      next.task_ledger.acceptance_criteria = ac;
      for (const item of ac) {
        next.task_ledger.facts.push({
          source_id: event.id,
          text: `AC: ${item}`,
          category: 'spec',
        });
      }
      // v0.5 PR-Controls — capture spec.data.controls so qa-check's Stage-2
      // fallback can synthesize keypresses (or canvas click) when the first
      // scene is a MenuScene blocked on user input.
      // see: agents/specialists/game-design.md §4.5,
      //      src/protocol/zod/data-schemas.ts#ControlsSchema
      const ctlParsed = ControlsSchema.safeParse(
        (event.data as Record<string, unknown> | undefined)?.controls,
      );
      if (ctlParsed.success) {
        const startArr = ctlParsed.data.start.filter((k) => k.length > 0);
        const pointerFallback = ctlParsed.data.pointer_fallback === true;
        next.task_ledger.controls = {
          ...(startArr.length > 0 ? { start: startArr } : {}),
          ...(pointerFallback ? { pointer_fallback: true } : {}),
        };
      }
      // v0.3.5 — capture deterministic AC predicates if planner-lead compiled any.
      // see: agents/specialists/game-design.md §AC-Predicate-Compile,
      //      src/protocol/zod/data-schemas.ts#ACPredicateSchema
      const predicatesRaw = event.data?.ac_predicates;
      if (Array.isArray(predicatesRaw)) {
        next.task_ledger.ac_predicates = predicatesRaw
          .map((p) => ACPredicateSchema.safeParse(p))
          .filter((r): r is z.SafeParseSuccess<z.infer<typeof ACPredicateSchema>> => r.success)
          .map(({ data: p }) => ({
            id: p.id,
            intent: p.intent,
            predicate_js: p.predicate_js,
            ...(p.action_js !== undefined ? { action_js: p.action_js } : {}),
            ...(p.wait_ms !== undefined ? { wait_ms: p.wait_ms } : {}),
            ...(p.timeout_ms !== undefined ? { timeout_ms: p.timeout_ms } : {}),
          }));
      }
      // v0.2.0 budget cap: respec_count > RESPEC_MAX → done(too_many_respec).
      // Only spec.update counts as a respec (initial spec is the first try).
      if (event.kind === 'spec.update') {
        next.progress_ledger.respec_count += 1;
        if (next.progress_ledger.respec_count > RESPEC_MAX) {
          next.done = true;
          next.budget_exhausted = true;
          effects.push({ type: 'done', reason: 'too_many_respec' });
          break;
        }
      }
      next.progress_ledger.next_speaker = 'builder';
      const adapter = pickAdapter(next, 'builder');
      effects.push({
        type: 'spawn',
        actor: 'builder',
        adapter,
        sandwich_appends: collectSandwichAppends(next, 'builder'),
      });
      break;
    }

    case 'build': {
      // v0.1: build → deterministic qa-check effect (no LLM). qa.result event flows back.
      // See [[bagelcode-system-architecture-v0.1]] §4.2 (per-turn flow), §7 (3-layer scoring).
      const artifacts = event.artifacts ?? next.task_ledger.artifacts;
      // Pick the HTML entry point, NOT the last-emitted artifact. The
      // earlier "last in array" rule mis-targeted multi-file PWA bundles
      // (20+ artifact.created events) when a non-HTML file like
      // `GameScene.js` happened to be emitted last → qa-check ran HTML
      // lint against a JS file → deterministic FAIL → verifier rollback
      // loop until wall-clock cap. Priority order:
      //   1. multi-file profile entry (`artifacts/game/index.html`)
      //   2. legacy single-file profile entry (`artifacts/game.html`)
      //   3. any other `.html` file (best-effort fallback)
      //   4. literal default `artifacts/game.html` (when no artifacts emitted yet)
      const pickEntry = (): { path: string; sha256?: string } | undefined => {
        const byPath = (suffix: string) =>
          artifacts.find((a) => a.path === suffix || a.path.endsWith('/' + suffix));
        return (
          byPath('artifacts/game/index.html') ??
          byPath('game/index.html') ??
          byPath('artifacts/game.html') ??
          byPath('game.html') ??
          artifacts.find((a) => a.path.endsWith('.html'))
        );
      };
      const entry = pickEntry();
      const artifactPath = entry?.path ?? 'artifacts/game.html';
      const artifactSha = entry?.sha256;
      // Stash the builder's provider so anti-deception Rule 4 (self-bias risk)
      // can compare it against the verifier's provider on judge.score events.
      next.last_builder_provider = event.metadata?.provider ?? null;
      // v0.5 PR-Build-Controls — builder MAY echo `data.controls` to override
      // the spec-stage controls captured earlier. Builder is the source-of-
      // truth for the actual wired keymap because the planner only states
      // intent ("Space starts the run"); only the builder knows what it
      // actually wired up. Without this echo, qa-check synthesizes the
      // planner's keys against builder's listeners → silent input drop
      // (regression: 01KQS37Z capybara — planner said "Space" but builder
      // wired "ArrowUp"; effective jump force = 0).
      // see: src/protocol/zod/data-schemas.ts#BuildEventDataSchema (controls echo).
      const buildCtlParsed = ControlsSchema.safeParse(
        (event.data as Record<string, unknown> | undefined)?.controls,
      );
      if (buildCtlParsed.success) {
        const startArr = buildCtlParsed.data.start.filter((k) => k.length > 0);
        const pointerFallback = buildCtlParsed.data.pointer_fallback === true;
        next.task_ledger.controls = {
          ...(startArr.length > 0 ? { start: startArr } : {}),
          ...(pointerFallback ? { pointer_fallback: true } : {}),
        };
      }
      // PR-VideoFlow-Round3 (2026-05-05) — engine-agnostic boot probe pickup.
      // Builder MAY declare `data.engine` + `data.boot_predicate` +
      // `data.scene_running_predicate` so qa-check Stage 1+2 evaluate the
      // builder's actual runtime signals (Three.js / Babylon / vanilla canvas)
      // instead of Phaser-only globals. Trivial predicates (return true / 1==1
      // / etc) are dropped at capture time — anti-deception Rule 14
      // (boot_predicate_trivial) catches forgery on judge.score time too.
      const buildData = (event.data ?? {}) as Record<string, unknown>;
      const bootHintRaw = {
        engine: typeof buildData.engine === 'string' ? buildData.engine : undefined,
        boot_predicate:
          typeof buildData.boot_predicate === 'string' ? buildData.boot_predicate : undefined,
        scene_running_predicate:
          typeof buildData.scene_running_predicate === 'string'
            ? buildData.scene_running_predicate
            : undefined,
      };
      const isTrivialPredicate = (p?: string): boolean => {
        if (!p) return false;
        const stripped = p.replace(/\s+/g, '').toLowerCase();
        if (stripped.length === 0 || stripped.length > 500) return true;
        // Common forgery patterns: literals + tautologies + zero-information returns.
        return /^(true|!?!?[01]|[01]==[01]|[01]===[01]|!!\d+)$/.test(stripped);
      };
      const cleanBootHint =
        !isTrivialPredicate(bootHintRaw.boot_predicate) &&
        !isTrivialPredicate(bootHintRaw.scene_running_predicate)
          ? {
              ...(bootHintRaw.engine ? { engine: bootHintRaw.engine } : {}),
              ...(bootHintRaw.boot_predicate ? { boot_predicate: bootHintRaw.boot_predicate } : {}),
              ...(bootHintRaw.scene_running_predicate
                ? { scene_running_predicate: bootHintRaw.scene_running_predicate }
                : {}),
            }
          : undefined;
      effects.push({
        type: 'qa_check',
        artifact: artifactPath,
        build_event_id: event.id,
        artifact_sha256: artifactSha,
        ...(next.task_ledger.ac_predicates.length > 0
          ? { ac_predicates: next.task_ledger.ac_predicates }
          : {}),
        // v0.4 Phase 7 — forward persistence_profile so qa-runner can
        // dispatch the per-profile smoke (Dexie / wrangler probe / etc.).
        // See agents/specialists/game-design.md §1.4.
        ...(next.task_ledger.persistence_profile
          ? { persistence_profile: next.task_ledger.persistence_profile }
          : {}),
        // v0.5 PR-Controls — forward controls so qa-runner's Stage-2 fallback
        // can synthesize keypresses / canvas clicks for MenuScene-first games.
        ...(next.task_ledger.controls ? { controls: next.task_ledger.controls } : {}),
        // PR-VideoFlow-Round3 — forward engine-agnostic boot predicates
        // when builder declared them (otherwise undefined → Phaser-hardcoded
        // fallback in qa-check-playwright Stage 1+2).
        ...(cleanBootHint && Object.keys(cleanBootHint).length > 0
          ? { boot_hint: cleanBootHint }
          : {}),
      });
      break;
    }

    case 'qa.result': {
      // v0.1: qa.result → spawn verifier (CourtEval inline 4 sub-step).
      // Verifier reads qa.result as D2 + D6 ground truth lookup.
      // Stash exec_exit_code so the reducer can run anti-deception Rules 1, 2
      // when the next judge.score arrives (architecture invariant #5).
      const data = (event.data ?? {}) as Record<string, unknown>;
      const exit = typeof data.exec_exit_code === 'number' ? data.exec_exit_code : 1;
      const smoke = data.cross_browser_smoke;
      const acResultsRaw = Array.isArray(data.ac_results) ? data.ac_results : [];
      const acResults = acResultsRaw
        .filter(
          (r): r is { ac_id: string; status: 'PASS' | 'FAIL' | 'SKIP' } & Record<string, unknown> =>
            typeof r === 'object' &&
            r !== null &&
            typeof (r as Record<string, unknown>).ac_id === 'string' &&
            ['PASS', 'FAIL', 'SKIP'].includes((r as Record<string, unknown>).status as string),
        )
        .map((r) => ({
          ac_id: r.ac_id,
          status: r.status,
        }));
      next.last_qa_result = {
        build_event_id: String(data.build_event_id ?? event.parent_event_id ?? ''),
        exec_exit_code: exit,
        ...(smoke === 'ok' || smoke === 'fail' || smoke === 'skipped'
          ? { cross_browser_smoke: smoke }
          : {}),
        ...(acResults.length > 0 ? { ac_results: acResults } : {}),
        ...(typeof data.juice_manager_present === 'boolean'
          ? { juice_manager_present: data.juice_manager_present }
          : {}),
        ...(typeof data.juice_density === 'number' ? { juice_density: data.juice_density } : {}),
      };
      // P1 #7: verifier circuit OPEN → no working judge path. Without a
      // verifier the pipeline can't get a verdict, so spawning again would
      // just stack more errors. Terminate with a distinct done reason.
      const verifierBreaker = next.progress_ledger.circuit_breaker['verifier'];
      if (verifierBreaker?.state === 'OPEN') {
        next.done = true;
        next.budget_exhausted = true;
        effects.push({ type: 'done', reason: 'verifier_unavailable' });
        break;
      }
      next.progress_ledger.next_speaker = 'verifier';
      const adapter = pickAdapter(next, 'verifier');
      effects.push({
        type: 'spawn',
        actor: 'verifier',
        adapter,
        sandwich_appends: collectSandwichAppends(next, 'verifier'),
      });
      break;
    }

    case 'step.research.video': {
      // v0.3.0: track every video evidence event id so anti-deception Rule 5
      // (researcher_video_evidence_missing) can verify the verifier cited at
      // least one of these in scores.D5.evidence at judge.score time.
      next.research_video_evidence_ids = [...next.research_video_evidence_ids, event.id];
      break;
    }

    case 'step.research_plan': {
      // PR-OptB-ResearchPlan (2026-05-06) — Magentic-One Task Ledger
      // pattern. planner-lead Phase 1.5 emits ONE plan event after Stage 1
      // video-extraction completes; reducer stashes it onto task_ledger,
      // clears the pending-plan flag, and spawns the researcher Stage 2
      // with the plan inlined into sandwich_appends so the LLM has the
      // immutable allow-list in front of it. Anti-deception Rule 11
      // (validator/anti-deception.ts) reads task_ledger.research_plan at
      // judge.score time to enforce evidence_refs ⊆ plan sources.
      if (event.from === 'planner-lead') {
        const data = (event.data ?? {}) as Partial<{
          named_game: string | null;
          named_game_evidence_ref: string | null;
          web_searches: Array<{ domain: string; query: string; max_hits: number }>;
          wiki_reads: string[];
          stop_when: {
            reference_games: number;
            design_lessons: number;
            evidence_refs_per_lesson: string;
            named_game_weight_in_first_ref: string;
          };
          budget: { max_total_searches: number; max_total_reads: number };
        }>;
        const webSearches = Array.isArray(data.web_searches) ? data.web_searches : [];
        const wikiReads = Array.isArray(data.wiki_reads) ? data.wiki_reads : [];

        // PR-OptB-Hardening (2026-05-06, DEC1+O3) — empty plan reject. A
        // plan with zero web_searches AND zero wiki_reads makes Rule 11 a
        // no-op (researcher could cite ONLY video event ids and pass) —
        // defeats the Phase 1.5 purpose of forcing external grounding.
        // Reject by emitting kind=audit + re-spawning planner-lead Phase 1.5
        // (next_speaker stays planner-lead, phase_b_pending_research_plan
        // stays true). The planner sandwich's Phase 1.5 § already requires
        // "max 7 web_searches, max 5 wiki_reads" — empty implies the
        // planner mis-followed; respawn nudges it.
        if (webSearches.length === 0 && wikiReads.length === 0) {
          effects.push({
            type: 'append',
            message: {
              session_id: next.session_id,
              from: 'validator',
              kind: 'audit',
              parent_event_id: event.id,
              body:
                'research_plan_empty: planner-lead Phase 1.5 emitted step.research_plan with zero web_searches AND zero wiki_reads. ' +
                'Per agents/planner-lead.md §Phase 1.5, the plan MUST list at least one external grounding source so the researcher Stage 2 cannot cite only Stage 1 video evidence. Re-spawning Phase 1.5.',
              data: {
                event: 'research_plan_empty',
                offending_event_id: event.id,
                violation: 'research_plan_empty',
              },
              metadata: {
                deterministic: true,
                tool: 'reducer-research-plan-validate@v1',
                audit_violations: ['research_plan_empty'],
              },
            },
          });
          // Re-spawn planner Phase 1.5 — preserve pending flag, keep
          // phase_hint so the sandwich dispatches to Phase 1.5 again.
          next.progress_ledger.next_speaker = 'planner-lead';
          effects.push({
            type: 'spawn',
            actor: 'planner-lead',
            adapter: pickAdapter(next, 'planner-lead'),
            sandwich_appends: collectSandwichAppends(next, 'planner-lead'),
            phase_hint: 'research-plan',
          });
          break;
        }

        next.task_ledger.research_plan = {
          plan_id: event.id,
          named_game: data.named_game ?? null,
          named_game_evidence_ref: data.named_game_evidence_ref ?? null,
          web_searches: webSearches,
          wiki_reads: wikiReads,
          stop_when: data.stop_when ?? {
            reference_games: 3,
            design_lessons: 3,
            evidence_refs_per_lesson: '>=1',
            named_game_weight_in_first_ref: '>=0.7',
          },
          budget: data.budget ?? { max_total_searches: 7, max_total_reads: 5 },
        };
        next.progress_ledger.phase_b_pending_research_plan = false;
        next.progress_ledger.next_speaker = 'researcher';
        const researcherVideoRefs = videoRefsForSpawn(next, 'researcher');
        const planAppend = {
          source_id: event.id,
          text: buildResearchPlanSandwichAppend(next.task_ledger.research_plan),
        };
        effects.push({
          type: 'spawn',
          actor: 'researcher',
          adapter: pickAdapter(next, 'researcher'),
          sandwich_appends: [...collectSandwichAppends(next, 'researcher'), planAppend],
          ...(researcherVideoRefs ? { video_refs: researcherVideoRefs } : {}),
        });
      }
      break;
    }

    case 'verify.result':
    case 'judge.score': {
      // PR-Prune-3 — case body split across 3 helpers:
      //   sanitizeJudgeScore  : anti-deception Rules 1/2/4/5 + audit-effect emit
      //                         (Rule 3 needs autoScores → summary.ts re-runs it
      //                         with the full transcript for canonical verdict math)
      //   inline budget guards : verify_count cap + ratchet revert + adaptive stop
      //                         (kept inline because each one early-`break`s the case)
      //   routeOnVerdict      : PASS / PARTIAL / FAIL routing (PR-Prune-2 adapter-swap path)
      // See [[bagelcode-system-architecture-v0.1]] §7.3 for the anti-deception matrix.
      const { sanitized, auditEffect, verdict, aggregate } = sanitizeJudgeScore(event, next);
      if (auditEffect) effects.push(auditEffect);

      if (verdict) {
        next.progress_ledger.score_history.push({ msg_id: event.id, aggregate, verdict });
      }
      // v0.2.0 budget cap: verify_count > VERIFY_MAX → done(too_many_verify).
      // Count judge.score only — verify.result is its legacy alias and the
      // verifier emits BOTH for backwards compat (see agents/verifier.md
      // §4 Re-grader). Counting both would halve the effective cap.
      if (event.kind === 'judge.score') {
        next.progress_ledger.verify_count += 1;
        if (next.progress_ledger.verify_count > VERIFY_MAX) {
          next.done = true;
          next.budget_exhausted = true;
          effects.push({ type: 'done', reason: 'too_many_verify' });
          break;
        }
      }
      // v0.2.0 ratchet (autoresearch P4 keep/revert): track best aggregate so far;
      // RATCHET_REGRESSION_THRESHOLD-point drop triggers auto-terminate to prevent
      // unbounded score-oscillation loops.
      if (verdict && aggregate > 0) {
        const prev = next.progress_ledger.max_aggregate_so_far;
        if (aggregate >= prev) {
          next.progress_ledger.max_aggregate_so_far = aggregate;
          next.progress_ledger.max_aggregate_msg_id = event.id;
        } else if (prev - aggregate >= RATCHET_REGRESSION_THRESHOLD) {
          next.done = true;
          next.budget_exhausted = true;
          effects.push({ type: 'done', reason: 'ratchet_revert' });
          break;
        }
      }
      // Adaptive stop: if last 2 verdicts have variance < 1.0, force done.
      if (shouldAdaptiveStop(next.progress_ledger.score_history)) {
        next.done = true;
        next.budget_exhausted = true;
        effects.push({ type: 'done', reason: 'adaptive_stop' });
        break;
      }
      if (verdict) {
        effects.push(...routeOnVerdict(next, event, sanitized, verdict, aggregate));
      }
      break;
    }

    case 'handoff.rollback': {
      // PR-G2 — verifier explicitly asked for a rollback (separate from the
      // verdict path above; e.g. when judge.score was already accepted but a
      // new evidence prompts a rebuild). The reducer ignores the verifier's
      // suggested `to` field (sandwich text was self-routing fiction) and
      // dispatches purely on event.data.deviation.type, mirroring the FAIL
      // routing above. data.suggested_change becomes a sandwich_append for the
      // target actor's next spawn so the fix instruction reaches the builder.
      const data =
        (event.data as
          | {
              deviation?: { type?: string };
              suggested_change?: string;
            }
          | undefined) ?? {};
      const deviation = (data.deviation?.type ?? 'Important') as 'Critical' | 'Important' | 'Minor';
      const target: Actor = deviation === 'Critical' ? 'planner-lead' : 'builder';
      if (data.suggested_change) {
        next.task_ledger.facts.push({
          source_id: event.id,
          text: `Verifier rollback (${deviation}):\n${data.suggested_change}`,
          category: 'sandwich_append',
          target_actor: target,
        });
      }
      next.progress_ledger.next_speaker = target;
      const handoffVideoRefs = videoRefsForSpawn(next, target);
      effects.push({
        type: 'spawn',
        actor: target,
        adapter: pickAdapter(next, target as 'planner-lead' | 'builder' | 'verifier'),
        sandwich_appends: collectSandwichAppends(next, target),
        ...(handoffVideoRefs ? { video_refs: handoffVideoRefs } : {}),
      });
      break;
    }

    case 'user.veto': {
      const target = next.progress_ledger.last_active_actor;
      if (target && (target === 'planner-lead' || target === 'builder')) {
        next.progress_ledger.next_speaker = target;
        effects.push({
          type: 'spawn',
          actor: target,
          adapter: pickAdapter(next, target),
          prompt: event.body,
          sandwich_appends: collectSandwichAppends(next, target),
        });
      }
      break;
    }

    case 'user.intervene': {
      // v0.2.0 G3+G6 — actor-targeted intervention + LangGraph Command(goto/update) pattern.
      // PR-Prune-4 — case body split into two helpers (defined below):
      //   applyInterveneMutations() : record fact + sandwich_append + adapter swap + reset_circuit
      //   routeIntervene()          : cancel_spawn effect + goto spawn + @actor shorthand spawn
      // See [[bagelcode-system-architecture-v0.1]] §11 for the user.* surface.
      const data = parseInterveneData(event);
      applyInterveneMutations(next, event, data);
      effects.push(...routeIntervene(next, event, data));
      break;
    }

    case 'user.pause': {
      // v0.2.0 G1+G5 — global OR per-actor pause (Paperclip "pause any agent" pattern).
      // data.actor=<name> → only that actor is paused; others continue.
      // No data.actor → global pause (G1 default).
      const pauseActor = (event.data as { actor?: Actor } | undefined)?.actor;
      if (pauseActor) {
        if (!next.progress_ledger.paused_actors.includes(pauseActor)) {
          next.progress_ledger.paused_actors = [...next.progress_ledger.paused_actors, pauseActor];
        }
        effects.push({
          type: 'hook',
          kind: 'confirm',
          body: `actor paused by user: ${pauseActor}${event.body ? ` — ${event.body}` : ''}`,
          data: { paused: true, actor: pauseActor },
        });
      } else {
        next.progress_ledger.paused = true;
        effects.push({
          type: 'hook',
          kind: 'confirm',
          body: `session paused by user${event.body ? `: ${event.body}` : ''}`,
          data: { paused: true },
        });
      }
      break;
    }

    case 'user.resume': {
      // v0.2.0 G1+G5 — clears pause (global OR per-actor). LangGraph Command(resume=value).
      // data.actor=<name> → only that actor is resumed.
      // No data.actor → clear global pause AND all per-actor pauses; re-spawn queued.
      const resumeActor = (event.data as { actor?: Actor } | undefined)?.actor;
      if (resumeActor) {
        next.progress_ledger.paused_actors = next.progress_ledger.paused_actors.filter(
          (a) => a !== resumeActor,
        );
      } else {
        next.progress_ledger.paused = false;
        next.progress_ledger.paused_actors = [];
        const queued = next.progress_ledger.next_speaker;
        if (
          queued &&
          queued !== 'user' &&
          queued !== 'system' &&
          queued !== 'coordinator' &&
          queued !== 'validator'
        ) {
          const queuedVideoRefs = videoRefsForSpawn(next, queued);
          effects.push({
            type: 'spawn',
            actor: queued,
            adapter: pickAdapter(next, queued as 'planner-lead' | 'builder' | 'verifier'),
            sandwich_appends: collectSandwichAppends(next, queued),
            ...(queuedVideoRefs ? { video_refs: queuedVideoRefs } : {}),
          });
        }
      }
      break;
    }

    case 'user.approve': {
      // v0.2.0 G1 — explicit user approval. Promotes the most recent PARTIAL verdict
      // to done; harmless if the last verdict was PASS (already done) or absent.
      const lastEntry =
        next.progress_ledger.score_history[next.progress_ledger.score_history.length - 1];
      if (lastEntry?.verdict === 'PARTIAL') {
        next.done = true;
        effects.push({
          type: 'done',
          reason: `user_approve_partial (msg=${lastEntry.msg_id})`,
        });
      }
      break;
    }

    case 'error': {
      // Increment circuit breaker on the failing actor.
      const actor = event.from;
      if (actor !== 'user' && actor !== 'system' && actor !== 'coordinator') {
        const cur = next.progress_ledger.circuit_breaker[actor] ?? {
          state: 'CLOSED' as const,
          consecutive_failures: 0,
        };
        const failures = cur.consecutive_failures + 1;
        const nextState: 'OPEN' | 'CLOSED' = failures >= CIRCUIT_OPEN_AT ? 'OPEN' : 'CLOSED';
        next.progress_ledger.circuit_breaker[actor] = {
          state: nextState,
          consecutive_failures: failures,
          last_failure_id: event.id,
        };
        // PR-Prune-3 — when builder's circuit transitions to OPEN, immediately
        // set adapter_override.builder='claude-local'. Without this, the next
        // spec→builder spawn picks claude-local via pickAdapter's defensive
        // OPEN-state heuristic but adapter_override stays unset; the FAIL
        // handler's "swap exhausted" guard (which checks adapter_override) then
        // takes one redundant respawn cycle before terminating. Setting the
        // override at the OPEN transition makes the guard fire on the FIRST
        // FAIL after the swap.
        if (
          actor === 'builder' &&
          nextState === 'OPEN' &&
          cur.state !== 'OPEN' &&
          !next.progress_ledger.adapter_override['builder']
        ) {
          next.progress_ledger.adapter_override['builder'] = 'claude-local';
        }
        // PR-CircuitOpenAutoRespawn (2026-05-07) — fire ONE respawn at the
        // OPEN transition. Pre-PR after circuit OPEN the reducer set
        // adapter_override but emitted no spawn — the next spawn trigger had
        // to come from elsewhere (spec.update / user.intervene). In session
        // 01KQYX8VPWXX7G5CZ2SYTFGJVK no such trigger arrived → wedge.
        // We respawn the same actor on the new override adapter exactly
        // ONCE per OPEN transition (cur.state !== 'OPEN' guard is the same
        // condition that gates the override set above — both fire only on
        // the CLOSED → OPEN edge, never on subsequent errors while OPEN).
        // If the respawned actor errors again, circuit stays OPEN, override
        // stays set, but no new respawn fires (the guard short-circuits) —
        // existing FAIL handler / stuck_count then terminates the session.
        const transitioningToOpen =
          nextState === 'OPEN' &&
          cur.state !== 'OPEN' &&
          (actor === 'builder' ||
            actor === 'verifier' ||
            actor === 'planner-lead' ||
            actor === 'researcher');
        if (transitioningToOpen) {
          effects.push({
            type: 'append',
            message: {
              session_id: next.session_id,
              from: 'system',
              kind: 'audit',
              parent_event_id: event.id,
              body: `circuit_open_auto_respawn: ${actor} circuit OPENed (${failures} consecutive errors). Respawning once with adapter_override → ${next.progress_ledger.adapter_override[actor] ?? '(sentinel)'}.`,
              data: {
                event: 'circuit_open_auto_respawn',
                actor,
                consecutive_failures: failures,
                override: next.progress_ledger.adapter_override[actor] ?? null,
              },
              metadata: {
                deterministic: true,
                tool: 'reducer-circuit-respawn@v1',
                audit_violations: ['circuit_open_auto_respawn'],
              },
            },
          });
          next.progress_ledger.next_speaker = actor;
          const respawnVideoRefs = videoRefsForSpawn(next, actor);
          effects.push({
            type: 'spawn',
            actor,
            adapter: pickAdapter(next, actor),
            sandwich_appends: collectSandwichAppends(next, actor),
            ...(respawnVideoRefs ? { video_refs: respawnVideoRefs } : {}),
          });
        }
      }
      next.progress_ledger.stuck_count += 1;
      if (next.progress_ledger.stuck_count >= STUCK_THRESHOLD) {
        effects.push({
          type: 'hook',
          kind: 'stuck',
          body: 'session stuck — manual intervention requested',
        });
      }
      break;
    }

    case 'artifact.created': {
      // PR-LeakAudit P1 — accept BOTH the envelope array form AND the data-
      // payload single form. Pre-fix, the reducer only read `event.artifacts`
      // (the envelope `[{path, sha256, role}]` array). When the builder
      // emitted via `data: { path, sha256 }` (matching ArtifactCreatedDataSchema
      // in src/protocol/zod/data-schemas.ts), the artifacts list stayed empty
      // → pickEntry() in case 'build' returned undefined → qa.result FAIL
      // `artifact_missing`. 01KQV4CC capybara session is the regression case.
      // Three-way drift between sandwich emit example, Zod schema, and reducer
      // is now closed: any of the three forms ingests cleanly.
      //
      // GAP-3 dedup (PR-LeakAudit audit) — when a builder emits BOTH the
      // envelope array AND data.{path, sha256} for the same path, naively
      // pushing both inflates task_ledger.artifacts and breaks anti-deception
      // Rule 8 (data.file_count == count(artifact.created)). Use a Set keyed
      // on path to absorb the duplicate; envelope sha256 wins if it differs
      // (envelope is the canonical SoT per builder.md sandwich emit example).
      const seenPaths = new Set<string>();
      for (const a of event.artifacts ?? []) {
        if (!a.path || seenPaths.has(a.path)) continue;
        seenPaths.add(a.path);
        next.task_ledger.artifacts.push({ path: a.path, sha256: a.sha256 });
      }
      const dataPath = (event.data as Record<string, unknown> | undefined)?.path;
      const dataSha = (event.data as Record<string, unknown> | undefined)?.sha256;
      if (typeof dataPath === 'string' && dataPath.length > 0 && !seenPaths.has(dataPath)) {
        seenPaths.add(dataPath);
        next.task_ledger.artifacts.push({
          path: dataPath,
          sha256: typeof dataSha === 'string' ? dataSha : '',
        });
      }
      break;
    }

    case 'handoff.requested': {
      // Track planner-lead → builder handoff explicitly so the
      // narrative-debt detector can clear Phase B finalize debt once
      // the handoff lands.
      if (event.from === 'planner-lead' && event.to === 'builder') {
        next.progress_ledger.phase_b_handoff_to_builder_seen = true;
      }
      // Most handoffs are acknowledged here as no-ops — the actual spawn happens
      // via routing on the *content* event (spec / verify.result). Researcher is
      // the exception (v0.3.0): planner-lead emits handoff.requested(to=researcher)
      // after step.concept, and there is no separate "concept-locked" content
      // event we can route on, so we spawn the researcher directly here.
      if (event.to === 'researcher' && event.from === 'planner-lead') {
        next.progress_ledger.next_speaker = 'researcher';
        const adapter = pickAdapter(next, 'researcher');
        const researcherVideoRefs = videoRefsForSpawn(next, 'researcher');
        effects.push({
          type: 'spawn',
          actor: 'researcher',
          adapter,
          sandwich_appends: collectSandwichAppends(next, 'researcher'),
          ...(researcherVideoRefs ? { video_refs: researcherVideoRefs } : {}),
        });
        break;
      }
      // PR-OptB-ResearchPlan (2026-05-06) — Stage 1 (gemini-sdk video Part)
      // ends by emitting handoff.requested(to=researcher, from=researcher,
      // data.stage='video-extraction-complete'). Pre-PR this fell through to
      // the unrouted-note default → no Stage 2 spawn, session wedged. The
      // Magentic-One Task Ledger pattern requires a planner step between
      // evidence collection and synthesis: planner-lead Phase 1.5 reads the
      // step.research.video evidence + goal text + step.concept, emits ONE
      // step.research_plan event listing the deterministic web_searches /
      // wiki_reads / stop_when set, then hands back to researcher Stage 2
      // which executes ONLY that plan (anti-deception Rule 6 enforces).
      if (
        event.to === 'researcher' &&
        event.from === 'researcher' &&
        (event.data as { stage?: string } | undefined)?.stage === 'video-extraction-complete'
      ) {
        next.progress_ledger.next_speaker = 'planner-lead';
        next.progress_ledger.phase_b_pending_research_plan = true;
        effects.push({
          type: 'spawn',
          actor: 'planner-lead',
          adapter: pickAdapter(next, 'planner-lead'),
          sandwich_appends: collectSandwichAppends(next, 'planner-lead'),
          phase_hint: 'research-plan',
        });
        break;
      }
      // P1 #8: any other handoff.requested target falls through silently. To
      // prevent future "no-success / no-error" stall when a new handoff route
      // is added without reducer wiring, emit a kind=note recording the
      // unhandled handoff. This is observability-only — does not change
      // routing — but turns silent stalls into visible warnings in the
      // transcript so debug + studio can surface them.
      if (event.to) {
        effects.push({
          type: 'append',
          message: {
            session_id: next.session_id,
            from: 'system',
            parent_event_id: event.id, // C2 — message-level parent so studio thread nav works
            kind: 'note',
            body: `handoff.requested to=${event.to} from=${event.from} — no reducer routing for this pair (acknowledged as no-op)`,
            data: {
              event: 'handoff_unrouted',
              from: event.from,
              to: event.to,
            },
            metadata: { deterministic: true, tool: 'reducer-handoff-default@v1' },
          },
        });
      }
      break;
    }

    case 'step.research': {
      // v0.3.0: researcher synthesis arrived. Re-spawn planner-lead for phase B
      // (Design + Synth). The new spawn re-derives Phase A state from
      // transcript.jsonl — there is no `--resume` wiring yet, so the underlying
      // CLI session_id is fresh and the Anthropic prompt cache misses across
      // phases. The `adapter_session_id` / `cache_carry_over` schema fields
      // exist as forward-compat declarations (protocol/types.ts) but are not
      // consumed by any adapter. TODO: wire `--resume <prev_session_id>` in
      // claude-local so the system-prompt prefix actually caches across phases.
      if (event.from === 'researcher') {
        // PR-OptB-ResearchPlan (2026-05-06) — capture flat evidence_refs
        // union for anti-deception Rule 11 lookup at judge.score time.
        // Replay-deterministic: derived only from this event's data.
        const data = (event.data ?? {}) as Partial<{
          reference_games: Array<{ evidence_refs?: unknown }>;
          design_lessons: Array<{ evidence_refs?: unknown }>;
        }>;
        const refs: string[] = [];
        const refGames = Array.isArray(data.reference_games) ? data.reference_games : [];
        for (const r of refGames) {
          if (Array.isArray(r?.evidence_refs)) {
            for (const e of r.evidence_refs) {
              if (typeof e === 'string' && e.length > 0) refs.push(e);
            }
          }
        }
        const lessons = Array.isArray(data.design_lessons) ? data.design_lessons : [];
        for (const l of lessons) {
          if (Array.isArray(l?.evidence_refs)) {
            for (const e of l.evidence_refs) {
              if (typeof e === 'string' && e.length > 0) refs.push(e);
            }
          }
        }
        next.last_research_evidence_refs_cited = refs;

        next.progress_ledger.next_speaker = 'planner-lead';
        effects.push({
          type: 'spawn',
          actor: 'planner-lead',
          adapter: pickAdapter(next, 'planner-lead'),
          sandwich_appends: collectSandwichAppends(next, 'planner-lead'),
        });
      }
      break;
    }

    default:
      // No state transition for note/debate/audit/tool.*/etc.
      break;
  }

  // v0.2.0 token budget (PR #12) — accumulate across every event regardless of kind.
  // Hook fires once at the 40K crossing (transition guard via prev/next compare),
  // hard cap at 50K terminates the session. Determinism: event.metadata only.
  const tokensThisEvent = (event.metadata?.tokens_in ?? 0) + (event.metadata?.tokens_out ?? 0);
  if (tokensThisEvent > 0) {
    const prevTotal = state.progress_ledger.session_token_total;
    const nextTotal = prevTotal + tokensThisEvent;
    next.progress_ledger.session_token_total = nextTotal;
    if (!next.done && nextTotal >= TOKEN_BUDGET_HARD) {
      next.done = true;
      next.budget_exhausted = true;
      effects.push({ type: 'done', reason: 'token_exhausted' });
    } else if (!next.done && prevTotal < TOKEN_BUDGET_HOOK && nextTotal >= TOKEN_BUDGET_HOOK) {
      effects.push({
        type: 'hook',
        kind: 'token_budget',
        body: `session token total ${nextTotal} crossed ${TOKEN_BUDGET_HOOK} (hard cap ${TOKEN_BUDGET_HARD})`,
        data: { tokens: nextTotal, threshold: TOKEN_BUDGET_HOOK, hard_cap: TOKEN_BUDGET_HARD },
      });
    }
  }

  // v0.2.0 G1+G5 pause filter — demote spawn to hook so dispatcher doesn't burn an LLM
  // call. Routing survives in next_speaker for `user.resume` to re-fire later. Runs
  // AFTER token budget so budget hooks / done effects are not filtered.
  if (event.kind !== 'user.resume') {
    const globalPause = next.progress_ledger.paused;
    const pausedActors = next.progress_ledger.paused_actors;
    if (globalPause || pausedActors.length > 0) {
      const filtered: Effect[] = effects.map((e) => {
        if (e.type !== 'spawn') return e;
        if (globalPause || pausedActors.includes(e.actor)) {
          return {
            type: 'hook' as const,
            kind: 'confirm' as const,
            body: globalPause
              ? `paused — would spawn ${e.actor} (queued; emit kind=user.resume to continue)`
              : `actor paused — would spawn ${e.actor} (queued; emit kind=user.resume with data.actor='${e.actor}' to continue)`,
            data: {
              actor: e.actor,
              queued: true,
              paused: true,
              scope: globalPause ? 'global' : 'actor',
            },
          };
        }
        return e;
      });
      drainPendingInterveneIdsToFirstSpawn(next, filtered);
      return { state: next, effects: filtered };
    }
  }

  drainPendingInterveneIdsToFirstSpawn(next, effects);
  return { state: next, effects };
}

/**
 * PR-Prune-3 — anti-deception sanitization for judge.score / verify.result.
 * Pure helper, no state mutation. Returns the (possibly-corrected) scores
 * plus an optional `audit` append-effect that the caller pushes when
 * violations fire. The verifier's raw output stays in transcript regardless;
 * the audit event is the canonical anti-deception trail.
 *
 * Only swaps to sanitized scores when violations actually fired — the
 * validator unconditionally recomputes aggregate from D1–D6 dims, which
 * would zero-out a verifier-supplied aggregate that didn't ship per-dim
 * breakdowns. Keeping the original output when there's nothing to correct
 * preserves the verifier's intent on clean events.
 */
function sanitizeJudgeScore(
  event: Message,
  state: CrumbState,
): {
  sanitized: Scores;
  auditEffect: Effect | null;
  verdict: Verdict | null;
  aggregate: number;
} {
  const audit = checkAntiDeception({
    judgeScore: event,
    qaResult: state.last_qa_result,
    builderProvider: state.last_builder_provider,
    researchVideoEvidenceIds: state.research_video_evidence_ids,
    // PR-OptB-ResearchPlan (2026-05-06) — Rule 11 (research_plan_violation)
    // forwards the locked plan + the latest step.research's flattened
    // evidence_refs so the validator can enforce evidence_refs ⊆ plan
    // sources. Both fall back to undefined for text-only sessions where
    // no plan was emitted, in which case Rule 11 is silently skipped.
    researchPlan: state.task_ledger.research_plan ?? null,
    researchEvidenceRefsCited: state.last_research_evidence_refs_cited,
  });
  const useSanitized = audit.violations.length > 0;
  const sanitized: Scores = useSanitized ? audit.scores : (event.scores ?? {});
  const verdict = (sanitized.verdict ?? null) as Verdict | null;
  const aggregate = sanitized.aggregate ?? event.scores?.aggregate ?? 0;

  const auditEffect: Effect | null = useSanitized
    ? {
        type: 'append',
        message: {
          // C3 — use state.session_id as the canonical source for all reducer-
          // synthesized append effects. event.session_id and state.session_id
          // are equal in single-session operation but state-derived form is
          // the invariant we want to anchor on (see coordinator §"Hub-Ledger-
          // Spoke" — state is the single source of truth, events flow through).
          session_id: state.session_id,
          from: 'validator',
          kind: 'audit',
          parent_event_id: event.id,
          body: audit.violations.join(', '),
          data: {
            violations: audit.violations,
            corrected_verdict: sanitized.verdict ?? null,
            corrected_aggregate: sanitized.aggregate ?? null,
          },
          metadata: {
            deterministic: true,
            tool: 'anti-deception@v1',
            audit_violations: audit.violations,
          },
        },
      }
    : null;

  return { sanitized, auditEffect, verdict, aggregate };
}

/**
 * PR-Prune-3 — verdict-based routing for judge.score / verify.result.
 * Mutates `next` (sets next.done, next.progress_ledger.next_speaker,
 * next.progress_ledger.adapter_override, next.task_ledger.facts) and returns
 * the effects to push. Caller appends in order.
 *
 * Routing matrix (PR-Prune-2 + PR-Prune-3):
 *   PASS                                       → done(verdict_pass)
 *   PARTIAL                                    → hook(partial)
 *   FAIL/REJECT + builder OPEN + swap exhausted → done(builder_circuit_open)
 *   FAIL/REJECT + builder OPEN + swap available → adapter swap to claude-local + respawn builder
 *   FAIL/REJECT + builder CLOSED + Critical    → rollback(planner-lead) [spec needs change]
 *   FAIL/REJECT + builder CLOSED + Important/Minor → spawn(builder) w/ sandwich_append
 *
 * The verifier MAY hint at a deviation type via judge.score
 * data.deviation.type ∈ {Critical, Important, Minor}, mirroring the
 * code-review-protocol.md taxonomy. When omitted, we default to Important
 * (respawn builder) — the prior behavior of always going to planner-lead
 * overspecified the fix and burned a full plan-cycle for trivial issues
 * like "missing entry redirector".
 */
function routeOnVerdict(
  next: CrumbState,
  event: Message,
  sanitized: Scores,
  verdict: Verdict,
  aggregate: number,
): Effect[] {
  if (verdict === 'PASS') {
    next.done = true;
    return [{ type: 'done', reason: 'verdict_pass' }];
  }
  if (verdict === 'PARTIAL') {
    return [
      {
        type: 'hook',
        kind: 'partial',
        body: 'Verifier returned PARTIAL — please confirm or veto',
        data: { aggregate, scores: sanitized },
      },
    ];
  }
  if (verdict !== 'FAIL' && verdict !== 'REJECT') return [];

  const eng = next.progress_ledger.circuit_breaker['builder'];
  if (eng?.state === 'OPEN') {
    if (next.progress_ledger.adapter_override['builder'] === 'claude-local') {
      next.done = true;
      next.budget_exhausted = true;
      return [{ type: 'done', reason: 'builder_circuit_open' }];
    }
    next.progress_ledger.adapter_override['builder'] = 'claude-local';
    next.progress_ledger.next_speaker = 'builder';
    return [
      {
        type: 'append',
        message: {
          session_id: next.session_id,
          from: 'system',
          parent_event_id: event.id,
          kind: 'audit',
          body: `adapter_swapped — builder circuit OPEN (${eng.consecutive_failures} consecutive failures), swapping adapter to claude-local`,
          data: {
            event: 'adapter_swapped',
            actor: 'builder',
            reason: 'builder_circuit_open',
            consecutive_failures: eng.consecutive_failures,
            last_failure_id: eng.last_failure_id,
            new_adapter: 'claude-local',
          },
          metadata: { deterministic: true, tool: 'reducer-adapter-swap@v1' },
        },
      },
      {
        type: 'spawn',
        actor: 'builder',
        adapter: 'claude-local',
        sandwich_appends: collectSandwichAppends(next, 'builder'),
      },
    ];
  }

  // PR-G2 — deviation-typed routing.
  const deviation = ((event.scores as { deviation?: { type?: string } } | undefined)?.deviation
    ?.type ?? 'Important') as 'Critical' | 'Important' | 'Minor';
  const feedback = sanitized.feedback ?? event.scores?.feedback ?? 'verify failed';
  if (deviation === 'Critical') {
    next.progress_ledger.next_speaker = 'planner-lead';
    return [{ type: 'rollback', to: 'planner-lead', feedback }];
  }
  // Important / Minor → respawn original builder with verifier feedback
  // injected as a one-shot sandwich_append. Avoids a full plan cycle for
  // tightly-scoped fixes (e.g. "add entry redirector", observed in session
  // 01KQNEYQT53P5JFGD0944NBZ9D).
  const suggested = (event.scores as { suggested_change?: string } | undefined)?.suggested_change;
  const appendBody =
    `Verifier feedback (${deviation}): ${feedback}` +
    (suggested ? `\n\nSuggested change:\n${suggested}` : '');
  next.task_ledger.facts.push({
    source_id: event.id,
    text: appendBody,
    category: 'sandwich_append',
    target_actor: 'builder',
  });
  next.progress_ledger.next_speaker = 'builder';
  return [
    {
      type: 'spawn',
      actor: 'builder',
      adapter: pickAdapter(next, 'builder'),
      sandwich_appends: collectSandwichAppends(next, 'builder'),
    },
  ];
}

/**
 * PR-Prune-4 — typed extraction of user.intervene `event.data` payload.
 *
 * `data` mixes 6 independent verbs (target_actor / goto / swap / reset_circuit /
 * sandwich_append / cancel) — the inbox parser's grammar is an OR-of-flags, not
 * an XOR. Centralizing the cast keeps the helpers below from re-asserting the
 * shape and gives a single place to add validation if needed later.
 *
 * See [[bagelcode-system-architecture-v0.1]] §11 for the user.* event surface
 * and src/inbox/parser.ts for the grammar that fills these fields.
 */
interface InterveneData {
  target_actor?: Actor;
  goto?: Actor;
  swap?: { from: Actor; to: string };
  reset_circuit?: Actor | true;
  sandwich_append?: string;
  cancel?: Actor | 'all';
}

function parseInterveneData(event: Message): InterveneData {
  return (event.data ?? {}) as InterveneData;
}

/**
 * PR-Prune-4 — pure state mutations for user.intervene. No effects emitted;
 * caller appends those via routeIntervene(). Each branch is independent
 * (data is OR-of-flags, not XOR), so the user can pause+swap+reset in one
 * intervention.
 *
 *   1. Always: record the intervention as a constraint fact (tagged with
 *      target_actor when given) so future spawns see it.
 *   2. Optional `sandwich_append` (G4): persistent append fact pulled by
 *      every subsequent matching spawn (target_actor scopes; absent = all).
 *   3. Optional `swap` (G6, Paperclip-style): adapter_override entry.
 *   4. Optional `reset_circuit` (G6): clear circuit_breaker for the named
 *      actor, or all entries when set to `true`.
 */
function applyInterveneMutations(next: CrumbState, event: Message, data: InterveneData): void {
  next.task_ledger.facts.push({
    source_id: event.id,
    text: data.target_actor
      ? `user intervene @${data.target_actor}: ${event.body ?? ''}`
      : `user intervene: ${event.body ?? ''}`,
    category: 'constraint',
  });
  if (data.sandwich_append) {
    next.task_ledger.facts.push({
      source_id: event.id,
      text: data.sandwich_append,
      category: 'sandwich_append',
      target_actor: data.target_actor,
    });
  }
  if (data.swap) {
    next.progress_ledger.adapter_override = {
      ...next.progress_ledger.adapter_override,
      [data.swap.from]: data.swap.to,
    };
  }
  if (data.reset_circuit) {
    const cb = { ...next.progress_ledger.circuit_breaker };
    if (data.reset_circuit === true) {
      for (const key of Object.keys(cb) as Actor[]) delete cb[key];
    } else {
      delete cb[data.reset_circuit];
    }
    next.progress_ledger.circuit_breaker = cb;
  }
}

/**
 * v0.5 PR-Inbox-Console — Tier 3 drain. Attach the buffered pending
 * `user.*` event ids to the first spawn effect in this reduction's
 * outputs and clear the buffer. Done at the END so a single user input
 * that cascades into multiple spawns gets credit on the first one only —
 * keeps the inbox UI grouping unambiguous (one user line owns one
 * subsequent actor turn). The dispatcher forwards the list via env var
 * to the adapter; `crumb event`'s stampEnvMetadata stamps every emission
 * during that spawn with `metadata.consumed_intervene_ids`.
 */
function drainPendingInterveneIdsToFirstSpawn(state: CrumbState, effects: Effect[]): void {
  if (state.progress_ledger.pending_intervene_ids.length === 0) return;
  const firstSpawn = effects.find((e): e is Effect & { type: 'spawn' } => e.type === 'spawn');
  if (!firstSpawn) return;
  firstSpawn.consumed_intervene_ids = [...state.progress_ledger.pending_intervene_ids];
  state.progress_ledger.pending_intervene_ids = [];
}

/**
 * v0.5 PR-Inbox-Console — deterministic ack body for the `kind=ack` event the
 * reducer emits for every user.* input. Studio inbox panel renders this verbatim
 * under the user's line as the Tier 1 immediate response. Body MUST be derivable
 * purely from the event itself (no state) so replays are deterministic.
 */
function ackBodyFor(event: Message): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const actor = typeof data.target_actor === 'string' ? `@${data.target_actor}` : '';
  switch (event.kind) {
    case 'user.pause': {
      const a = typeof data.actor === 'string' ? `@${data.actor}` : 'globally';
      return `paused ${a}`;
    }
    case 'user.resume': {
      const a = typeof data.actor === 'string' ? `@${data.actor}` : 'globally';
      return `resumed ${a}`;
    }
    case 'user.approve':
      return 'approved';
    case 'user.veto':
      return `vetoed${typeof data.target_msg_id === 'string' ? ` ${data.target_msg_id}` : ''}`;
    case 'user.intervene': {
      if (typeof data.goto === 'string') return `goto ${data.goto}`;
      if (
        data.swap &&
        typeof (data.swap as Record<string, unknown>).from === 'string' &&
        typeof (data.swap as Record<string, unknown>).to === 'string'
      ) {
        const s = data.swap as { from: string; to: string };
        return `swapped ${s.from} → ${s.to}`;
      }
      if (typeof data.reset_circuit === 'string') return `reset circuit for ${data.reset_circuit}`;
      if (data.reset_circuit === true) return 'reset all circuits';
      if (typeof data.cancel === 'string')
        return `cancelled ${data.cancel === 'all' ? 'all spawns' : `@${data.cancel}`}`;
      if (typeof data.sandwich_append === 'string') {
        return `appended to next${actor ? ` ${actor}` : ''} spawn`;
      }
      return `intervene queued${actor ? ` for ${actor}` : ''}`;
    }
    default:
      return event.kind;
  }
}

/**
 * PR-Prune-4 — verb-emitting effects for user.intervene. Mutates next when
 * spawning (sets next_speaker). Returns Effect[]; caller appends in order.
 *
 *   1. data.cancel: emits cancel_spawn effect (per-actor or 'all'). Live
 *      dispatcher fires the AbortController → SIGTERM. Lossy: kills mid-edit,
 *      partial artifacts left as-is. Cooperative-checkpoint default stays —
 *      the lossy kill is opt-in via /cancel verb (frontier consensus per
 *      bagelcode-nl-intervention-12-systems-2026-05-02 §12-system survey).
 *   2. data.goto: force routing decision (LangGraph Command(goto)). Bypasses
 *      last_active_actor heuristics. Skips user/system/coordinator/validator
 *      (non-spawnable actors).
 *   3. PR-G7-A `@<actor> body` shorthand: target_actor + body + no other ops
 *      → spawn that actor with the body as kickoff prompt. Required because
 *      previously this only recorded a fact and the user expected the actor
 *      to wake up (real footgun in 01KQNAK1CXTBDEBX2WP2QQK891 inbox — 5 of 6
 *      lines wasted). Skipped when paused or when the target is in the
 *      paused_actors set.
 *
 * goto and the @actor shorthand are mutually exclusive (else-if): goto is
 * the explicit spawn verb; the @actor shorthand only fires as the fallback
 * when no other state-changing flag accompanies the target_actor tag.
 */
function routeIntervene(next: CrumbState, event: Message, data: InterveneData): Effect[] {
  const out: Effect[] = [];
  if (data.cancel) {
    out.push({
      type: 'cancel_spawn',
      actor: data.cancel,
      reason: event.body ? `user-requested cancel: ${event.body}` : 'user-requested cancel',
    });
  }
  if (
    data.goto &&
    data.goto !== 'user' &&
    data.goto !== 'system' &&
    data.goto !== 'coordinator' &&
    data.goto !== 'validator'
  ) {
    next.progress_ledger.next_speaker = data.goto;
    const gotoVideoRefs = videoRefsForSpawn(next, data.goto);
    out.push({
      type: 'spawn',
      actor: data.goto,
      adapter: pickAdapter(next, data.goto as 'planner-lead' | 'builder' | 'verifier'),
      prompt: event.body,
      sandwich_appends: collectSandwichAppends(next, data.goto),
      ...(gotoVideoRefs ? { video_refs: gotoVideoRefs } : {}),
    });
  } else if (
    data.target_actor &&
    !data.swap &&
    !data.reset_circuit &&
    !data.sandwich_append &&
    data.target_actor !== 'user' &&
    data.target_actor !== 'system' &&
    data.target_actor !== 'coordinator' &&
    data.target_actor !== 'validator' &&
    event.body &&
    event.body.trim().length > 0 &&
    !next.progress_ledger.paused &&
    !next.progress_ledger.paused_actors.includes(data.target_actor)
  ) {
    next.progress_ledger.next_speaker = data.target_actor;
    const targetVideoRefs = videoRefsForSpawn(next, data.target_actor);
    out.push({
      type: 'spawn',
      actor: data.target_actor,
      adapter: pickAdapter(next, data.target_actor as 'planner-lead' | 'builder' | 'verifier'),
      prompt: event.body,
      sandwich_appends: collectSandwichAppends(next, data.target_actor),
      ...(targetVideoRefs ? { video_refs: targetVideoRefs } : {}),
    });
  }
  return out;
}

/**
 * v0.2.0 G4 — collect sandwich_append facts that apply to a given actor.
 * Returns the list of {source_id, text} pairs the dispatcher should concat
 * onto the actor's sandwich (after the file-based local override, if any).
 */
function collectSandwichAppends(
  state: CrumbState,
  actor: Actor,
): { source_id: string; text: string }[] {
  const fromFacts = state.task_ledger.facts
    .filter(
      (f) => f.category === 'sandwich_append' && (!f.target_actor || f.target_actor === actor),
    )
    .map((f) => ({ source_id: f.source_id, text: f.text }));

  // Auto-debt resolver — when the reducer can detect the actor came back
  // mid-Phase-B (e.g. step.design emitted but no `kind=spec` written
  // and no `kind=handoff.requested` to builder), inject a focused
  // sandwich_append telling the actor exactly what to finalize.
  // Without this, resumed planner-lead spawns just do Read/Bash/thinking
  // and exit with no narrative emit, tripping stuck_count → pause.
  const debt = autoNarrativeDebt(state, actor);
  if (debt) {
    fromFacts.push({ source_id: 'reducer:auto-narrative-debt', text: debt });
  }
  return fromFacts;
}

/**
 * Detect "narrative debt" for the actor we're about to spawn — situations
 * where the reducer's flags show partial progress but the required emit
 * hasn't happened. Returns a focused sandwich_append (or null).
 *
 * Currently covers the planner-lead Phase B finalize pattern (the most
 * common stall the operator hits on `crumb resume`).
 */
function autoNarrativeDebt(state: CrumbState, actor: Actor): string | null {
  if (actor !== 'planner-lead') return null;
  const p = state.progress_ledger;
  if (!p.phase_b_step_design_seen) return null;
  if (p.phase_b_spec_seen && p.phase_b_handoff_to_builder_seen) return null;

  return [
    'AUTO-DEBT (reducer-detected): Phase B finalize is overdue.',
    p.phase_b_spec_seen
      ? 'You already wrote spec.md but never handed off — emit `kind=handoff.requested` with `data.to="builder"` and a summary in `body`.'
      : 'Your previous spawn emitted `kind=step.design` but never wrote `artifacts/spec.md` or `artifacts/DESIGN.md`. Finalize now:',
    p.phase_b_spec_seen
      ? null
      : '  1. `Write` `artifacts/spec.md` (acceptance criteria + rule book; emit `kind=spec` with the full body inline).',
    p.phase_b_spec_seen
      ? null
      : '  2. `Write` `artifacts/DESIGN.md` (color palette + mechanics + motion timing; reference §5 of game-design.md).',
    p.phase_b_handoff_to_builder_seen
      ? null
      : `  ${p.phase_b_spec_seen ? '1' : '3'}. Emit \`kind=handoff.requested\` with \`data.to="builder"\` so the dispatcher spawns the builder.`,
    'Do NOT loop on Read/Bash diagnostics — the reducer already saw step.design; trust it and finalize.',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * PR-VideoFlow — return `state.goal_video_refs` only when this spawn targets
 * the researcher actor on a video session. Used by every spawn-effect builder
 * site to populate `SpawnEffect.video_refs` uniformly. Returns undefined for
 * non-researcher spawns and for the text-only research path.
 */
function videoRefsForSpawn(state: CrumbState, actor: string): string[] | undefined {
  if (actor !== 'researcher') return undefined;
  if (!state.goal_has_video_refs) return undefined;
  if (state.goal_video_refs.length === 0) return undefined;
  return state.goal_video_refs;
}

function pickAdapter(
  state: CrumbState,
  actor: 'builder' | 'verifier' | 'planner-lead' | 'researcher',
): string {
  const override = state.progress_ledger.adapter_override[actor];
  if (override) return override;
  if (actor === 'builder') {
    // PR-Prune-2: when circuit OPENs the FAIL handler sets
    // adapter_override.builder='claude-local', so the override branch above
    // already handles the swap. This defensive check covers the rare case
    // where state is restored mid-flight with circuit OPEN but no override.
    const eng = state.progress_ledger.circuit_breaker['builder'];
    if (eng?.state === 'OPEN') return 'claude-local';
    // PR-SentinelExtend (2026-05-07) — return FOLLOW_BINDING_ADAPTER instead
    // of the concrete `'codex-local'` default so the dispatcher resolves
    // against the user's binding (preset / .crumb/config.toml / --bind /
    // ambient) without falsely flagging substitution. Pre-PR builder spawns
    // with `[actors.builder] harness="claude-code"` config got silently
    // swapped to codex-local with adapter_substituted=true, then failed
    // hard on Codex prolite accounts (gpt-5.5-codex not allowed) — see
    // session 01KQYX8VPWXX7G5CZ2SYTFGJVK incident report. The circuit-OPEN
    // override above keeps the existing escalate-to-claude-local recovery
    // path intact (still a real substitution, marked accordingly).
    return FOLLOW_BINDING_ADAPTER;
  }
  if (actor === 'verifier') {
    // PR-SentinelExtend (2026-05-07) — same fix as builder. Pre-PR every
    // verifier spawn forced `'claude-local'`, overriding any explicit
    // `[actors.verifier] harness="gemini-cli"` binding the user set via
    // `--bind` or .crumb/config.toml for cross-vendor verifier (multimodal
    // screenshot grading). The dispatcher's substitution gate then swapped
    // to claude-local with adapter_substituted=true → cross-provider
    // self-bias mitigation defeated. Return sentinel; dispatcher resolves
    // against binding.
    return FOLLOW_BINDING_ADAPTER;
  }
  if (actor === 'researcher') {
    // PR-VideoFlow-Round3 (2026-05-05): two-stage routing — video extraction
    // and text synthesis are BOTH required when video_refs are present, not
    // either-or.
    //
    // Stage 1 (video-extraction, gemini-sdk forced): video_refs present +
    //   zero step.research.video events emitted yet → SDK adapter. Writes
    //   step.research.video × N + handoff.requested(to=researcher). The
    //   SDK is the ONLY honest path for YouTube Part construction so this
    //   leg ignores user binding (gemini-cli has no video pipeline) — the
    //   substitution stamp is correct here: user intended their binding,
    //   actual ran on gemini-sdk for video grounding.
    //
    // Stage 2 (text-synthesis, follow binding): video_refs present BUT
    //   video evidence already captured (research_video_evidence_ids
    //   .length > 0), OR no video_refs at all. PR-ResearcherStage2Binding
    //   (2026-05-06) — return FOLLOW_BINDING_ADAPTER instead of a concrete
    //   default. Pre-fix the reducer returned 'claude-local' which the
    //   dispatcher's substitution gate then overrode against any non-claude
    //   binding (e.g. researcher=gemini-cli got swapped to claude-local
    //   with adapter_substituted=true), silently ignoring user intent.
    //   The sentinel lets the dispatcher resolve to binding (preset /
    //   .crumb/config.toml / --bind / ambient) without falsely flagging
    //   substitution.
    if (state.goal_has_video_refs && state.research_video_evidence_ids.length === 0) {
      return 'gemini-sdk';
    }
    return FOLLOW_BINDING_ADAPTER;
  }
  // PR-SentinelExtend (2026-05-07) — catch-all (currently planner-lead /
  // coordinator) also defers to binding. Pre-PR `'claude-local'` was
  // returned, which the dispatcher would then swap against any non-claude
  // planner-lead binding (e.g. preset.actors.planner-lead.harness='codex')
  // — same silent-override pattern as builder/verifier above.
  return FOLLOW_BINDING_ADAPTER;
}

/**
 * PR-OptB-ResearchPlan (2026-05-06) — render the immutable plan into a
 * sandwich_append block that researcher Stage 2 inline-reads. The text is
 * deliberately verbose with the "## Locked research plan" marker so the
 * researcher.md "Plan execution mode" § can scan for it deterministically.
 *
 * Why hand-render instead of YAML.stringify: zero new dependencies (avoids
 * pulling js-yaml into the reducer's pure path) and the format is small
 * enough to template-literal directly. Also keeps the generated text
 * stable for replay determinism.
 */
function buildResearchPlanSandwichAppend(plan: ResearchPlan): string {
  const websearchLines = plan.web_searches
    .map((s, i) => `  ${i + 1}. domain=${s.domain} query="${s.query}" max_hits=${s.max_hits}`)
    .join('\n');
  const wikiLines = plan.wiki_reads.map((p, i) => `  ${i + 1}. ${p}`).join('\n');
  return [
    '',
    '## Locked research plan (Phase 1.5 output)',
    '',
    `**plan_id**: ${plan.plan_id}`,
    `**named_game**: ${plan.named_game ?? '(none — generic genre research)'}`,
    plan.named_game_evidence_ref
      ? `**named_game_evidence_ref**: ${plan.named_game_evidence_ref}`
      : '',
    '',
    '**web_searches** (allow-list — researcher Stage 2 may issue ONLY these):',
    websearchLines || '  (empty)',
    '',
    '**wiki_reads** (allow-list — researcher Stage 2 may inline-read ONLY these):',
    wikiLines || '  (empty)',
    '',
    '**stop_when**:',
    `  reference_games: ${plan.stop_when.reference_games}`,
    `  design_lessons: ${plan.stop_when.design_lessons}`,
    `  evidence_refs_per_lesson: ${plan.stop_when.evidence_refs_per_lesson}`,
    `  named_game_weight_in_first_ref: ${plan.stop_when.named_game_weight_in_first_ref}`,
    '',
    '**budget**:',
    `  max_total_searches: ${plan.budget.max_total_searches}`,
    `  max_total_reads: ${plan.budget.max_total_reads}`,
    '',
    '**You MUST execute ONLY this plan.** Anti-deception Rule 11:',
    '`step.research.evidence_refs` containing sources outside this allow-list',
    '(web_searches domains / wiki_reads paths / step.research.video event ids',
    'from Stage 1) → D5=0 enforced + audit emit. See researcher.md "Plan',
    'execution mode" § for the 5 enforcement rules.',
    '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function shouldAdaptiveStop(history: { aggregate: number }[]): boolean {
  if (history.length < 2) return false;
  const last2 = history.slice(-2).map((h) => h.aggregate);
  const variance = Math.abs(last2[0] - last2[1]);
  return variance < ADAPTIVE_STOP_VARIANCE;
}
