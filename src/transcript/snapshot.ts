/**
 * Per-session derived state snapshot — PR-γ of the read-path persistence
 * sequence (locked in wiki/synthesis/bagelcode-readpath-persistence-2026-05-07.md
 * §4 / §6).
 *
 * The snapshot is a *cache*, never authoritative. transcript.jsonl remains
 * the single source of truth (AGENTS.md invariant 1) — every consumer
 * MUST be prepared to fall back to full replay when:
 *   1. Snapshot is missing.
 *   2. `state_version` doesn't match the runtime.
 *   3. `transcript_sha256_prefix` doesn't match the on-disk transcript's
 *      first 64KB (truncate / edit / restore-from-backup detection).
 *   4. JSON parse fails (corrupted snapshot).
 *
 * Hard rule: `crumb replay` MUST NEVER consult the snapshot. It is the
 * determinism gate — the gate that proves snapshots are derived correctly.
 * Consulting a derived cache from inside the gate makes the gate circular.
 *
 * Frontier alignment: LangGraph Checkpointer pattern adapted to local
 * JSONL (snapshot per checkpoint, snapshot loadable as state seed). Like
 * Temporal's "event log = SoT, sticky cache evictable on divergence."
 *
 * Storage layout:
 *   <sessionDir>/.crumb/state.snapshot.json
 *
 * Atomic write: write `.tmp` then rename, so partial writes never overwrite
 * a valid snapshot. Read failures are silent (snapshot is opportunistic).
 */

import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

import type { CrumbState } from '../state/types.js';
import type { Message } from '../protocol/types.js';
import { initialState } from '../state/types.js';
import { reduce } from '../reducer/index.js';
import { readAll } from './reader.js';

/** Schema version. Bump on any non-backward-compatible CrumbState shape change. */
export const SNAPSHOT_VERSION = 1 as const;

/** Bytes of transcript.jsonl prefix used for divergence detection hash. */
const HASH_PREFIX_BYTES = 64 * 1024;

export interface SnapshotV1 {
  state_version: typeof SNAPSHOT_VERSION;
  /** Byte offset into transcript.jsonl where this snapshot's reduce stopped. */
  replay_end_offset: number;
  /** sha256 of the first HASH_PREFIX_BYTES of transcript.jsonl. */
  transcript_sha256_prefix: string;
  /** Full CrumbState at replay_end_offset. */
  state: CrumbState;
  /** When this snapshot was written (ISO-8601). Informational only. */
  written_at: string;
}

function snapshotPath(sessionDir: string): string {
  return resolve(sessionDir, '.crumb', 'state.snapshot.json');
}

async function hashTranscriptPrefix(transcriptPath: string): Promise<string> {
  const fh = await open(transcriptPath, 'r');
  try {
    const buf = Buffer.alloc(HASH_PREFIX_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HASH_PREFIX_BYTES, 0);
    return createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
  } finally {
    await fh.close();
  }
}

/**
 * Atomic write of the snapshot. Best-effort: errors are logged and swallowed
 * (the snapshot is purely a cache; failure must never break the session).
 */
export async function writeSnapshot(
  sessionDir: string,
  transcriptPath: string,
  replayEndOffset: number,
  state: CrumbState,
): Promise<void> {
  try {
    if (!existsSync(transcriptPath)) return;
    const transcript_sha256_prefix = await hashTranscriptPrefix(transcriptPath);
    const snapshot: SnapshotV1 = {
      state_version: SNAPSHOT_VERSION,
      replay_end_offset: replayEndOffset,
      transcript_sha256_prefix,
      state,
      written_at: new Date().toISOString(),
    };
    const path = snapshotPath(sessionDir);
    await mkdir(dirname(path), { recursive: true });
    const tmp = path + '.tmp';
    await writeFile(tmp, JSON.stringify(snapshot), 'utf-8');
    await rename(tmp, path);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      '[snapshot] write failed (cache-only, session unaffected):',
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Read + validate a snapshot. Returns null when:
 *   - file missing
 *   - JSON parse fails
 *   - state_version mismatch
 *   - transcript_sha256_prefix mismatch (transcript edited / truncated)
 *
 * Caller MUST fall back to full replay on null. Read failures are silent
 * (debug-only logging) — divergence is the expected outcome on schema
 * version bumps and the warm-path full-replay fallback covers it.
 */
export async function loadSnapshot(
  sessionDir: string,
  transcriptPath: string,
): Promise<SnapshotV1 | null> {
  const path = snapshotPath(sessionDir);
  if (!existsSync(path)) return null;
  if (!existsSync(transcriptPath)) return null;
  let snap: SnapshotV1;
  try {
    const raw = await readFile(path, 'utf-8');
    snap = JSON.parse(raw) as SnapshotV1;
  } catch {
    return null;
  }
  if (snap.state_version !== SNAPSHOT_VERSION) return null;
  if (typeof snap.replay_end_offset !== 'number' || snap.replay_end_offset < 0) return null;
  if (typeof snap.transcript_sha256_prefix !== 'string') return null;
  // Divergence guard — recompute the hash and compare.
  let actualHash: string;
  try {
    actualHash = await hashTranscriptPrefix(transcriptPath);
  } catch {
    return null;
  }
  if (actualHash !== snap.transcript_sha256_prefix) {
    // eslint-disable-next-line no-console
    console.warn(
      '[snapshot] transcript prefix mismatch — stale snapshot, falling back to full replay',
    );
    return null;
  }
  return snap;
}

/**
 * Replay a transcript with snapshot acceleration when available.
 *
 * - If a valid snapshot exists, seed `state` from it and replay ONLY the
 *   delta bytes after `replay_end_offset` through `reduce()`.
 * - Otherwise full readAll → reduce loop (existing behavior).
 *
 * Returns the rebuilt state + the events that landed AFTER the snapshot
 * checkpoint (callers that need the full event list — e.g. summary
 * rendering — already do their own readAll separately).
 *
 * Replay-determinism: this helper produces identical state to a full
 * replay because (a) the snapshot was written from a previous full
 * reduce and (b) the delta is the only thing that's changed. The
 * `transcript_sha256_prefix` guard ensures the prefix didn't change
 * between snapshot-write and snapshot-read.
 */
export async function loadStateOrReplay(
  transcriptPath: string,
  sessionDir: string,
  sessionId: string,
  options: { useSnapshot?: boolean } = {},
): Promise<{
  state: CrumbState;
  delta_events: Message[];
  used_snapshot: boolean;
}> {
  const useSnapshot = options.useSnapshot !== false;
  if (useSnapshot) {
    const snap = await loadSnapshot(sessionDir, transcriptPath);
    if (snap) {
      const deltaEvents = await readFromOffset(transcriptPath, snap.replay_end_offset);
      let state = snap.state;
      for (const event of deltaEvents) {
        state = reduce(state, event).state;
      }
      return { state, delta_events: deltaEvents, used_snapshot: true };
    }
  }
  // Cold path: full replay.
  const events = await readAll(transcriptPath);
  let state = initialState(sessionId);
  for (const event of events) {
    state = reduce(state, event).state;
  }
  return { state, delta_events: events, used_snapshot: false };
}

/**
 * Read transcript events starting at the given byte offset. Mirrors the
 * offset-tracking behavior in `JsonlTail` (packages/studio) and in
 * `coordinator.ts` replay-end-offset capture, but standalone (no chokidar /
 * no fragment buffering — caller doesn't need streaming, just a one-shot
 * delta read).
 */
async function readFromOffset(transcriptPath: string, offset: number): Promise<Message[]> {
  const fh = await open(transcriptPath, 'r');
  try {
    const stat = await fh.stat();
    if (stat.size <= offset) return [];
    const buf = Buffer.alloc(stat.size - offset);
    await fh.read(buf, 0, buf.length, offset);
    const text = buf.toString('utf-8');
    const out: Message[] = [];
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '').trim();
      if (line.length === 0) continue;
      try {
        out.push(JSON.parse(line) as Message);
      } catch {
        // skip malformed line — same tolerance as JsonlTail / readAll
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}
