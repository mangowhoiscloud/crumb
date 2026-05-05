---
title: Phaser 3.80 hit-event memory-leak families (prompt-side prevention catalogue)
date: 2026-05-05
tags: [phaser, webaudio, memory-leak, builder-prompt, qa-check]
companion: ./bagelcode-phaser-ground-collision-2026-05-05.md
---

# Phaser 3.80 hit-event memory-leak families

> **Use case.** Crumb-generated capybara endless runner OOMs the tab after 2-3 hits. Companion page covers ground-collision leaks (additive gravity / per-event `add.particles` / unmanaged `delayedCall` / orphan keyboard listeners). This page documents the **additional** families that fire on player HIT / HP-loss / damage and the canonical fixes a builder agent should be told to follow at first generation.

## TL;DR — 7 invariants for a Phaser endless runner so 30 hits in a row don't OOM the tab

1. **WebAudio: pool source nodes, never raw `createOscillator()` per hit.** Reuse the AudioBuffer; create a fresh `AudioBufferSourceNode` per shot but `start()` then `stop(time)` then rely on automatic GC after the tail finishes. Disconnect any node you keep a reference to. (§1)
2. **Single shared GainNode envelope, swapped on schedule decay.** Repeated `setValueAtTime`/`setTargetAtTime` on the same GainNode degrades performance because of linear event-list scans; rotate the envelope GainNode periodically. (§1)
3. **Reuse the camera-shake/flash effect — don't stack.** `camera.shake(dur, intensity, force=true)` cancels and restarts; without `force`, a second call during an in-flight effect is silently ignored or layered. Always pass `force=true` for hit-feedback. (§3)
4. **Pin `delayedCall` against scene shutdown.** A `setTint`+`delayedCall(200, () => sprite.clearTint())` will throw if the scene shut down (HP=0 → game-over scene) before the timer fires. Guard with `scene.events.once('shutdown', () => timer.remove())` or check `sprite.scene` inside the callback. (§4)
5. **`add.particles().explode()` returns an emitter that lives on the display list — destroy it.** Phaser 3.60 collapsed ParticleEmitterManager into ParticleEmitter on the display list directly; per-hit explode without `.once('complete', e => e.destroy())` accumulates emitters. (§6)
6. **Tween-per-hit is fine if the tween targets are reused — but `tween.restart()` beats `scene.tweens.add(...)`** for a hit-flash that always animates the same property on the same sprite. Phaser does not auto-pool active Tween objects. (§2)
7. **`textures.addCanvas()` for procedural sprites must be removed on `SHUTDOWN`.** GL textures and the backing Canvas survive scene-restart unless you `this.textures.remove(key)` from a `Phaser.Scenes.Events.SHUTDOWN` listener. (§5)

Of these, **(1) (2) (4) (7)** are *not* obvious from beginner tutorials — most Phaser tutorials never disconnect a node, never guard `delayedCall` against shutdown, and never remove canvas textures. (3) and (6) appear in API docs but are easily missed. (5) is well-known; included for completeness.

---

## §1. WebAudio AudioContext node lifecycle (most critical)

**(a) Failure mode.** Builder bypasses Phaser's sound manager and writes raw `audioCtx.createOscillator()` + `audioCtx.createGain()` per hit. Each hit adds nodes to the audio graph; the source node is "kept around (not collected) until it has finished reading and has output all of its internal buffer" per spec, plus any GainNode the builder retains a reference to (e.g. on a hit-counter closure) never GCs. Phaser issue #5224 reports an iOS Safari refresh after ~400 sound effects. AudioBufferSourceNode has known listener-count accumulation that survives `cache.audio.remove()` / `stop()` / `destroy()`.

**(b) Canonical fix.**
- Create the AudioBuffer **once** at boot; per-hit, `const src = ctx.createBufferSource(); src.buffer = buf; src.connect(envGain); src.start(); src.stop(ctx.currentTime + 0.3);` — do **not** retain `src`. MDN documents AudioBufferSourceNode as fire-and-forget: "you can use these nodes in a 'fire and forget' manner... It will automatically be garbage-collected at an appropriate time."
- For envelope: keep a **single shared GainNode**, schedule `setValueAtTime(velocity, t)` + `setTargetAtTime(0, t, releaseConst)`. Swap (disconnect old, create new) every ~100 events because non-Gecko browsers do linear scans through the AudioParam event list (Padenot's perf notes).
- Always pair `node.connect()` with `node.disconnect()` for **any node you retain a reference to** — see WebAudio issue #904 ("AudioNode stop / disconnect doesn't free memory") and MDN AudioNode.disconnect.

**(c) URLs.**
- https://github.com/photonstorm/phaser/issues/5224 — iOS Safari refresh after 400 SFX in Phaser
- https://github.com/WebAudio/web-audio-api/issues/904 — stop/disconnect retention contract
- https://padenot.github.io/web-audio-perf/ — Mozilla audio engineer Paul Adenot's perf catalogue (envelope GainNode rotation, AudioParam event-list scan cost)
- https://developer.mozilla.org/en-US/docs/Web/API/AudioBufferSourceNode — fire-and-forget pattern, single-start contract
- https://developer.mozilla.org/en-US/docs/Web/API/AudioNode/disconnect
- https://web.dev/webaudio-fieldrunners/ — Fieldrunners HTML5 case study: pool source nodes against AudioBuffer

## §2. Phaser tween/timer pool exhaustion

**(a) Failure mode.** Each hit does `scene.tweens.add({ targets: hud, alpha: 0, ... })` for a flash + `scene.cameras.main.shake(...)` + a `scene.physics.pause()` hit-stop. Phaser does **not** auto-pool active Tweens (see Discourse "Tween, how does one reuse one? Should I?"). 30 hits = 30 Tween objects in flight if durations overlap.

**(b) Canonical fix.** For a hit-flash that always tweens the same property on the same sprite, hold a tween reference and call `tween.restart()` instead of `tweens.add(...)`. Phaser's official guidance: "If the Tween is already playing, calling the play method again will have no effect... use `Tween.restart` instead." For pooling concerns, see Ourcade's Phaser-3 object-pool tutorial — same pattern applies.

**(c) URLs.**
- https://phaser.discourse.group/t/tween-how-does-one-reuse-one-should-i/3276
- https://docs.phaser.io/api-documentation/class/tweens-tween — `restart()` semantics
- https://blog.ourcade.co/posts/2020/phaser-3-optimization-object-pool-basic/

## §3. Camera.shake / Camera.flash stacking

**(a) Failure mode.** Two hits in 50ms → second `shake()` may be silently dropped, or worse, allocate a new Effect.Shake instance internally. Docs do not promise either — empirically must pass `force=true`.

**(b) Canonical fix.** `camera.shake(duration, intensity, force=true)` and `camera.flash(duration, r, g, b, force=true)`. The `force` parameter is documented as "Force the shake effect to start immediately, even if already running" — this resets, not stacks.

**(c) URLs.**
- https://docs.phaser.io/api-documentation/class/cameras-scene2d-effects-flash
- https://docs.phaser.io/api-documentation/3.88.2/class/cameras-scene2d-effects-shake

## §4. Tint timer race with scene shutdown

**(a) Failure mode.** `sprite.setTint(0xff0000); scene.time.delayedCall(200, () => sprite.clearTint());` — if HP=0 fires inside the 200ms window and `scene.start('GameOver')` runs, the sprite is destroyed but the TimerEvent is still in the Clock. Callback throws "Cannot read property 'clearTint' of undefined" or accesses freed GL state. Phaser issue #5520, #6675 describe related shutdown destroy-order races.

**(b) Canonical fix.** Either (i) hold the TimerEvent and `scene.events.once(Phaser.Scenes.Events.SHUTDOWN, () => timer.remove())`, or (ii) inside the callback check `if (sprite.scene) sprite.clearTint();` (a destroyed sprite has `scene === undefined`). The Discourse thread "Scene Shutdown — Error 'destroy' of undefined" recommends `events.once('shutdown', cleanup)`.

**(c) URLs.**
- https://phaser.discourse.group/t/scene-shutdown-error-destroy-of-undefined/9997
- https://github.com/photonstorm/phaser/issues/5520
- https://github.com/phaserjs/phaser/issues/6675

## §5. Texture / Canvas leak across scene restart

**(a) Failure mode.** Builder uses `scene.textures.addCanvas('capybara_proc', canvas)` for a procedurally drawn sprite. On `scene.start('GameOverScene')` → `scene.start('GameScene')` (replay), the texture and its backing canvas remain in `TextureManager`. Phaser issue #5456 documents this; #6669 says 3.70 reintroduced the dynamic texture leak. Safari is the worst offender.

**(b) Canonical fix.**
```js
this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
  this.textures.remove('capybara_proc');
});
```
Manual GC may be needed to actually drop heap (Chrome devtools "Collect garbage" button).

**(c) URLs.**
- https://github.com/photonstorm/phaser/issues/5456
- https://github.com/phaserjs/phaser/issues/6669

## §6. Particle emitter family (delta over the companion page)

The companion page covers per-event `add.particles().explode()` accumulation. Additional modes:
- **`ParticleEmitter.preDestroy()`** must run for full cleanup of internal arrays and child Particles. Discourse "How to manage lots of Particle Emitter (Managers)?" — call `emitter.destroy()` (which invokes preDestroy), don't just remove from display list.
- **Phaser 3.60 collapsed ParticleEmitterManager into ParticleEmitter directly on the display list.** Old tutorials that say `manager.createEmitter(...)` will throw on 3.80; use `scene.add.particles(x, y, key, config)` directly.

URLs:
- https://github.com/phaserjs/phaser/blob/v3.60.0/changelog/3.60/ParticleEmitter.md
- https://phaser.discourse.group/t/how-to-manage-lots-of-particle-emitter-managers/12654

## §7. `performance.measureUserAgentSpecificMemory()` for qa-check probe

**(a) Contract.** Returns aggregated memory of document + iframes + workers. Requires **cross-origin isolation** (COOP `same-origin` + COEP `require-corp` headers). Recommended cadence: periodic, not single-shot, for trend detection.

**(b) Playwright limitation.** Playwright issue #34163: API fails in new headless mode (`--headless=new`) — closed "not planned". Workarounds: serve the game with COOP+COEP headers from the qa-check static server, then use Playwright `page.evaluate(() => performance.measureUserAgentSpecificMemory())` from `--headless=old` (Chromium classic headless) or non-headless Chrome.

**(c) URLs.**
- https://developer.mozilla.org/en-US/docs/Web/API/Performance/measureUserAgentSpecificMemory
- https://github.com/microsoft/playwright/issues/34163
- https://github.com/microsoft/playwright/issues/27499

## §8. Cross-cutting: industry post-mortems

Vampire Survivors object-pool guidance (Medium case study, GameDev.net "Conquering Ciros Week 8") confirms that **per-hit allocations are the dominant leak shape** in bullet-hell / endless-runner topologies; centralized pool of damage numbers, hit particles, and audio sources is the standard fix. No public GDC post-mortem with line-level numbers, but the convergence is unambiguous.

URLs:
- https://medium.com/@simon.nordon/unity-case-study-vampire-survivors-806eed11bebb
- https://www.gamedev.net/blogs/entry/2277732-conquering-ciros-week-8-vampire-survivor-ing-and-pooling-enemies/

## §9. Phaser 3.80 → 3.85 deltas relevant to hit events

3.85 changelog (https://github.com/phaserjs/phaser/blob/master/changelog/3.85/CHANGELOG-v3.85.md) — relevant fixes:
- WebAudioSound loop-after-blur fix (sound restart on tab return).
- Timeline pause/resume/clear/destroy now propagates to active Tweens (fewer orphan tweens after timeline disposal).
- No specific fixes for: per-hit OscillatorNode leak, delayedCall+shutdown race, addCanvas leak.

3.85 introduced a separate Render Texture sizing bug that **inflated** texture memory; **fixed only in 3.86**. If a Crumb game must stay on 3.80 for stability, that is a defensible choice — 3.85 is *worse* for memory on mobile until 3.86. (Phaser v3.86 release notes.)

URL: https://phaser.io/news/2024/10/phaser-v3860-released

---

## Recommended builder-prompt insertion (for `agents/builder.md` injection)

> When implementing player-hit / damage handling, you MUST:
> 1. Reuse a single AudioBuffer per SFX kind; per-hit, create a fresh `AudioBufferSourceNode`, call `start()` then `stop(ctx.currentTime + duration)`, do not retain the reference. For envelope, use one shared `GainNode` with `setValueAtTime` + `setTargetAtTime`; rotate (disconnect+recreate) every ~100 hits.
> 2. Camera shake/flash for hit feedback MUST pass `force=true` to cancel any in-flight effect.
> 3. Hit-flash via `setTint` + `delayedCall(ms, clearTint)` MUST either guard with `if (sprite.scene)` inside the callback, or remove the timer in a `Phaser.Scenes.Events.SHUTDOWN` once-listener.
> 4. Hit-flash tween MUST reuse a stored Tween via `.restart()` rather than `tweens.add()` per hit.
> 5. Per-hit `add.particles().explode()` MUST attach `.once('complete', e => e.destroy())` or pool a single emitter and call `.explode(n, x, y)` on it.
> 6. Any `textures.addCanvas` MUST be paired with a `SHUTDOWN`-scoped `textures.remove(key)`.
> 7. Never bypass `this.sound.add(...)` to use raw AudioContext unless invariants 1-2 above are satisfied; prefer Phaser's WebAudioSoundManager which handles disconnect-on-destroy already.

These 7 invariants, paired with the 4 from the companion ground-collision page, give an 11-point pre-generation prompt that prevents the dominant per-hit OOM shapes without relying solely on the qa-check stage-5 hit-stress probe.
