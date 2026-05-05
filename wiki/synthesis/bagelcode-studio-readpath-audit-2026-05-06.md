---
type: synthesis
status: backlog
date: 2026-05-06
session: studio-readpath-audit
prior:
  - bagelcode-observability-gaps-2026-05-05.md
  - bagelcode-session-deepdive-ritual-shipped-2026-05-05.md
related:
  - bagelcode-system-architecture-v0.1.md
  - bagelcode-studio-datadog-grade-redesign-2026-05-03.md
session_evidence:
  - 01KQVSE9PC HSR shorts video session (5K+ events, observed cold-start 5-10s)
  - 01KQV4CC capybara verification round (237 events baseline)
tags: [crumb, studio, observability, bottleneck, cold-start, sse, transcript-tail, performance]
---

# Studio → Local Read Paths — System Map + Bottleneck Audit (2026-05-06)

> Audit of every code path Studio's server uses to read from `~/.crumb/projects/<id>/sessions/<ulid>/`. The shape of the read pipeline is **good** (`JsonlTail` increments by file offset, chokidar 250ms poll), but **5 specific paths still load entire files / arrays into memory**. On a 5K-event session the cold-start backfill burst is **25MB over SSE** and the `/api/sessions` JSON response is the same; both block the client for 5–10s. This page maps the surface area + names the 5 bottlenecks + proposes a fix order.

## 1. Architecture diagram

![Studio read-path bottlenecks](../diagrams/studio-readpath-bottlenecks-2026-05-06.png)

> _Source: [`wiki/diagrams/studio-readpath-bottlenecks-2026-05-06.mmd`](../diagrams/studio-readpath-bottlenecks-2026-05-06.mmd) — re-render via `mmdc -i studio-readpath-bottlenecks-2026-05-06.mmd -o studio-readpath-bottlenecks-2026-05-06.png -s 2 -b transparent` after edits. Red = unbounded memory / O(n) on every poll · Yellow = increments correctly · Green = OK._

## 2. Read-path inventory by data source

### 2.1 transcript.jsonl

- **Tail loop**: `JsonlTail.pull()` at `packages/studio/src/server/jsonl-tail.ts:27` — tracks byte offset, reads only the delta. Memory is O(Δ) per poll, not O(file). ✅ correct shape.
- **Watcher**: `SessionWatcher` at `packages/studio/src/server/watcher.ts:62` — chokidar with 250ms poll fallback for WSL/NFS.
- **Memory accumulator**: `s.history.push(...messages)` at `watcher.ts:188` — every message ever emitted is retained for the session's process lifetime. **O(n) unbounded.**

### 2.2 Session metadata

- **Initial peek**: `peekSessionStart()` at `watcher.ts:225` — `await readFile(path, 'utf8')` loads the **entire** transcript even though only the first 30 lines are consulted. Runs once per session via `startEmitted` flag, so amortized cost is low, but on a 50K-line file this is a 250MB allocation.
- **State classification**: `classifySessionState()` at `bootstrap.ts:51` — `history.find((e) => e.kind === 'done')` is O(n). Called from every `/api/sessions` request and every SSE state-change publish.

### 2.3 Sessions list endpoint

- **`/api/sessions`**: `serveSessions()` at `packages/studio/src/server/server.ts:313` — for each visible session, computes `metrics`, walks `history` for goal/preset, **and ships the entire `history` array in the JSON response** (`server.ts:354`). 10 sessions × 5K events = ~25MB JSON over the wire on initial fetch.

### 2.4 Live stream endpoint

- **`/api/stream?session=<id>`**: `serveStream()` at `server.ts:814` — at connect time, iterates `match.history` and emits one SSE `append` event per message. **Backfill burst** sends 5K append events in a tight loop. Client's microtask batch (`useTranscriptStream.ts:67`) helps render perf, but the network egress is unchanged.

### 2.5 Artifact files

- **`/api/sessions/:id/artifact/*`**: `serveArtifactFile()` at `server.ts:884` — `await readFile(target)` materializes the **entire** file into a Buffer before responding. A 100MB Phaser bundle = 100MB allocation per request.
- **`/api/sessions/:id/artifacts`**: `serveArtifactsList()` at `server.ts:1239` — recursive walk capped at 200 entries × depth 6, with one `stat()` per file. Bounded; not a hotspot.

### 2.6 Inbox + adapter health

- **`/api/sessions/:id/inbox` POST**: `serveInboxAppend()` at `server.ts:545` — append-only `appendFile`. Constant cost, safe.
- **`/api/health`**: `serveHealth()` at `server.ts:451` — runs `classifiedSnapshot()` (O(n) per session) on every call; `getSelfCheckSnapshot()` is cached 30s.
- **`/api/doctor`**: `serveDoctor()` at `server.ts:503` — adapter PATH probe, no transcript read. OK.

### 2.7 Per-actor logs

- **`/api/sessions/:id/actors/:actor/log/stream`**: `serveActorLogsStream()` at `server.ts:676` — `fs.watch` + 500ms poll fallback. Streams `agent-workspace/<actor>/spawn-*.log`. OK shape.

## 3. Bottlenecks — ranked by impact

| #      | Bottleneck                                                                                    | Cost @ 500 ev | Cost @ 5K ev    | Cost @ 50K ev    | Fix                                                                                                                                                             |
| ------ | --------------------------------------------------------------------------------------------- | ------------- | --------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B1** | `serveStream()` backfill burst — all `s.history` shipped via SSE on connect (`server.ts:814`) | 2.5MB / 500ms | 25MB / 5–10s    | 250MB / OOM-risk | Paginate: `?from_id=<ULID>` cursor; emit only the last N events on connect, lazy-load older on scroll-up                                                        |
| **B2** | `/api/sessions` response embeds full per-session `history` (`server.ts:354`)                  | 2.5MB         | 25MB            | 250MB            | Strip `history` from the response; keep `metrics` + `goal` + `preset` + `state` only. Add `/api/sessions/:id` for the full payload when explicitly needed       |
| **B3** | `s.history` array unbounded in watcher memory (`watcher.ts:188`)                              | 2.5MB         | 25MB            | 250MB            | Cap at last N (e.g. 5000); evict older. Server-side mirror of the client's rolling window. Older events fetched from disk via `JsonlTail` random-read by offset |
| **B4** | `serveArtifactFile()` reads whole file into Buffer (`server.ts:884`)                          | n/a           | up to 5MB       | up to 100MB      | `createReadStream(target).pipe(res)` — already used for actor logs (`server.ts:715`); apply the same pattern here                                               |
| **B5** | `peekSessionStart()` reads entire jsonl to consult 30 lines (`watcher.ts:225`)                | low           | 25MB allocation | 250MB allocation | `createReadStream(path, { start: 0, end: 4096 })` — first 4KB is enough for the first 30 lines on every realistic session                                       |

**B1 + B2 + B3 share the same root cause** (server retains the full history in memory + ships it on initial connect). Fixing them is one structural change: introduce a **server-side rolling window** matching the client's `activeWindowSize=5000` (`useTranscriptStream.ts:55`), and make older events disk-fetched on demand.

## 4. Proposed fix order

1. **B2** (S, isolated) — strip `history` from `/api/sessions`. Lowest-risk, fixes the most common cold-start path (sidebar load). 1 file, ~10 LOC.
2. **B1** (M) — add `from_id` / `limit` query params to `/api/stream`; backfill only the last 500 events on connect. Older events fetched via new `/api/sessions/:id/transcript?before_id=<ULID>&limit=500`. Touches `server.ts` + `useTranscriptStream.ts`.
3. **B3** (M, depends on B1) — cap server-side `s.history` at 5000 entries; evict via `splice(0, ...)`. Disk fetch path uses `JsonlTail` random-read (already supports offset).
4. **B4** (S) — swap `readFile` → `createReadStream().pipe(res)` in `serveArtifactFile()`. 4 LOC change. No client side change required.
5. **B5** (XS) — `createReadStream` with byte range in `peekSessionStart()`. 5 LOC change.

Total estimated cost: 2-3 hours implementation + verify gate. Each fix has an obvious unit test (mock a 5K-event transcript, assert response size / time).

## 5. Frontier alignment

- **Datadog APM trace ingest** caps initial fetch at 100 spans + lazy-load via cursor (`?next_cursor=<id>`). Crumb's transcript is the same shape — ULID is already a sortable cursor.
- **Honeycomb event API** uses time-windowed pagination (`time_range` + `limit`) for similar reasons.
- **OpenTelemetry log API** prescribes `last_event_id` cursor (mirrors SSE's `Last-Event-ID` header). Adopting `from_id` in `/api/stream` aligns with the SSE spec's reconnect semantics.

The current "all-history-on-connect" pattern is the same anti-pattern that cost Datadog's predecessors (Splunk, Loggly) cold-start latency in 2014–2016 — they all moved to cursor-based ingest by 2018. Crumb has the cursor (ULID) for free; just hasn't wired it.

## 6. Linked pages

- `bagelcode-observability-gaps-2026-05-05.md` — sister metadata gap audit (closed §O1 / §O3 / §O5 / §O7 / §O8 by 2026-05-05 batch)
- `bagelcode-session-deepdive-ritual-shipped-2026-05-05.md` — 2026-05-05 9-PR batch synthesis
- `bagelcode-system-architecture-v0.1.md` — invariant 1 "transcript.jsonl is the single source of truth" (which the watcher's `s.history` mirror partially violates by retaining indefinitely)
- `bagelcode-studio-datadog-grade-redesign-2026-05-03.md` — original Studio dense-data design that this audit reads against
