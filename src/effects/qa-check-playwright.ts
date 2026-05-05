/**
 * Playwright smoke test for QA check — frontier-aligned (P0-2 + 2026 upgrade).
 *
 * Loaded lazily by qa-check.ts via dynamic import. When the `playwright` package
 * is not installed, the dynamic import fails and qa-check.ts handles it
 * (signal-only by default; strict-fail when `CRUMB_QA_REQUIRE_PLAYWRIGHT=1`).
 *
 * Smoke procedure (multi-file PWA aware):
 *   1. Spin up a localhost HTTP server rooted at the artifact's parent dir.
 *      Required because ES module imports + service worker registration
 *      do not work over file:// in Chromium.
 *   2. Launch Chromium headless, navigate to http://127.0.0.1:PORT/<entry>.
 *   3. Wait up to 5s for a `<canvas>` element (Phaser 3.80 creates one in Game.boot).
 *   4. Wait up to 5s for Phaser scene to reach SYS.RUNNING (status === 5) — the
 *      ArtifactsBench-aligned "first_interaction" frontier (arXiv:2507.04952):
 *      a `<canvas>` alone does not prove the game booted, only that Phaser
 *      created its surface. SYS.RUNNING means Scene.create() completed and
 *      update() is firing.
 *   5. Watch console for `error`-level messages and uncaught pageerrors during
 *      the next 1500 ms — any → fail.
 *   6. (PWA path) `context.setOffline(true)` and reload. If the page boots from
 *      service worker cache (canvas + SYS.RUNNING reached again) report
 *      pwaOffline = 'ok'. Skipped silently when no `sw.js` sibling file (the
 *      artifact is not a PWA).
 *
 * Frontier backing:
 *   - SWE-bench Verified 2025 + Cognition Devin Jun 2025 — rule-based exec gate
 *     is the strongest D2 ground truth.
 *   - ArtifactsBench (arXiv:2507.04952) — 94.4% human agreement; "first_interaction"
 *     unit-of-evidence requires multi-step verification beyond <canvas>.
 *   - VideoGameQA-Bench (arXiv:2505.15952, Sony) — boot detection alone is
 *     insufficient; scene-state observation matters.
 *   - Karpathy autoresearch (2026-03) — immutable harness, fixed time-box.
 *
 * cf. wiki/synthesis/bagelcode-scoring-ratchet-frontier-2026-05-02.md §7 P0-2.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, basename, join, extname, resolve } from 'node:path';

export interface PlaywrightSmokeResult {
  firstInteraction: 'ok' | 'fail';
  crossBrowser: 'ok' | 'fail';
  /** PWA offline second-load test result; 'skipped' when artifact has no sw.js sibling. */
  pwaOffline?: 'ok' | 'fail' | 'skipped';
  /**
   * v0.5 PR-RuntimeSmoke — Stage 3 progress signal. After SYS.RUNNING, synthesize
   * `controls.start[]` keypresses for 3s and check whether ANY monotonic progress
   * indicator advanced (cameras.main.scrollX / player.x / scoreManager.distance).
   *   - 'ok'      → progress detected (e.g. capybara would have scrolled or jumped)
   *   - 'stalled' → no progress despite synthesized input (low-jump / wrong-key
   *                 wiring / additive-gravity regression — the 01KQS37Z failure mode)
   *   - 'skipped' → game has no progress probe attachable (turn-based / idle / etc.)
   */
  runtimeProgress?: 'ok' | 'stalled' | 'skipped';
  /**
   * v0.5 PR-RuntimeSmoke — Stage 3 resource leak signal. Display-list +
   * active-tween count delta over the 3s stress phase. Heuristic: >100 display
   * list delta OR >50 tween delta with no scene-transition flag → leak suspected
   * (the JuiceManager / emitDust regression family).
   */
  runtimeResourceDelta?: {
    displayListDelta: number;
    tweenDelta: number;
    leakSuspected: boolean;
  };
  /**
   * v0.5 PR-Invariant — Stage 4 runtime invariant probe. Tracks min(player.y)
   * across the 3 s stress phase. When the probe samples player.y BELOW the
   * scene's ground baseline (game.tuning.world.ground_y or window.__GROUND_Y__,
   * whichever is set) by more than the tolerance, flags the build as
   * `playerBelowGround=true`. Catches the 01KQS37Z capybara failure family —
   * manual y-clamp anti-pattern + additive-gravity tunneling. See
   * wiki/references/bagelcode-phaser-ground-collision-2026-05-05.md.
   *   - groundY        → the canonical ground baseline read from the scene
   *   - minPlayerY     → smallest player.y (largest "down" — Phaser y axis
   *                       is screen-down so larger y = lower on screen)
   *   - playerBelowGround → strictly: minPlayerY > groundY + 32 px tolerance
   *
   * 32 px tolerance covers the body-sprite offset shifts during slide states
   * + the capybara head poking ~16 px above the bike sprite's bottom origin.
   * Raise the bar carefully — false positives here look like pipeline noise
   * to a busy maintainer.
   */
  runtimeInvariants?: {
    groundY: number | null;
    minPlayerY: number;
    playerBelowGround: boolean;
  };
  /**
   * Stage 2 — any scene reached SYS.RUNNING(5) within the timeout. Informational
   * (ArtifactsBench arXiv:2507.04952's "first interaction available" marker).
   */
  phaserSceneRunning?: boolean;
  /**
   * Stage 1 — Phaser.Game booted (game.isBooted === true) within the timeout.
   * Lighter signal than Stage 2 — confirms the lib + ES module chain loaded
   * and the runtime is alive even when scenes haven't transitioned to RUNNING
   * (e.g. asset preload still flushing, or first scene hangs in a user-input
   * wait). Surfaced in qa.result so the verifier's CourtEval can distinguish
   * "lib boot fail" (D2=0 hard) from "lib boot OK but scene boot slow"
   * (D2=0 still by ground truth but D6 portability has more nuance + AC
   * predicates worth running).
   */
  phaserBooted?: boolean;
  /**
   * v0.5 PR-Controls — true when Stage 2 (SYS.RUNNING) only succeeded after
   * the controls fallback input loop synthesized a keypress / canvas click.
   * Surfaced into qa.result so verifier knows MenuScene was bridged, not
   * native-booted. PASS verdict still possible but D5.vibe should weigh
   * "premium games auto-advance demo intros" if this is true.
   */
  phaserStartedViaControlsFallback?: boolean;
  /** Failure detail for lint_findings; absent when ok. */
  reason?: string;
}

/**
 * v0.5 PR-Controls — input mapping read from spec.data.controls. Drives
 * qa-check's Stage-2 fallback when the first scene is a MenuScene waiting
 * on user input. See `agents/specialists/game-design.md` §4.5.
 */
export interface ControlsHint {
  start?: string[];
  pointer_fallback?: boolean;
}

/**
 * PR-VideoFlow-Round3 (2026-05-05) — engine-agnostic boot probe contract.
 *
 * Builders declare the engine + boot signals on the `kind=build` event so
 * qa-check can verify ANY engine (Phaser / Three.js r170 / Babylon 7.x /
 * vanilla canvas) without hardcoding global names. When the builder emits
 * `data.boot_predicate` + `data.scene_running_predicate`, Stage 1 / Stage 2
 * evaluate those JS expressions via `page.evaluate(...)` instead of the
 * Phaser-specific PHASER_BOOTED_PROBE / SCENE_RUNNING_PROBE.
 *
 * Predicates MUST be:
 *   - pure JS expressions returning boolean (no `return`, no statements)
 *   - side-effect free
 *   - ≤500 chars
 *   - non-trivial (anti-deception Rule blocks `true` / `1==1` / etc)
 *
 * When omitted (legacy spec, pre-Round3 transcripts), falls back to the
 * Phaser-hardcoded default — backward compat for v0.3-v0.5 sessions.
 *
 * See agents/specialists/game-design.md §1 + agents/builder.md engine
 * examples for the canonical predicate templates per engine.
 */
export interface BootHint {
  /** e.g. "phaser@3.80", "three@r170", "babylon@7.x". Informational. */
  engine?: string;
  /** "lib loaded + game alive" predicate — Stage 1. */
  boot_predicate?: string;
  /** "frame loop ticking" predicate — Stage 2. */
  scene_running_predicate?: string;
}

const NAV_TIMEOUT_MS = 5000;
const CANVAS_TIMEOUT_MS = 5000;
// Stage 1 — Phaser.Game.isBooted gate (lib + module chain loaded). Tighter
// because if Phaser itself didn't boot in 5s, something fundamental is wrong.
const PHASER_BOOTED_TIMEOUT_MS = 5000;
// Stage 2 — any scene SYS.RUNNING gate. Multi-file PWA boot chain (ES module
// imports + procedural sprite generation in BootScene + scene transition to
// MenuScene) routinely sits in the 5-9s range; the previous 5s cap rejected
// well-formed builds purely on cold-start latency. 10s leaves headroom while
// still flagging genuinely stuck scenes (infinite loop, missing asset, etc.).
const SCENE_RUNNING_TIMEOUT_MS = 10_000;
// v0.5 PR-Controls — extra retry budget after synthesizing a controls.start
// keypress / pointer-fallback click. MenuScene → GameScene transitions
// typically take 100-500ms after input, but BootScene preload still flushing
// can stretch it; 5s is a safe ceiling without re-introducing the "false fail
// on cold paint" failure mode.
const CONTROLS_FALLBACK_RETRY_MS = 5000;
const CONSOLE_WATCH_MS = 1500;
const OFFLINE_RELOAD_TIMEOUT_MS = 5000;
// v0.5 PR-RuntimeSmoke — Stage 3 stress phase budget. 3s of synthesized
// keypresses at 150ms cadence = ~20 input events. Enough to surface
// "low-jump never clears first obstacle" + "particle emitter accumulation"
// failure modes without ballooning qa-check wall-clock past the 120s
// QA_CHECK_TIMEOUT_MS hard cap (Stage 1+2+3+offline ~= 25-35s budget).
const RUNTIME_STRESS_DURATION_MS = 3000;
const RUNTIME_STRESS_KEYPRESS_INTERVAL_MS = 150;
// Heuristic thresholds — calibrated against the 01KQS37Z capybara session
// (each emitDust call added 1 ParticleEmitterManager to display list +
// 1 tween for camera lean; 20 inputs over 3s = ~20 leaked managers + ~20
// leaked tweens). Stay conservative to avoid false positives on legitimate
// games that spawn many entities (match-3 grid refills add ~36 sprites per
// clear, action games spawn projectile pools, etc.).
const RUNTIME_LEAK_DISPLAY_LIST_THRESHOLD = 100;
const RUNTIME_LEAK_TWEEN_THRESHOLD = 50;
// PR-Invariant — Stage 4 ground tolerance. The body-sprite offset shifts
// during slide states + canonical capybara has a 16 px head pop above the
// bottom origin, so a strict `playerY > groundY` test false-positives.
// 32 px tolerance is the canonical "you've meaningfully fallen through"
// threshold (covers slide setSize transitions + visual mascot offsets).
const RUNTIME_GROUND_TOLERANCE_PX = 32;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/**
 * Spin up an ephemeral http server on 127.0.0.1, run fn(baseUrl), tear down.
 *
 * Exported so `qa-interactive.ts` can reuse the same static-serve primitive
 * for the AC-predicate runner — both layers must serve from the same root
 * (artifact's parent dir) so relative paths and service worker scope match.
 */
export async function withStaticServer<T>(
  rootDir: string,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(u.pathname);
      if (pathname.endsWith('/')) pathname += 'index.html';
      const filePath = resolve(rootDir, '.' + pathname);
      if (!filePath.startsWith(rootDir)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const ext = extname(filePath).toLowerCase();
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      res.statusCode = 200;
      res.setHeader('Content-Type', mime);
      res.setHeader('Service-Worker-Allowed', '/');
      res.end(readFileSync(filePath));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('static server failed to bind a port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
  }
}

/**
 * Stage 2 probe — Phaser SYS.RUNNING(5). Confirms a scene's create() finished
 * and the loop is ticking. Builders stash the Phaser.Game instance under
 * `window.game` / `window.__GAME__` / `window.phaserGame` etc., so we check
 * common names + fall back to a brute-force walk for any object with
 * `isBooted === true` and `scene.scenes`. ArtifactsBench-aligned (arXiv:
 * 2507.04952): the unit of evidence is "any RUNNING scene", not a name.
 */
export const SCENE_RUNNING_PROBE = `(() => {
  if (typeof window === 'undefined' || typeof Phaser === 'undefined') return false;
  const checkGame = (g) => {
    if (!g || typeof g !== 'object' || g.isBooted !== true) return false;
    const scenes = (g.scene && g.scene.scenes) || [];
    return scenes.some(s => s && s.sys && s.sys.settings && s.sys.settings.status === 5);
  };
  const named = ['game', '__GAME__', '_game', 'phaserGame', 'GAME', 'gameInstance'];
  for (const k of named) { if (checkGame(window[k])) return true; }
  try {
    for (const k of Object.keys(window)) {
      if (named.includes(k)) continue;
      try { if (checkGame(window[k])) return true; } catch { /* cross-origin / accessor throw */ }
    }
  } catch { /* ignore */ }
  return false;
})()`;

/**
 * Stage 1 probe — Phaser.Game.isBooted only. Lighter than Stage 2: passes
 * once the runtime has constructed + initial pipeline finished (texture +
 * cache + WebGL or Canvas2D) but BEFORE any scene transitions to RUNNING.
 * Surfaces "lib loaded + game alive" cases that the strict Stage 2 misses
 * (asset preload still flushing, first scene awaiting input, etc.) so the
 * verifier's CourtEval can grade the build with full evidence rather than
 * the all-zero penalty for "0/N ACs runtime-verifiable".
 */
export const PHASER_BOOTED_PROBE = `(() => {
  if (typeof window === 'undefined' || typeof Phaser === 'undefined') return false;
  const isBooted = (g) => !!(g && typeof g === 'object' && g.isBooted === true);
  const named = ['game', '__GAME__', '_game', 'phaserGame', 'GAME', 'gameInstance'];
  for (const k of named) { if (isBooted(window[k])) return true; }
  try {
    for (const k of Object.keys(window)) {
      if (named.includes(k)) continue;
      try { if (isBooted(window[k])) return true; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
})()`;

/**
 * Stage 3 probe — sample the running scene's progress + resource counters.
 * Returns null when no scene reaches RUNNING (caller treats as 'skipped').
 *
 * Progress signals (any one increasing → game progressing):
 *   - cameras.main.scrollX/Y (side-scroller / parallax)
 *   - main.player.x|y (top-down / platformer with named player)
 *   - main.scoreManager.distance|score (any game tracking score)
 *
 * Resource counters (delta growth → leak suspected):
 *   - tweenManager.getAllTweens().length — Phaser 3.60+ canonical accessor;
 *     fall back to internal _active array on older versions.
 *   - children.length — Scene's display list size. Grows when builder
 *     spawns ParticleEmitterManager / Sprite without destroying.
 *
 * Best-effort everywhere — any throwing accessor is caught and treated as 0.
 */
export const RUNTIME_SAMPLE_PROBE = `(() => {
  if (typeof window === 'undefined' || typeof Phaser === 'undefined') return null;
  const findGame = () => {
    const isOk = (g) => g && typeof g === 'object' && g.isBooted === true && g.scene && g.scene.scenes;
    const named = ['game', '__GAME__', '_game', 'phaserGame', 'GAME', 'gameInstance'];
    for (const k of named) { if (isOk(window[k])) return window[k]; }
    try {
      for (const k of Object.keys(window)) {
        if (named.includes(k)) continue;
        try { if (isOk(window[k])) return window[k]; } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return null;
  };
  const g = findGame();
  if (!g) return null;
  const running = (g.scene.scenes || []).filter(s => s && s.sys && s.sys.settings && s.sys.settings.status === 5);
  const main = running[0];
  if (!main) return null;
  let tweens = 0;
  try {
    const tm = main.tweens;
    if (tm && typeof tm.getAllTweens === 'function') tweens = tm.getAllTweens().length;
    else if (tm && Array.isArray(tm._active)) tweens = tm._active.length;
  } catch { /* ignore */ }
  let displayList = 0;
  try {
    if (main.children && typeof main.children.length === 'number') displayList = main.children.length;
    else if (main.children && main.children.list && typeof main.children.list.length === 'number') displayList = main.children.list.length;
  } catch { /* ignore */ }
  let scrollX = 0, scrollY = 0;
  try { scrollX = (main.cameras && main.cameras.main && main.cameras.main.scrollX) || 0; } catch { /* ignore */ }
  try { scrollY = (main.cameras && main.cameras.main && main.cameras.main.scrollY) || 0; } catch { /* ignore */ }
  let playerX = 0, playerY = 0;
  try { playerX = (main.player && typeof main.player.x === 'number' && main.player.x) || 0; } catch { /* ignore */ }
  try { playerY = (main.player && typeof main.player.y === 'number' && main.player.y) || 0; } catch { /* ignore */ }
  // PR-Invariant — read ground baseline from common locations (tuning,
  // window, scene). Falls back through three conventions builders use.
  let groundY = null;
  try {
    if (main.tuning && main.tuning.world && typeof main.tuning.world.ground_y === 'number') {
      groundY = main.tuning.world.ground_y;
    } else if (typeof window.__GROUND_Y__ === 'number') {
      groundY = window.__GROUND_Y__;
    } else if (main.player && typeof main.player.groundY === 'number') {
      groundY = main.player.groundY;
    }
  } catch { /* ignore */ }
  let score = 0;
  try {
    const sm = main.scoreManager || main.score || main.scoreMgr;
    if (sm) score = (typeof sm.distance === 'number' && sm.distance) || (typeof sm.score === 'number' && sm.score) || 0;
  } catch { /* ignore */ }
  return { tweens, displayList, scrollX, scrollY, playerX, playerY, score, groundY };
})()`;

/**
 * PR-VideoFlow-Round3 — wrap a builder-declared predicate so it can be
 * passed to `page.waitForFunction()` without requiring global Phaser. The
 * predicate body is treated as a JS expression returning boolean; we wrap
 * in an IIFE + try/catch so a runtime throw inside the expression resolves
 * to `false` instead of crashing the probe (matches PHASER_BOOTED_PROBE
 * brute-force walk's failure handling).
 */
function wrapBuilderPredicate(expr: string): string {
  return `(() => { try { return !!(${expr}); } catch { return false; } })()`;
}

export async function runPlaywrightSmoke(
  artifactPath: string,
  controls?: ControlsHint,
  bootHint?: BootHint,
): Promise<PlaywrightSmokeResult> {
  // Dynamic import so qa-check.ts can detect the missing-dep case via a single
  // catch block. The string is built at runtime so `tsc --noEmit` doesn't
  // complain when `playwright` is not a declared dependency (optional peer).
  const moduleName = 'playwright';
  const playwright = (await import(moduleName)) as {
    chromium: { launch: (opts?: { headless?: boolean }) => Promise<PlaywrightBrowser> };
  };

  const rootDir = dirname(artifactPath);
  const entryFile = basename(artifactPath);
  const swSibling = join(rootDir, 'sw.js');
  const isPwa = existsSync(swSibling);

  return withStaticServer(rootDir, async (baseUrl) => {
    const browser = await playwright.chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      const url = `${baseUrl}/${entryFile}`;
      try {
        await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      } catch (err) {
        return {
          firstInteraction: 'fail',
          crossBrowser: 'fail',
          pwaOffline: 'skipped',
          reason: `navigation failed: ${(err as Error).message.slice(0, 200)}`,
        };
      }

      try {
        await page.waitForSelector('canvas', {
          timeout: CANVAS_TIMEOUT_MS,
          state: 'attached',
        });
      } catch {
        return {
          firstInteraction: 'fail',
          crossBrowser: 'fail',
          pwaOffline: 'skipped',
          phaserBooted: false,
          reason: `no <canvas> rendered within ${CANVAS_TIMEOUT_MS}ms (Phaser failed to boot)`,
        };
      }

      // Stage 1 — wait for "lib + game alive". When the builder declared a
      // `boot_predicate` (PR-VideoFlow-Round3, engine-agnostic path), we
      // evaluate that — supports Phaser / Three.js / Babylon / vanilla
      // uniformly. Otherwise fall back to the Phaser-hardcoded
      // PHASER_BOOTED_PROBE (legacy / Phaser-only sessions). Surfaced
      // separately on the result so the verifier's CourtEval can
      // distinguish "lib boot fail" (D2=0 hard) from "lib booted but
      // scene boot slow" (still D2=0 by ground truth, but explicit
      // lib-alive evidence on hand).
      const stage1Probe =
        bootHint?.boot_predicate && bootHint.boot_predicate.length > 0
          ? wrapBuilderPredicate(bootHint.boot_predicate)
          : PHASER_BOOTED_PROBE;
      let phaserBooted = false;
      try {
        await page.waitForFunction(stage1Probe, { timeout: PHASER_BOOTED_TIMEOUT_MS });
        phaserBooted = true;
      } catch {
        /* Stage 2 will catch + report; Stage 1 staying false is just info. */
      }

      // Stage 2 — "frame loop ticking" predicate. Builder-declared
      // `scene_running_predicate` (PR-VideoFlow-Round3) for the engine-
      // agnostic path; otherwise fall back to SCENE_RUNNING_PROBE
      // (Phaser SYS.RUNNING(5)). Failures here with phaserBooted=true
      // usually mean the first scene is waiting on input (MenuScene) — try
      // the spec.controls fallback synthesis before declaring fail
      // (v0.5 PR-Controls).
      const stage2Probe =
        bootHint?.scene_running_predicate && bootHint.scene_running_predicate.length > 0
          ? wrapBuilderPredicate(bootHint.scene_running_predicate)
          : SCENE_RUNNING_PROBE;
      let phaserSceneRunning = false;
      let phaserStartedViaControlsFallback = false;
      try {
        await page.waitForFunction(stage2Probe, {
          timeout: SCENE_RUNNING_TIMEOUT_MS,
        });
        phaserSceneRunning = true;
      } catch {
        // v0.5 PR-Controls fallback. spec.controls.start[] = synthesizable
        // keys that advance from MenuScene; pointer_fallback enables a canvas
        // click as last resort. We try each input in turn, then re-wait
        // SYS.RUNNING once. If still failing, qa.result records
        // first_interaction='fail' with a clear "input synthesis exhausted"
        // reason so verifier knows the game's controls metadata or
        // MenuScene wiring is the gap, not a generic boot regression.
        const startKeys = controls?.start ?? [];
        const pointerFallback = controls?.pointer_fallback === true;
        let inputAttempted = false;
        for (const key of startKeys) {
          if (typeof key !== 'string' || key.length === 0) continue;
          inputAttempted = true;
          try {
            await page.keyboard.press(key);
          } catch {
            // unsupported key name — try the next one.
            continue;
          }
        }
        if (!inputAttempted && pointerFallback) {
          inputAttempted = true;
          try {
            await page.click('canvas', { timeout: 1000 });
          } catch {
            // canvas not clickable — fall through to fail.
          }
        }
        if (inputAttempted) {
          try {
            await page.waitForFunction(stage2Probe, {
              timeout: CONTROLS_FALLBACK_RETRY_MS,
            });
            phaserSceneRunning = true;
            phaserStartedViaControlsFallback = true;
          } catch {
            // fall through to fail.
          }
        }
        if (!phaserSceneRunning) {
          const ctlSummary =
            startKeys.length > 0
              ? `controls.start=[${startKeys.join(',')}]`
              : pointerFallback
                ? 'pointer_fallback only'
                : 'no controls in spec';
          return {
            firstInteraction: 'fail',
            crossBrowser: 'fail',
            pwaOffline: 'skipped',
            phaserBooted,
            phaserSceneRunning: false,
            reason: phaserBooted
              ? `Phaser.Game booted but no scene reached SYS.RUNNING within ${SCENE_RUNNING_TIMEOUT_MS}ms${
                  inputAttempted ? ' even after controls fallback synthesis' : ''
                } (${ctlSummary}) — first scene likely waiting on user input that the spec.controls block does not list`
              : `Phaser failed to boot within ${PHASER_BOOTED_TIMEOUT_MS}ms (canvas attached but isBooted never reached true) — likely a runtime error in lib loader or initial pipeline`,
          };
        }
      }

      await new Promise((r) => setTimeout(r, CONSOLE_WATCH_MS));

      // Stage 3 — runtime stress + progress/leak signal (v0.5 PR-RuntimeSmoke).
      // Synthesizes controls.start[] keypresses for 3s and samples scene
      // resource counters before/after. The signal pair surfaces the two
      // 01KQS37Z capybara failure modes the deterministic D2 ground truth
      // would otherwise miss:
      //   1. low-jump (additive gravity / wrong key wired) → no progress
      //      despite valid input.
      //   2. particle / tween leak (per-event new ParticleEmitterManager,
      //      delayedCall not removed on shutdown) → display list / tween
      //      counts balloon.
      // Best-effort: any throw / null sample → runtimeProgress='skipped'
      // (informational only). Strict gating is applied downstream in
      // qa-check.ts via CRUMB_QA_RUNTIME_STRICT.
      let runtimeProgress: 'ok' | 'stalled' | 'skipped' = 'skipped';
      let runtimeResourceDelta:
        | { displayListDelta: number; tweenDelta: number; leakSuspected: boolean }
        | undefined;
      // PR-Invariant — Stage 4 player-below-ground tracker. We poll
      // RUNTIME_SAMPLE_PROBE between every keypress batch and record
      // max(player.y) (Phaser y is screen-down so larger y = lower on
      // screen = closer to "below ground"). Compare against groundY +
      // tolerance after the stress phase ends.
      let runtimeInvariants:
        | { groundY: number | null; minPlayerY: number; playerBelowGround: boolean }
        | undefined;
      try {
        const before = (await page.evaluate(RUNTIME_SAMPLE_PROBE)) as RuntimeSample | null;
        if (before) {
          const startKeys = controls?.start && controls.start.length > 0 ? controls.start : [];
          // Fall back to common defaults when spec/build forgot to echo controls.
          // Without this every controls-less game gets runtimeProgress='skipped'
          // and the gate degrades to advisory-only.
          const stressKeys = startKeys.length > 0 ? startKeys : ['Space', 'ArrowUp'];
          const stressEnd = Date.now() + RUNTIME_STRESS_DURATION_MS;
          // Track the largest playerY observed (= deepest below screen
          // top = closest to ground or below it). Stage 4 invariant.
          let maxObservedPlayerY = before.playerY;
          while (Date.now() < stressEnd) {
            for (const k of stressKeys) {
              try {
                await page.keyboard.press(k);
              } catch {
                /* unsupported key — skip */
              }
            }
            await new Promise((r) => setTimeout(r, RUNTIME_STRESS_KEYPRESS_INTERVAL_MS));
            // PR-Invariant — sample mid-stress. Skipping the extra evaluate
            // would miss transient excursions (player falls below ground for
            // 200 ms then snaps back via clamp — exactly the 01KQS37Z mode).
            try {
              const mid = (await page.evaluate(RUNTIME_SAMPLE_PROBE)) as RuntimeSample | null;
              if (mid && mid.playerY > maxObservedPlayerY) {
                maxObservedPlayerY = mid.playerY;
              }
            } catch {
              /* mid-sample failure → keep last known; don't bail */
            }
          }
          const after = (await page.evaluate(RUNTIME_SAMPLE_PROBE)) as RuntimeSample | null;
          if (after) {
            const progressed =
              after.scrollX > before.scrollX + 1 ||
              after.scrollY > before.scrollY + 1 ||
              after.playerX !== before.playerX ||
              after.playerY < before.playerY - 1 || // platformer: jump = lower y
              after.score > before.score;
            runtimeProgress = progressed ? 'ok' : 'stalled';
            if (after.playerY > maxObservedPlayerY) maxObservedPlayerY = after.playerY;
            const displayListDelta = after.displayList - before.displayList;
            const tweenDelta = after.tweens - before.tweens;
            runtimeResourceDelta = {
              displayListDelta,
              tweenDelta,
              leakSuspected:
                displayListDelta > RUNTIME_LEAK_DISPLAY_LIST_THRESHOLD ||
                tweenDelta > RUNTIME_LEAK_TWEEN_THRESHOLD,
            };
            const groundY = after.groundY ?? before.groundY ?? null;
            runtimeInvariants = {
              groundY,
              minPlayerY: maxObservedPlayerY,
              playerBelowGround:
                groundY !== null && maxObservedPlayerY > groundY + RUNTIME_GROUND_TOLERANCE_PX,
            };
          }
        }
      } catch {
        /* Stage 3+4 best-effort; failure → skipped, doesn't block. */
      }

      if (pageErrors.length > 0) {
        return {
          firstInteraction: 'fail',
          crossBrowser: 'fail',
          pwaOffline: 'skipped',
          phaserBooted,
          phaserSceneRunning,
          phaserStartedViaControlsFallback,
          runtimeProgress,
          runtimeResourceDelta,
          runtimeInvariants,
          reason: `pageerror: ${pageErrors[0]?.slice(0, 200)}`,
        };
      }
      if (consoleErrors.length > 0) {
        return {
          firstInteraction: 'fail',
          crossBrowser: 'fail',
          pwaOffline: 'skipped',
          phaserBooted,
          phaserSceneRunning,
          phaserStartedViaControlsFallback,
          runtimeProgress,
          runtimeResourceDelta,
          runtimeInvariants,
          reason: `console error: ${consoleErrors[0]?.slice(0, 200)}`,
        };
      }

      let pwaOffline: 'ok' | 'fail' | 'skipped' = 'skipped';
      if (isPwa) {
        try {
          // Service worker may need a beat to claim clients on first load.
          await new Promise((r) => setTimeout(r, 500));
          await context.setOffline(true);
          const offlineErrors: string[] = [];
          const offlineConsole: string[] = [];
          page.on('console', (msg) => {
            if (msg.type() === 'error') offlineConsole.push(msg.text());
          });
          page.on('pageerror', (err) => offlineErrors.push(err.message));
          await page.reload({ waitUntil: 'load', timeout: OFFLINE_RELOAD_TIMEOUT_MS });
          await page.waitForSelector('canvas', {
            timeout: CANVAS_TIMEOUT_MS,
            state: 'attached',
          });
          await page.waitForFunction(stage2Probe, {
            timeout: SCENE_RUNNING_TIMEOUT_MS,
          });
          pwaOffline = offlineErrors.length === 0 && offlineConsole.length === 0 ? 'ok' : 'fail';
        } catch {
          pwaOffline = 'fail';
        } finally {
          await context.setOffline(false).catch(() => undefined);
        }
      }

      return {
        firstInteraction: 'ok',
        crossBrowser: 'ok',
        pwaOffline,
        phaserBooted,
        phaserSceneRunning,
        phaserStartedViaControlsFallback,
        runtimeProgress,
        runtimeResourceDelta,
        runtimeInvariants,
      };
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
}

/** Shape returned by RUNTIME_SAMPLE_PROBE — mirrored on the page-side IIFE. */
interface RuntimeSample {
  tweens: number;
  displayList: number;
  scrollX: number;
  scrollY: number;
  playerX: number;
  playerY: number;
  score: number;
  groundY: number | null;
}

// Minimal types for the playwright surface we touch — keeps this file
// type-checkable when `playwright` is not installed (devDependency optional).
interface PlaywrightBrowser {
  newContext: () => Promise<PlaywrightContext>;
  close: () => Promise<void>;
}
interface PlaywrightContext {
  newPage: () => Promise<PlaywrightPage>;
  setOffline: (offline: boolean) => Promise<void>;
}
interface PlaywrightPage {
  on(event: 'console', handler: (msg: PlaywrightConsoleMsg) => void): void;
  on(event: 'pageerror', handler: (err: Error) => void): void;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  reload(opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForSelector(selector: string, opts?: { timeout?: number; state?: string }): Promise<unknown>;
  waitForFunction(
    fn: string,
    opts?: { timeout?: number; polling?: number | string },
  ): Promise<unknown>;
  // v0.5 PR-Controls — input synthesis surface for the Stage-2 fallback.
  keyboard: { press: (key: string, opts?: { delay?: number }) => Promise<void> };
  click(selector: string, opts?: { timeout?: number; force?: boolean }): Promise<void>;
  // v0.5 PR-RuntimeSmoke — Stage 3 sample probe surface.
  evaluate(fn: string): Promise<unknown>;
}
interface PlaywrightConsoleMsg {
  type: () => string;
  text: () => string;
}
