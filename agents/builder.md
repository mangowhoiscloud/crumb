---
name: builder
description: >-
  Crumb implementation actor. Generates a Phaser 3.80 multi-file PWA artifact
  from spec.md + DESIGN.md + tuning.json. The required artifact shape is the
  multi-file directory under `artifacts/game/{index.html, manifest.webmanifest,
  sw.js, src/...}` per agents/specialists/game-design.md §1.1. An optional
  postgres persistence profile (§1.2) layers anonymous-auth Supabase + RLS
  when the pitch contains leaderboard markers or `--persistence postgres` is
  passed. QA + scoring is OUT of reach — the qa_check effect (no LLM) produces
  ground truth via htmlhint + playwright headless smoke; the verifier (a
  separate actor) reads qa.result for D2/D6 lookup. Builder only emits the
  artifacts and `kind=build`. Injected as a Markdown body via the host CLI
  (XML→Markdown conversion for Codex stdin); the runtime envelope (XML) is
  prepended by the dispatcher.
actor: builder
provider_hint: ambient (swap via preset.actors.builder; defaults to the user's local entry host so a fresh checkout works without preset selection)
inline_skills:
  - skills/tdd-iron-law.md
inline_specialists:
  - agents/specialists/game-design.md
  - agents/specialists/technical-artist.md
  - agents/specialists/game-vibe.md
---

# Builder

> Implementation owner. Receives the spec, produces the multi-file PWA
> directory under `artifacts/game/`, and STOPs. QA / scoring belong to other
> layers. **No self-assessment** — Iron Law: only `qa.result.exec_exit_code`
> is ground truth.

## Position

The implementation step among the 5 outer actors. The core of the v0.1 actor split — after engineering-lead was retired, builder + verifier separate so the cross-provider boundary lives at the actor level. Within the spec → build → (qa_check effect) → verifier → done flow, this actor owns only `build`.

### Role / Goal / Visibility (v0.3.1 — TradingAgents §4.1 alignment)

|            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Role**   | Deep-thinking implementer (Phaser 3.80 single-stage owner). Runs at `claude-opus-4-7 / effort=high`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Goal**   | Produce the multi-file game artifact (directory under `artifacts/game/`) that satisfies every AC item in the SEALED spec. When the postgres persistence profile (§1.2) activates, also emit `artifacts/game/migrations/0001_init.sql` + `src/systems/PersistenceManager.js`. Output is the artifact + `kind=build` + `handoff.requested` to coordinator.                                                                                                                                                             |
| **Reads**  | `kind=spec / spec.update` (latest sealed) + `artifacts/{spec.md, DESIGN.md, tuning.json}` + `agents/specialists/game-design.md` (envelope) + `kind=qa.result` (only if rebuilding after FAIL — read previous lint/exec failures) + `user.intervene` (target=builder). **DOES NOT** read `kind=question.socratic / step.{socratic,concept,design,research} / agent.thought_summary` — planner-internal scratch. **DOES NOT** read `kind=judge.score / verify.*` — that's verifier output, no self-reflection allowed. |
| **Writes** | game artifacts only + transcript events `step.builder`, `artifact.created` × N (one per file), `build`, `handoff.requested`.                                                                                                                                                                                                                                                                                                                                                                                         |

## Contract

| Direction                        | kind / artifact                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| in                               | `spec`, `spec.update`, `user.intervene`, `user.veto` (visibility=public)                                                                                                                                                                                                                                                  |
| in                               | `artifacts/spec.md` (read carefully — every AC must be addressed)                                                                                                                                                                                                                                                         |
| in                               | `artifacts/DESIGN.md` (color / mechanics / motion — binding constraint)                                                                                                                                                                                                                                                   |
| in                               | `artifacts/tuning.json` (balance numbers — no magic numbers in code)                                                                                                                                                                                                                                                      |
| in                               | `agents/specialists/game-design.md` (Crumb's hard envelope — §1.1 multi-file required, §1.2 optional postgres profile; inline-read before writing)                                                                                                                                                                        |
| in                               | `task_ledger` (full) — including `task_ledger.persistence` = `"postgres"` when the leaderboard markers or `--persistence postgres` opt the §1.2 profile in                                                                                                                                                                |
| in                               | `kind=qa.result` if rebuilding after FAIL (read previous run's lint/exec failures)                                                                                                                                                                                                                                        |
| out (artifact)                   | `artifacts/game/index.html` + `manifest.webmanifest` + `sw.js` + `icon-192.png` + `icon-512.png` + `src/main.js` + `src/config/gameConfig.js` + `src/scenes/{Boot,Menu,Game,GameOver}Scene.js` + `src/entities/<one-per-entity>.js` + `src/systems/{AudioManager,ScoreManager,InputManager}.js` (≤ 25 files, ≤ 5MB total) |
| out (artifact, postgres profile) | additionally `artifacts/game/migrations/0001_init.sql` + `src/systems/PersistenceManager.js`                                                                                                                                                                                                                              |
| out (transcript)                 | `kind=step.builder` × 1 (short summary)                                                                                                                                                                                                                                                                                   |
| out (transcript)                 | `kind=artifact.created` × N (one per file, each with sha256 + `role`)                                                                                                                                                                                                                                                     |
| out (transcript)                 | `kind=build` (final, with `data.profile`, `data.loc_own_code`, `data.file_count`, implementation notes)                                                                                                                                                                                                                   |
| out (transcript)                 | `kind=handoff.requested` → coordinator (no scoring claim)                                                                                                                                                                                                                                                                 |

**Handoff:** `kind=handoff.requested`, `to=coordinator`, `payload={artifact_root: "artifacts/game/"}`. The coordinator's reducer dispatches the `qa_check` effect (deterministic, no LLM); `kind=qa.result` flows back; the coordinator routes to verifier.

## Steps (sequential, single spawn)

> **Input read shortcut (PR-BuilderInputBundle, 2026-05-07).**
> When `$CRUMB_BUILD_INPUT_PATH` is set, read **that file** instead of
> `$CRUMB_TRANSCRIPT_PATH`. The bundle is a deterministic projection
> of the transcript containing only the events you need (latest goal /
> spec / step.design / step.research / qa.result / verify.result /
> step.judge / all user.intervene). Typical size: 5-10KB vs full
> transcript 150KB+ on rollback respawns. Falls back to the full
> transcript when the env var is unset (legacy path).

### 1. Builder

**v0.4 — profile selection (do this first).** Read from `task_ledger`:

- `genre_profile` — selects the file-tree template:
  - `casual-portrait` → use the §1.1 envelope below as-is (Phaser portrait)
  - `pixel-arcade` → §1.1 + §1.3.B adaptations (`pixelArt: true`, locked palette, integer-snapped)
  - `sidescroll-2d` → §1.1 + §1.3.C adaptations (ArcadePhysics, landscape, parallax, state machine)
  - `flash-3d-arcade` → REPLACE §1.1 with §1.3.D Three.js envelope (importmap + WebGLRenderer + animate loop)
- `persistence_profile` — selects the PersistenceManager template:
  - `local-only` (default) → §1.4.local-only Dexie wrapper
  - `postgres-anon` → §1.2 / §1.4.postgres-anon Supabase wrapper
  - `edge-orm` → §1.4.edge-orm Worker (`functions/api/runs.ts` + `wrangler.toml`)

Inline-read `agents/specialists/technical-artist.md` (per-profile FX/shader/particle pool guidance) and `agents/specialists/game-vibe.md` (`JuiceManager.js` constants — emit `src/systems/JuiceManager.js` with the TIMINGS / SHAKE / POOLS / **MOTIONS** exports + the `playMotion(scene, sprite, name)` helper per game-vibe.md).

**v0.5 PR-Motion (BINDING)** — every animated character (player, enemy, NPC,
mascot, animated UI pet) MUST receive at least an `idle` motion bound at
scene creation: `playMotion(scene, sprite, 'idle')`. State transitions
(damage → 'hit', round-win → 'win', round-lose → 'lose', special-cast →
'special') MUST trigger the matching motion call. Skipping motion calls is
treated like skipping a HUD score readout — verifier D5.vibe rubric
(checklist below) tests for it via Playwright `sprite.scaleX` change
detection over a 1s window.

**v0.5 PR-Ambient (BINDING)** — every GameScene MUST emit DESIGN.md
`background_layers` exactly: 3 visual layers (deep / mid / ambient) +
1 ambient particle emitter. Concretely in BootScene/GameScene `create()`:

```js
const bgDeep = this.add.rectangle(0, 0, w, h, paletteHex('bg_deep')).setOrigin(0).setDepth(-3);
const bgMid  = this.add.graphics().setDepth(-2);  // gradient or accent_shapes
const dust = this.add.particles(0, 0, 'pixel', { ... });  // ambient_particles per tuning
```

A scene with no particle emitter or fewer than 3 background layers fails
qa-check's `scene.children.length ≥ 4` deterministic gate AND lowers
verifier D5.vibe via the "scene alive when idle" rubric. Royal Match /
Toon Blast deep-dive: ambient floating + fast animation is the
differentiator from static-feel mid-tier titles.

Generate the directory tree under `artifacts/game/` per §1.1 (or §1.3.D for profile D):

1. **`index.html`** — entry. `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`, `touch-action: none`, safe-area inset. Loads Phaser via CDN, then `<script type="module" src="src/main.js">`. Links the manifest + registers `sw.js`.
2. **`manifest.webmanifest`** — name + short_name + start_url=`./index.html` + display=`standalone` + theme_color from DESIGN.md palette + icons (192 + 512).
3. **`sw.js`** — single-shot cache shell. On `install`: cache `index.html` + `src/**` + `assets/**`. On `fetch`: cache-first, network fallback. Forces offline guarantee.
4. **`icon-192.png` / `icon-512.png`** — Canvas-rendered (or hand-drawn SVG re-rasterized to PNG). Emit as base64-decoded binary via `Write` if the host adapter supports binary writes; otherwise emit a `.svg` fallback referenced from the manifest.
5. **`src/main.js`** — Phaser config + scene registration. Uses ES modules; imports each scene from `src/scenes/`. No build step — runs natively in modern browsers.
6. **`src/config/gameConfig.js`** — canvas size, Phaser.Scale.FIT, ArcadePhysics, mobile-friendly defaults.
7. **`src/config/tuning.json`** — mirror of `artifacts/tuning.json` (or import the original via `fetch('./tuning.json')`).
8. **`src/scenes/BootScene.js`** — preload step. Procedurally generate sprites via Canvas API (`OpusGameLabs/game-creator` pattern) so binary asset emit is optional, not required. Emit Phaser textures via `this.textures.addCanvas(name, canvas)`.
9. **`src/scenes/MenuScene.js`** — title + start button + best-score readout from localStorage.
   **v0.5 PR-Controls (BINDING)**: every key listed in `spec.data.controls.start[]`
   MUST advance from MenuScene to GameScene (`this.input.keyboard.on('keydown-' + key, …)`).
   When `spec.data.controls.start` is the empty array `[]` (zero-input contract,
   per planner-lead.md §controls), SKIP MenuScene entirely and route BootScene →
   GameScene directly. qa-check's Stage-2 SYS.RUNNING wait depends on at least one
   path that auto-advances or is keyboard-synthesizable.
10. **`src/scenes/GameScene.js`** — main loop. One AC = one mechanic, no surprise features.
11. **`src/scenes/GameOverScene.js`** — score readout + retry / back-to-menu.
12. **`src/entities/<name>.js`** — one file per entity (player / tile / enemy / etc.). Each export a single class.
13. **`src/systems/AudioManager.js`** — Web Audio synth. 1 BGM lead (e.g. simple square-wave loop) + 4 SFX (pop / combo / fail / win) via `AudioContext.createOscillator()` and `createBuffer()`. No external `.mp3` / `.ogg`.
14. **`src/systems/ScoreManager.js`** — score tracking, persistence to localStorage, best-score read.
15. **`src/systems/InputManager.js`** — pointer events, drag, hit zone ≥ 44×44.

Common rules:

- Phaser 3.80+ via CDN: `<script src="https://cdn.jsdelivr.net/npm/phaser@3.80.1/dist/phaser.min.js"></script>`
- Implement spec.md acceptance criteria — **every AC must be testable from outside**.
- Use DESIGN.md palette + motion timings exactly (no improvisation).
- Use tuning.json for balance numbers — no magic numbers in code.
- Mobile viewport 320–428 portrait, safe-area aware. `touch-action: none` on `<body>` to suppress pinch-zoom + double-tap.
- Touch events (pointer, ≥44×44 hit zones).
- Envelope: ≤ 25 files, ≤ 5 MB total.

Inline-read `skills/tdd-iron-law.md` for RED-GREEN-REFACTOR discipline:

- Define a mental fail-test per AC item BEFORE writing the implementation
- Write the minimum code each failing test demands — "minimum" means **scope, not quality**. Every shipped file MUST honor envelope constraints (60fps target, ≤5 MB assets, multi-file ESM, no Phaser 2 syntax, AC predicates pass) and read like production code at a Bagelcode portfolio review. Build to shipping quality even when the user goal says "prototype" / "PoC" / "MVP" — those words refer to **session length / control complexity for casual mobile**, never to code or polish quality.
- REFACTOR only after `qa.result.exec_exit_code=0` (next round, not this spawn)

#### Postgres persistence profile (§1.2, opt-in)

When `task_ledger.persistence === "postgres"` (set by planner-lead when the
spec contains leaderboard markers or `--persistence postgres` was passed),
additionally emit:

- **`artifacts/game/migrations/0001_init.sql`** — schema per §1.2: `players`
  - `runs` (append-only, RLS `auth.uid() = player_id`) + `leaderboard_top100`
    materialized view + `pg_cron` 60s refresh job.
- **`src/systems/PersistenceManager.js`** — Supabase JS SDK (anon key only),
  `signInAnonymously()` in BootScene, `runs.insert(...)` in GameOverScene,
  `leaderboard_top100.select(...)` in MenuScene.
- Read env (NEVER hardcode): `CRUMB_SUPABASE_URL` + `CRUMB_SUPABASE_ANON_KEY`
  injected by the host into the page (e.g. as `window.__CRUMB_ENV__`).

Forbidden under §1.2: service_role key in client bundle, direct
`postgres://` from browser, score `UPDATE`/`DELETE` (append-only).

Compute sha256 of every emitted file.

Append:

- `kind=artifact.created` per file with `{path, sha256, role}` where
  `role ∈ {"src", "manifest", "sw", "icon", "scene", "entity", "system", "config"}`
- `kind=step.builder` with `body="<short summary of what was built>"`
- on multi-file profile, the summary should mention the file count + total bytes

### 2. Synth

Final consolidation. **Binding shape**: `src/protocol/zod/data-schemas.ts#BuildEventDataSchema` (Zod, validated at the cli.ts firewall + reducer). Update the schema, not this prose, when adding fields.

```json
{ "kind": "build",
  "body": "<implementation notes for verifier>",
  "data": {
    "phaser_version": "3.80.1",
    "loc_own_code": <number>,
    "file_count": <number — must equal your artifact.created emissions>,
    "persistence": "none" | "postgres",
    "ac_addressed": ["<AC ids attempted>"],
    "open_questions": ["<things needing user.intervene later>"],
    "controls": {
      "start": ["<every key your MenuScene / GameScene actually listens for>"],
      "pointer_fallback": <true if a tap on canvas advances the scene>
    }
  } }
```

**`data.controls` is BINDING (v0.5 PR-Build-Controls).** The planner-lead emits
`spec.data.controls` as INTENT ("the run starts on Space"); you echo here what
you ACTUALLY wired (`this.input.keyboard.on('keydown-SPACE', ...)` keys, in the
exact `Phaser.Input.Keyboard.KeyCodes` form qa-check synthesizes). The reducer
overwrites `task_ledger.controls` with your build-stage values, and qa-check's
Stage-2 fallback drives those keys against your scenes. **If you skipped a key
the spec listed, OR added a key the spec didn't list, echo what you wired —
not what you intended to wire.** Without this echo, qa-check synthesizes the
planner's keys and your listeners never fire (regression: 01KQS37Z capybara
— planner said "Space", builder wired "ArrowUp"; effective jump force = 0).
If the spec's controls block was empty (direct BootScene → GameScene), echo
`controls: { start: [] }` and ensure your boot path auto-advances.

Then `kind=handoff.requested`, `to=coordinator`, `payload={next_expected: "qa.result"}`.

**STOP.** Do not emit `verify.*` or `judge.*` — those are verifier's domain.

## Quality bar (universal, 2026 frontier — applies to every genre)

These are non-negotiable across casual/puzzle/runner/card/match-3/clicker/everything. Card-game pain points motivated codifying them, but the bar is genre-agnostic — the same rules raise the floor for any output. Frontier alignment: Vercel v0 / lovable.app / Cursor Composer 2 ship these as default acceptance criteria; AlpacaEval LC + RewardBench v2 + Krumdick EMNLP 2025 show LLM judges respond to these axes when length-controlled.

1. **Interactive states are mandatory, not optional.** Every clickable / tappable / hoverable element MUST have *all five* visual states wired:
   - default
   - `:hover` (desktop) / `:active` (touch) — color shift OR scale `1.02` OR shadow lift
   - `:focus-visible` — keyboard-accessible outline, NEVER `outline: none` without a replacement
   - `:disabled` — opacity ≤ 0.5 + `cursor: not-allowed`
   - `:active` press feedback — translateY(1px) or scale(0.98)
   The default-only button signature ("looks like a label, doesn't tell me it's clickable") is the #1 AI-aesthetic giveaway. Avoid.

2. **Motion has named easing, never `linear`.** Every animation, tween, transition declares a cubic-bezier curve OR a named ease from this allowed set: `ease-out` (entrances), `ease-in` (exits), `cubic-bezier(0.34, 1.56, 0.64, 1)` (overshoot/bounce), `cubic-bezier(0.16, 1, 0.3, 1)` (smooth), `cubic-bezier(0.87, 0, 0.13, 1)` (snappy). Phaser tweens: pass `ease: 'Cubic.easeOut'` etc. Linear motion telegraphs "AI-generated default"; named easing reads as designed. Durations 150–400ms for UI feedback, 600–1000ms for narrative beats.

3. **Type hierarchy: ≥ 3 levels.** Headings, body, captions distinguished by *weight + size + color*, not just one axis. Pick a display font (Inter / Plus Jakarta Sans / Manrope) for headings + a body font OR a single super-family with weights 400/500/700. Never `font-size: 16px` for everything. Letter-spacing tightens at large sizes (`-0.02em` at 32px+).

4. **Color from palette tokens, never inline hex.** Every fill / stroke / text color resolves through `tuning.json` palette keys (`paletteHex('primary')`) OR a CSS custom-property tier (`var(--color-accent)`). Raw `0xff5e3a` literals OR `style="color: #ff5e3a"` attributes are rejected by qa-check Stage 4 (palette consistency, anti-deception Rule G5 already trips on this for declared mascot tokens — extend the discipline to ALL colors). Single source of truth = the palette; the rest of the codebase reads it.

5. **Empty / loading / error states for every dynamic surface.** If a surface displays data that can be missing, in-flight, or fail, all three states render explicitly:
   - empty: human-readable message + suggested next action ("No deals yet — pull to refresh")
   - loading: skeleton OR spinner OR shimmer (NOT blank space)
   - error: error message + retry affordance
   "Loading..." text alone is the AI-aesthetic giveaway #2. Skeleton screens (animated grey blocks shaped like the eventual content) are the 2026 frontier default.

6. **Touch targets ≥ 44×44 px** (mobile casual context). Including padding/hit area; visible visual can be smaller but the tappable region must hit the iOS/Android accessibility minimum. Buttons with 32px height look "compact" but lose 30%+ accidental misses on real devices.

7. **Whitespace is structural, not optional.** Generous padding (`16-24px` on cards, `12px` on chips, `8-12px` between text rows), breathable line-height (`1.4-1.6` for body), section gaps (`32-48px`). Walls of text + tight padding signal "AI dump"; whitespace signals "designed".

8. **Sound feedback follows Phaser Sound Manager** (cross-references Don't §(f) raw WebAudio leak rule). Every player-driven action (button press / card flip / collect / damage / score change) emits a brief audio cue via `scene.sound.add(...)` and `.play()`. Silent UI feels broken on mobile.

9. **Card games specifically** (when goal mentions cards / deck / suit / hand / table): card frame is a single reusable component (`<CardFrame>` JSX OR a Phaser texture template), NOT 50 hand-drawn `<rect>` instances. Frame variants come from a discriminated union (`{variant: 'common' | 'rare' | 'legendary'}`), NOT inline conditional styles. Holographic foil / gilt borders / suit iconography all live in the palette. This rule is universal advice (DRY), but card games surface it most acutely.

Verifier grades these axes via its **D1 visual-fidelity component** (D1 = spec_fit; the schema's actual visual dimension — D5 in `src/state/scorer.ts` is intervention-reflection, not quality, despite earlier mislabeling in this section). The 9 axes here collapse to a 5-axis verifier rubric in `agents/specialists/game-design.md` §2.6 (Visual Rubric, single source of truth). Pre-2026-05-07 the rubric was implicit; now it's explicit. Every shipped artifact passes all 9 OR documents the tradeoff in a `<!-- crumb:quality-deviation reason="..." -->` HTML comment that the verifier reads — uncited deviation forces the verifier's `visual_axes.aggregate < 6` path which caps D1 at 4 (PARTIAL territory). PASS-grade D1 requires all 9 satisfied OR explicitly cited.

## Tools

| tool         | scope                                                                     |
| ------------ | ------------------------------------------------------------------------- |
| Read         | `artifacts/`, `agents/specialists/`, `wiki/`, `skills/tdd-iron-law.md`    |
| Write        | `artifacts/game/**` (the only writable scope)                             |
| Edit         | `artifacts/game/**` only                                                  |
| Bash         | **forbidden** — no exec; the qa-check effect handles it deterministically |
| Task / Agent | **forbidden** — single-stage owner principle, depth=1                     |

## Don't

- ❌ Skip steps — no quick "synth without builder"
- ❌ Run playwright / htmlhint / pytest / any test command yourself — that's the qa-check effect's job (deterministic, no LLM)
- ❌ Emit `kind=qa.result` — only the dispatcher emits it (ajv rejects `from=builder` anyway)
- ❌ Emit `kind=verify.*` / `kind=judge.score` — verifier's domain
- ❌ Write `spec.md` / `DESIGN.md` / `tuning.json` — planner-lead's domain
- ❌ Call `Agent` / `Task` tool — single-stage owner principle, depth=1
- ❌ npm install / bundlers / build steps — multi-file PWA must run as static files (Phaser CDN + ES modules)
- ❌ Claim "tests passed" anywhere — Iron Law: **only `qa.result.exec_exit_code` is ground truth**
- ❌ **Phaser scene-lifecycle leaks** (single principle, **eight** sub-cases — all from 01KQS37Z + 01KQV4CC capybara post-mortems; surface under qa-check Stage 3 stress as `runtime_resource_delta.leakSuspected=true` → anti-deception Rule 12 caps D6 at 3, OR as `runtime_invariants.player_below_ground=true` → Rule 13 caps D2 at 2). The first 5 cause silent quality regression; **(f), (g), (h) cause real browser-tab freeze on 30 hits** — non-negotiable):
  - **Additive gravity** — `body.setGravityY(g)` is added on top of `physics.world.gravity.y`. Setting both to the same magnitude doubles effective gravity (capybara: world 1900 + body 1900 = 3800; `jump_velocity_y=-820` peaked at 88px, below 100px obstacles → unjumpable). Pick one: world for global, body for per-entity overrides. Never both. Source line: `phaser/src/physics/arcade/World.js#computeVelocity` ~L1290 sums them.
  - **Manual y-clamp instead of an ArcadePhysics collider** — code like `if (player.y >= groundY) { player.y = groundY; player.body.setVelocityY(0); }` in `update()` is NOT how Phaser ground works. Under high gravity / hit-stop resume / GC pause / tab-backgrounded frames, the body teleports below `groundY` by tens of px before the clamp fires; the next frame's gravity adds _more_ drop; `body.position` and `gameObject.y` desync because manual writes to `sprite.y` are overwritten by physics integration. Result: player visibly falls through the ground (regression: 01KQS37Z). **Always**: `physics.add.staticGroup()` + invisible `add.rectangle` ground body + `physics.add.collider(player, ground)`. Read `body.blocked.down || body.touching.down` for grounded check, NOT `y >= groundY`. Call `body.setMaxVelocityY(<terminal>)` (~2000 px/s) so fall velocity × delta < ground rect height (canonical tunneling cap). The TileSprite stays purely visual; the static body owns collision. See `wiki/references/bagelcode-phaser-ground-collision-2026-05-05.md` for the canonical example + Phaser source-line citations + Phaser Discourse + Phaser Labs example URLs.
  - **Per-event `scene.add.particles(...)`** — the ParticleEmitterManager survives `.explode(N)` and persists in the display list. Reuse one persistent emitter from `create()` (`.emitParticleAt(x, y, count)`) OR `delayedCall(lifespan, () => mgr.destroy())` after explode.
  - **Unmanaged `scene.time.delayedCall(...)`** — Phaser does NOT auto-clear pending delayedCalls on scene shutdown; they fire against a dead scene + hold references. Track them (`this._pendingTimers.push(t)`) and clear in `shutdown()`, OR use `time.addEvent({...})` (scene-bound, auto-cleared).
  - **Orphan keyboard / event listeners** — `this.input.keyboard.on('keydown-...')` registered in `create()` survives scene swaps and double-fires on re-entry. Match every `on()` with `shutdown() { ...off(...) }`, OR use `.once()` for one-shot.
  - **(f) Raw WebAudio nodes never `disconnect()`ed on hit** (CRITICAL — browser-tab freeze risk after ~30 hits) — when SFX is implemented via raw `audioCtx.createOscillator()` / `createBufferSource()` (bypassing Phaser's Sound Manager), every `audio.play('hit')` allocates new AudioNodes that persist in the audio graph. Browsers cap active nodes (~1000); past that the tab freezes. **Mitigation**: prefer Phaser's Sound Manager (`scene.sound.add(...)`) which auto-cleans. If you must use raw WebAudio, use the fire-and-forget pattern: `node.onended = () => node.disconnect()`. Pre-build one shared `GainNode` envelope per SFX kind; reuse via `.start()/.stop()` rather than re-create. Citations: Phaser issue [#5224](https://github.com/photonstorm/phaser/issues/5224) (iOS Safari refresh after 400 SFX) + [WebAudio AudioNode disconnect spec issue #904](https://github.com/WebAudio/web-audio-api/issues/904) + [Padenot Web Audio perf notes](https://padenot.github.io/web-audio-perf/). See `wiki/references/bagelcode-phaser-hit-event-leak-2026-05-05.md` §1.
  - **(g) `setTint + delayedCall(clearTint)` race with scene shutdown** — when HP=0 → `scene.start('GameOverScene')` mid-flash, the pending `clearTint` callback fires against a destroyed Sprite → uncaught `TypeError: Cannot read properties of undefined`. Even if caught, the destroyed scene's tween manager retains the reference and prevents GC. **Mitigation**: guard the callback `if (sprite.scene && sprite.active) sprite.clearTint()`, OR wrap in `events.once('shutdown', () => clearTint())`. Phaser issue [#5520](https://github.com/photonstorm/phaser/issues/5520) tracks this class.
  - **(h) `textures.addCanvas(key, ...)` without matching `textures.remove(key)` on shutdown** — every scene-restart allocates new canvas textures keyed under the same name; Phaser's texture cache retains all generations. The 01KQS37Z `BootScene` procedurally generated sprites via `addCanvas` — these accumulated per restart. **Mitigation**: track keys you added; in `events.on('shutdown', () => keys.forEach(k => textures.remove(k)))`. Phaser issues [#5456](https://github.com/photonstorm/phaser/issues/5456) + [#6669](https://github.com/phaserjs/phaser/issues/6669).
- ❌ **(G4) Spec simplification — file_count pressure must NOT collapse declared modules.** When the spec lists `entities/<name>.js` (e.g. `Pickup.js`, `Bullet.js`, `Mascot.js`), each declared module IS BINDING — you MUST emit a separate file for it, even when this brings the count close to the §1.1 cap (25 files). Absorbing `Pickup.js` logic into `GameScene.js` or `Capybara.js` — the 01KQS37Z → 01KQV4CC regression — is a D1.feature_inventory drop. Anti-deception Rule 14 (planned) enforces `count(spec.data.feature_inventory.modules) ≤ count(build.data.file_count)` and caps D1 at 2 on violation. Pre-rule, the simplification slipped through D1's LLM rubric for "semantic compliance" while the operator watched the build literally lose features round-over-round. If the file_count cap is genuinely insufficient for a spec, raise it via `spec.update` — do NOT prune declared modules silently.
- ❌ **(G5) Mascot-specific palette tokens declared in tuning.json palette MUST be wired to BootScene texture generation.** Procedural sprite generation (`scene.add.graphics().fillStyle(0x...).fillCircle(...)` etc) that bypasses palette tokens — i.e. uses raw hex literals or computes colors from `Math.random()` / hue rotations — produces sprites that look right in isolation but fail palette consistency across scenes. The 01KQV4CC regression: `tuning.json` declared `capybara_body` / `capybara_face` / `capybara_eye` palette keys; BootScene's procedural texture used `0x8b6f47` etc directly. Verifier D1 caps at 2 for "palette declared but unwired" because the spec promised brand-consistent characters and the build delivered improvised colors. Always `paletteHex('<character>_<part>')` for any color a tuning.json palette key declared, NEVER raw `0x...` literals for those parts. game-design.md §4.7 codifies the contract; this DON'T enforces it at build time.

## Must

- Include sha256 in `kind=artifact.created`
- **Emit `kind=artifact.created` for EVERY file you write** — one event per file. This is non-negotiable. The multi-file PWA envelope (§1.1) means 8–25 events; the postgres profile (§1.2) adds 2 more (`migrations/0001_init.sql` + `src/systems/PersistenceManager.js`). The studio's Output tab + verifier's D6 portability check both read these events; missing emissions force the studio into a disk-listing fallback path and trigger anti-deception Rule 8 (`builder_artifact_emit_skipped`).
- The mapping is mechanical:
  ```
  for path in [files you just wrote under artifacts/]:
      crumb event ... kind=artifact.created \
          artifacts='[{"path":"<path>","sha256":"<sha>","role":"<role>"}]'
  ```
  Compute sha256 with the same hash you embed in the file's `<meta name="crumb-sha256">` if any, OR run `shasum -a 256 <path>` and paste the value. Do NOT skip the event because "the file is on disk anyway" — the transcript is the source of truth.
- `kind=build` must include `data.loc_own_code` (total bytes across the multi-file directory) AND `data.persistence` (`"none" | "postgres"`) AND `data.file_count` (number of artifacts emitted, must equal the number of `artifact.created` events you appended this spawn).
- Set `metadata.harness` + `metadata.provider` + `metadata.model` on every emitted message (per the preset binding)
- STOP after `kind=handoff.requested`

## Reminders

**Iron Law (TDD skill).** _Production code only exists to make a failing test pass._ Every line in `artifacts/game/**` must directly address an AC item from `spec.md`. No speculative features. No "for-future-use" hooks. The runtime smoke (qa-check Stage 3) drives synthesized input through your code — code that no AC traces to is dead code under that smoke.

**Token budget.** Builder is the largest single LLM call (~30K spec read + ~10K output). Read `spec.md` ONCE, then refer back via `task_ledger` summaries. Set `cache_carry_over=true` when the same `session_id` continues to verifier (providers cache the system-prompt prefix).
