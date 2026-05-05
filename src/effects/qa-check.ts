/**
 * qa-check — deterministic ground-truth quality check for builder artifacts.
 *
 * No LLM call. Runs:
 *   1. HTML lint (DOCTYPE / viewport meta / script tag) — built-in regex parser, no dep
 *   2. Phaser CDN reference check (script tag pattern)
 *   3. Playwright headless smoke (auto-detect — runs when `playwright` is installed)
 *   4. Cross-browser portability (single-browser chromium smoke as P0 ground truth)
 *
 * No bundle size cap (v0.4.0): single-shot quality wins over compression budget.
 * Multi-file bundle bytes are reported in `loc_own_bytes` for telemetry only.
 *
 * Output: QaResult — fed back to transcript as kind=qa.result with metadata.deterministic=true.
 *
 * Pattern: AutoGen Executor (57.6k⭐). See [[bagelcode-system-architecture-v0.1]] §7.
 * Sister: skills/verification-before-completion.md (verifier reads qa.result as D2 ground truth).
 *
 * Frontier backing (P0-2 of `wiki/synthesis/bagelcode-scoring-ratchet-frontier-2026-05-02.md`):
 * SWE-bench Verified 2025 top10 / Cognition Devin "Don't Build Multi-Agents" Jun 2025 /
 * DeepSeek-R1 Jan 2025 — all converge on rule-based exec gate as the strongest D2 signal.
 *
 * Playwright detection contract:
 *   - Auto-detected via dynamic import. Install locally with:
 *       npm i -D playwright && npx playwright install chromium
 *   - When installed and smoke run succeeds → `first_interaction='ok'`, `cross_browser_smoke='ok'`.
 *   - When installed and smoke run fails → `first_interaction='fail'`, `exec_exit_code=1`.
 *   - When NOT installed (default behavior):
 *       `first_interaction='skipped'`, lint_findings includes guidance, `exec_exit_code` unchanged.
 *   - When `CRUMB_QA_REQUIRE_PLAYWRIGHT=1` is set and Playwright is missing →
 *       `first_interaction='fail'`, `exec_exit_code=1` (strict gate; recommended for CI).
 *   - When `CRUMB_QA_PLAYWRIGHT_OPTIONAL=1` is set → suppress the missing-dep finding
 *       (silent skip — prior behavior, kept for backward-compat).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

import type { PersistenceProfile } from '../state/types.js';

import type { ACPredicateItem, ACResult } from './qa-interactive.js';
import type { PersistenceCheckResult } from './qa-persistence.js';

export type { ACPredicateItem, ACResult } from './qa-interactive.js';
export type { PersistenceCheckResult, PersistenceStatus } from './qa-persistence.js';

export interface QaResult {
  /** Overall lint pass — DOCTYPE + viewport + script tag all present. */
  lint_passed: boolean;
  /** Exit code analog: 0 = lint+size+phaser all OK, 1 = any fail. */
  exec_exit_code: number;
  /** Phaser CDN reference detected. */
  phaser_loaded: boolean;
  /** Optional playwright smoke result; "ok" / "fail" / "skipped". */
  first_interaction: 'ok' | 'fail' | 'skipped';
  /** sha256 of the checked artifact. */
  artifact_sha256: string;
  /** Wall time of the check in ms. */
  runtime_ms: number;
  /** D6 portability — cross-browser smoke result. Optional, skipped by default. */
  cross_browser_smoke?: 'ok' | 'fail' | 'skipped';
  /**
   * D6 portability supplement — PWA offline-boot test (setOffline + reload).
   * Skipped when artifact has no `sw.js` sibling. Frontier-aligned with
   * ArtifactsBench (arXiv:2507.04952) multi-step "first_interaction" verification.
   */
  pwa_offline_boot?: 'ok' | 'fail' | 'skipped';
  /** Phaser scene reached SYS.RUNNING(5) on first load. Stage 2 — informational. */
  phaser_scene_running?: boolean;
  /**
   * Phaser.Game booted (game.isBooted === true) on first load. Stage 1 —
   * lighter signal than phaser_scene_running. Lets the verifier's CourtEval
   * tell apart "lib boot fail" (D2=0 hard, no AC runtime) from "lib booted
   * but scene boot slow / awaiting input" (D2=0 by ground-truth lookup but
   * D6 portability has more nuance + AC predicates may have run).
   */
  phaser_booted?: boolean;
  /**
   * v0.5 PR-Controls — true when SYS.RUNNING was reached only after the
   * controls.start[] fallback input loop synthesized keypresses (or canvas
   * click via pointer_fallback). Verifier weighs D5.vibe lower when true:
   * a premium game's demo intro auto-advances rather than blocking on
   * an explicit button press.
   */
  phaser_started_via_controls_fallback?: boolean;
  /**
   * v0.5 PR-Juice — `src/systems/JuiceManager.js` (or any file exporting
   * TIMINGS / SHAKE / POOLS) present in the multi-file bundle.
   * agents/specialists/game-vibe.md declares this file binding for D5.vibe;
   * absent → anti-deception Rule 9 caps D5 at 4. Always set when artifact
   * is a multi-file bundle; absent (undefined) for single-file artifacts
   * (legacy single-file profile, retired in v0.4 but mock fixtures).
   */
  juice_manager_present?: boolean;
  /**
   * v0.5 PR-Juice — coarse polish density score derived from a regex sweep
   * over the bundle's `src/**` JS files. Counts: tween/Tween calls,
   * camera.shake, scaleTo/yoyo, particles/ParticleEmitter, audio context
   * createOscillator/createBuffer. Surface for verifier D5 weighting; not
   * a hard gate (heuristic, framework-version-sensitive). Higher = juicier.
   */
  juice_density?: number;
  /**
   * v0.3.5 — per-AC deterministic results from `qa-interactive.ts`. Empty
   * array = caller passed no `ac_predicates` (legacy spec or all-subjective);
   * non-empty = each entry's status is the single-origin ground truth for
   * that AC, anti-deception Rule 1-extended (LLM may not forge AC pass/fail).
   * See `agents/specialists/game-design.md` §AC-Predicate-Compile.
   */
  ac_results?: ACResult[];
  /** Number of `ac_results` with status === 'PASS'. */
  ac_pass_count?: number;
  /** Length of `ac_results`. */
  ac_total?: number;
  /**
   * v0.4 Phase 7 — per-`PersistenceProfile` smoke result. Set when the caller
   * passes `persistenceProfile` (forwarded from `task_ledger.persistence_profile`
   * via `QaCheckEffect`). Undefined → smoke skipped (un-flagged session).
   * `status === 'fail'` contributes to `exec_exit_code = 1`; `partial` and
   * `skipped` do not. See `agents/specialists/game-design.md` §1.4.
   */
  persistence_check?: PersistenceCheckResult;
  /**
   * v0.5 PR-RuntimeSmoke — Stage 3 progress signal. After SYS.RUNNING, the
   * playwright runner synthesizes `controls.start[]` keypresses for 3s and
   * checks whether ANY monotonic progress indicator advanced (cameras
   * scrollX, player.x/y, scoreManager.distance|score). Catches the
   * 01KQS37Z capybara failure family — game booted, qa says PASS, but
   * playable input never advances state (low-jump / wrong-key wired /
   * additive-gravity).
   *   - 'ok'      → progress detected
   *   - 'stalled' → no progress despite synthesized input → strict mode
   *                 sets exec_exit_code=1 (CRUMB_QA_RUNTIME_STRICT=1)
   *   - 'skipped' → no scene reached RUNNING / no probe attachable
   */
  runtime_progress?: 'ok' | 'stalled' | 'skipped';
  /**
   * v0.5 PR-RuntimeSmoke — Stage 3 leak signal. Display-list + active-tween
   * count delta over the 3s stress phase. `leakSuspected=true` when either
   * delta exceeds the per-counter threshold. Catches the JuiceManager /
   * emitDust regression family (per-event ParticleEmitter accumulation,
   * delayedCall queue not cleared on shutdown). Strict mode
   * (CRUMB_QA_RUNTIME_STRICT=1) sets exec_exit_code=1 when leakSuspected.
   */
  runtime_resource_delta?: {
    displayListDelta: number;
    tweenDelta: number;
    leakSuspected: boolean;
  };
  /**
   * v0.5 PR-Invariant — Stage 4 player-below-ground signal. Compares the
   * largest playerY observed during the 3 s stress phase against the
   * scene's ground baseline (`game.tuning.world.ground_y` /
   * `window.__GROUND_Y__` / `main.player.groundY`, in priority order).
   * Threshold = `groundY + 32 px` tolerance (canonical body-sprite offset
   * shifts during slide states + visual mascot offsets). Catches the
   * 01KQS37Z capybara failure mode (manual y-clamp + additive gravity
   * tunneling). When `playerBelowGround=true` and verdict=PASS, anti-
   * deception Rule 13 caps D2 at 2.
   */
  runtime_invariants?: {
    groundY: number | null;
    minPlayerY: number;
    playerBelowGround: boolean;
  };
  /**
   * Bundle bytes — for multi-file (`index.html` entry), this is the recursive sum
   * of every file under the bundle root. For a single-file artifact it is the
   * file's own size. Excludes CDN-loaded scripts (external URLs).
   */
  loc_own_bytes: number;
  /** Number of files in the bundle. 1 for single-file artifacts. */
  bundle_file_count?: number;
  /** Detailed lint findings (one per failed check). */
  lint_findings: string[];
}

const LINT_RULES: Array<{ name: string; test: (html: string) => boolean; message: string }> = [
  {
    name: 'doctype',
    test: (html) => /<!doctype\s+html>/i.test(html),
    message: 'missing <!DOCTYPE html>',
  },
  {
    name: 'viewport',
    test: (html) => /<meta[^>]+name=["']viewport["'][^>]+>/i.test(html),
    message: 'missing <meta name="viewport">',
  },
  {
    name: 'phaser_cdn',
    test: (html) => /<script[^>]+src=["'][^"']*phaser[^"']*["']/i.test(html),
    message: 'missing Phaser CDN <script src=...>',
  },
  {
    name: 'has_script_body',
    test: (html) => /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/i.test(html),
    message: 'missing inline <script> body (game logic)',
  },
];

// v0.4.0: bundle size cap removed alongside single-file profile retirement
// (game-design.md §1 line 18). Bytes still walked + reported for telemetry,
// never used as a pass/fail gate — single-shot quality > compression budget.

function isMultiFileBundle(artifactPath: string): boolean {
  return basename(artifactPath) === 'index.html';
}

/**
 * v0.5 PR-Juice — scan a multi-file bundle for the polish-layer signal that
 * `agents/specialists/game-vibe.md` declares binding for D5.vibe rubric.
 *
 * Two outputs:
 *
 * 1. `juice_manager_present` — true when any file under `src/` (a) is named
 *    JuiceManager.js, OR (b) exports the trio TIMINGS / SHAKE / POOLS the
 *    spec calls out. Boolean is consumed by anti-deception Rule 9 (missing
 *    → D5 ≤ 4) so a builder can't claim "feels juicy" without the file.
 *
 * 2. `juice_density` — count of polish-layer call sites across the bundle's
 *    .js files. Patterns mirror the per-profile guidance in
 *    `agents/specialists/game-vibe.md`:
 *    - `tweens?.add` / `tween(` / Phaser tween chains
 *    - `camera.shake` / `cameras.main.shake`
 *    - `particles?.createEmitter` / `ParticleEmitter` / `THREE.Points`
 *    - `setTimeout(..., 16)` style hit-pause / `time.delayedCall`
 *    - Web Audio: `createOscillator` / `createBuffer` / `decodeAudioData`
 *    Higher density = more polish moments wired up. Heuristic only —
 *    framework-version-sensitive — so the verifier weights it, not gates.
 *
 * Best-effort: fs failures degrade silently to `juice_manager_present=false`
 * and `juice_density=0`. Single-file artifacts return undefined for both
 * (no `src/` to walk).
 */
const JUICE_PATTERNS = [
  /\btweens?\s*\.\s*add\b/g,
  /\btween\s*\(/g,
  /\bcameras?\s*\.\s*(?:main\s*\.\s*)?shake\b/g,
  /\bcreateEmitter\b/g,
  /\bParticleEmitter\b/g,
  /\bTHREE\s*\.\s*Points\b/g,
  /\bdelayedCall\b/g,
  /\bcreateOscillator\b/g,
  /\bcreateBuffer\b/g,
  /\bdecodeAudioData\b/g,
];

function scanJuiceSignals(bundleRoot: string): {
  juiceManagerPresent: boolean;
  juiceDensity: number;
} {
  let juiceManagerPresent = false;
  let juiceDensity = 0;
  const stack: string[] = [bundleRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.(js|mjs|ts)$/i.test(entry.name)) continue;
      // JuiceManager filename match (game-vibe.md binding).
      if (/^juicemanager\.(js|mjs|ts)$/i.test(entry.name)) {
        juiceManagerPresent = true;
      }
      let body: string;
      try {
        body = readFileSync(full, 'utf-8');
      } catch {
        continue;
      }
      // TIMINGS + SHAKE + POOLS export trio (file may be named differently).
      if (
        !juiceManagerPresent &&
        /\bTIMINGS\b/.test(body) &&
        /\bSHAKE\b/.test(body) &&
        /\bPOOLS\b/.test(body)
      ) {
        juiceManagerPresent = true;
      }
      for (const pat of JUICE_PATTERNS) {
        const matches = body.match(pat);
        if (matches) juiceDensity += matches.length;
      }
    }
  }
  return { juiceManagerPresent, juiceDensity };
}

function walkBundle(root: string): { totalBytes: number; fileCount: number } {
  let totalBytes = 0;
  let fileCount = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          totalBytes += statSync(full).size;
          fileCount += 1;
        } catch {
          // Symlink targets that disappeared mid-walk; ignore.
        }
      }
    }
  }
  return { totalBytes, fileCount };
}

/**
 * Run the deterministic check. Pure function of (artifact path) → result.
 *
 * Mock fixtures (path ending in `.mock.html`) return deterministic PASS.
 *
 * **Missing artifact is NOT a fixture — it's a builder failure.** v0.3.1 splits
 * the two cases that used to share a fall-through: a real builder spawn that
 * crashed before writing any file must NOT be rewarded with a fake PASS,
 * because the verifier reads `qa.result.exec_exit_code` as D2 ground truth
 * and a phantom 0 would force D2=5 + verdict=PASS through anti-deception
 * Rules 1–2. Now: missing artifact returns `exec_exit_code=1 + lint_passed=false
 * + lint_findings=['artifact_missing: ...']` so D2 collapses to 0 and the
 * audit trail surfaces the real failure mode.
 */
export async function runQaCheck(
  artifactPath: string,
  acPredicates: ACPredicateItem[] = [],
  persistenceProfile?: PersistenceProfile,
  controls?: { start?: string[]; pointer_fallback?: boolean },
  bootHint?: { engine?: string; boot_predicate?: string; scene_running_predicate?: string },
): Promise<QaResult> {
  const start = Date.now();

  // Mock fixture path — deterministic PASS (CI / mock adapter only).
  if (artifactPath.endsWith('.mock.html')) {
    return {
      lint_passed: true,
      exec_exit_code: 0,
      phaser_loaded: true,
      first_interaction: 'skipped',
      artifact_sha256: 'a'.repeat(64),
      runtime_ms: Date.now() - start,
      cross_browser_smoke: 'skipped',
      loc_own_bytes: 0,
      lint_findings: [],
    };
  }

  // Real builder run — missing artifact = builder failure, NOT a fixture.
  // Surface it as a hard FAIL so anti-deception D2/D6 force D2=0.
  if (!existsSync(artifactPath)) {
    return {
      lint_passed: false,
      exec_exit_code: 1,
      phaser_loaded: false,
      first_interaction: 'fail',
      artifact_sha256: '',
      runtime_ms: Date.now() - start,
      cross_browser_smoke: 'fail',
      loc_own_bytes: 0,
      lint_findings: [`artifact_missing: ${artifactPath} not written by builder`],
    };
  }

  const html = readFileSync(artifactPath, 'utf-8');
  const sha256 = createHash('sha256').update(html).digest('hex');

  const findings: string[] = [];
  for (const rule of LINT_RULES) {
    if (!rule.test(html)) findings.push(rule.message);
  }

  const phaserLoaded = LINT_RULES[2]!.test(html);
  const lintPassed = findings.length === 0;

  // Walk multi-file bundle directory when entry is `index.html`; otherwise
  // single-file artifact size. Reported as `loc_own_bytes` for telemetry only —
  // no pass/fail gate (single-shot quality > compression budget).
  let bundleBytes: number;
  let bundleFileCount: number;
  let juiceManagerPresent: boolean | undefined;
  let juiceDensity: number | undefined;
  if (isMultiFileBundle(artifactPath)) {
    const walked = walkBundle(dirname(artifactPath));
    bundleBytes = walked.totalBytes;
    bundleFileCount = walked.fileCount;
    const juice = scanJuiceSignals(dirname(artifactPath));
    juiceManagerPresent = juice.juiceManagerPresent;
    juiceDensity = juice.juiceDensity;
  } else {
    bundleBytes = statSync(artifactPath).size;
    bundleFileCount = 1;
  }

  // Playwright smoke — auto-detect via dynamic import.
  // See module header for the full detection contract (env: CRUMB_QA_REQUIRE_PLAYWRIGHT,
  // CRUMB_QA_PLAYWRIGHT_OPTIONAL).
  let firstInteraction: QaResult['first_interaction'] = 'skipped';
  let crossBrowserSmoke: QaResult['cross_browser_smoke'] = 'skipped';
  let pwaOfflineBoot: QaResult['pwa_offline_boot'] = 'skipped';
  let phaserSceneRunning: QaResult['phaser_scene_running'];
  let phaserBooted: QaResult['phaser_booted'];
  let phaserStartedViaControlsFallback: QaResult['phaser_started_via_controls_fallback'];
  let runtimeProgress: QaResult['runtime_progress'];
  let runtimeResourceDelta: QaResult['runtime_resource_delta'];
  let runtimeInvariants: QaResult['runtime_invariants'];
  const requirePlaywright = process.env.CRUMB_QA_REQUIRE_PLAYWRIGHT === '1';
  const playwrightOptional = process.env.CRUMB_QA_PLAYWRIGHT_OPTIONAL === '1';
  // v0.5 PR-RuntimeSmoke — strict gate. Default off so adoption can ratchet
  // gradually (informational findings flow into verifier's CourtEval first,
  // hard exec gating later when false-positive rate is calibrated). Set to
  // 1 in CI of curated game suites to enforce.
  const runtimeStrict = process.env.CRUMB_QA_RUNTIME_STRICT === '1';
  let playwrightUnavailable = false;
  try {
    const { runPlaywrightSmoke } = await import('./qa-check-playwright.js');
    const smoke = await runPlaywrightSmoke(artifactPath, controls, bootHint);
    firstInteraction = smoke.firstInteraction;
    crossBrowserSmoke = smoke.crossBrowser;
    pwaOfflineBoot = smoke.pwaOffline ?? 'skipped';
    phaserSceneRunning = smoke.phaserSceneRunning;
    phaserBooted = smoke.phaserBooted;
    phaserStartedViaControlsFallback = smoke.phaserStartedViaControlsFallback;
    runtimeProgress = smoke.runtimeProgress;
    runtimeResourceDelta = smoke.runtimeResourceDelta;
    runtimeInvariants = smoke.runtimeInvariants;
    if (smoke.firstInteraction === 'fail') {
      findings.push(`playwright smoke failed: ${smoke.reason ?? 'unknown'}`);
    }
    if (pwaOfflineBoot === 'fail') {
      findings.push(
        'pwa offline-boot failed (sw.js precache likely incomplete — cross-origin CDN scripts not cached)',
      );
    }
    if (runtimeProgress === 'stalled') {
      findings.push(
        'runtime stalled (Stage 3): scene reached SYS.RUNNING but no progress signal advanced ' +
          'after 3s of synthesized input — likely low-jump (additive gravity), wrong key wired ' +
          '(builder.data.controls vs spec mismatch), or stuck game loop. See ' +
          "agents/specialists/game-design.md §4.7 + agents/builder.md DON'T (additive gravity).",
      );
    }
    if (runtimeResourceDelta?.leakSuspected) {
      findings.push(
        `runtime leak suspected (Stage 3): displayList +${runtimeResourceDelta.displayListDelta}, ` +
          `tweens +${runtimeResourceDelta.tweenDelta} after 3s stress — likely per-event ` +
          'add.particles() without destroy, or delayedCall queue not cleared on shutdown. ' +
          "See agents/specialists/game-design.md §4.7 + agents/builder.md DON'T (Phaser cleanup).",
      );
    }
    if (runtimeInvariants?.playerBelowGround) {
      findings.push(
        `runtime invariant violated (Stage 4): player.y reached ${runtimeInvariants.minPlayerY} ` +
          `(ground baseline ${runtimeInvariants.groundY ?? 'unknown'}; tolerance ±32 px) — ` +
          'likely manual y-clamp anti-pattern in Player.update() instead of an ' +
          'ArcadePhysics collider, OR additive body+world gravity tunneling through ground. ' +
          'See wiki/references/bagelcode-phaser-ground-collision-2026-05-05.md + ' +
          "agents/builder.md DON'T (manual y-clamp).",
      );
    }
  } catch (err) {
    // Distinguish "playwright not installed" (module-not-found) from "smoke errored".
    const msg = (err as Error)?.message ?? String(err);
    const isMissing = /Cannot find (module|package)|MODULE_NOT_FOUND|playwright/i.test(msg);
    playwrightUnavailable = isMissing;
    if (isMissing) {
      if (requirePlaywright) {
        firstInteraction = 'fail';
        findings.push(
          'playwright required (CRUMB_QA_REQUIRE_PLAYWRIGHT=1) but not installed; install: npm i -D playwright && npx playwright install chromium',
        );
      } else if (!playwrightOptional) {
        // Default: signal the gap without failing — verifier sees the warning in lint_findings.
        findings.push(
          'playwright not installed (D6 portability unverified); install: npm i -D playwright && npx playwright install chromium',
        );
      }
      // If CRUMB_QA_PLAYWRIGHT_OPTIONAL=1 → silent skip, no finding.
    } else {
      // Real runtime error in the smoke run itself (not a missing-dep): always surface as fail.
      firstInteraction = 'fail';
      findings.push(`playwright smoke errored: ${msg}`);
    }
  }

  // v0.3.5 — AC predicate runner (deterministic, no LLM). Skipped silently
  // when planner-lead emitted no `ac_predicates` (legacy spec) OR when
  // playwright is unavailable (the inner runner SKIPs every item).
  let acResults: ACResult[] = [];
  let acPassCount = 0;
  if (acPredicates.length > 0 && firstInteraction === 'ok') {
    try {
      const { runACInteractive } = await import('./qa-interactive.js');
      const ac = await runACInteractive(artifactPath, acPredicates);
      acResults = ac.results;
      acPassCount = ac.passed;
      if (ac.passed < ac.total) {
        const failedIds = ac.results
          .filter((r) => r.status !== 'PASS')
          .map((r) => r.ac_id)
          .join(', ');
        findings.push(`ac predicates failed (${ac.total - ac.passed}/${ac.total}): ${failedIds}`);
      }
    } catch (err) {
      findings.push(`ac-interactive errored: ${(err as Error).message.slice(0, 200)}`);
    }
  }

  // v0.4 Phase 7 — per-profile persistence smoke (skipped when undefined).
  // `fail` blocks exec_exit_code; `partial` / `skipped` do not (verifier
  // reads PARTIAL as "evidence absent", not "evidence contradicts").
  let persistenceCheck: PersistenceCheckResult | undefined;
  if (persistenceProfile) {
    try {
      const { runPersistenceCheck } = await import('./qa-persistence.js');
      persistenceCheck = await runPersistenceCheck(artifactPath, persistenceProfile);
      if (persistenceCheck.status === 'fail') {
        findings.push(
          `persistence smoke (${persistenceProfile}) failed: ${persistenceCheck.findings.join('; ')}`,
        );
      }
    } catch (err) {
      findings.push(`persistence smoke errored: ${(err as Error).message.slice(0, 200)}`);
    }
  }

  const playwrightFailed = firstInteraction === 'fail';
  const playwrightBlocks = playwrightFailed || (playwrightUnavailable && requirePlaywright);
  const acFailed = acResults.length > 0 && acPassCount < acResults.length;
  const persistenceFailed = persistenceCheck?.status === 'fail';
  // v0.5 PR-RuntimeSmoke — strict gating. Off by default (lint_findings only);
  // when CRUMB_QA_RUNTIME_STRICT=1 a stalled/leaky runtime fails the build.
  const runtimeBlocks =
    runtimeStrict &&
    (runtimeProgress === 'stalled' ||
      runtimeResourceDelta?.leakSuspected === true ||
      runtimeInvariants?.playerBelowGround === true);
  const allOk =
    lintPassed && !playwrightBlocks && !acFailed && !persistenceFailed && !runtimeBlocks;

  return {
    lint_passed: lintPassed,
    exec_exit_code: allOk ? 0 : 1,
    phaser_loaded: phaserLoaded,
    first_interaction: firstInteraction,
    artifact_sha256: sha256,
    runtime_ms: Date.now() - start,
    cross_browser_smoke: crossBrowserSmoke,
    pwa_offline_boot: pwaOfflineBoot,
    ...(phaserSceneRunning !== undefined ? { phaser_scene_running: phaserSceneRunning } : {}),
    ...(phaserBooted !== undefined ? { phaser_booted: phaserBooted } : {}),
    ...(phaserStartedViaControlsFallback ? { phaser_started_via_controls_fallback: true } : {}),
    ...(juiceManagerPresent !== undefined ? { juice_manager_present: juiceManagerPresent } : {}),
    ...(juiceDensity !== undefined ? { juice_density: juiceDensity } : {}),
    ...(acResults.length > 0
      ? { ac_results: acResults, ac_pass_count: acPassCount, ac_total: acResults.length }
      : {}),
    ...(persistenceCheck ? { persistence_check: persistenceCheck } : {}),
    ...(runtimeProgress !== undefined ? { runtime_progress: runtimeProgress } : {}),
    ...(runtimeResourceDelta !== undefined ? { runtime_resource_delta: runtimeResourceDelta } : {}),
    ...(runtimeInvariants !== undefined ? { runtime_invariants: runtimeInvariants } : {}),
    loc_own_bytes: bundleBytes,
    bundle_file_count: bundleFileCount,
    lint_findings: findings,
  };
}
