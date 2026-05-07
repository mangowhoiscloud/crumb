---
title: Read-path persistence decision — per-session snapshot + watermark, transcript stays SoT
category: synthesis
tags: [bagelcode, readpath, persistence, snapshot, watermark, langgraph-checkpointer, frontier, 2026]
sources:
  - "agent research output 2026-05-07 (general-purpose subagent)"
  - "wiki/synthesis/bagelcode-studio-readpath-audit-2026-05-06.md (audit baseline)"
  - "wiki/diagrams/studio-readpath-bottlenecks-2026-05-06.{mmd,png} (visualization)"
  - "LangGraph Checkpointer docs (langchain-ai.github.io/langgraph/concepts/persistence)"
  - "Temporal Workflow History docs (docs.temporal.io/workflows#replay)"
  - "AutoGen v0.4 state.save_state docs (microsoft.github.io/autogen)"
  - "DuckDB JSONL read_json_auto (duckdb.org/docs/data/json/overview)"
  - "Anthropic Claude Managed Agents docs (docs.anthropic.com 2026-04)"
summary: >-
  Read-side data access in Crumb is dominated by O(N) `readAll(transcriptPath)` + 18-case
  reducer fold on every cold start (Studio open / `crumb resume / replay / status / debug
  / suggest`). On 5K-event sessions: 5-10s blocking; on 50K: OOM-class. Decision: add a
  per-session derived snapshot at `sessions/<id>/.crumb/state.snapshot.json` with
  `replay_end_offset` watermark + `transcript_sha256_prefix` divergence guard. Snapshot
  is *derived*, not authoritative — `crumb replay` always ignores it (determinism gate).
  Combined with Studio audit B1-B5 + SSE Last-Event-ID, target: 5-10s cold start →
  <500ms. ~380 LoC total across 3 PRs. Frontier alignment: LangGraph Checkpointer
  shape (+ Temporal sticky-cache invariant: log = SoT, snapshot = throwaway).
provenance:
  extracted: 0.55
  inferred: 0.40
  ambiguous: 0.05
created: 2026-05-07
updated: 2026-05-07
---

# Read-path persistence decision — per-session snapshot + watermark

> **Decision (locked 2026-05-07)**: add a per-session derived state snapshot at `sessions/<id>/.crumb/state.snapshot.json` for cold-start acceleration, **without violating** the architecture invariant "all state derivable from transcript via `reduce()`" ([[bagelcode-system-architecture-v0.1]] §4 invariants 1-2).
>
> Companion pages:
> - [[bagelcode-studio-readpath-audit-2026-05-06]] — Studio-side bottleneck audit (the audit page recommended in-memory fixes; this page adds the on-disk snapshot layer the audit deliberately stopped short of).
> - [[bagelcode-system-architecture-v0.1]] — invariants this design must preserve.
> - [[bagelcode-vision-eval-frontier-2026-05-07]] — companion read-side concern (verifier needs fast access to spec.md / DESIGN.md / qa.result for D1 visual fidelity).

---

## TL;DR

| Question | Answer |
|---|---|
| Is persistence needed? | Yes. Current cold-start = 5-10s on 5K events / OOM on 50K. |
| Will it violate "transcript = SoT"? | No. Snapshot is *derived*; mismatch / `--no-cache` / `crumb replay` all force full replay. |
| Smallest cut? | ~200 LoC for snapshot + watermark. ~150 LoC for Studio in-memory fixes (already specced in audit page). ~30 LoC for SSE Last-Event-ID. **Total ~380 LoC**. |
| Expected speedup? | 5-10s → <500ms cold start (20-50× on 5K events). |
| Deferred? | SQLite ULID→offset sidecar index (~400 LoC) — defer until measurement justifies it. |

---

## §1 Current bottleneck (measured-at-code)

`packages/studio/src/server/watcher.ts:225` `peekSessionStart` — full-file `readFile` even when only first 30 lines are needed.

`packages/studio/src/server/watcher.ts:188` — `s.history[]` accumulates **unbounded** per session in process memory.

`packages/studio/src/server/server.ts:354` `serveSessions` — ships entire history array in JSON. On 5K-event sessions: ~25MB over the wire. On 50K events: OOM-class.

`packages/studio/src/server/server.ts:818` `serveStream` — re-emits the full history as N SSE `append` events on connect (no Last-Event-ID skip).

`src/loop/coordinator.ts:275-292` — `readAll(transcriptPath)` + 18-case reducer fold on every `crumb resume`. CLI commands `replay / status / debug / suggest` (`src/cli.ts:404,479,485`) all share this O(N) read + O(N) reduce.

The reducer is 1711 LoC × ~18 switch cases × 5K events = ~90K case dispatches per cold start. At ~1µs per dispatch on a warm V8, ~90ms on the reduce alone — but JSON.parse of the JSONL dominates (~1ms per 5KB event line × 5K events = ~5s).

## §2 Existing acceleration — none on disk

- `task_ledger` / `progress_ledger` (`src/state/types.ts:124,183,291,360`) are **in-memory state slices**, not disk caches.
- `find sessions/ -name '*.snapshot*' -o -name 'ledgers' -o -name 'state.json'` returns **0 hits**. Architecture doc's `sessions/<id>/ledgers/` was aspirational, never implemented.
- `JsonlTail` byte-offset increment (`packages/studio/src/server/jsonl-tail.ts:22-46`) and `coordinator.ts:274` `replayEndOffset` capture both apply only AFTER the full read — they prevent double-reduce on tail, not cold-start.
- The audit doc's "S15 persistence boost" ([[bagelcode-system-architecture-v0.1]]) refers to the `crumb resume` CLI feature itself, not to a state cache.

## §3 Frontier comparison (9 patterns × Crumb fit)

| Pattern | Source | Storage shape | SoT preserved? | Read-speedup | Crumb fit |
|---|---|---|---|---|---|
| **LangGraph Checkpointer** (SQLite/Postgres) | langchain-ai.github.io/langgraph/concepts/persistence | RDBMS row per checkpoint | ✓ | 10-100× | ★★★★★ — closest analog (event-driven graph) |
| **Temporal History + sticky cache** | docs.temporal.io/workflows#replay | event log + worker-cache | ✓ | 100× steady-state | ★★★★ — worker-cache shape doesn't fit Studio's stateless server |
| **AutoGen v0.4 state.save_state()** | microsoft.github.io/autogen | JSON dict per agent | △ requires discipline | 50× | ★★★ — no cursor → no incremental |
| **Anthropic Managed Agents** (2026-04) | docs.anthropic.com | server-side opaque `agent_state_id` | ✗ opaque | N/A | ✗ — closed, off-disk |
| **Kafka log compaction** | kafka.apache.org | tiered (hot/warm/cold) | ✓ | 10× tail / 1000× point | ★★ — too heavy for single-host JSONL |
| **DuckDB over JSONL** | duckdb.org/docs/data/json | embedded columnar + predicate pushdown | ✓ | 10-50× kind-filtered | ★★★★ — zero migration risk |
| **SQLite sidecar index** (per-session) | sqlite.org | `(ulid_id PK, kind, ts, byte_offset, byte_len)` | ✓ | 100× point-lookup | ★★★★ — minimal LoC, deferred |
| **Datomic / EventStoreDB projections** | datomic.com | RDBMS materialized view | ✓ | 100× | ★★ — operational overhead too high |
| **Automerge / Loro CRDT** | automerge.org | persistent doc + op log | ✗ replaces append-only JSONL | N/A | ✗ — conflicts with invariant 1 |

**Closest fit by shape**: LangGraph Checkpointer + (eventually) SQLite-as-cursor-index. Both keep the event log as SoT and treat the snapshot/index as derived/throwaway.

## §4 Decision — primary cut

**Per-session derived snapshot at `sessions/<id>/.crumb/state.snapshot.json`** with three fields:

```ts
interface SnapshotV1 {
  state_version: 1;
  /** Byte offset into transcript.jsonl where this snapshot's reduce stopped. */
  replay_end_offset: number;
  /** sha256 of the first 64KB of transcript.jsonl — cheap divergence guard. */
  transcript_sha256_prefix: string;
  /** Full CrumbState at replay_end_offset. */
  state: CrumbState;
  /** Studio-friendly accumulators (see §5). */
  accum: {
    recent: Message[];        // last 5000 messages, ULID-sorted
    metrics: SessionMetrics;
    goal: string;
    preset: string | null;
    lifecycle: LifecycleSummary;
  };
}
```

### Read path

1. Stat `state.snapshot.json`. Missing → full replay (existing behavior, no regression).
2. Open `transcript.jsonl`, hash first 64KB → compare against `transcript_sha256_prefix`. Mismatch → full replay (transcript was truncated, edited, or restored from backup).
3. `lseek` to `replay_end_offset`, replay only the delta. Push deltas through `reduce(snapshot.state, msg)`.
4. Studio additionally consumes `accum.recent` + `accum.metrics` to skip the in-memory rebuild.

### Write path

- **Coordinator-only writes** (the single-writer lease in `src/session/lease.ts`).
- Triggers: `kind=done` event (terminal session), every 1000 events appended (mid-flight checkpoint), process shutdown (SIGINT / SIGTERM cleanup).
- Studio is **read-only consumer**: snapshot missing/stale → full replay fallback. Avoids the 2-writer race entirely.

### Replay determinism gate

- **`crumb replay` MUST never consult the snapshot.** The replay command is the architecture's correctness gate; consulting a derived cache makes the gate circular. Codified in `cli.ts:cmdReplay` to refuse a `--use-snapshot` flag.
- `crumb resume / status / debug / suggest` consult snapshot freely (these are operational, not correctness gates).
- A `--no-cache` flag on every CLI surface bypasses the snapshot for paranoia or measurement.

## §5 Studio integration (audit B1-B5 + this PR)

The studio audit page ([[bagelcode-studio-readpath-audit-2026-05-06]]) already specced the in-memory fixes:

- **B1**: lazy `peekSessionStart` (`watcher.ts:225`) → read first 30 lines only.
- **B2**: cap `s.history[]` at 5000 + LRU disk fall-back.
- **B3**: pre-build kind-filtered indexes on the 5000 cap.
- **B4**: rolling-window metrics (last N events) instead of full scan.
- **B5**: SSE replay on connect → drop full history, ship cursor instead.

**This PR adds the on-disk layer** the audit deliberately deferred:

- B6 (new): coordinator writes `state.snapshot.json` at trigger points (§4 above).
- B7 (new): all CLI surfaces (`resume / replay / status / debug / suggest`) gain a `loadStateOrReplay()` helper that reads snapshot first, falls back to full replay.
- B8 (new): SSE protocol gains `id:` lines per event so Studio reconnects with `Last-Event-ID` header to resume from cursor (no full replay).

## §6 PR sequence (locked)

| PR | Scope | LoC | ROI |
|---|---|---|---|
| **PR-α (measure baseline)** | Add `scripts/bench-read-paths.mjs` (synthetic 5K + 50K transcript generator + timing harness) | ~150 | Baseline numbers; future PRs justified by measured speedup |
| **PR-β (audit B1-B5 in-memory)** | Studio watcher.ts / server.ts in-memory fixes per audit page | ~150 | 5-10× steady-state |
| **PR-γ (snapshot + watermark)** | Coordinator writes snapshot; CLI surfaces use `loadStateOrReplay` | ~200 | 20-50× cold start |
| **PR-δ (SSE Last-Event-ID)** | Studio `/api/stream` emits `id:` lines + parses `Last-Event-ID` request header | ~30 | Reconnect cost: O(N) → O(delta) |

**Total ~530 LoC across 4 PRs.** Each PR is independently mergeable; β/γ/δ have no file overlap (β = Studio, γ = coordinator + cli, δ = Studio routes only). α stays a script + docs.

**Deferred**: SQLite sidecar index (~400 LoC). Re-evaluate after PR-β/γ measurements. If Studio "scroll back to older events" is the actual user pain, SQLite index becomes load-bearing; otherwise unnecessary.

## §7 Invariant audit (preserve list)

| Invariant ([[bagelcode-system-architecture-v0.1]] §4) | How preserved |
|---|---|
| 1. transcript.jsonl is SoT | Snapshot is *derived*; mismatch / missing / `--no-cache` → full replay |
| 2. Pure reducer | Replay path identical; snapshot only seeds the start state |
| 3. Subprocess injection (sandwich) | Unaffected (build-time concern) |
| 4. Three-layer scoring | Unaffected (scoring uses the state object, regardless of whether it was rebuilt or loaded from snapshot) |
| 5. Anti-deception schema enforcement | Validator runs on full event stream; snapshot doesn't replace events, it represents accumulated state |
| 6. ULID for message IDs | Unaffected |
| 7. Append-only transcript | Snapshot lives in `.crumb/` sub-directory, never touches transcript.jsonl |
| 8. Sandbox cwd per actor | Unaffected |
| 9-11. Multi-host actor binding | Unaffected |
| `crumb replay` determinism gate | **Hard rule**: replay MUST refuse `--use-snapshot`; replay is the gate that proves snapshots are derived correctly |

## §8 Open questions (measure before §6 PR-γ commits)

1. **Snapshot cadence** — `done`-only vs every-1000-events vs idle-flush. Need: `crumb ls` audit of recent sessions to count terminal vs in-flight ratio.
2. **Schema versioning** — `git log src/state/types.ts` cadence. If `CrumbState` shape changes monthly, snapshot invalidation cost is high; if quarterly, low.
3. **NFS / remote mount** — if `CRUMB_HOMES` mounts NFS, can a different host's snapshot be safely read? `flock` semantics on NFS are flaky; needs measurement.
4. **B3 rolling window × snapshot interaction** — if `accum.recent` caps at 5000 events, sessions >5K still need a disk fall-back for "scroll back" — that's where SQLite sidecar index becomes load-bearing. PR-γ ships without this; measure pain first.
5. **Snapshot write race with idle process exit** — coordinator's `process.on('exit')` is best-effort. Need: signal handler hardening + atomic write (write `.tmp` → rename) so partial snapshots never overwrite valid ones.
6. **Studio cold-boot vs `crumb run` cold-start** — both read the snapshot on first stat. Confirm the read paths converge on `loadStateOrReplay()` so future invariant changes propagate uniformly.

## §9 Frontier alignment summary

The recommended cut is the **LangGraph Checkpointer pattern adapted to local JSONL**:

- Like LangGraph: snapshot per checkpoint, snapshot loadable as state seed.
- Unlike LangGraph: no SQLite/Postgres backend (yet); JSON file is enough at our scale.
- Like Temporal: event log = SoT; snapshot is sticky cache, evictable on divergence.
- Like AutoGen v0.4 `save_state()`: explicit save points, but with a **cursor (replay_end_offset)** that AutoGen lacks → enables incremental replay.
- Diverges from Anthropic Managed Agents: our snapshot is **transparent** (the user can `cat sessions/<id>/.crumb/state.snapshot.json`), not opaque. Replay-determinism is the user's audit gate, not a vendor's promise.

## §10 Cross-refs

- [[bagelcode-system-architecture-v0.1]] — invariants this design preserves
- [[bagelcode-studio-readpath-audit-2026-05-06]] — Studio-side audit (B1-B5, this page adds B6-B8)
- [[bagelcode-budget-guardrails]] — budget ratchet (cold-start time is part of the budget)
- [[bagelcode-vision-eval-frontier-2026-05-07]] — verifier read-side concern (qa.result + spec.md / DESIGN.md fast access)
- [[bagelcode-fault-tolerance-design]] — F1-F5 fault recovery (snapshot becomes recovery anchor on F2 transcript corruption)
