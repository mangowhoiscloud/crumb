/**
 * Live dispatcher — executes effects emitted by the reducer.
 * Spawn effects start a subprocess via the adapter registry.
 * Append effects flow back through the TranscriptWriter.
 */

import { resolve } from 'node:path';
import { existsSync, createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import type { Effect, SpawnEffect } from '../effects/types.js';
import { FOLLOW_BINDING_ADAPTER } from '../effects/types.js';
import type { Actor, Provider } from '../protocol/types.js';
import type { TranscriptWriter } from '../transcript/writer.js';
import type { AdapterRegistry, SpawnResult } from '../adapters/types.js';
import { runQaCheckEffect } from './qa-runner.js';
import type { ActorBinding, Harness, PresetSpec } from './preset-loader.js';
import { HARNESS_DEFAULT_MODEL } from './preset-loader.js';
import { probeAdapter } from '../helpers/adapter-health.js';
import { checkCodexModelCompat, probeCodexPlan } from '../helpers/codex-auth.js';

/**
 * v0.2.0 budget guardrail (autoresearch P3): an individual spawn cannot run
 * longer than this. The dispatcher AbortController fires SIGTERM via the
 * adapter's signal handler and the spawn is recorded as kind=error so the
 * reducer's circuit_breaker trips. Wiki: bagelcode-budget-guardrails.md
 * §"per_spawn_timeout".
 *
 * v0.3.1: split into wall-clock ceiling + idle timeout. The previous single
 * 5-min wall-clock timer killed actors that were actively producing tokens
 * (planner-lead Phase B session 01KQMR4Y, builder for multi-file envelopes).
 * Idle-timeout fires only on genuine stalls (no stdout for N seconds) while
 * the wall-clock remains as a hard ceiling.
 */
// v0.4.1 raised: builder Reba Berserker (multi-file 18-file PWA) ran 10m48s
// exit=0; long Phaser scene generation can pause >90s on a single thinking
// step. New per-spawn ceiling 30min, idle 5min — still kills genuine hangs
// but tolerates long-context working spawns.
const PER_SPAWN_TIMEOUT_MS = Number(process.env.CRUMB_PER_SPAWN_TIMEOUT_MS) || 30 * 60 * 1000; // 30 min hard ceiling
const PER_SPAWN_IDLE_TIMEOUT_MS = Number(process.env.CRUMB_PER_SPAWN_IDLE_MS) || 5 * 60 * 1000; // 5 min idle

/**
 * v0.4.2 — in-memory registry of currently-running spawns, keyed by actor.
 * Populated when `dispatch({type:'spawn'})` enters the adapter call and
 * cleared in the `finally` block after spawn settles. Read by
 * `case 'cancel_spawn'` to fire SIGTERM via `controller.abort()`.
 *
 * Not durable — process-local. The transcript-side audit trail (the
 * `kind=user.intervene data.cancel=<actor>` line plus the resulting
 * `kind=note` "spawn cancelled" line emitted from the cancel_spawn effect)
 * is the durable record.
 */
const activeSpawns = new Map<Actor, AbortController>();

/**
 * Per-actor sub-2-second exit-1 streak — claude-code's `~/.claude.json`
 * concurrent-write race (multi-cmux pane + Crumb actor spawns) makes the
 * spawned `claude` binary fail in <1s with exit 1 while the JSON is
 * being auto-restored. The race resolves itself in 1-2 seconds; we just
 * need to NOT immediately respawn into the same race window.
 *
 * 2+ consecutive sub-2s exit-1 spawns of the same actor within 60s →
 * cool-off 30 s before the next spawn + emit a system note so the
 * operator (and Studio HealthBadge) sees what's happening.
 */
interface ShortFailureRecord {
  count: number;
  lastTs: number;
}
const shortFailureStreak = new Map<Actor, ShortFailureRecord>();
const COOLOFF_THRESHOLD = 2;
const COOLOFF_WINDOW_MS = 60_000;
const COOLOFF_SLEEP_MS = 30_000;
const SHORT_FAILURE_MS = 2_000;

export interface DispatcherDeps {
  writer: TranscriptWriter;
  registry: AdapterRegistry;
  sessionId: string;
  sessionDir: string;
  transcriptPath: string;
  /** Path to repo root — used to resolve agents/<actor>.md sandwiches. */
  repoRoot: string;
  /**
   * Optional preset binding. When present, preset.actors[<actor>] overrides both
   * `effect.adapter` (via harness→adapter mapping) and the default sandwich path.
   * Actors not declared in the preset fall back to `effect.adapter` + ACTOR_TO_SANDWICH.
   */
  preset?: PresetSpec;
  /**
   * Per-harness enabled flag from .crumb/config.toml [providers.*].
   * When binding.harness maps to a disabled provider, dispatcher falls back to
   * the claude-local adapter (Anthropic ambient) and emits kind=note explaining the substitution.
   */
  providersEnabled?: Record<string, boolean>;
  /** Bridge: hook effects surface as user prompts (TUI/CLI). */
  onHook?: (kind: string, body: string, data?: Record<string, unknown>) => Promise<void>;
  /**
   * Per-spawn wall-clock timeout override (ms). Defaults to PER_SPAWN_TIMEOUT_MS
   * (15 min). Tests pass small values (e.g. 50ms) to exercise the abort path
   * without waiting for the production budget.
   */
  perSpawnTimeoutMs?: number;
  /**
   * Per-spawn idle-timeout override (ms). When the adapter calls
   * `req.onStdoutActivity()` the timer resets; if no activity is reported for
   * this long the dispatcher aborts the spawn. Defaults to
   * PER_SPAWN_IDLE_TIMEOUT_MS (90 s). Adapters that don't surface activity
   * effectively fall back to wall-clock-only behavior.
   */
  perSpawnIdleTimeoutMs?: number;
}

const ACTOR_TO_SANDWICH: Partial<Record<Actor, string>> = {
  'planner-lead': 'agents/planner-lead.md',
  builder: 'agents/builder.md',
  verifier: 'agents/verifier.md',
  coordinator: 'agents/coordinator.md',
  // v0.3.1 fix: missing researcher entry caused baseSandwichPath to fall back
  // to '' → resolve(repoRoot, '') = repoRoot (a directory) → readFile threw
  // EISDIR when the no-video researcher path routed through claude-local.
  // Stack trace from session 01KQMGNW: assembleSandwich → readFileHandle EISDIR.
  researcher: 'agents/researcher.md',
};

/**
 * Harness → adapter id mapping for preset bindings. PR-VideoFlow-Round2
 * (2026-05-05) re-introduced the gemini-sdk adapter scoped to YouTube video
 * Part construction — gemini-cli has no video pipeline (issue #1691
 * unimplemented; urlContext excludes YouTube), so the SDK is the only path
 * that produces grounded D5 evidence. Non-video researcher and verifier still
 * route through gemini-cli (gemini-local) — the SDK adapter is purpose-built
 * for video Part construction only, not general-purpose.
 */
const HARNESS_TO_ADAPTER: Record<Harness, string> = {
  'claude-code': 'claude-local',
  codex: 'codex-local',
  'gemini-cli': 'gemini-local',
  'gemini-sdk': 'gemini-sdk',
  'anthropic-sdk': 'claude-local',
  'openai-sdk': 'codex-local',
  'google-sdk': 'gemini-local',
  mock: 'mock',
  none: 'mock',
};

/**
 * Adapter id → primary harness mapping. HARNESS_TO_ADAPTER is N:1
 * (anthropic-sdk + claude-code → claude-local; openai-sdk + codex →
 * codex-local; google-sdk + gemini-cli → gemini-local; none + mock →
 * mock), so the natural reverse is ambiguous. This table picks the
 * "local CLI" harness as the canonical reverse — that's what the
 * dispatcher actually spawned and what AGENTS.md treats as primary.
 *
 * PR-Tier2-Drift-Consolidation (2026-05-06) — added when
 * `inferBindingFromAdapter`'s switch was deduplicated against
 * `HARNESS_DEFAULT_MODEL`. The 5 keys here mirror HARNESS_TO_ADAPTER's
 * 5 distinct adapter ids; if a new adapter is registered, both tables
 * must gain an entry (TypeScript exhaustiveness check on `inferBinding-
 * FromAdapter`'s callers will surface the gap on next typecheck).
 */
const ADAPTER_PRIMARY_HARNESS: Record<string, Harness> = {
  'claude-local': 'claude-code',
  'codex-local': 'codex',
  'gemini-local': 'gemini-cli',
  'gemini-sdk': 'gemini-sdk',
  mock: 'mock',
};

/**
 * Adapter id → (harness, provider, model) fallback used when no preset
 * binding is active for an actor. Without this, ambient sessions
 * (no `--preset`) landed agent.wake / agent.stop events without
 * harness/provider/model fields, breaking the studio's Provider Mix +
 * cross-provider banner + actor health "primary provider" column.
 * Mirrors AGENTS.md §Must: "Every emitted message sets metadata.harness
 * + metadata.provider + metadata.model per the active preset binding"
 * — when there's no preset, the adapter id is the ground truth.
 *
 * PR-Tier2-Drift-Consolidation (2026-05-06) — derived from
 * `ADAPTER_PRIMARY_HARNESS` × `HARNESS_DEFAULT_MODEL` (imported from
 * `preset-loader.ts`) so the (provider, model) values track a single
 * SoT. Pre-PR this body had a 5-case switch with hardcoded provider +
 * model strings that drifted from preset-loader's table whenever
 * either side was edited without the other.
 */
function inferBindingFromAdapter(
  adapterId: string,
): { harness: Harness; provider: Provider; model: string } | null {
  const harness = ADAPTER_PRIMARY_HARNESS[adapterId];
  if (!harness) return null;
  const def = HARNESS_DEFAULT_MODEL[harness];
  return { harness, provider: def.provider, model: def.model };
}

/**
 * Resolved (harness, provider, model, intendedModel, effort) tuple for a
 * single spawn — single source of truth replacing 5 open-coded variants
 * scattered across `case 'spawn'` (pre-spawn `dispatch.spawn` note,
 * `agent.wake`, `adapter.spawn()` call args, the `onProgress` `tool.call`
 * closure, and `agent.stop`). Each variant was open-coding the same
 * `adapterSubstituted ? fallback : (binding ?? fallback)` pattern with
 * subtle drift; PR-LeakAudit-O1/O2/O4/O6/O7/O8 + PR-SubstitutionStamp +
 * PR-SubstitutionEnv each had to patch 4 of 5 sites identically. PR-Resolve
 * SpawnBinding (2026-05-06) collapses them.
 *
 * Truth rule: when the dispatcher swapped the configured adapter
 * (e.g. gemini-sdk → claude-local because GEMINI_API_KEY missing), the
 * *actual* spawn runs on the substituted adapter's defaults — emit those as
 * harness/provider/model and preserve the user's intent in `intendedModel`.
 * When NOT substituted, the binding wins (with the inferred fallback as a
 * last resort for ambient mode where no preset declared this actor).
 *
 * Frontier alignment: matches OTel GenAI Semantic Conventions
 * (`gen_ai.request.model` = configured intent vs `gen_ai.response.model` =
 * actual model — disclosure of both is REQUIRED for cost attribution +
 * cross-provider comparison). Studio NodeInspector / scorer / OTel exporter
 * all expect this triple to be coherent on every event.
 */
interface ResolvedSpawnBinding {
  harness?: Harness;
  provider?: Provider;
  model?: string;
  /** User's configured model when the adapter was substituted; null otherwise. */
  intendedModel: string | null;
  effort?: 'low' | 'med' | 'high';
  adapterSubstituted: boolean;
  intendedAdapterId: string;
}

function resolveSpawnBinding(args: {
  binding: ActorBinding | undefined;
  adapterId: string;
  intendedAdapterId: string;
  adapterSubstituted: boolean;
}): ResolvedSpawnBinding {
  const fallback = inferBindingFromAdapter(args.adapterId);
  const sub = args.adapterSubstituted;
  const b = args.binding;
  return {
    harness: sub ? fallback?.harness : (b?.harness ?? fallback?.harness),
    provider: sub ? fallback?.provider : (b?.provider ?? fallback?.provider),
    model: sub ? fallback?.model : (b?.model ?? fallback?.model),
    intendedModel: sub ? (b?.model ?? null) : null,
    effort: b?.effort,
    adapterSubstituted: sub,
    intendedAdapterId: args.intendedAdapterId,
  };
}

export async function dispatch(effect: Effect, deps: DispatcherDeps): Promise<void> {
  switch (effect.type) {
    case 'spawn': {
      // Preset binding: when the user has declared this actor in the active preset,
      // use the binding's sandwich + harness→adapter. Otherwise fall back to the
      // reducer-supplied effect.adapter and the default ACTOR_TO_SANDWICH mapping.
      const binding = deps.preset?.actors[effect.actor];
      // PR-SubstitutionStamp (B option) — three substitution paths flow into
      // the same metadata stamp:
      //   1. provider-activation gate (.crumb/config.toml [providers.X]
      //      enabled=false) — explicit disable.
      //   2. adapter health probe (gemini-sdk + GEMINI_API_KEY missing /
      //      codex-local + ~/.codex/auth.json missing / etc).
      //   3. reducer-level forced override (circuit-OPEN → claude-local swap,
      //      set in `src/reducer/index.ts` on builder circuit transition;
      //      gemini-sdk forced for researcher Stage 1 video Part construction).
      // For (1)+(2) the dispatcher swaps adapterId itself + sets the flag
      // below. For (3) the reducer's pickAdapter returns a concrete adapter
      // that differs from the binding; we detect the intent mismatch by
      // comparing effect.adapter to what the binding's harness would map to.
      //
      // PR-ResearcherStage2Binding (2026-05-06) — sentinel `@ambient` from
      // pickAdapter('researcher') Stage 2 means "reducer has no opinion;
      // follow binding". Resolves to binding's adapter (or claude-local if
      // no binding) WITHOUT marking substitution. Pre-fix the reducer
      // returned 'claude-local' which then triggered (3) for any non-claude
      // researcher binding (e.g. researcher=gemini-cli) → silent override
      // with adapter_substituted=true even though the user explicitly
      // chose gemini-cli.
      const expectedAdapterFromBinding = binding ? HARNESS_TO_ADAPTER[binding.harness] : null;
      const reducerDeferredToBinding = effect.adapter === FOLLOW_BINDING_ADAPTER;
      let adapterId: string;
      let intendedAdapterId: string;
      let adapterSubstituted = false;
      if (reducerDeferredToBinding) {
        // Reducer signaled "follow binding". Resolve to binding's adapter or
        // fall back to claude-local when no preset binding is active. Not a
        // substitution — this is the intended path.
        adapterId = expectedAdapterFromBinding ?? 'claude-local';
        intendedAdapterId = adapterId;
      } else {
        adapterId = expectedAdapterFromBinding ?? effect.adapter;
        intendedAdapterId = adapterId;
        // (3) — reducer-level forced override path.
        if (
          binding &&
          expectedAdapterFromBinding &&
          effect.adapter !== expectedAdapterFromBinding
        ) {
          adapterId = effect.adapter;
          adapterSubstituted = true;
        }
      }
      // Provider-activation gate (.crumb/config.toml [providers.*]):
      // if binding's harness has been disabled by the user, substitute claude-local
      // (the universal fallback) and emit kind=note so observers see the swap.
      if (binding && deps.providersEnabled && deps.providersEnabled[binding.harness] === false) {
        await deps.writer.append({
          session_id: deps.sessionId,
          from: 'system',
          kind: 'note',
          body: `provider ${binding.harness} is disabled in .crumb/config.toml — substituting claude-local for actor ${effect.actor}`,
          metadata: { deterministic: true, tool: 'provider-activation-gate@v1' },
        });
        adapterId = 'claude-local';
        adapterSubstituted = true;
      }

      // claude-code config-race cool-off: if the last 2+ spawns for
      // this actor failed in <2 s within the last minute, sleep 30 s +
      // clear the streak before re-spawning. Trying again immediately
      // just lands inside the same `~/.claude.json` corruption window.
      {
        const streak = shortFailureStreak.get(effect.actor);
        if (
          streak &&
          streak.count >= COOLOFF_THRESHOLD &&
          Date.now() - streak.lastTs < COOLOFF_WINDOW_MS
        ) {
          await deps.writer.append({
            session_id: deps.sessionId,
            from: 'system',
            kind: 'note',
            body: `cool-off ${(COOLOFF_SLEEP_MS / 1000).toFixed(0)}s — ${effect.actor} hit ${streak.count} consecutive sub-${SHORT_FAILURE_MS}ms exit-1 spawns (likely claude-code .claude.json concurrent-write race; auto-restore needs a moment)`,
            metadata: { deterministic: true, tool: 'cool-off-guard@v1' },
          });
          await new Promise((r) => setTimeout(r, COOLOFF_SLEEP_MS));
          shortFailureStreak.delete(effect.actor);
        }
      }

      // Pre-spawn adapter health probe (cached per adapter, ≤2s, no I/O on
      // happy path). Spawning a 60KB sandwich at a missing/unauthenticated
      // adapter wastes 5-15s before exit 1 and burns the circuit-breaker.
      //
      // PR-VideoFlow-Round3 (2026-05-05) — observability O13/O14:
      //   O13: silent substitution → loud kind=audit on the transcript +
      //        `metadata.adapter_substituted=true` stamp on the note. Pre-fix
      //        the substitution went out as deterministic kind=note which the
      //        Studio inbox + verifier audit summaries muted, so the user
      //        couldn't see "video research silently failed" until they read
      //        researcher's emitted self-confession (smoke 01KQVA61).
      //   O14: when CRUMB_REQUIRE_VIDEO_ADAPTER=1 AND the configured adapter
      //        is the video research path (gemini-sdk) AND it's unhealthy →
      //        terminate the session with done(video_adapter_unavailable)
      //        instead of substituting. Researcher would otherwise route to
      //        claude-local and hallucinate "video evidence" (no D5 grounding).
      //        Strict mode is opt-in so existing sessions don't break — set
      //        for video-research presets in CI / production demos.
      // Skipped when configured adapter is already claude-local (universal
      // fallback) or mock (deterministic, always healthy).
      if (adapterId !== 'claude-local' && adapterId !== 'mock') {
        const health = await probeAdapter(adapterId);
        if (!health.healthy) {
          const isVideoAdapter = adapterId === 'gemini-sdk';
          const strictVideo = isVideoAdapter && process.env.CRUMB_REQUIRE_VIDEO_ADAPTER === '1';
          if (strictVideo) {
            // O14 — strict mode: terminate the session instead of silent fallback.
            await deps.writer.append({
              session_id: deps.sessionId,
              from: 'system',
              kind: 'audit',
              body: `video_adapter_unavailable: gemini-sdk unhealthy (${health.reason}) and CRUMB_REQUIRE_VIDEO_ADAPTER=1 — terminating session instead of substituting claude-local (would hallucinate D5 video evidence).`,
              data: {
                actor: effect.actor,
                configured_adapter: adapterId,
                reason: health.reason,
                strict_mode: 'CRUMB_REQUIRE_VIDEO_ADAPTER',
                violation: 'video_adapter_unavailable',
              },
              metadata: {
                deterministic: true,
                tool: 'adapter-health-probe@v1',
                audit_violations: ['video_adapter_unavailable'],
              },
            });
            // Surface as kind=done so the loop watchdog stops the session.
            await deps.writer.append({
              session_id: deps.sessionId,
              from: 'system',
              kind: 'done',
              body: 'video_adapter_unavailable',
            });
            return;
          }
          // O13 — loud audit emit (was deterministic kind=note pre-fix).
          await deps.writer.append({
            session_id: deps.sessionId,
            from: 'system',
            kind: 'audit',
            body: `adapter ${adapterId} unhealthy (${health.reason}) — substituting claude-local for actor ${effect.actor}${
              isVideoAdapter
                ? ' (video research will run in TEXT-ONLY mode; D5 evidence_kind will be "text" not "video"; set CRUMB_REQUIRE_VIDEO_ADAPTER=1 to terminate instead of substitute)'
                : ''
            }`,
            data: {
              actor: effect.actor,
              configured_adapter: adapterId,
              substituting_adapter: 'claude-local',
              reason: health.reason,
              ...(isVideoAdapter ? { degrades_evidence_kind: 'video → text' } : {}),
            },
            metadata: {
              deterministic: true,
              tool: 'adapter-health-probe@v1',
              adapter_substituted: true,
              audit_violations: isVideoAdapter
                ? ['video_adapter_substituted_to_text_only']
                : ['adapter_substituted'],
            },
          });
          adapterId = 'claude-local';
          adapterSubstituted = true;
        }
      }

      // PR-CodexPlanGate (2026-05-07) — Codex plan-tier model gating. After
      // the binary/auth probe passes, check if the model that WILL be
      // invoked is compatible with the user's ChatGPT plan tier. ChatGPT
      // Pro Lite + free plans REJECT `gpt-5.5-codex` (and `gpt-5-codex`)
      // with a 400 invalid_request_error at spawn time:
      //   "The 'gpt-5.5-codex' model is not supported when using Codex
      //    with a ChatGPT account."
      // Pre-PR this hit the LLM spawn 3× before circuit-OPEN tripped —
      // session 01KQYX8VPWXX7G5CZ2SYTFGJVK wedged exactly this way. Now
      // we read the plan tier from `~/.codex/auth.json` (same source
      // Studio doctor.ts uses), match against a known-restriction
      // table (codex-tuned models require apikey/pro/plus/enterprise/team),
      // and substitute claude-local with a clear audit reason BEFORE
      // wasting a spawn.
      //
      // Model resolution mirrors the later `spawnModel` derivation
      // (line ~510): binding.model > inferBindingFromAdapter fallback.
      // We can't reference `spawnModel` directly because it's computed
      // after this gate in the dispatch flow.
      //
      // Skipped when adapter has already been substituted (no point
      // checking compat for the new claude-local), when no model is
      // resolvable, or when the auth probe returned no plan signal
      // (handled inside checkCodexModelCompat — null plan = ok=true).
      if (adapterId === 'codex-local' && !adapterSubstituted) {
        const probedModel = binding?.model ?? inferBindingFromAdapter('codex-local')?.model ?? null;
        if (probedModel) {
          const plan = probeCodexPlan();
          const compat = checkCodexModelCompat(probedModel, plan);
          if (!compat.ok) {
            await deps.writer.append({
              session_id: deps.sessionId,
              from: 'system',
              kind: 'audit',
              body: `codex_plan_model_incompatible: ${compat.reason} — substituting claude-local for actor ${effect.actor}.`,
              data: {
                actor: effect.actor,
                configured_adapter: adapterId,
                substituting_adapter: 'claude-local',
                configured_model: probedModel,
                detected_plan: plan,
                reason: compat.reason,
              },
              metadata: {
                deterministic: true,
                tool: 'codex-plan-gate@v1',
                adapter_substituted: true,
                audit_violations: ['codex_plan_model_incompatible'],
              },
            });
            adapterId = 'claude-local';
            adapterSubstituted = true;
          }
        }
      }
      const baseSandwichPath = effect.sandwich_path
        ? resolve(deps.repoRoot, effect.sandwich_path)
        : binding?.sandwich
          ? resolve(deps.repoRoot, binding.sandwich)
          : resolve(deps.repoRoot, ACTOR_TO_SANDWICH[effect.actor] ?? '');
      // v0.2.0 G4 — sandwich override pipeline:
      //   base agents/<actor>.md
      //   + agents/<actor>.local.md (per-machine, gitignored)
      //   + effect.sandwich_appends (runtime user.intervene with data.sandwich_append)
      // → sessions/<id>/agent-workspace/<actor>/sandwich.assembled.md
      // The assembled file becomes the adapter's --append-system-prompt source so
      // observers can inspect exactly what each spawn saw.
      // G-C — length bias firewall (verifier-only). Inject artifact byte/token
      // counts so the LLM judge has explicit length context and is reminded
      // that length is not a quality signal. Frontier backing:
      //   - AlpacaEval LC (Dubois 2024) → +4.7%/100 tokens at content-equal
      //   - RewardBench v2 (Lambert AI2 2025 §Focus) → length-controlled split
      //     5-12 pt drop in SOTA reward models
      //   - Judge-Bench (Krumdick EMNLP 2025) → Sonnet 4 +1.6 ~ Gemini 2.5 Pro
      //     +3.4% inflated win-rate per length-extended response (residual after
      //     2024-era debiasing)
      //   - Anthropic Hybrid Normalization 2026 (dev docs Q1) → token count
      //     disclosure + "ignore length" → ~50% effect reduction
      //   - Rubric-Anchored Judging (NeurIPS 2025) → length bias concentrates
      //     in qualitative dims (D1 spec_fit / D5 quality) while quantitative
      //     dims (D2/D6 from qa-check-effect) are immune. Hence: D1/D5 scope.
      // Wiki: [[bagelcode-scoring-ratchet-frontier-2026-05-02]] §6 G-C.
      const lengthAppends =
        effect.actor === 'verifier' ? await buildLengthContextAppends(deps.sessionDir) : [];
      // PR-OptB-ResearchPlan (2026-05-06) — phase_hint='research-plan' marks
      // the planner-lead spawn as Phase 1.5 (research_plan emission). Inject
      // a top-of-sandwich marker the planner.md sandwich's Phase 1.5 § keys
      // off, so the LLM dispatches into "emit step.research_plan only" mode
      // instead of the default Socratic+Concept (Phase A) / Design+Spec
      // (Phase B) flow. Pure documentation hint — no behavior gate beyond
      // the sandwich text itself.
      const phaseHintAppends =
        effect.phase_hint === 'research-plan'
          ? [
              {
                source_id: 'dispatcher:phase-hint',
                text:
                  '\n\n## Phase 1.5 ACTIVE — emit step.research_plan only\n\n' +
                  'The reducer set `phase_hint=research-plan` on this spawn ' +
                  'because Stage 1 video-extraction is complete and the ' +
                  'researcher Stage 2 needs a deterministic plan to execute. ' +
                  'See planner-lead.md "Phase 1.5" § for the emit format. ' +
                  'Do NOT emit step.design / spec / handoff(to=builder) on ' +
                  'this spawn — that is Phase B which fires AFTER the ' +
                  'researcher returns step.research grounded in the plan.',
              },
            ]
          : [];
      const sandwichPath = await assembleSandwich({
        baseSandwichPath,
        appends: [...lengthAppends, ...phaseHintAppends, ...(effect.sandwich_appends ?? [])],
        sessionDir: deps.sessionDir,
        actor: effect.actor,
        repoRoot: deps.repoRoot,
      });
      const adapter = deps.registry.get(adapterId);

      // v0.3.0+ observability — record dispatcher's intent BEFORE invoking adapter.
      // Lets us distinguish "dispatcher never reached spawn" from "adapter ran but
      // produced no output". Marked private + deterministic so anti-deception/
      // verifier ignore it but `crumb debug` can read it.
      //
      // PR-LeakAudit-O4 — body + data carry the resolved (harness, provider,
      // model, effort) tuple so a single grep on `dispatch.spawn` answers
      // "what binding did this spawn run on?" without walking forward through
      // 14 events to find a stamped kind=build. Pre-fix the body listed only
      // `actor=X adapter=Y sandwich=...` with no binding info.
      // PR-ResolveSpawnBinding (2026-05-06) — single source of truth for
      // (harness, provider, model, intendedModel, effort) tuple. Replaces 5
      // open-coded variants that previously drifted independently across PRs.
      // See `resolveSpawnBinding` above for the truth rule + frontier alignment.
      const resolved = resolveSpawnBinding({
        binding,
        adapterId,
        intendedAdapterId,
        adapterSubstituted,
      });
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'system',
        kind: 'note',
        body:
          `dispatch.spawn → actor=${effect.actor} adapter=${adapterId}` +
          (resolved.harness ? ` harness=${resolved.harness}` : '') +
          (resolved.provider ? ` provider=${resolved.provider}` : '') +
          (resolved.model ? ` model=${resolved.model}` : '') +
          (resolved.intendedModel
            ? ` (intended=${resolved.intendedModel}, substituted from ${intendedAdapterId})`
            : '') +
          (resolved.effort ? ` effort=${resolved.effort}` : '') +
          ` sandwich=${sandwichPath}`,
        data: {
          actor: effect.actor,
          adapter: adapterId,
          sandwich_path: sandwichPath,
          has_prompt: Boolean(effect.prompt && effect.prompt.length > 0),
          ...(resolved.harness ? { harness: resolved.harness } : {}),
          ...(resolved.provider ? { provider: resolved.provider } : {}),
          ...(resolved.model ? { model: resolved.model } : {}),
          ...(resolved.intendedModel ? { intended_model: resolved.intendedModel } : {}),
          // PR-DropDeadIntendedAdapter (2026-05-06) — `data.intended_adapter` had
          // zero consumers across src/ and packages/studio (verified via grep).
          // The body string already says "substituted from <id>" for human
          // readers; the structured field was payload-only with no reader.
          // Removed per defect-matrix "schema field claimed but never consumed"
          // axis. If a future Studio panel needs the structured form, derive
          // from `metadata.adapter_substituted=true` + the body, or re-add
          // here together with the consumer in the same PR.
          ...(resolved.effort ? { effort: resolved.effort } : {}),
        },
        metadata: {
          visibility: 'private',
          deterministic: true,
          tool: 'dispatch-pre-spawn@v1',
          ...(adapterSubstituted ? { adapter_substituted: true } : {}),
        },
      });

      // v0.5 PR-Waterfall — auto-emit `agent.wake` from the actor BEFORE the
      // adapter starts. Without this, host-CLI adapters (claude-local /
      // codex-local / gemini-local) that don't include an explicit `crumb event
      // agent.wake` step in the agent sandwich miss waterfall span pairing
      // entirely. Pokemon's codex builder, for example, emitted 4 `build` +
      // 4 `agent.stop` but ZERO `agent.wake` — so the studio waterfall +
      // pipeline service map showed empty builder lanes despite the actor
      // doing real work. Symmetry with the unconditional `agent.stop` emission
      // at exit (line 515) closes the gap. If the agent later emits its own
      // `agent.wake`, the waterfall reducer simply overwrites this one (newer
      // wakeId wins), which is fine — span ends at first `agent.stop` either
      // way. Marked deterministic so anti-deception/verifier ignore it.
      // PR-LeakAudit-O7 — capture the wake event's id so each tool.call
      // emitted during this spawn carries `parent_event_id = wakeId`.
      // Pre-fix 0/126 tool.call events had a parent backref in 01KQV4CC,
      // so Studio's waterfall couldn't pair sub-bars to their owning
      // span and OTel export emitted orphaned tool.call traces.
      const wakeMessage = await deps.writer.append({
        session_id: deps.sessionId,
        from: effect.actor,
        kind: 'agent.wake',
        body: `${effect.actor} spawn (adapter=${adapterId})`,
        metadata: {
          deterministic: true,
          tool: 'dispatch-auto-wake@v1',
          ...(resolved.harness ? { harness: resolved.harness } : {}),
          ...(resolved.provider ? { provider: resolved.provider } : {}),
          ...(resolved.model ? { model: resolved.model } : {}),
          ...(resolved.intendedModel ? { intended_model: resolved.intendedModel } : {}),
          ...(adapterSubstituted ? { adapter_substituted: true } : {}),
          // v0.5 PR-Inbox-Console — Tier 3 stamp. The first event of a spawn
          // carries the drained user.* ids so the inbox panel can fold this
          // wake (and the events that follow until the next spawn) under the
          // originating user input.
          ...(effect.consumed_intervene_ids && effect.consumed_intervene_ids.length > 0
            ? { consumed_intervene_ids: effect.consumed_intervene_ids }
            : {}),
        },
      });
      const wakeId = wakeMessage.id;

      // v0.2.0/v0.3.1 per_spawn_timeout: AbortController fires SIGTERM via the
      // adapter's signal handler. See `setupSpawnTimers` for the two-timer
      // (wall-clock ceiling + idle) policy. v0.4.2: same controller is now
      // exposed via `activeSpawns` so user.intervene { data.cancel } can
      // SIGTERM the live subprocess from outside the timer path.
      const timers = setupSpawnTimers({
        wallClockMs: deps.perSpawnTimeoutMs ?? PER_SPAWN_TIMEOUT_MS,
        idleMs: deps.perSpawnIdleTimeoutMs ?? PER_SPAWN_IDLE_TIMEOUT_MS,
      });
      activeSpawns.set(effect.actor, timers.controller);

      // v0.4.1 PR-F C — first-stdout heartbeat. Without this the studio shows
      // dispatch.spawn → silence for 30-200s (cold spawn + 60KB sandwich
      // tokenization) and the user can't tell whether the actor is alive or
      // wedged. Wrap onStdoutActivity so the very first ping emits a single
      // kind=note "actor=X stdout activity (+Tms)". Subsequent pings reset
      // the idle timer as before. The note is private + deterministic so
      // anti-deception ignores it but the studio renders it as a heartbeat.
      const spawnStartedAt = Date.now();
      let firstActivityEmitted = false;
      const baseOnStdoutActivity = timers.onStdoutActivity;
      timers.onStdoutActivity = (): void => {
        baseOnStdoutActivity();
        if (firstActivityEmitted) return;
        firstActivityEmitted = true;
        const elapsed = Date.now() - spawnStartedAt;
        void deps.writer
          .append({
            session_id: deps.sessionId,
            from: 'system',
            kind: 'note',
            body: `actor=${effect.actor} stdout activity (+${elapsed}ms via ${adapterId})`,
            data: { actor: effect.actor, adapter: adapterId, first_activity_ms: elapsed },
            metadata: {
              visibility: 'private',
              deterministic: true,
              tool: 'spawn-heartbeat@v1',
            },
          })
          .catch(() => {
            // Writer failure is non-fatal — heartbeat is observability sugar.
          });
      };

      // v0.3.1 cross_provider wiring (AGENTS.md §136). Resolve the latest build
      // event's provider when spawning the verifier so `crumb event` can stamp
      // metadata.cross_provider on the judge.score it emits. Without this, the
      // anti-deception Rule 4 self-bias check still works (it compares
      // metadata.provider on judge.score vs. build event), but
      // tui/format.ts:43 / helpers/status.ts:144 / exporter/otel.ts:66 all
      // read metadata.cross_provider directly and fall back to "⚠" when
      // undefined — every real session showed a bogus same-provider warning.
      const builderProvider =
        effect.actor === 'verifier'
          ? await readLatestBuildProvider(deps.transcriptPath)
          : undefined;
      // v0.3.1 verifier hard input isolation. Project the transcript down to
      // the minimum context the judge needs (goal / spec / build / qa.result
      // / artifact.created / step.research.video), excluding planner
      // reasoning + prior verifier output + private CoT + dispatcher meta.
      // Prompt-only enforcement (sandwich text) reaches ~50% per Anthropic
      // Hybrid Normalization 2026; this layer closes the residual.
      // Wiki: [[bagelcode-verifier-context-isolation-2026-05-03]].
      const judgeInputPath =
        effect.actor === 'verifier'
          ? await buildVerifierInputBundle(deps.transcriptPath, deps.sessionDir)
          : undefined;
      // PR-LeakAudit P3 — planner-lead Phase B context isolation. Cheap
      // probe (line-scan for "step.research") decides whether a bundle is
      // needed; Phase A spawns skip the build. See buildPlannerInputBundle
      // for the projection rules + frontier-alignment citations.
      const plannerInputPath =
        effect.actor === 'planner-lead' && (await plannerNeedsBundle(deps.transcriptPath))
          ? await buildPlannerInputBundle(deps.transcriptPath, deps.sessionDir)
          : undefined;
      // PR-BuilderInputBundle (2026-05-07) — builder hard input isolation.
      // Pre-PR every builder spawn ran `Read $CRUMB_TRANSCRIPT_PATH` against
      // the full transcript (~150KB+ in late-session rollback respawns) →
      // 10-30s warmup before the first artifact write. Now: project the
      // transcript to the minimum context the builder needs (goal / spec /
      // step.design / step.research / qa.result / verify.result / step.judge
      // for rollback feedback), write to ~5-10KB bundle, builder reads
      // that instead. Same isolation pattern as verifier + planner-lead.
      const builderInputPath =
        effect.actor === 'builder'
          ? await buildBuilderInputBundle(deps.transcriptPath, deps.sessionDir)
          : undefined;

      // v0.4.3 — open the spawn log file *before* the spawn so the studio's
      // Logs tab can live-tail stdout/stderr while the spawn runs. The
      // previous behavior wrote a single atomic file at exit, leaving the
      // log empty for long-running spawns (Phaser builds can take minutes).
      // Best-effort: stream creation failure must NOT break the spawn.
      const logTs = new Date().toISOString().replace(/[:.]/g, '-');
      const logPath = resolve(
        deps.sessionDir,
        'agent-workspace',
        effect.actor,
        `spawn-${logTs}.log`,
      );
      let logStream: WriteStream | null = null;
      try {
        await mkdir(resolve(deps.sessionDir, 'agent-workspace', effect.actor), {
          recursive: true,
        });
        logStream = createWriteStream(logPath, { flags: 'w', encoding: 'utf8' });
        logStream.on('error', () => {
          // Disk failure → drop the stream, never break the spawn.
          logStream = null;
        });
        logStream.write(
          `=== adapter ${adapterId} spawn @ ${new Date().toISOString()} (running…) ===\n\n--- stdout ---\n`,
        );
      } catch {
        logStream = null;
      }
      let stderrBuffered = '';

      // PR-SpawnThrowRecover (2026-05-06) — 5 adapters, 4 throw paths:
      //   - gemini-local.ts:52 `throw new Error('sandwich not found')`
      //   - gemini-local.ts:101 child.on('error', reject) (process-spawn EACCES etc.)
      //   - gemini-sdk.ts:196 abort signal mid-flight
      //   - gemini-sdk.ts:205 retry-exhausted re-throw
      // Pre-PR these threw out of `await adapter.spawn()` → finally ran timer
      // cleanup but NO catch existed; the post-spawn code path (error event
      // emit + agent.stop) was outside the try, so it never ran. Coordinator's
      // `.catch(fail)` killed the entire session. Studio observers saw
      // dispatch.spawn note + agent.wake then silence forever — confusing
      // because the session also rejected the runSession promise (no
      // kind=done either).
      // Now: catch the throw, synthesize a SpawnResult representing the
      // failure (exitCode=-1 with the error message in stderr), and let the
      // existing post-spawn code path emit the error event + agent.stop.
      // Session continues — reducer's error case trips the actor's circuit
      // breaker, dispatcher swaps to fallback or terminates per existing
      // OPEN-state logic.
      let result: SpawnResult;
      let spawnThrew: Error | null = null;
      try {
        result = await adapter.spawn({
          actor: effect.actor,
          sessionId: deps.sessionId,
          sessionDir: deps.sessionDir,
          sandwichPath,
          transcriptPath: deps.transcriptPath,
          prompt: effect.prompt,
          // Pass binding's model + effort through to adapters that support them.
          // codex-local consumes both (--model + -c model_reasoning_effort=...);
          // claude-local / gemini-local accept the fields but cannot pass them
          // to the underlying CLI (API-only) — informational only.
          //
          // PR-LeakAudit-O6 — when no preset binding is active (ambient mode),
          // fall back to the inferred binding's model so the env-stamping path
          // gets CRUMB_MODEL set. Pre-fix this was `binding?.model` only →
          // ambient subprocesses (researcher, verifier, ambient builder) had
          // CRUMB_MODEL undefined → emitted events with empty metadata.model.
          //
          // PR-SubstitutionStamp-spawnArgs (2026-05-06) — when adapter was
          // substituted, pass the ACTUAL adapter's default model. Pre-PR
          // even though wake/stop stamped the actual model (PR #253), the
          // subprocess still received CRUMB_MODEL=binding.model via this
          // arg → buildAdapterEnv → stampEnvMetadata, so every actor-emit
          // event (step.research / step.judge / build / handoff.requested
          // etc.) carried the wrong model. Post-PR these stamp the
          // substituted adapter's default — coherent with the wake/stop
          // stamping. Same pattern for harness + provider below.
          model: resolved.model,
          effort: resolved.effort,
          // v0.5 PR-Inbox-Console — Tier 3 forward. Drained user.* event ids
          // attached to this spawn by the reducer; adapter env wires them
          // into CRUMB_CONSUMED_INTERVENE_IDS so every actor emission is
          // tagged with metadata.consumed_intervene_ids for inbox grouping.
          ...(effect.consumed_intervene_ids && effect.consumed_intervene_ids.length > 0
            ? { consumedIntervenIds: effect.consumed_intervene_ids }
            : {}),
          // PR-LeakAudit-O8 — forward agent.wake event id so the actor
          // subprocess's `crumb event` invocations can auto-stamp
          // parent_event_id on every emission. Closes the 0% backref
          // coverage on step.socratic / step.concept / step.research /
          // step.design / spec emissions.
          wakeEventId: wakeId,
          // PR-SubstitutionEnv (2026-05-06) — propagate the substitution
          // flag + intended model so subprocess actor-emit events
          // (step.research / step.judge / build / handoff.requested)
          // also carry adapter_substituted + intended_model. Pre-PR
          // those fields landed only on dispatcher-emit events
          // (wake/stop/note/tool.call), so Studio's chip flickered when
          // the latest-event source alternated.
          ...(adapterSubstituted ? { adapterSubstituted: true } : {}),
          ...(resolved.intendedModel ? { intendedModel: resolved.intendedModel } : {}),
          // PR-VideoFlow — researcher spawn carries the goal's video URL list
          // when present. Adapters inline the URLs into the prompt body so
          // the LLM has explicit access without depending on tool-use to
          // read transcript.jsonl. Reducer sets effect.video_refs only on
          // researcher spawns where state.goal_has_video_refs is true.
          ...(effect.video_refs && effect.video_refs.length > 0
            ? { videoRefs: effect.video_refs }
            : {}),
          signal: timers.controller.signal,
          onStdoutActivity: timers.onStdoutActivity,
          onStdoutChunk: (b) => {
            if (logStream) logStream.write(b);
          },
          onStderrChunk: (b) => {
            // Buffer stderr until the footer so the file structure stays
            // (--- stdout --- ... --- stderr --- ...) instead of interleaved.
            stderrBuffered += b.toString('utf8');
          },
          onProgress: (evt) => {
            // v0.4.1 PR-F B — surface tool_use/result/thinking from the CLI's
            // stream-json into the transcript as kind=tool.call (private).
            // Studio renders these as a real-time per-step strip; verifier
            // never reads them (visibility=private). Throttle: thinking events
            // collapse on the studio side via repeat-badge — emit them all so
            // the user sees activity even when no tool fires for 30+s.
            //
            // PR-LeakAudit-O2 — stamp the resolved binding (harness/provider/
            // model) on every tool.call event. Pre-fix the writer wrote these
            // events without env-stamp, leaving researcher/verifier/planner-
            // lead's tool.call streams (126 events in 01KQV4CC) at 0% model
            // coverage → Studio cost-strip undercounted by ~50% / OTel export
            // emitted half-empty traces. The binding is known at spawn-time;
            // pass it through the closure.
            // PR-SubstitutionStamp — when adapter was substituted, prefer
            // the actual adapter's fallback over binding's intended values.
            // Pre-PR every tool.call event during a substituted spawn carried
            // the binding's model (e.g. researcher's tool.call streamed with
            // model=gemini-3.1-pro-preview even though Claude Code was the
            // actual subprocess). 01KQWJT1: 50+ tool.call events misstamped.
            // PR-ResolveSpawnBinding-tool.call (2026-05-06) — additionally
            // stamp adapter_substituted + intended_model. Pre-PR these landed
            // on wake/stop but NOT on tool.call (despite the comment in
            // _shared.ts:121 claiming all 4 dispatcher-emit paths carried
            // them). When a verifier ran on a substituted adapter, the
            // intermittent tool.call stream silently lost the substitution
            // flag, causing Studio's NodeInspector chip to flicker on/off as
            // the latest-event source alternated between wake (substituted=true)
            // and tool.call (no flag). Stamping all 4 dispatcher-emit kinds
            // identically — same shape as `agent.wake` above.
            void deps.writer
              .append({
                session_id: deps.sessionId,
                from: effect.actor,
                kind: 'tool.call',
                body: evt.summary,
                // PR-LeakAudit-O7 — backref to the spawn's agent.wake event.
                // Studio waterfall pairs tool.call sub-bars to their owning
                // span via this field; OTel export uses it as the GenAI
                // parent-span attribute. wakeId comes from the await'd
                // writer.append above.
                parent_event_id: wakeId,
                data: {
                  tool_kind: evt.kind,
                  ...(evt.tool ? { tool: evt.tool } : {}),
                  ...(evt.path ? { path: evt.path } : {}),
                  elapsed_ms: evt.elapsed_ms,
                },
                metadata: {
                  visibility: 'private',
                  deterministic: true,
                  tool: 'stream-json-tap@v1',
                  ...(resolved.harness ? { harness: resolved.harness } : {}),
                  ...(resolved.provider ? { provider: resolved.provider } : {}),
                  ...(resolved.model ? { model: resolved.model } : {}),
                  ...(resolved.intendedModel ? { intended_model: resolved.intendedModel } : {}),
                  ...(adapterSubstituted ? { adapter_substituted: true } : {}),
                },
              })
              .catch(() => {
                // Writer failure non-fatal — observability sugar.
              });
          },
          // PR-LeakAudit-O6 (master root-cause fix) — pass the inferred binding
          // fallback when the active preset has no entry for this actor (ambient
          // mode). Pre-fix `binding?.harness` was undefined → buildAdapterEnv
          // didn't set CRUMB_HARNESS env → subprocess `crumb event`'s
          // stampEnvMetadata no-op'd → emitted events left harness/provider/
          // model empty. 01KQV4CC capybara session: researcher (0/39) and
          // verifier (0/58) full blackout. Adding fallback closes ~97 events
          // worth of model stamping in one fix. (`model:` field above also
          // gets the same fallback — pre-fix CRUMB_MODEL env was always unset.)
          provider: resolved.provider,
          harness: resolved.harness,
          ...(builderProvider ? { builderProvider } : {}),
          ...(judgeInputPath ? { judgeInputPath } : {}),
          ...(plannerInputPath ? { plannerInputPath } : {}),
          ...(builderInputPath ? { builderInputPath } : {}),
        });
      } catch (err) {
        // Synthesize a SpawnResult so post-spawn code (error event + agent.stop)
        // runs uniformly. Adapter that throws is treated identically to one
        // that returns exitCode != 0.
        spawnThrew = err instanceof Error ? err : new Error(String(err));
        result = {
          exitCode: -1,
          stdout: '',
          stderr: `adapter.spawn threw: ${spawnThrew.message}`,
          durationMs: Date.now() - spawnStartedAt,
        };
      } finally {
        timers.cleanup();
        // Only deregister this entry if it still references our controller —
        // a fresh spawn for the same actor may have replaced it (rare, but
        // happens during fast respawn after FAIL routing).
        if (activeSpawns.get(effect.actor) === timers.controller) {
          activeSpawns.delete(effect.actor);
        }
      }

      const timedOut = timers.controller.signal.aborted;
      const timeoutReason = timers.timeoutReason;
      const timeoutMs = timers.wallClockMs;
      const idleTimeoutMs = timers.idleMs;

      // v0.4.3 — close the streamed spawn log opened pre-spawn. Append a
      // footer with exit code / duration / timeout flag, then the buffered
      // stderr (kept separate from stdout for readability), then end the
      // stream. If onStdoutChunk wasn't called for any reason (e.g. an
      // adapter that doesn't surface chunks), fall back to a one-shot
      // write of `result.stdout` so the file is still useful.
      if (logStream) {
        try {
          // If the adapter never streamed chunks but produced stdout, dump
          // the buffered stdout now. (Mock adapter is the main case.)
          // Heuristic: if the file handler's bytesWritten only saw the
          // header (no chunk callback), `result.stdout` is the source of
          // truth. We can't introspect bytesWritten here cheaply, so we
          // always append result.stdout when no onStdoutChunk callbacks
          // fired. The simplest invariant: if `result.stdout` is non-empty
          // *and* we suspect no chunks streamed, append it. Without a
          // cheap counter this is best-effort — adapters that stream chunks
          // produce a duplicate-tail risk; instead, only append when no
          // onStdoutChunk listener was wired by the adapter (mock).
          if (adapterId === 'mock' && (result.stdout ?? '').length > 0) {
            logStream.write(result.stdout ?? '');
          }
          logStream.write(
            `\n--- stderr ---\n${stderrBuffered}\n` +
              `=== exit=${result.exitCode}, ${result.durationMs}ms${timedOut ? ', timed out' : ''} ===\n`,
          );
          await new Promise<void>((res) => {
            logStream!.end(() => res());
          });
        } catch {
          // log persistence is observability-only.
        }
      } else {
        // Fallback: stream open failed — preserve old atomic-write behavior
        // so we never lose the log entirely.
        try {
          await mkdir(resolve(deps.sessionDir, 'agent-workspace', effect.actor), {
            recursive: true,
          });
          const logBody =
            `=== adapter ${adapterId} spawn @ ${new Date().toISOString()} ` +
            `(exit=${result.exitCode}, ${result.durationMs}ms${timedOut ? ', timed out' : ''}) ===\n\n` +
            `--- stdout ---\n${result.stdout ?? ''}\n\n--- stderr ---\n${result.stderr ?? ''}\n`;
          await writeFile(logPath, logBody, 'utf8');
        } catch {
          // best-effort
        }
      }

      // v0.3.0+ observability — always capture truncated stdout/stderr as
      // kind=note so an exit-0-but-silent spawn (planner-lead emits no
      // transcript events) is still diagnosable. Without this, exit=0 with
      // empty stdout looks identical to exit=0 with a successful run.
      // Marked visibility=private + deterministic so verifiers/anti-deception
      // ignore it, but observers + `crumb debug` can read it.
      const stdoutPreview = (result.stdout ?? '').slice(0, 4000);
      const stderrPreview = (result.stderr ?? '').slice(0, 4000);
      if (stdoutPreview.length > 0 || stderrPreview.length > 0) {
        await deps.writer.append({
          session_id: deps.sessionId,
          from: effect.actor,
          kind: 'note',
          body: `adapter ${adapterId} streams (exit=${result.exitCode}, ${result.durationMs}ms)`,
          data: {
            adapter: adapterId,
            stdout_truncated: stdoutPreview,
            stderr_truncated: stderrPreview,
            stdout_full_length: result.stdout?.length ?? 0,
            stderr_full_length: result.stderr?.length ?? 0,
          },
          metadata: {
            visibility: 'private',
            deterministic: true,
            tool: `${adapterId}-stream@v1`,
          },
        });
      }

      // Track sub-2s exit-1 streak per actor for the cool-off guard
      // above. Reset on any clean / long-running spawn.
      if (
        result.exitCode !== 0 &&
        !timedOut &&
        result.durationMs > 0 &&
        result.durationMs < SHORT_FAILURE_MS
      ) {
        const prev = shortFailureStreak.get(effect.actor);
        const within = prev && Date.now() - prev.lastTs < COOLOFF_WINDOW_MS ? prev.count : 0;
        shortFailureStreak.set(effect.actor, {
          count: within + 1,
          lastTs: Date.now(),
        });
      } else if (result.exitCode === 0 || result.durationMs >= SHORT_FAILURE_MS) {
        shortFailureStreak.delete(effect.actor);
      }

      // Surface non-zero exit as kind=error so the reducer can trip the breaker.
      // Timeout is a special case: clearer body + structured data so observers
      // and the verifier can distinguish stalled spawn from genuine CLI failure.
      if (result.exitCode !== 0 || timedOut) {
        const idleHit = timeoutReason === 'idle';
        const limitMs = idleHit ? idleTimeoutMs : timeoutMs;
        await deps.writer.append({
          session_id: deps.sessionId,
          from: effect.actor,
          kind: 'error',
          body: timedOut
            ? `per_spawn_timeout: adapter ${adapterId} ${
                idleHit ? `silent for ${limitMs}ms` : `exceeded ${limitMs}ms wall-clock`
              } (SIGTERM sent)`
            : `adapter ${adapterId} exited ${result.exitCode}`,
          data: timedOut
            ? {
                reason: 'per_spawn_timeout',
                timeout_kind: timeoutReason ?? 'wall_clock',
                timeout_ms: limitMs,
                exit_code: result.exitCode,
                stderr: result.stderr.slice(0, 2000),
              }
            : { stderr: result.stderr.slice(0, 2000) },
        });
      }
      // Always append agent.stop so observers know the turn ended.
      // v0.3.0 — token usage / cost / model from the adapter's parsed output
      // (Anthropic stream-json `result` event, OpenAI Codex `usage`, etc.)
      // get folded into metadata here so the studio surfaces real numbers
      // instead of zeros. Adapters that can't recover usage (text mode / mock)
      // simply omit the field.
      const usage = result.usage ?? {};
      const stopMetadata: Record<string, unknown> = { latency_ms: result.durationMs };
      if (typeof usage.tokens_in === 'number') stopMetadata.tokens_in = usage.tokens_in;
      if (typeof usage.tokens_out === 'number') stopMetadata.tokens_out = usage.tokens_out;
      if (typeof usage.cache_read === 'number') stopMetadata.cache_read = usage.cache_read;
      if (typeof usage.cache_write === 'number') stopMetadata.cache_write = usage.cache_write;
      if (typeof usage.cost_usd === 'number') stopMetadata.cost_usd = usage.cost_usd;
      if (typeof usage.model === 'string') stopMetadata.model = usage.model;
      // v0.5 PR-XProvider — stamp binding 3-tuple onto agent.stop metadata so
      // the studio's detail panel + scorecard surface harness/provider/model
      // for every actor regardless of which adapter shipped the spawn.
      // Without this, codex / gemini-local stop events landed without these
      // fields and the Detail tag pills + cross-provider banner went blank
      // for non-claude actors. PR-ResolveSpawnBinding (2026-05-06) — uses the
      // shared `resolved` tuple computed at spawn entry, identical to what
      // wake/dispatch.spawn-note/tool.call already stamped.
      if (resolved.harness) stopMetadata.harness = resolved.harness;
      if (resolved.provider) stopMetadata.provider = resolved.provider;
      // Prefer adapter-reported model (real model used) over the resolved
      // tuple's model. usage.model is set above by adapter parsing; only
      // fall back to resolved.model when the adapter didn't surface usage.
      if (typeof stopMetadata.model !== 'string' && resolved.model) {
        stopMetadata.model = resolved.model;
      }
      // PR-SubstitutionStamp — preserve the user's intended model so OTel
      // gen_ai.request.model + Studio actor-detail panel can distinguish
      // configured vs actually-ran model.
      if (adapterSubstituted) {
        if (resolved.intendedModel) stopMetadata.intended_model = resolved.intendedModel;
        stopMetadata.adapter_substituted = true;
      }
      // v0.5 PR-Inbox-Console — Tier 3 stamp on agent.stop too so the inbox
      // panel keeps the spawn's bracket (wake → … → stop) under the same
      // originating user input.
      if (effect.consumed_intervene_ids && effect.consumed_intervene_ids.length > 0) {
        stopMetadata.consumed_intervene_ids = effect.consumed_intervene_ids;
      }
      await deps.writer.append({
        session_id: deps.sessionId,
        from: effect.actor,
        kind: 'agent.stop',
        body: `${effect.actor} stopped (exit=${result.exitCode}, ${result.durationMs}ms${
          timedOut ? ', timed out' : ''
        })`,
        metadata: stopMetadata,
      });
      break;
    }
    case 'append': {
      await deps.writer.append({
        ...effect.message,
        session_id: effect.message.session_id ?? deps.sessionId,
      });
      break;
    }
    case 'hook': {
      if (deps.onHook) await deps.onHook(effect.kind, effect.body, effect.data);
      else {
        // eslint-disable-next-line no-console
        console.log(`[hook ${effect.kind}] ${effect.body}`);
      }
      break;
    }
    case 'rollback': {
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'coordinator',
        kind: 'handoff.rollback',
        to: effect.to,
        body: effect.feedback,
      });
      // Rollback also implies respawn on the target — caller will route the next
      // event through the reducer to pick that up.
      break;
    }
    case 'stop': {
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'coordinator',
        kind: 'agent.stop',
        body: `coordinator-initiated stop: ${effect.reason}`,
      });
      break;
    }
    case 'cancel_spawn': {
      // v0.4.2 — fire SIGTERM at the live subprocess via its AbortController.
      // The actual termination happens asynchronously inside the spawn's
      // `await adapter.spawn()` call; the spawn loop's catch/finally already
      // records exit + writes the spawn-*.log. Here we only flip the abort
      // bit and emit a transcript note so the studio + replay see when the
      // user-driven cancel landed.
      const targets: Actor[] =
        effect.actor === 'all'
          ? (Array.from(activeSpawns.keys()) as Actor[])
          : ([effect.actor] as Actor[]);
      const cancelled: Actor[] = [];
      for (const a of targets) {
        const ctrl = activeSpawns.get(a);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort();
          cancelled.push(a);
        }
      }
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'system',
        kind: 'note',
        body:
          cancelled.length > 0
            ? `cancel_spawn → SIGTERM sent to [${cancelled.join(', ')}] (reason: ${effect.reason})`
            : `cancel_spawn → no active spawn matched ${effect.actor === 'all' ? '(any)' : effect.actor} (reason: ${effect.reason})`,
        data: {
          requested: effect.actor,
          cancelled,
          reason: effect.reason,
        },
        metadata: {
          visibility: 'private',
          deterministic: true,
          tool: 'dispatch-cancel-spawn@v1',
        },
      });
      break;
    }
    case 'done': {
      // AGENTS.md invariant — `kind=done` is emitted by the `system`
      // actor (the dispatcher itself). Earlier this code attributed it
      // to `coordinator`, which conflicted with the §"Actors" table and
      // confused the Studio Pipeline's `system → done` rendering.
      // Unifying to `system` so every terminal arrival path (PASS via
      // validator AND budget/error via this effect) reads consistently.
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'system',
        kind: 'done',
        body: effect.reason,
      });
      await deps.writer.append({
        session_id: deps.sessionId,
        from: 'system',
        kind: 'session.end',
        body: `session terminated: ${effect.reason}`,
      });
      break;
    }
    case 'qa_check': {
      // v0.1: deterministic ground-truth check (no LLM). Emits kind=qa.result.
      // See [[bagelcode-system-architecture-v0.1]] §3.5, §7 (3-layer scoring).
      await runQaCheckEffect(effect, {
        writer: deps.writer,
        sessionId: deps.sessionId,
        sessionDir: deps.sessionDir,
      });
      break;
    }
  }
}

/** v0.3.1 G-C — length-bias firewall artifacts the verifier consumes. The byte
 * counts come from the on-disk artifact files; token counts use the standard
 * 4-byte heuristic (good enough for length-context disclosure — the LLM only
 * needs an order-of-magnitude signal that "this doc is N tokens, not 4N").
 *
 * D2/D6 are deterministic (qa-check-effect ground truth) and immune to length
 * bias per Rubric-Anchored Judging (NeurIPS 2025). The firewall therefore
 * scopes to D1/D5 — the LLM-judged dims where length confound concentrates.
 */
/**
 * v0.3.1 — two-timer abort policy for adapter spawns.
 *   1. Wall-clock ceiling — fires after `wallClockMs` regardless of activity.
 *   2. Idle timeout — fires only if no `onStdoutActivity()` ping for `idleMs`.
 *      Adapters that don't surface chunk-level activity effectively run under
 *      wall-clock-only behavior (idle never resets).
 *
 * Returns `{ controller, onStdoutActivity, cleanup, timeoutReason, ... }`.
 * The dispatcher reads `controller.signal.aborted` after the spawn settles
 * and inspects `timeoutReason` to label the error (`wall_clock` vs `idle`).
 */
interface SpawnTimerHandles {
  controller: AbortController;
  onStdoutActivity: () => void;
  cleanup: () => void;
  /** Reason the controller aborted, or null if the spawn ran to completion. */
  timeoutReason: 'wall_clock' | 'idle' | null;
  wallClockMs: number;
  idleMs: number;
}

function setupSpawnTimers(opts: { wallClockMs: number; idleMs: number }): SpawnTimerHandles {
  const handles: SpawnTimerHandles = {
    controller: new AbortController(),
    onStdoutActivity: () => {},
    cleanup: () => {},
    timeoutReason: null,
    wallClockMs: opts.wallClockMs,
    idleMs: opts.idleMs,
  };
  const wallTimer = setTimeout(() => {
    handles.timeoutReason = 'wall_clock';
    handles.controller.abort();
  }, opts.wallClockMs);
  wallTimer.unref?.();
  let idleTimer: NodeJS.Timeout | null = null;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!handles.timeoutReason) handles.timeoutReason = 'idle';
      handles.controller.abort();
    }, opts.idleMs);
    idleTimer.unref?.();
  };
  armIdle();
  handles.onStdoutActivity = armIdle;
  handles.cleanup = (): void => {
    clearTimeout(wallTimer);
    if (idleTimer) clearTimeout(idleTimer);
  };
  return handles;
}

/**
 * v0.3.1 — scan the transcript for the latest `kind=build` event and return its
 * `metadata.provider`. Used by the verifier spawn path so `crumb event` can
 * stamp `metadata.cross_provider` on judge.score (AGENTS.md §136). Returns
 * `undefined` if no build event yet, or if the build event omitted provider
 * (which is itself a separate gap — AGENTS.md §135 invariant — outside this
 * PR's scope).
 */
export async function readLatestBuildProvider(transcriptPath: string): Promise<string | undefined> {
  if (!existsSync(transcriptPath)) return undefined;
  const raw = await readFile(transcriptPath, 'utf-8');
  const lines = raw.split('\n');
  // Walk backwards for the latest build event.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length === 0) continue;
    let evt: { kind?: string; metadata?: { provider?: string } } | null = null;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt && evt.kind === 'build') {
      const p = evt.metadata?.provider;
      return typeof p === 'string' && p.length > 0 ? p : undefined;
    }
  }
  return undefined;
}

/**
 * v0.3.1 — verifier hard input isolation. Project the transcript down to the
 * minimum context the verifier needs and write it to
 * `<sessionDir>/agent-workspace/verifier/judge-input.jsonl`. The verifier
 * sandwich reads `$CRUMB_JUDGE_INPUT_PATH` instead of the full transcript;
 * this turns AGENTS.md "DOES NOT read agent.thought_summary" from prompt-only
 * enforcement into file-level isolation.
 *
 * Whitelist (events the verifier may see):
 *   - latest `goal`
 *   - latest `spec` (or `spec.update` if newer)
 *   - latest `build`
 *   - latest `qa.result`
 *   - latest `artifact.created`
 *   - all `step.research.video` (D5 evidence cited via Rule 5)
 *
 * Blocklist (events that bias judges per ComplexEval Bench EMNLP 2025 +
 * Preference Leakage ICLR 2026 + Anthropic Bloom 2025):
 *   - planner reasoning: `step.concept` / `step.design` / `step.research`
 *     synthesis (curse-of-knowledge framing)
 *   - prior round verifier output: `step.judge` × 4 / `judge.score` /
 *     `verify.result` (anchor bias, preference leakage)
 *   - private CoT: `agent.thought_summary`
 *   - dispatcher meta: `dispatch.spawn` / `note` / `agent.start` /
 *     `agent.stop` / `handoff.requested` / `handoff.rollback`
 *   - user hints: `user.intervene` / `user.approve` / `user.veto` (could
 *     leak user framing into the judge)
 *   - validator audits: `audit` (recursion guard)
 *
 * The reducer + anti-deception validator still see the full transcript —
 * this isolation is scoped to the verifier subprocess only. Replay-
 * deterministic: the bundle is a pure projection.
 *
 * Wiki: [[bagelcode-verifier-context-isolation-2026-05-03]].
 */
const VERIFIER_INPUT_LATEST_KINDS = new Set([
  'goal',
  'spec',
  'spec.update',
  'build',
  'qa.result',
  'artifact.created',
]);
const VERIFIER_INPUT_ALL_KINDS = new Set(['step.research.video']);

export async function buildVerifierInputBundle(
  transcriptPath: string,
  sessionDir: string,
): Promise<string> {
  const outDir = resolve(sessionDir, 'agent-workspace', 'verifier');
  await mkdir(outDir, { recursive: true });
  const outPath = resolve(outDir, 'judge-input.jsonl');
  if (!existsSync(transcriptPath)) {
    await writeFile(outPath, '', 'utf-8');
    return outPath;
  }
  const raw = await readFile(transcriptPath, 'utf-8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const latestByKind = new Map<string, string>();
  const allMatching: string[] = [];
  for (const line of lines) {
    let evt: { kind?: string } | null = null;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt.kind !== 'string') continue;
    if (VERIFIER_INPUT_LATEST_KINDS.has(evt.kind)) {
      // spec.update supersedes spec — store under the same logical slot.
      const slot = evt.kind === 'spec.update' ? 'spec' : evt.kind;
      latestByKind.set(slot, line);
    } else if (VERIFIER_INPUT_ALL_KINDS.has(evt.kind)) {
      allMatching.push(line);
    }
  }
  // Emit in a stable order: latest events in declared order, then all
  // step.research.video in their original order. The verifier doesn't need
  // ULID sort because the bundle is small and topically grouped.
  const ordered: string[] = [];
  for (const slot of ['goal', 'spec', 'build', 'qa.result', 'artifact.created']) {
    const line = latestByKind.get(slot);
    if (line) ordered.push(line);
  }
  ordered.push(...allMatching);
  await writeFile(outPath, ordered.join('\n') + (ordered.length > 0 ? '\n' : ''), 'utf-8');
  return outPath;
}

/**
 * v0.5 PR-LeakAudit P3 — planner-lead Phase B hard input isolation.
 *
 * Planner-lead's Phase B (resumed after researcher handoff) was the largest
 * single token leak in the pipeline (23-30K out per spawn / $1.89-$2.19;
 * regression at 01KQS37Z + 01KQV4CC). The sandwich literally instructed the
 * actor to "re-read transcript.jsonl from scratch" (planner-lead.md:112);
 * the actor read the entire history including researcher tool noise.
 *
 * This bundle projects the transcript down to the minimum context a Phase-B
 * planner needs to write spec.md + DESIGN.md + tuning.json:
 *   - latest goal
 *   - latest step.socratic (if any — Phase A's Q&A)
 *   - latest step.concept (Phase A's concept lock)
 *   - latest step.research (researcher's synthesis — NOT step.research.video
 *     frames; those would re-introduce the tool-noise leak)
 *   - latest user.intervene (operator may have steered between Phase A and B)
 *
 * Empty when the transcript has no step.research yet (Phase A cold path —
 * planner-lead's first wake reads only `goal` and the static sandwich).
 *
 * Frontier alignment: same pattern as Anthropic claude-code "Each Agent
 * invocation starts fresh" (constants/AgentTool/runAgent.ts) + LangGraph
 * subgraph state schemas + Magentic-One "orchestrator clears agents'
 * contexts" + TradingAgents "extract only what you need" + kiki-appmaker
 * PROGRESS.md resume pointer.
 */
const PLANNER_INPUT_LATEST_KINDS = new Set([
  'goal',
  'step.socratic',
  'step.concept',
  'step.research',
]);
const PLANNER_INPUT_ALL_KINDS = new Set(['user.intervene']);

export async function buildPlannerInputBundle(
  transcriptPath: string,
  sessionDir: string,
): Promise<string> {
  const outDir = resolve(sessionDir, 'agent-workspace', 'planner-lead');
  await mkdir(outDir, { recursive: true });
  const outPath = resolve(outDir, 'plan-input.jsonl');
  if (!existsSync(transcriptPath)) {
    await writeFile(outPath, '', 'utf-8');
    return outPath;
  }
  const raw = await readFile(transcriptPath, 'utf-8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const latestByKind = new Map<string, string>();
  const allMatching: string[] = [];
  for (const line of lines) {
    let evt: { kind?: string } | null = null;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt.kind !== 'string') continue;
    if (PLANNER_INPUT_LATEST_KINDS.has(evt.kind)) {
      latestByKind.set(evt.kind, line);
    } else if (PLANNER_INPUT_ALL_KINDS.has(evt.kind)) {
      allMatching.push(line);
    }
  }
  const ordered: string[] = [];
  for (const slot of ['goal', 'step.socratic', 'step.concept', 'step.research']) {
    const line = latestByKind.get(slot);
    if (line) ordered.push(line);
  }
  ordered.push(...allMatching);
  await writeFile(outPath, ordered.join('\n') + (ordered.length > 0 ? '\n' : ''), 'utf-8');
  return outPath;
}

/**
 * Decide whether to attach a plan-input bundle to the planner-lead spawn.
 * Phase A (no step.research yet) → no bundle (sandwich's cold path is fine).
 * Phase B (step.research exists) → bundle required (sandwich's resume path
 * cats $CRUMB_PLAN_INPUT_PATH instead of transcript.jsonl).
 *
 * Cheap probe — single fs.readFile of the transcript + line scan for the
 * step.research kind. The full bundle build runs only when this returns true.
 */
async function plannerNeedsBundle(transcriptPath: string): Promise<boolean> {
  if (!existsSync(transcriptPath)) return false;
  const raw = await readFile(transcriptPath, 'utf-8');
  for (const line of raw.split('\n')) {
    if (!line) continue;
    if (line.includes('"kind":"step.research"')) return true;
  }
  return false;
}

/**
 * PR-BuilderInputBundle (2026-05-07) — builder hard input isolation.
 *
 * Pre-PR every builder spawn ran `Read $CRUMB_TRANSCRIPT_PATH` against the
 * full transcript (~150KB+ in late-session rollback respawns). Measured
 * 10-30s warmup before the first artifact write — the bulk of the
 * "handoff term" the user observed in session 01KQYX8VPWXX7G5CZ2SYTFGJVK.
 *
 * Whitelist (events the builder needs):
 *   - latest goal
 *   - latest spec (or spec.update if newer)
 *   - latest step.design (planner Phase B output — palette, motion, HUD)
 *   - latest step.research (research synthesis, named-game lock-in)
 *   - latest qa.result (rollback feedback — what failed)
 *   - latest verify.result (rollback feedback — what verifier said)
 *   - latest step.judge (Critic challenges from the most recent CourtEval
 *     round — substantive code-improvement signal)
 *   - all user.intervene (operator steers between rounds)
 *
 * Blocklist (intentionally omitted):
 *   - prior build / artifact.created (filesystem already has these)
 *   - step.research.video (raw frames; planner's step.research has
 *     filtered them already)
 *   - dispatcher meta / agent.thought_summary / audit / handoff.*
 *   - prior judge.score (anchor bias — Critic's targeted challenge is
 *     more actionable for a builder rewrite than the round score)
 *
 * Mirrors `buildVerifierInputBundle` + `buildPlannerInputBundle` shape.
 * Replay-deterministic: pure projection of the transcript.
 */
const BUILDER_INPUT_LATEST_KINDS = new Set([
  'goal',
  'spec',
  'spec.update',
  'step.design',
  'step.research',
  'qa.result',
  'verify.result',
  'step.judge',
]);
const BUILDER_INPUT_ALL_KINDS = new Set(['user.intervene']);

export async function buildBuilderInputBundle(
  transcriptPath: string,
  sessionDir: string,
): Promise<string> {
  const outDir = resolve(sessionDir, 'agent-workspace', 'builder');
  await mkdir(outDir, { recursive: true });
  const outPath = resolve(outDir, 'build-input.jsonl');
  if (!existsSync(transcriptPath)) {
    await writeFile(outPath, '', 'utf-8');
    return outPath;
  }
  const raw = await readFile(transcriptPath, 'utf-8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const latestByKind = new Map<string, string>();
  const allMatching: string[] = [];
  for (const line of lines) {
    let evt: { kind?: string } | null = null;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt.kind !== 'string') continue;
    if (BUILDER_INPUT_LATEST_KINDS.has(evt.kind)) {
      // spec.update supersedes spec — store under the same logical slot.
      const slot = evt.kind === 'spec.update' ? 'spec' : evt.kind;
      latestByKind.set(slot, line);
    } else if (BUILDER_INPUT_ALL_KINDS.has(evt.kind)) {
      allMatching.push(line);
    }
  }
  const ordered: string[] = [];
  for (const slot of [
    'goal',
    'spec',
    'step.design',
    'step.research',
    'qa.result',
    'verify.result',
    'step.judge',
  ]) {
    const line = latestByKind.get(slot);
    if (line) ordered.push(line);
  }
  ordered.push(...allMatching);
  await writeFile(outPath, ordered.join('\n') + (ordered.length > 0 ? '\n' : ''), 'utf-8');
  return outPath;
}

const LENGTH_CONTEXT_ARTIFACTS = ['spec.md', 'DESIGN.md', 'tuning.json', 'game.html'] as const;

export async function buildLengthContextAppends(
  sessionDir: string,
): Promise<{ source_id: string; text: string }[]> {
  const artifactsDir = resolve(sessionDir, 'artifacts');
  const lines: string[] = [];
  for (const name of LENGTH_CONTEXT_ARTIFACTS) {
    const path = resolve(artifactsDir, name);
    if (!existsSync(path)) continue;
    const stat = await import('node:fs/promises').then((m) => m.stat(path));
    const bytes = stat.size;
    const tokens = Math.ceil(bytes / 4); // 4-byte heuristic, see fn header
    lines.push(`- ${name}: ${bytes}B (~${tokens} tokens)`);
  }
  if (lines.length === 0) return [];
  const text = [
    '## Artifact length context (G-C — do NOT use as a quality signal)',
    '',
    'Sizes of the artifacts you are about to evaluate:',
    ...lines,
    '',
    '**Reminder**: length is not quality. Frontier judges (Sonnet 4, GPT-5,',
    'Gemini 2.5 Pro, Opus 4) still show +1.6 ~ +3.4% win-rate inflation per',
    'length-extended response at content-equal (Krumdick EMNLP 2025).',
    'Score D1 (spec_fit) and D5 (quality) on AC compliance and design intent,',
    'not on prose volume. Length-controlled scoring is the 2025-2026 frontier',
    'standard (Arena-Hard v2 default; AlpacaEval LC 2024).',
  ].join('\n');
  return [{ source_id: 'system:length-context@v1', text }];
}

interface AssembleArgs {
  baseSandwichPath: string;
  appends: NonNullable<SpawnEffect['sandwich_appends']>;
  sessionDir: string;
  actor: Actor;
  /** Repo root for resolving agents/_event-protocol.md (v0.3.0+ injection). */
  repoRoot: string;
}

/** Actors that emit transcript events via the `crumb event` CLI helper. */
const EMITTING_ACTORS: ReadonlySet<Actor> = new Set([
  'planner-lead',
  'builder',
  'verifier',
  'researcher',
]);

/**
 * Parse YAML-frontmatter list values for `inline_skills` and `inline_specialists`.
 * Frontmatter shape (delimited by `---` lines at top of file):
 *
 *     inline_skills:
 *       - skills/parallel-dispatch.md
 *     inline_specialists:
 *       - agents/specialists/concept-designer.md
 *       - agents/specialists/visual-designer.md
 *
 * We don't pull a YAML dep — the shape is constrained (single-line list items
 * starting with `  - `, terminated by any non-`  - ` line at column 0/2). Any
 * unsupported nested structure simply yields an empty list, which is safe.
 */
export function parseInlineRefs(content: string): { skills: string[]; specialists: string[] } {
  const empty = { skills: [], specialists: [] };
  if (!content.startsWith('---')) return empty;
  const lines = content.split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return empty;

  const collect = (key: string): string[] => {
    const out: string[] = [];
    for (let i = 1; i < end; i++) {
      if (lines[i] !== `${key}:`) continue;
      for (let j = i + 1; j < end; j++) {
        const m = /^\s*-\s+(.+?)\s*$/.exec(lines[j]);
        if (!m) break;
        out.push(m[1]);
      }
      break;
    }
    return out;
  };
  return { skills: collect('inline_skills'), specialists: collect('inline_specialists') };
}

/**
 * v0.2.0 G4 — assemble per-spawn sandwich from base + per-machine local override
 * + runtime sandwich_appends.
 *
 * v0.3.0+ — also injects `agents/_event-protocol.md` for any actor that emits
 * transcript events. The standalone protocol file documents the `crumb event`
 * Bash heredoc pattern; without inlining it into the sandwich, Claude/Codex
 * tend to PRINT JSON to stdout instead of invoking the CLI (observed: run
 * 01KQMCSC, planner-lead exit 0 in 41s with stdout containing valid JSON
 * blocks but zero transcript events). Verifier + coordinator already had
 * 1-line mentions of `crumb event`; planner-lead / builder / researcher had
 * zero. This fix makes the protocol always available.
 *
 * v0.3.1 — also inlines specialist + skill files declared in the base sandwich's
 * YAML frontmatter (`inline_skills`, `inline_specialists`). The actor sandbox
 * is `cwd: <sessionDir>` + `--add-dir <sessionDir>`, which does NOT expose the
 * repo root. Without this step, an actor told to "Inline-read
 * `agents/specialists/game-design.md`" must `find /` for the file (planner-
 * lead Phase B session 01KQMR4Y burned 4 of 5 minutes hunting two such files
 * before SIGTERM). Embedding the contents at assemble time matches the
 * documented "specialist inline-read" pattern (Paperclip #3438) and removes
 * the filesystem fragility entirely.
 *
 * Writes the result under the session's agent-workspace so observers / replay
 * can audit exactly what each spawn saw.
 */
async function assembleSandwich(args: AssembleArgs): Promise<string> {
  const { baseSandwichPath, appends, sessionDir, actor, repoRoot } = args;
  const localPath = baseSandwichPath.replace(/\.md$/, '.local.md');
  const eventProtocolPath = resolve(repoRoot, 'agents', '_event-protocol.md');
  const hasBase = baseSandwichPath !== '' && existsSync(baseSandwichPath);
  const hasLocal = baseSandwichPath !== '' && existsSync(localPath);
  const needsEventProtocol = EMITTING_ACTORS.has(actor) && existsSync(eventProtocolPath);

  const baseContent = hasBase ? await readFile(baseSandwichPath, 'utf-8') : '';
  const refs = baseContent ? parseInlineRefs(baseContent) : { skills: [], specialists: [] };
  const inlineRefs = [
    ...refs.skills.map((p) => ({ kind: 'skill' as const, path: p })),
    ...refs.specialists.map((p) => ({ kind: 'specialist' as const, path: p })),
  ];

  // Skip assembly only when nothing additive applies (no local override, no
  // runtime appends, no event protocol, and no inline refs to embed).
  if (!hasLocal && appends.length === 0 && !needsEventProtocol && inlineRefs.length === 0) {
    return baseSandwichPath;
  }
  const parts: string[] = [];
  if (hasBase) {
    parts.push(baseContent);
  }
  for (const ref of inlineRefs) {
    const refPath = resolve(repoRoot, ref.path);
    if (!existsSync(refPath)) {
      // Frontmatter declares a file that doesn't exist on disk. Don't crash —
      // emit a marker so observers / replay can see the gap. The agent will
      // then fall back to its own knowledge of the contract.
      parts.push(`<!-- inline ${ref.kind} MISSING: ${ref.path} (not found at ${refPath}) -->`);
      continue;
    }
    const refContent = await readFile(refPath, 'utf-8');
    parts.push(
      `<!-- begin inlined ${ref.kind} (${ref.path}) -->\n${refContent}\n<!-- end inlined ${ref.kind} (${ref.path}) -->`,
    );
  }
  if (needsEventProtocol) {
    const protocol = await readFile(eventProtocolPath, 'utf-8');
    parts.push(
      `<!-- begin event protocol (agents/_event-protocol.md) -->\n${protocol}\n<!-- end event protocol -->`,
    );
  }
  if (hasLocal) {
    const localContent = await readFile(localPath, 'utf-8');
    parts.push(
      `<!-- begin local override (${localPath}) -->\n${localContent}\n<!-- end local override -->`,
    );
  }
  for (const a of appends) {
    parts.push(
      `<!-- begin sandwich_append source=${a.source_id} -->\n${a.text}\n<!-- end sandwich_append -->`,
    );
  }
  const outDir = resolve(sessionDir, 'agent-workspace', actor);
  await mkdir(outDir, { recursive: true });
  const outPath = resolve(outDir, 'sandwich.assembled.md');
  await writeFile(outPath, parts.join('\n\n') + '\n', 'utf-8');
  return outPath;
}
