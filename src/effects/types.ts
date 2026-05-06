/**
 * Effect types — pure descriptors of side effects emitted by the reducer.
 * Dispatchers (live / replay / test) interpret these.
 */

import type { Actor, DraftMessage } from '../protocol/types.js';
import type { ACPredicateLedgerItem, PersistenceProfile } from '../state/types.js';

export type Effect =
  | SpawnEffect
  | AppendEffect
  | HookEffect
  | DoneEffect
  | RollbackEffect
  | StopEffect
  | CancelSpawnEffect
  | QaCheckEffect;

/**
 * PR-ResearcherStage2Binding (2026-05-06) — sentinel value for
 * `SpawnEffect.adapter` meaning "reducer has no opinion; defer to the
 * dispatcher's binding resolution (preset.actors[actor].harness → ambient
 * entry host → claude-local fallback)".
 *
 * Pre-fix the reducer returned a concrete default like 'claude-local' for
 * researcher Stage 2 (text synthesis). The dispatcher's substitution gate
 * then detected the mismatch against any non-claude binding (e.g.
 * researcher=gemini-cli) and overrode the binding to 'claude-local' with
 * `adapter_substituted=true`, even though there was no real substitution
 * cause (no circuit-OPEN, no provider-disabled, no health failure) — the
 * reducer just happened to return claude-local as a fallback. Studio's
 * NodeInspector chip then showed the user's binding as "intended" and
 * claude-local as "actual" for every Stage 2 spawn, despite the user
 * explicitly asking for the binding.
 *
 * With the sentinel the reducer says "follow binding" and the dispatcher
 * resolves it without flagging substitution. Real substitutions (circuit-
 * OPEN, provider gate, health failure, video-Part forced gemini-sdk) still
 * mark `adapter_substituted=true` because they emit a concrete adapter id,
 * not the sentinel.
 *
 * Currently used only by `pickAdapter('researcher')` Stage 2; planner-lead/
 * verifier/builder still emit concrete defaults to preserve existing
 * circuit-OPEN semantics.
 */
export const FOLLOW_BINDING_ADAPTER = '@ambient';

export interface SpawnEffect {
  type: 'spawn';
  actor: Actor;
  /**
   * Adapter id (e.g. 'claude-local', 'codex-local'). Resolved by adapter
   * registry. Special-case: `FOLLOW_BINDING_ADAPTER` ('@ambient') signals
   * "defer to dispatcher binding resolution" — see the const's docstring.
   */
  adapter: string;
  /** Override the system prompt path, defaults to agents/<actor>.md */
  sandwich_path?: string;
  /** Optional first prompt payload (e.g. the goal text). */
  prompt?: string;
  /**
   * v0.2.0 G4 — runtime sandwich appends pulled from task_ledger.facts where
   * category === 'sandwich_append' and target_actor matches (or is undefined).
   * The dispatcher concatenates these onto the base sandwich (and any
   * file-based agents/<actor>.local.md override) before writing the assembled
   * sandwich for the adapter to read.
   */
  sandwich_appends?: { source_id: string; text: string }[];
  /**
   * v0.5 PR-Inbox-Console — Tier 3 pairing. List of user.* event ids drained
   * from `progress_ledger.pending_intervene_ids` when this spawn was scheduled.
   * Forwarded to the adapter via `SpawnRequest.consumedIntervenIds` →
   * `CRUMB_CONSUMED_INTERVENE_IDS` env → `stampEnvMetadata` →
   * `metadata.consumed_intervene_ids` on every emission. Studio inbox panel
   * uses the stamp to fold actor responses under their originating user input.
   */
  consumed_intervene_ids?: string[];
  /**
   * PR-VideoFlow — list of video references (YouTube URLs / local file paths
   * under sessions/<id>/inbox/) the researcher actor should process. Reducer
   * populates this from `state.goal_video_refs` when spawning researcher and
   * `state.goal_has_video_refs` is true. Dispatcher forwards into
   * `SpawnRequest.videoRefs`; adapters (gemini-local + claude-local + codex-
   * local) inline the URLs into the prompt body so the LLM has explicit
   * access without depending on tool-use to read transcript.jsonl. Empty /
   * undefined for non-video runs (text-only research path).
   */
  video_refs?: string[];
  /**
   * PR-OptB-ResearchPlan (2026-05-06) — phase routing hint for the
   * planner-lead actor. When 'research-plan', the dispatcher prepends a
   * marker to the assembled sandwich so the planner LLM dispatches into
   * Phase 1.5 (emit step.research_plan only) instead of the default
   * Phase A (Socratic+Concept) / Phase B (Design+Spec) flow. Set by the
   * reducer's `handoff(stage='video-extraction-complete')` branch; pure
   * documentation hint, has no behavior effect outside the planner-lead
   * sandwich.
   */
  phase_hint?: 'research-plan';
}

export interface AppendEffect {
  type: 'append';
  message: DraftMessage;
}

export interface HookEffect {
  type: 'hook';
  /**
   * Hook kind surfaced to the TUI/CLI as a modal:
   * - stuck         — too many errors (stuck_count >= 5)
   * - partial       — verifier verdict=PARTIAL, user confirm/veto
   * - confirm       — generic confirmation
   * - error         — adapter/runtime error
   * - token_budget  — v0.2.0: session_token_total crossed 40K (50K = hard done)
   * - time_budget   — v0.2.0: session_wall_clock crossed 24min (30min = hard done)
   */
  kind: 'stuck' | 'partial' | 'confirm' | 'error' | 'token_budget' | 'time_budget';
  body: string;
  data?: Record<string, unknown>;
}

export interface DoneEffect {
  type: 'done';
  reason: string;
}

export interface RollbackEffect {
  type: 'rollback';
  /** Roll back to which actor (typically planner-lead for respec). */
  to: Actor;
  feedback: string;
}

export interface StopEffect {
  type: 'stop';
  actor: Actor;
  reason: string;
}

/**
 * v0.4.2 — user-driven mid-spawn cancellation. Reducer emits this when
 * `kind=user.intervene` carries `data.cancel = <actor> | 'all'`. The live
 * dispatcher looks up the active AbortController in its in-memory
 * `activeSpawns` registry and fires `controller.abort()`, sending SIGTERM to
 * the running subprocess via the adapter signal handler. Trade-off: the
 * subprocess is killed mid-edit so partially-written artifacts may be
 * inconsistent — that's the user's explicit ask when they typed `/cancel`.
 *
 * `actor: 'all'` cancels every registered spawn (e.g. user types `/cancel`
 * with no target during a parallel multi-actor flow).
 */
export interface CancelSpawnEffect {
  type: 'cancel_spawn';
  actor: Actor | 'all';
  reason: string;
}

/**
 * v0.1 qa_check — deterministic ground-truth check (no LLM).
 *
 * Pattern: AutoGen Executor (57.6k⭐, "Assistant writes code, Executor executes deterministically").
 * Emitted by reducer after kind=build; dispatcher runs htmlhint + optional playwright;
 * result becomes kind=qa.result transcript event with metadata.deterministic=true.
 *
 * See [[bagelcode-system-architecture-v0.1]] §3.5 (qa.result schema), §7 (3-layer scoring),
 * skills/verification-before-completion.md.
 */
export interface QaCheckEffect {
  type: 'qa_check';
  /** Path to artifact to check (e.g., "artifacts/game.html"). Relative to session dir. */
  artifact: string;
  /** Source build event id (for parent_event_id chain). */
  build_event_id: string;
  /** sha256 of the artifact (for tamper detection between build and qa). */
  artifact_sha256?: string;
  /**
   * v0.3.5 — deterministic AC predicates compiled by planner-lead at spec-seal,
   * pulled from `state.task_ledger.ac_predicates` by the reducer's `build`
   * case. The dispatcher passes these to `runQaCheck` so the AC layer runs
   * alongside the static smoke. Empty when the spec emitted no predicates.
   */
  ac_predicates?: ACPredicateLedgerItem[];
  /**
   * v0.4 Phase 7 — persistence profile pulled from
   * `state.task_ledger.persistence_profile` by the reducer's `build` case.
   * The dispatcher forwards this to `runQaCheck` which dispatches to
   * `runPersistenceCheck` for the per-profile smoke. Undefined → no
   * persistence profile flagged → smoke skipped (un-flagged sessions stay
   * backward-compatible with pre-v0.4 behavior). See
   * `agents/specialists/game-design.md` §1.4.
   */
  persistence_profile?: PersistenceProfile;
  /**
   * v0.5 PR-Controls — input mapping read from `spec.data.controls`. Used by
   * `runPlaywrightSmoke`'s Stage-2 fallback when the first scene is a
   * MenuScene waiting on user input. See `agents/specialists/game-design.md`
   * §4.5. Empty / undefined → no fallback (legacy behavior).
   */
  controls?: { start?: string[]; pointer_fallback?: boolean };
  /**
   * PR-VideoFlow-Round3 (2026-05-05) — engine-agnostic boot probe contract.
   * Builders declare `engine` + `boot_predicate` + `scene_running_predicate`
   * on the `kind=build` event so qa-check verifies ANY engine (Phaser /
   * Three.js / Babylon / vanilla canvas) without hardcoding global names.
   * Reducer's `build` case captures these from `event.data` and forwards to
   * the qa-check effect; runQaCheck threads them into runPlaywrightSmoke.
   * When omitted (legacy spec / Phaser-only sessions), Stage 1 + Stage 2
   * fall back to PHASER_BOOTED_PROBE / SCENE_RUNNING_PROBE.
   * See agents/specialists/game-design.md §1 + agents/builder.md.
   */
  boot_hint?: { engine?: string; boot_predicate?: string; scene_running_predicate?: string };
}
