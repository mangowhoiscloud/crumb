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

## 5. O(n) evidence — exact code + operation count

The "O(n) on every poll" claim isn't hand-wavy — each red node in the diagram corresponds to a specific JS array operation walking the entire `history[]`. Cited line + operation:

### 5.1 `bootstrap.ts:51` — `classifySessionState()`

```ts
const doneEvent = history.find((e) => e.kind === 'done');
```

`Array.prototype.find` is O(n) worst-case (no early exit when `done` event is the **last** entry, which is exactly when we care). Called from:

- `serveSessions()` (`server.ts:323` via `classifiedSnapshot()`) — every `/api/sessions` HTTP request
- `serveHealth()` (`server.ts:451`) — every `/api/health` request
- `bootstrap.ts:87` — duplicate site for the `mtime` classifier path

A 5K-event session: 5000 array accesses + kind-string comparisons per call. Multiply by N sessions × poll cadence (Studio's default react-query staleTime is 30s) = **N × 5000 ops every 30s** even with no UI activity.

### 5.2 `server.ts:327-334` — sessions list goal/preset extraction

```ts
for (const m of history) {
  if (m.kind === 'goal' && !goal) goal = m.body ?? null;
  if (m.kind === 'session.start' && !preset) {
    const data = (m.data ?? {}) as Record<string, unknown>;
    if (typeof data.preset === 'string') preset = data.preset;
  }
}
```

Same problem with no early-exit. `goal` is event #2, `session.start` is event #1 in every session — but the loop walks all 5000 events anyway. **5000 ops to read 2 fields.**

### 5.3 `metrics.ts:89` — `computeMetrics()`

```ts
for (const m of transcript) {
  /* tokens, latency, audit, verdict aggregation */
}
```

The reduction is _correctly_ O(n) because every event contributes to totals. But it's recomputed from scratch on every `/api/sessions` request — never cached. **5000 events × 10 sessions × 1 request = 50K ops.**

### 5.4 `watcher.ts:188` — history accumulation

```ts
s.history.push(...messages);
```

`push(...spread)` itself is amortized O(k) where k = batch size. Not the bottleneck. The problem is the **array never shrinks**: a session running for 4 hours emits 50K events; `s.history.length === 50000` for the entire process lifetime, and B2/B3 ship that array on every API call.

### 5.5 `server.ts:818` — SSE backfill loop

```ts
const slice = match.history;
for (const msg of slice) {
  write({ type: 'append', session_id: match.session_id, msg });
}
```

For each message: JSON-stringify (~5KB) + write to SSE socket. Network egress is **kn bytes** for n events × k bytes each. Not just CPU — this is also wire latency on a 5MB/s link = 5s just to push the bytes.

## 6. Additional optimizations beyond B1-B5

### 6.1 Memoize `computeMetrics` per session

Every `/api/sessions` request recomputes metrics from the full history array, even if no new events arrived since last call. Cache:

```ts
interface CachedMetrics {
  metrics: SessionMetrics;
  lastEventId: string; // ULID of last event when computed
}
const metricsCache = new Map<string, CachedMetrics>();

function memoizedComputeMetrics(sessionId: string, history: StudioMessage[]): SessionMetrics {
  const cached = metricsCache.get(sessionId);
  const lastId = history[history.length - 1]?.id ?? '';
  if (cached && cached.lastEventId === lastId) return cached.metrics;
  const metrics = computeMetrics(history); // recompute
  metricsCache.set(sessionId, { metrics, lastEventId: lastId });
  return metrics;
}
```

Cost: 4-5 LOC. Saves 50K ops per cold-start `/api/sessions` call.

### 6.2 Incremental metrics — fold each new event

Even better: don't recompute, _fold_ incrementally. Every time `JsonlTail.pull()` returns new messages, the watcher already has a chance to update accumulators in place:

```ts
interface SessionAccum {
  metrics: SessionMetrics;  // running totals
  goal: string | null;
  preset: string | null;
  done: boolean;
  lastActivityAt: number;
}

private foldEvent(s: SessionAccum, m: StudioMessage): void {
  s.metrics.tokens_in += m.metadata?.tokens_in ?? 0;
  s.metrics.tokens_out += m.metadata?.tokens_out ?? 0;
  if (m.kind === 'goal' && !s.goal) s.goal = m.body ?? null;
  if (m.kind === 'session.start' && !s.preset) s.preset = (m.data as any)?.preset ?? null;
  if (m.kind === 'done') s.done = true;
  s.lastActivityAt = Date.parse(m.ts);
}
```

Every `handleChange()` (`watcher.ts:165`) calls `foldEvent` for each new message. Cost per poll = O(Δ) = O(new lines). `/api/sessions` reads the cached accumulator directly — **O(1) per session** regardless of history length.

This is the same pattern Crumb's reducer uses (pure fold from event → state); transplanting it to the watcher is the natural shape.

### 6.3 ULID-indexed history (skip-list / sparse array)

Even if we cap `s.history` at 5000 (B3), older events still need to be fetchable for "scroll up to load older". `JsonlTail.pull()` is byte-offset based — fetching a specific `from_id=<ULID>` requires either:

- **Sequential scan** of the JSONL (O(file)) — unacceptable for 50K-line file
- **Side-index file** mapping ULID → byte offset, written by Crumb's writer (one extra writeFile per N events, low cost)
- **In-memory ULID→offset map** rebuilt on session-load (`Map<string, number>`, ~80 bytes/entry × 50K = 4MB — acceptable)

Recommended: **lazy in-memory index**, populated from a single full-file scan on session-load (B5's byte-range approach won't work here — we need every line). The scan itself is cheap (50K parses ≈ 100ms on commodity hardware) and amortized over session lifetime.

### 6.4 SSE retry / Last-Event-ID

Currently `serveStream()` doesn't honor the SSE `Last-Event-ID` header that browsers automatically send on reconnect. A flaky network → full 25MB backfill replay. Adding:

```ts
const lastEventId = req.headers['last-event-id'];
const slice = lastEventId
  ? match.history.slice(match.history.findIndex((m) => m.id === lastEventId) + 1)
  : match.history.slice(-INITIAL_BACKFILL); // last N
```

solves both reconnect waste AND the cold-start problem with one mechanism. Aligns with the SSE spec.

### 6.5 Server-side projection — skip `tool.call` events for sidebar

The `/api/sessions` use case (sidebar list) doesn't need `tool.call` events at all — those are >50% of the volume in 01KQV4CC (126/237). Server-side filter:

```ts
const PROJECTED_KINDS = new Set([
  'goal',
  'session.start',
  'session.end',
  'done',
  'build',
  'judge.score',
  'verify.result',
]);
const projected = history.filter((m) => PROJECTED_KINDS.has(m.kind)); // ~10% of n
```

Half the bandwidth + half the parse cost on the client. Trade-off: any field not in the projection requires a separate fetch (`/api/sessions/:id`).

## 7. Rolling window — design + interaction with disk fetch

The "rolling window" mentioned across B1-B3 isn't just "cap the array at N"; it has to interact correctly with the client's existing window + the SSE reconnect path. Detail:

### 7.1 Server-side accumulator shape

```ts
interface SessionAccum {
  // Last N events kept in memory (default N=5000, matching client)
  recent: StudioMessage[];
  // Total event count — for "showing 5000 of 50000" UI
  totalCount: number;
  // First event id retained in `recent` — used as cursor for "fetch older"
  recentFirstId: string | null;
  // Folded summary fields (per §6.2)
  metrics: SessionMetrics;
  goal: string | null;
  preset: string | null;
  done: boolean;
  lastActivityAt: number;
  // ULID → byte offset, populated on session-load (per §6.3)
  ulidIndex: Map<string, number>;
  transcriptPath: string;
}
```

`recent` is the only array that grows during normal operation. When `recent.length > 5000`, `recent.shift()` evicts the oldest event. `totalCount` keeps growing forever (cheap — single number).

### 7.2 SSE backfill — connection time

Client connects to `/api/stream?session=<id>` (optionally with `?from_id=<ULID>` or `Last-Event-ID` header):

```ts
function backfillCursor(s: SessionAccum, fromId: string | null): StudioMessage[] {
  if (!fromId) return s.recent; // cold start: send recent window
  // Find fromId in recent — if present, send everything after it
  const idx = s.recent.findIndex((m) => m.id === fromId);
  if (idx >= 0) return s.recent.slice(idx + 1);
  // Not in recent — fetch older from disk + emit catch-up batch
  return readFromDisk(s.transcriptPath, s.ulidIndex, fromId);
}
```

Cold start (fromId=null) sends ~5000 events ≈ 25MB but **bounded** — even on a 50K-event session it never grows. Reconnect after 30s sends the delta only — **kilobytes**, not megabytes.

### 7.3 Disk fetch path — "scroll up to load older"

Client scroll reaches the top of its 5000-event window → calls `/api/sessions/:id/transcript?before_id=<ULID>&limit=500`:

```ts
function readBefore(s: SessionAccum, beforeId: string, limit: number): StudioMessage[] {
  const offset = s.ulidIndex.get(beforeId);
  if (offset === undefined) return [];
  // Read backwards from the offset — JsonlTail already has random-read seek
  // Cost: one seek + ~limit lines parsed = O(limit), independent of file size
  return scanBackward(s.transcriptPath, offset, limit);
}
```

The client's existing `activeWindowSize` (`useTranscriptStream.ts:55`) becomes a true sliding window: events scroll out the top into "purgatory" (not in client memory), and a scroll back up triggers the disk fetch.

### 7.4 Eviction policy edge case — verifier rollback

A verifier's `handoff.rollback` references events outside the recent window (D1 evidence cites a build event from an hour ago). The rollback's `parent_event_id` (PR #245) is a ULID that may have been evicted. Three options:

1. **Pin referenced ids** — when reducer emits a spawn effect that references an old event id, mark it as "pinned" in the accumulator; never evict. Adds bookkeeping but keeps verifier evidence chain intact.
2. **Disk fetch on demand** — if the client needs the parent event, it asks the server which falls back to `ulidIndex` → byte offset → readBackward.
3. **Tier the window** — keep last 5000 events at full fidelity + last 50000 events at "header-only" (id + ts + kind + parent_event_id, no body / data) for backref resolution.

Recommended: **option 2** (simpler) — the disk fetch path already exists for §7.3, so reuse it. Only pay the cost when a panel actually deref's an old event.

### 7.5 Multi-session memory budget

10 active sessions × 5000-event window × ~5KB/event = **250MB** server memory. With the current unbounded design, the same load over a few hours is unbounded — Studio crashes. With the window cap, it's bounded — Studio never grows past ~250MB regardless of session lifetime.

For the same 10-session load with the §6.5 sidebar projection, sessions list view costs **~25MB** (1/10 the bandwidth). Detail panels load the full window only when the user opens them.

### 7.6 Compatibility with existing client window

`useTranscriptStream.ts:55` already does `slice(-activeWindowSize)`. The server-side window is invisible to the client — clients receive what they ask for via cursor. The only client change: instead of receiving a giant initial dump, the client receives the recent N + can paginate. The existing rolling-window logic on the client becomes the "render window" while the server-side window is the "memory residency window" — different concerns, both bounded.

## 8. Why polling? Why not WebSocket?

User asked the right question: "if these paths are O(n) on every request, why not use a persistent socket — Studio is an interactive UI session, you can leave the connection open." The answer breaks into **three different things called "polling"** + **the SSE-vs-WebSocket choice**, with different trade-offs for each.

### 8.1 What "polling" actually means in the current code

| Site                                                  | Cadence | Type                                                  | Why                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | ------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watcher.ts:72` `usePolling: polling`                 | 250ms   | **fs polling**, only when `shouldPoll()` returns true | WSL2 / Docker bind-mount / NFS-CIFS have **no inotify** support — chokidar's poll mode is the only correct way to detect file changes on those filesystems. On native macOS/Linux it falls through to `fs.watch` (event-driven, no polling). See `poll-detect.ts:18`. |
| `useSessions.ts:23` `staleTime: 30_000`               | n/a     | **react-query passive refetch**                       | Not active polling. The query refetches only on tab focus, mount, or explicit `invalidateQueries`. The 30s staleTime is "consider data fresh for 30s, don't refetch unless needed" — coupled with SSE pushes via `useSessionsSseBridge`.                              |
| `server.ts:756` actor-log `setInterval(refresh, 500)` | 500ms   | **actual interval polling**, fallback only            | `fs.watch` on per-actor log directories is unreliable (the file may not exist yet at subscribe time). The 500ms fallback covers the gap. Not on the hot transcript path.                                                                                              |
| `server.ts:759` SSE heartbeat `setInterval(..., ...)` | ~15s    | heartbeat ping                                        | Keeps proxies / load balancers from killing the SSE socket on idle. Not data polling.                                                                                                                                                                                 |

So the **only real polling** on the data hot path is fs watching, and only on filesystems that don't expose inotify. There's no "the client polls /api/sessions every 30s and gets a 25MB JSON each time" — the client gets one initial fetch + SSE updates from then on.

The 25MB initial fetch is the actual problem (B2), not a polling cadence. **Pagination + cursor fixes it independently of the transport.**

### 8.2 SSE vs WebSocket — the actual transport question

Current shape: SSE (server→client) + HTTP POST (client→server) = pseudo-bidirectional. User asks: why not one WebSocket?

| Concern                   | SSE + POST (current)                                                          | WebSocket                                                                      |
| ------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Half-duplex / full-duplex | Half — server→client only on the SSE channel; client→server uses regular POST | Full duplex on one socket                                                      |
| Connections per session   | 1 SSE + 1 transient POST per write (HTTP/2 multiplexes both onto one TCP)     | 1 WS                                                                           |
| Auto-reconnect            | Built into `EventSource` API (browser handles it)                             | Manual reconnect logic in client code                                          |
| `Last-Event-ID` cursor    | Built into the SSE spec — browser auto-replays it on reconnect                | Roll your own cursor in app payload                                            |
| Message framing           | Text-only (newline-delimited); JSON encoded by app                            | Binary or text frames natively                                                 |
| Proxy / firewall behavior | Plain HTTP, traverses everything                                              | WS upgrade can be blocked by older proxies; corporate firewalls sometimes drop |
| Server statefulness       | Each request is independent (the SSE socket holds tail position only)         | The WS connection is the session — disconnect = recovery problem               |
| Per-message overhead      | HTTP framing per chunk (~30-50 bytes)                                         | WS frame header (2-14 bytes)                                                   |
| 1000 small messages/sec   | Not great — HTTP/2 helps but parser overhead non-trivial                      | Designed for it                                                                |
| 1 message/sec, large      | Fine                                                                          | Fine; no advantage                                                             |

**Studio's actual pattern** (measured against 01KQVSE9PC):

- Server→client: ~5-50 events/sec during a live spawn (tool.call / step.judge bursts), <1/sec idle.
- Client→server: ~once per minute — user typing in slash bar, occasional inbox writes, sidebar clicks.
- Connection lifetime: hours (Studio left open during long sessions).

For this load profile, SSE+POST is **adequate** — the message rate is well below where WS frame overhead matters, the inbox-write side is intermittent enough that POST round-trip latency is invisible, and SSE's auto-reconnect + Last-Event-ID semantics directly map to the cursor-pagination fix that B1 needs anyway.

### 8.3 Where WebSocket would actually help

Three Studio features that could benefit from WS:

1. **Slash bar live typing → server preview** — if we wanted to show the resolved sandwich-append text live as the user types (currently fire-and-forget on Enter). WS would avoid one POST per keystroke. Not currently planned.
2. **Real-time multi-cursor** (one operator + one observer on the same session, both seeing each other's selection) — WS broadcast is the right primitive. Not planned either.
3. **Bidirectional control plane** — pause/resume/cancel commands that need server ack within frame budget. Currently POST to `/api/sessions/:id/inbox` works; latency is ~10ms, well under perception.

None of these are blocking pain points today. The bottleneck is B1-B5, not the protocol.

### 8.4 Why not switch to WebSocket pre-emptively

Switching SSE → WS to "future-proof" has costs:

- **Reconnect logic**: the browser's `EventSource` handles network blip → reconnect → Last-Event-ID resume. With WS you write that yourself, including exponential backoff + cursor replay. Empirically a 50-100 LOC bug magnet.
- **Cursor semantics**: the SSE spec defines `id:` lines that browsers honor. WS has no equivalent — you carry the cursor in your message payload, which works fine but is your code, not the spec's.
- **Proxies / corporate networks**: Crumb's user is the operator running it locally — not a concern. But if Studio ever ships behind a proxy (e.g. a hosted demo), SSE traverses everything HTTP traverses. WS may not.
- **Server stateless-ness**: SSE+POST means each HTTP request is independent. Crash recovery = restart server, clients reconnect. With WS the session is the connection — server crash means rebuild every accumulator from disk. Recoverable but more code.

**Verdict**: SSE is the right choice for Studio's current load + reliability profile. The user's instinct ("Studio is interactive, just keep one socket open") is right that the connection should be persistent — and SSE _is_ persistent (one EventSource per session, lifetime measured in hours). It's not polling; it's a long-lived push channel. The "polling smell" the user noticed is actually the chokidar fs-watch fallback (filesystem-level, not network-level) and the react-query passive refetch (not active polling).

### 8.5 What the protocol choice does NOT fix

Critical clarification: **switching to WebSocket would not fix any of B1-B5.** They're memory-residency / pagination / I/O issues at the data layer, transport-agnostic:

- B1 (backfill burst) — same 25MB whether sent over SSE or WS. Cursor pagination cuts it.
- B2 (sessions list ships history) — same JSON whether returned by HTTP or WS message. Field stripping cuts it.
- B3 (server `s.history` unbounded) — server memory, transport doesn't matter.
- B4 (artifact `readFile` whole file) — disk I/O, transport doesn't matter.
- B5 (peekSessionStart whole file) — disk I/O, transport doesn't matter.

Fixing B1-B5 first is the right move; the SSE → WS migration (if ever) is a separate decision and lands cleaner on top of cursor-paginated data anyway.

### 8.6 Critical caveat — Last-Event-ID requires server-side handling

`EventSource` _sends_ the `Last-Event-ID` header automatically on reconnect, BUT the server must (a) emit `id: <ulid>` lines on every event so the browser tracks them, and (b) read the header on connect and skip ahead in `s.history`. Crumb's current `serveStream()` (`server.ts:780-845`) does **neither** — it never emits `id:` lines, and never reads `req.headers['last-event-id']`. The browser's machinery is in place; the server side is a no-op.

Concretely, today the SSE write function is:

```ts
const write = (evt: LiveEvent): void => {
  res.write(`event: ${evt.type}\n`);
  res.write(`data: ${JSON.stringify(evt)}\n\n`); // no `id:` line
};
```

That means even after a clean reconnect the browser sends `Last-Event-ID: ` (empty) because it has nothing recorded. So a network blip → full 25MB backfill replay, every time. The "SSE auto-reconnect resume" property §8.2 advertised is **theoretical** until §11 ships.

The actual server-side handler is the implementation spec in §11 below. Until it lands, treat SSE reconnect on Crumb as "always full backfill" — same cost as cold-start.

## 9. Frontier alignment

- **Datadog APM trace ingest** caps initial fetch at 100 spans + lazy-load via cursor (`?next_cursor=<id>`). Crumb's transcript is the same shape — ULID is already a sortable cursor.
- **Honeycomb event API** uses time-windowed pagination (`time_range` + `limit`) for similar reasons.
- **OpenTelemetry log API** prescribes `last_event_id` cursor (mirrors SSE's `Last-Event-ID` header). Adopting `from_id` in `/api/stream` aligns with the SSE spec's reconnect semantics.

The current "all-history-on-connect" pattern is the same anti-pattern that cost Datadog's predecessors (Splunk, Loggly) cold-start latency in 2014–2016 — they all moved to cursor-based ingest by 2018. Crumb has the cursor (ULID) for free; just hasn't wired it.

## 10. Implementation spec — `Last-Event-ID` server handler

This section is the binding spec for the implementation PR (separate from this docs PR). Without it the §8.2 / §8.6 promise of "SSE auto-replay on reconnect" stays theoretical.

### 10.1 Wire-level requirements

Per [W3C Server-Sent Events spec § 9.2.4](https://html.spec.whatwg.org/multipage/server-sent-events.html#concept-event-stream-last-event-id):

1. Every `data:` chunk MUST be preceded by an `id: <stable-id>\n` line for the browser to record it.
2. The recorded id is sent as the `Last-Event-ID:` request header on the **next** EventSource reconnect (browser-internal; no app code).
3. The server's job on reconnect is: (a) read the header, (b) locate that id in its history, (c) replay only events AFTER it.

Crumb's stable id of choice: the underlying transcript event's **ULID** (`msg.id`). It's already monotonic + unique, and the watcher's `s.history[]` is sorted by it.

### 10.2 SSE write function — emit `id:` per event

`packages/studio/src/server/server.ts` (current `serveStream`, line ~794):

```ts
// BEFORE — no id, browser can't track
const write = (evt: LiveEvent): void => {
  res.write(`event: ${evt.type}\n`);
  res.write(`data: ${JSON.stringify(evt)}\n\n`);
};

// AFTER — `id:` line per append; heartbeats omit id (don't pollute cursor)
const write = (evt: LiveEvent): void => {
  res.write(`event: ${evt.type}\n`);
  if (evt.type === 'append' && evt.msg?.id) {
    res.write(`id: ${evt.msg.id}\n`);
  }
  res.write(`data: ${JSON.stringify(evt)}\n\n`);
};
```

Heartbeats (`type: 'heartbeat'`) MUST NOT carry an id — they're transport-internal and would clobber the cursor. State-update events (`type: 'state'`) likewise omit it (they aren't replayable history).

### 10.3 Connect-time replay logic

```ts
// Read browser-supplied cursor (lowercased per spec § 9.2.5)
const lastEventId =
  typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'].trim() : '';

// Backfill — slice history past the cursor
if (sessionFilter !== '*') {
  const match = watcher.snapshot().find((s) => s.session_id === sessionFilter);
  if (match) {
    let slice = match.history;
    if (lastEventId) {
      const idx = slice.findIndex((m) => m.id === lastEventId);
      if (idx >= 0) {
        // Cursor found — replay only what follows.
        slice = slice.slice(idx + 1);
      } else {
        // Cursor outside the in-memory window (server restart / B3 eviction).
        // Two options:
        //   1. Replay from start of recent window (safe; client may see dupes
        //      if it kept some events, but ULID-keyed dedup on client handles it)
        //   2. Send a `gap` event signalling "we lost your position, refetch
        //      via /api/sessions/:id/transcript?before_id=<oldest-recent-id>"
        // Pick (2) — explicit + lets client fetch precisely.
        write({ type: 'gap', session_id: match.session_id, last_known_id: lastEventId });
      }
    }
    for (const msg of slice) {
      write({ type: 'append', session_id: match.session_id, msg });
    }
  }
}
```

### 10.4 Multi-session stream (`session=*`)

Last-Event-ID is a **single** value but `*` interleaves events from many sessions. Two viable patterns:

- **A. Composite id**: `<session_id>:<event_id>` — server splits on `:` and reconstructs per-session position. Requires write side to also emit composite ids for `*` streams (different from per-session streams).
- **B. Refuse cursor on `*`**: when `session_filter === '*'`, ignore Last-Event-ID and always replay from "now" (no backfill of historical events for the firehose). Single-session streams handle backfill; `*` is for state updates only.

Recommended: **B**. The `*` stream is mostly used by `useSessionsSseBridge` for state-update events (`{type:'state', session_id, state: {...}}`), which aren't replay-relevant — only the latest matters. Per-session streams (`?session=<ulid>`) are the cursor-bearing path.

### 10.5 Test plan

```ts
describe('serveStream — Last-Event-ID resume', () => {
  it('emits `id:` line on append events', async () => {
    // Connect, expect `id: 01H...` in raw SSE bytes
  });

  it('does NOT emit `id:` on heartbeat events', async () => {
    // Heartbeats must not pollute the cursor
  });

  it('replays only events AFTER Last-Event-ID on reconnect', async () => {
    // Seed 5 events; connect with Last-Event-ID = 3rd id; expect 4+5 only
  });

  it('emits `gap` when Last-Event-ID is outside the window', async () => {
    // Cursor not in s.history → gap event with last_known_id
  });

  it('ignores Last-Event-ID on session=* stream', async () => {
    // Multi-session firehose — full state replay regardless of cursor
  });
});
```

### 10.6 Cost + dependencies

- LOC: ~25 in `server.ts` (write function update + connect-time slice) + 1 new event type `gap` in the wire schema (`packages/studio/src/server/types.ts`).
- Tests: ~80 LOC in `packages/studio/src/server/server.test.ts`.
- Dependencies: none. Independent of B1 cursor pagination (Last-Event-ID is the SSE-spec mechanism; B1 adds a parallel HTTP cursor query for explicit pagination).
- Lands together with B3 (rolling window cap) most cleanly: the gap-event branch in §10.3 fires precisely when the cursor was evicted, and the client uses `/api/sessions/:id/transcript?before_id=<id>` to disk-fetch the missing range.

## 11. Concurrent-session capacity — how many parallel demos?

User asked: with the current architecture, how many sessions can run in parallel before something gives? Constraint by constraint:

### 11.1 LLM provider rate limits (the **binding** constraint)

Per builder spawn (largest single LLM call): ~30K input + ~10K output tokens, takes 5–15min wall-clock. Verifier CourtEval (4 sub-steps): ~20K input + ~5K output, 2–5min.

| Provider                         | Tier-1 reality                                       | Concurrent spawn ceiling                                                                     |
| -------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Anthropic Claude Max**         | 5h rolling window cap on usage; ~3-5 RPS per account | **3–5 sessions** simultaneously building/verifying — the 5h window throttles harder than RPS |
| **OpenAI Codex Plus**            | Plan-tier monthly cap; ~5 RPS per key                | **2–3 sessions** before monthly burn forces throttle                                         |
| **Google Gemini Advanced**       | Free-tier-style cap; 60 RPM video-mode               | **1–2 sessions** at a time when researcher is video-heavy (per-clip 27K token cost)          |
| **API key direct** (rarely used) | Per-key rate; usually 50 RPM tier-1                  | **5–10 sessions**, but $$ scales linearly                                                    |

**Verdict**: 3–5 concurrent sessions on a single Claude Max account. Cross-3way preset (builder=codex / verifier=gemini / rest=ambient) raises this to ~5 because the load fans across providers.

### 11.2 Studio server memory (currently the **second** constraint)

Per §7.5 above (post-fix budget): 5000-event window × 5KB/event × N sessions = 25MB × N. Pre-fix (current code): unbounded — a session running 4 hours emits 50K events (~250MB) and the server holds all of it forever.

| State of B3 fix     | 10 sessions                       | 50 sessions             |
| ------------------- | --------------------------------- | ----------------------- |
| **Pre-fix (today)** | 250MB–2.5GB depending on lifetime | 1.25GB–12.5GB; OOM risk |
| **Post-B3 fix**     | 250MB bounded                     | 1.25GB bounded          |

Post-fix, memory is no longer the binding constraint up to ~50 sessions. Pre-fix, **realistic ceiling is ~10 sessions** before Studio process leaks past the host's RAM.

### 11.3 File descriptors

Each session uses:

- 1 chokidar watch on transcript.jsonl
- 1 SSE socket (one per browser tab subscribed)
- N actor-log fs.watch subscriptions (one per spawned actor's log dir)
- 1 inbox.txt fd (open during inbox writes only)

Default macOS / Linux per-process fd limit: 256 / 1024. At ~5 fd/session + Studio's own: **~50 sessions before fd exhaustion** on macOS default. `ulimit -n 4096` raises this trivially.

### 11.4 qa-runner Playwright concurrency

qa-runner spawns a headless browser per `kind=qa.result` emission. Browser binary (Chromium) is ~200MB RSS per spawn. With each session generating one qa.result per build cycle (3-5/min during peak), **8–10 concurrent qa-runs** is the realistic ceiling on a 16GB host.

But these are short-lived (seconds, not minutes), so unless many sessions all hit qa-check at the same instant, the average concurrent count is well under 5.

### 11.5 Disk I/O contention

JSON-L append-only writes. Each builder spawn writes ~1MB (transcript) + 5–15MB (artifacts/game/ multi-file PWA). At 5 concurrent builders: ~30MB write/min sustained. NVMe SSD handles 1GB+/s — **no constraint** until ~1000 sessions.

### 11.6 Wall-clock budget per session

Per-session `WALL_CLOCK_HARD_MS_DEFAULT = 5 * 60 * 60 * 1000` (5 hours). One session can run 5h before token / wall-clock guards kill it. Resume --force resets.

If you start 5 sessions sequentially (one every 1h), the first 4 hit budget exhaustion roughly together at hour 5 — observed pattern in 01KQVSE9PC + capybara batch. Stagger start times to flatten the demo-completion distribution.

### 11.7 Practical recommendation

**Single Claude Max account, single host:**

- **3 concurrent demos** is the comfortable steady-state. Each consumes 1 builder slot + 1 verifier slot from the rate-limit budget; the third is breathing room.
- **5 concurrent peaks** are achievable for 30-60min bursts; expect occasional rate-limit retries.
- **>5 concurrent** requires either cross-3way preset (load-fans) OR a second Claude Max / Codex / Gemini account.

**Cross-3way preset (anthropic + openai + google split):**

- **5–7 concurrent demos** comfortable. Each session pulls 1 spawn from each provider per cycle, parallelizing across accounts.
- This is the recruitment-demo configuration — the 3-way split is exactly what the Bagelcode mail asked for ("Claude Code, Codex, Gemini CLI 등 동시 사용").

**Memory headroom (assuming B3 ships):** 50 sessions / 1.25GB Studio RSS. Post-fix nothing on the local-host side stops you well before LLM-account budgets exhaust.

**Bottom line**: today (pre-B3) **3 concurrent** is comfortable; after B3+B4 ship **5–7 concurrent** with cross-3way preset is the realistic recruitment-demo throughput. Beyond that, the binding constraint is LLM provider account quota, not Studio.

## 12. Linked pages

- `bagelcode-observability-gaps-2026-05-05.md` — sister metadata gap audit (closed §O1 / §O3 / §O5 / §O7 / §O8 by 2026-05-05 batch)
- `bagelcode-session-deepdive-ritual-shipped-2026-05-05.md` — 2026-05-05 9-PR batch synthesis
- `bagelcode-system-architecture-v0.1.md` — invariant 1 "transcript.jsonl is the single source of truth" (which the watcher's `s.history` mirror partially violates by retaining indefinitely)
- `bagelcode-studio-datadog-grade-redesign-2026-05-03.md` — original Studio dense-data design that this audit reads against
