---
title: Phaser 3.80 ground collision — canonical pattern + LLM anti-pattern
category: references
tags: [crumb, phaser, arcadephysics, collider, anti-pattern, llm-codegen, runner-game]
sources:
  - "https://phaser.io/tutorials/making-your-first-phaser-3-game/part4"
  - "https://phaser.io/tutorials/making-your-first-phaser-3-game/part6"
  - "https://newdocs.phaser.io/docs/3.80.0/focus/Phaser.Physics.Arcade.Body-gravity"
  - "https://github.com/phaserjs/phaser/blob/master/src/physics/arcade/World.js"
  - "https://phaser.discourse.group/t/sprites-falling-through-the-floor/8679"
  - "https://phaser.discourse.group/t/prevent-objects-from-passing-through-walls-tunneling/1883"
  - "https://phaser.io/examples/v3.85.0/physics/arcade/view/static-group"
  - "https://phaser.io/examples/v3.85.0/physics/arcade/view/collider-process-callback"
  - "https://phasergames.com/creating-endless-runner-game-phaser-part-4-movement/"
  - "https://thoughts.amphibian.com/2016/02/hitting-wall-difference-between-blocked.html"
  - "https://docs.godotengine.org/en/stable/tutorials/physics/using_character_body_2d.html"
  - "https://docs.unity3d.com/ScriptReference/Rigidbody-collisionDetectionMode.html"
created: 2026-05-05
updated: 2026-05-05
linked_from:
  - bagelcode-pr-zod-data-schema-2026-05-05.md
  - 01KQS37Z capybara session post-mortem
---

# Phaser 3.80 Ground Collision — Canonical Pattern + LLM Anti-Pattern

> Backing reference for the **PR-Capybara-Collider** lesson: the 01KQS37Z capybara session shipped with manual y-clamping in `Player.update()` instead of an ArcadePhysics collider, and the player visibly fell through the ground on every hit-stop / GC pause. This page documents the canonical Phaser fix + cites the source-line proof that body+world gravity are additive (the 2× gravity bug) + analyzes WHY LLMs keep regenerating this anti-pattern. Codified into `agents/builder.md` DON'T scene-lifecycle leaks block.

## 1. The canonical pattern (Phaser 3.80 official)

The official "Making your first Phaser 3 game" tutorial Part 4–6 establishes the canonical sandwich for ground/platform collision:

1. **`this.physics.add.staticGroup()`** for the ground — a static body skips velocity/acceleration/gravity each frame and only participates in overlap resolution. Position-only.
2. **`this.physics.add.collider(player, platforms)`** — registers continuous separation each physics step.
3. **Read `body.blocked.down` / `body.touching.down`** to gate jump input — never read `sprite.y` for ground state.

The collider performs the AABB overlap test and runs the **Projection Method** of separation every fixed step; the ground sprite stays stationary because static bodies are excluded from the integration step. There is no canonical Phaser pattern that mutates `sprite.y` in `update()` to simulate ground.

For endless runners, the ground is best modeled as a **single tall static rectangle** scrolled visually via tile-sprite or camera follow, not as many tiled platforms. `physics.world.setBounds()` + `setCollideWorldBounds(true)` is a valid alternative when the ground is literally the world bottom (no gameplay above the floor edge), but a `staticGroup` is preferred for a runner because it lets you stack obstacles and pickups in the same group.

## 2. The LLM anti-pattern: manual y-clamp in `update()`

```js
// 01KQS37Z capybara — the buggy pattern
update(time) {
  if (this.y >= this.groundY) {
    this.y = this.groundY;
    this.body.setVelocityY(0);
    // ...
  }
}
```

This is **a known foot-gun** in the Phaser community, repeatedly diagnosed in forum threads ("Sprites Falling Through the Floor", "Prevent objects from passing through walls / tunneling"). Documented failure modes:

| Failure | Mechanism |
|---|---|
| **Tunneling under high gravity / large delta frames** | Arcade uses discrete time stepping (no CCD). Per step: `velocity += gravity * delta`, `y += velocity * delta`. If the resulting `y` jumps from `groundY - 5` to `groundY + 30`, the next-frame clamp visually snaps but `body.position` and `gameObject.y` drift out of sync. |
| **`body.position` vs `gameObject.y` desync** | Manual writes to `sprite.y` mutate the rendering coord; the physics body is auto-synced from body to gameObject in `postUpdate`, so writing to `sprite.y` mid-frame is overwritten or causes a one-frame visual stutter. |
| **`setOffset` / `setSize` body bottom shift** | Body bottom = `body.y + body.height`, NOT `sprite.y + sprite.height`. A tall sprite with a small body offset means `sprite.y >= groundY` fires after the body has already passed through. (Capybara slide state mutated `body.setSize` mid-game — exactly this scenario.) |
| **`physics.pause()` / `resume()` does not re-resolve overlaps** | Paused bodies skip `world.collide()` until the next step; clamping in `update()` while physics is paused leaves the body inside the ground when resumed. Capybara's hit-stop pause/resume cycle was the trigger. |

## 3. Root-cause confirmation: gravity is **additive**

The 01KQS37Z session also had `body.setGravityY(g)` AND `world.gravity.y = g` set to the same magnitude. This doubles effective gravity. The Phaser source proves it:

```js
// phaser/src/physics/arcade/World.js — computeVelocity() ~L1290
velocityX += (this.gravity.x + body.gravity.x) * delta;
velocityY += (this.gravity.y + body.gravity.y) * delta;
```

And the `Body.gravity` property docstring (~L470 in `Body.js`):

> "Total gravity is the sum of this vector and the simulation's gravity."

Capybara: `world.gravity.y = 1900` + `body.setGravityY(1900)` = effective **3800 px/s²**. With `jump_velocity_y = -820`, peak height = `820² / (2 × 3800)` ≈ **88px**, below the 100px obstacles → unjumpable. **Pick exactly one**: world gravity for shared default, body gravity for per-entity overrides. Mixing the two for the same value is always a bug.

## 4. Terminal velocity (`setMaxVelocity`)

`body.setMaxVelocity(x, y)` (canonically `setMaxVelocity(400, 800)` for runners) caps the per-axis integrated velocity. Without it, fall velocity grows unbounded under gravity; once `velocity.y * delta > body.height`, the AABB overlap test misses the ground entirely between frames. **Capping max-Y velocity below `groundHeight / delta` is the standard belt-and-suspenders fix, even with proper colliders.**

For Crumb's runner profile: terminal Y = 2000 px/s ≈ 33 px / 16ms frame, well below 64px ground rect height → AABB sweep always sees overlap.

## 5. Cross-engine context

Godot's `CharacterBody2D.move_and_slide()` and Unity's `Rigidbody2D` (kinematic + raycast-down) both *separate physics integration from input-driven movement* — the engine resolves penetration each step and exposes a `is_on_floor()` / `IsTouching` flag. **Phaser's `body.blocked.down` is the direct analogue.** The wrong move in all three engines is identical: bypass the engine's separation step and clamp position manually. Phaser ArcadePhysics is the right tool because it's exactly Godot CharacterBody-shaped (AABB + projection separation, no CCD) at one-tenth the API surface — for a 60-second runner you don't need Matter/Box2D's continuous collision detection.

## 6. Why LLMs keep regenerating this anti-pattern

> Manual y-clamp keeps appearing in LLM-generated Phaser code because beginner tutorials introduce gravity-before-colliders with a one-line y-floor as a placeholder, and that simpler snippet vastly outweighs the full `staticGroup`+`add.collider` sandwich in training data.

Mitigations:

1. **Builder DON'T (`agents/builder.md`)** — explicit anti-pattern entry citing this page + the 01KQS37Z post-mortem. Promotes the canonical pattern at prompt time.
2. **Game-design contract (`agents/specialists/game-design.md` §4.7)** — same DON'T mirrored in the binding contract that all 4 actors inline-read.
3. **Runtime smoke Stage 4 (planned, PR-Invariant)** — qa-check Playwright probe extends to track `min(player.y)` over 3s stress and flag `runtime_invariants.player_below_ground=true` when the body drops below `tuning.world.ground_y + tolerance`. Anti-deception Rule 13 caps D2 at 2 on PASS verdicts that show this signal. The deterministic gate is the firewall the prompt DON'T cannot guarantee on its own.

## 7. Canonical example — Crumb's PR-Capybara-Collider fix

```js
// GameScene.create() — staticGroup + collider
this.groundBody = this.physics.add.staticGroup();
const groundRect = this.add.rectangle(
  0, this.tuning.world.ground_y, 10000, 64, 0x000000, 0,
).setOrigin(0, 0);
this.physics.add.existing(groundRect, true);  // static body
this.groundBody.add(groundRect);
this.player = new Player(this, 112, this.tuning.world.ground_y, this.tuning);
this.physics.add.collider(this.player, this.groundBody);

// Player.js — no body.gravityY (world is SoT) + setMaxVelocityY for tunneling cap
this.body.setMaxVelocityY(2000);
this.body.setBounce(0);

// Player.update() — read collider state, never clamp y manually
update(time) {
  if (this.body.blocked.down || this.body.touching.down) {
    this.jumping = false;
    if (!this.sliding && this.state !== 'hurt') this.state = 'run';
    this.lastGroundedAt = time;
  } else if (this.body.velocity.y < 0) {
    this.jumping = true;
    this.state = 'jump';
  } else {
    this.state = 'fall';
  }
}
```

## See also

- [[bagelcode-pr-zod-data-schema-2026-05-05]] — companion schema-layer ratchet (same PR family)
- `agents/builder.md` — DON'T scene-lifecycle leaks block (cites this page)
- `agents/specialists/game-design.md` §4.7 — Phaser cleanup invariants contract
- 01KQS37Z capybara session transcript — historical regression case
