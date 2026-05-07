/**
 * SessionWatcher — chokidar over `<crumbHome>/projects/*\/sessions/*\/transcript.jsonl`.
 *
 * Cross-platform via chokidar's polling fallback (toggled by shouldPoll()).
 * Each file gets a JsonlTail; chokidar 'change' events trigger a pull.
 *
 * Discovery: chokidar 'add' events fire both for files present at start
 * (because ignoreInitial=false) AND for new sessions appearing later — we
 * treat both identically.
 */

import { open, readFile } from 'node:fs/promises';

import chokidar, { type FSWatcher } from 'chokidar';

import {
  classifyFromMtime,
  classifySessionState,
  type SessionClassification,
} from './bootstrap.js';
import type { EventBus } from './event-bus.js';
import { JsonlTail } from './jsonl-tail.js';
import {
  crumbHomeFromPath,
  defaultTranscriptGlob,
  defaultTranscriptGlobs,
  projectIdFromPath,
  sessionIdFromPath,
} from './paths.js';
import { shouldPoll } from './poll-detect.js';
import type { StudioMessage } from './types.js';
import { computeMetrics } from './metrics.js';

/**
 * PR-β2 audit B3 — server-side `s.history[]` rolling-window cap.
 *
 * Pre-PR `s.history` accumulated unbounded for the session's lifetime
 * (`watcher.ts:188`). On a 4-hour session emitting 50K events the array
 * stays at 50K for the entire process lifetime, ships through every
 * `/api/sessions` response (B2 already strips that), and dominates the
 * SSE backfill cost. Cap the in-memory window at HISTORY_CAP entries —
 * matches the client's `activeWindowSize=5000` in `useTranscriptStream.ts`
 * so the server isn't paying for events the client would discard anyway.
 *
 * Older events stay on disk in `transcript.jsonl`; the new
 * `/api/sessions/:id/transcript?before_id=<ULID>&limit=N` endpoint serves
 * them on-demand for "scroll up to load older". `oldestKnownId` lets the
 * server tell the client "you asked for X but X is older than my window;
 * disk-fetch via the new endpoint" via the existing `gap` SSE event.
 */
const HISTORY_CAP = 5000;

interface PerSession {
  tail: JsonlTail;
  startEmitted: boolean;
  history: StudioMessage[];
  /**
   * ULID of the oldest event currently in `history[]`. When the rolling-
   * window cap evicts events, this advances. Used by the disk-fetch
   * endpoint to know whether a `before_id` request can be satisfied from
   * memory vs needs a full file scan.
   */
  oldestKnownId: string | null;
  /** True once the window has trimmed at least once — i.e. older events live only on disk. */
  trimmed: boolean;
}

export interface WatcherOptions {
  /** Single transcript glob — legacy single-home form. Use `globs` for v0.3.1 multi-home. */
  glob?: string;
  /**
   * v0.3.1: chokidar accepts an array of globs. Set when watching multiple
   * Crumb homes simultaneously (e.g. `~/.crumb` + `/tmp/test-home`). When
   * neither `glob` nor `globs` is set, falls back to `defaultTranscriptGlobs()`
   * which walks every entry from `CRUMB_HOMES` / `CRUMB_HOME`.
   */
  globs?: string[];
  pollInterval?: number;
}

export class SessionWatcher {
  private watcher: FSWatcher | null = null;
  private readonly sessions = new Map<string, PerSession>();

  constructor(
    private readonly bus: EventBus,
    private readonly opts: WatcherOptions = {},
  ) {}

  async start(): Promise<void> {
    // Precedence: explicit `globs` array → legacy single `glob` → multi-home
    // default (one glob per active CRUMB_HOMES entry, falling back to
    // CRUMB_HOME or $HOME/.crumb when CRUMB_HOMES is unset).
    const watchTarget: string | string[] = this.opts.globs
      ? this.opts.globs
      : (this.opts.glob ??
        (defaultTranscriptGlobs().length > 1 ? defaultTranscriptGlobs() : defaultTranscriptGlob()));
    const polling = shouldPoll();
    this.watcher = chokidar.watch(watchTarget, {
      usePolling: polling,
      interval: this.opts.pollInterval ?? 250,
      binaryInterval: 1000,
      awaitWriteFinish: false,
      alwaysStat: false,
      ignoreInitial: false,
    });

    this.watcher.on('add', (path) => {
      void this.handleChange(path);
    });
    this.watcher.on('change', (path) => {
      void this.handleChange(path);
    });
    this.watcher.on('unlink', (path) => {
      this.sessions.delete(path);
    });

    await new Promise<void>((resolve, reject) => {
      this.watcher!.once('ready', () => resolve());
      this.watcher!.once('error', (err) => reject(err));
    });
  }

  async stop(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    this.sessions.clear();
  }

  trackedPaths(): string[] {
    return [...this.sessions.keys()];
  }

  /** Snapshot of all sessions' history — used by the HTTP /api/sessions endpoint. */
  snapshot(): Array<{
    session_id: string;
    project_id: string;
    crumb_home: string;
    transcript_path: string;
    history: StudioMessage[];
    /** Oldest event ULID still in memory; null when history empty. PR-β2 B3. */
    oldest_known_id: string | null;
    /** True iff the rolling-window cap evicted older events; backfill must surface this so client can disk-fetch on scroll-up. PR-β2 B3. */
    trimmed: boolean;
  }> {
    return [...this.sessions.entries()].map(([path, s]) => ({
      session_id: sessionIdFromPath(path),
      project_id: projectIdFromPath(path),
      crumb_home: crumbHomeFromPath(path),
      transcript_path: path,
      history: s.history,
      oldest_known_id: s.oldestKnownId,
      trimmed: s.trimmed,
    }));
  }

  /**
   * Async snapshot with state classification. One stat() per session — kept on
   * the /api/sessions slow path so the synchronous `snapshot()` for SSE replay
   * stays cheap.
   */
  async classifiedSnapshot(): Promise<
    Array<{
      session_id: string;
      project_id: string;
      crumb_home: string;
      transcript_path: string;
      history: StudioMessage[];
      classification: SessionClassification | null;
    }>
  > {
    const entries = [...this.sessions.entries()];
    return Promise.all(
      entries.map(async ([path, s]) => {
        const classification = await classifySessionState(path, s.history).catch(() => null);
        return {
          session_id: sessionIdFromPath(path),
          project_id: projectIdFromPath(path),
          crumb_home: crumbHomeFromPath(path),
          transcript_path: path,
          history: s.history,
          classification,
        };
      }),
    );
  }

  private getOrCreate(path: string): PerSession {
    let s = this.sessions.get(path);
    if (!s) {
      s = {
        tail: new JsonlTail(path),
        startEmitted: false,
        history: [],
        oldestKnownId: null,
        trimmed: false,
      };
      this.sessions.set(path, s);
    }
    return s;
  }

  private async handleChange(path: string): Promise<void> {
    const s = this.getOrCreate(path);
    let messages: StudioMessage[];
    try {
      messages = await s.tail.pull();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[watcher] tail error on ${path}:`, (err as Error).message);
      return;
    }
    if (!s.startEmitted) {
      const sessionId = sessionIdFromPath(path);
      const meta = await peekSessionStart(path).catch(() => null);
      this.bus.publish({
        type: 'session_start',
        session_id: sessionId,
        project_id: projectIdFromPath(path),
        goal: meta?.goal ?? null,
        preset: meta?.preset ?? null,
      });
      s.startEmitted = true;
    }
    if (messages.length === 0) return;
    s.history.push(...messages);
    // PR-β2 audit B3 — cap the rolling window at HISTORY_CAP. Splice from
    // the head; track the oldest survivor + whether eviction happened so
    // the disk-fetch endpoint + SSE `gap` event can tell the client when
    // an older event lives only on disk.
    if (s.history.length > HISTORY_CAP) {
      const drop = s.history.length - HISTORY_CAP;
      s.history.splice(0, drop);
      s.trimmed = true;
    }
    s.oldestKnownId = s.history[0]?.id ?? null;
    let publishedSessionId: string | null = null;
    for (const msg of messages) {
      this.bus.publish({ type: 'append', session_id: msg.session_id, msg });
      publishedSessionId = msg.session_id;
    }
    // Republish derived metrics + lifecycle classification once per change
    // batch. classifyFromMtime is pure (no fs syscall) — chokidar already
    // ensured the file changed, so Date.now() is a fine proxy for the new
    // mtime. The fresh lifecycle lets the client transition the header pill
    // and sidebar dot in real time without waiting for the next /api/sessions
    // poll. Datadog live tail / OTel GenAI span lifecycle convention.
    if (publishedSessionId) {
      const lifecycle = classifyFromMtime(Date.now(), s.history);
      this.bus.publish({
        type: 'state',
        session_id: publishedSessionId,
        metrics: computeMetrics(s.history),
        lifecycle: {
          state: lifecycle.state,
          last_activity_at: lifecycle.last_activity_at,
          ...(lifecycle.done_reason ? { done_reason: lifecycle.done_reason } : {}),
        },
      });
    }
  }
}

interface SessionStartHints {
  goal: string | null;
  preset: string | null;
}

// PR-β1 audit B5 — was `readFile(path, 'utf8')` which loaded the entire
// transcript (up to ~25 MB on 5K-event sessions, ~250 MB on 50K) into RAM
// just to read the first 30 lines. Bench measurement (scripts/bench-read-
// paths.mjs) showed 54.6ms on 50K-event transcripts; 16 KB byte-range read
// drops it to 0.19ms — a 290× speedup on the worst case + zero RSS spike.
// First 30 lines fit comfortably in 16 KB (typical event line < 500 B).
// See wiki/synthesis/bagelcode-readpath-persistence-2026-05-07.md §1 + §6.
async function peekSessionStart(path: string): Promise<SessionStartHints> {
  let goal: string | null = null;
  let preset: string | null = null;
  try {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(16 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const raw = buf.toString('utf8', 0, bytesRead);
      const lines = raw.split('\n').slice(0, 30);
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '').trim();
        if (line.length === 0) continue;
        let evt: StudioMessage;
        try {
          evt = JSON.parse(line) as StudioMessage;
        } catch {
          continue;
        }
        if (evt.kind === 'goal' && !goal) goal = evt.body ?? null;
        if (evt.kind === 'session.start') {
          const data = (evt.data ?? {}) as Record<string, unknown>;
          if (typeof data.preset === 'string') preset = data.preset;
        }
        if (goal && preset) break;
      }
    } finally {
      await fh.close();
    }
  } catch {
    // ignore
  }
  return { goal, preset };
}
