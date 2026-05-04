/**
 * Read cursor — per (session, actor, kind) ULID of the latest event the
 * user has acknowledged. ULID `>` is monotonic-string-sortable, so any
 * `eventId > cursor` is unread *for that chip*.
 *
 * Why per-kind (not per-actor): chips are grouped by (actor, kind), so
 * each chip is its own reading thread. A single per-actor cursor would
 * jump forward when the user paged a "late" kind (e.g. agent.stop's
 * latest ULID), incorrectly marking *other* kinds' earlier events as
 * read. Per-(session, actor, kind) keeps each chip's progress
 * independent.
 *
 * Stored in localStorage under `crumb.studio.readCursor.v2` (v1 was the
 * vanilla studio's per-actor format; bumped because the shape changed).
 */

import { useSyncExternalStore } from 'react';

const KEY = 'crumb.studio.readCursor.v2';

// sessionId → actor → kind → latest acknowledged ULID
type Cursors = Record<string, Record<string, Record<string, string>>>;

function loadAll(): Cursors {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Cursors) : {};
  } catch {
    return {};
  }
}

let cache: Cursors = loadAll();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// D3 — cross-tab sync. localStorage `storage` events fire in OTHER tabs
// when this tab calls setItem. Reload cache + notify subscribers so
// chip badges in tab B reflect markRead from tab A. Pattern mirrors
// Linear / Discord / Slack desktop, which all use storage events
// (Linear additionally uses BroadcastChannel as primary; storage event
// is the fallback).
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    cache = loadAll();
    notify();
  });
}

export function getReadCursor(sessionId: string, actor: string, kind: string): string | null {
  return cache[sessionId]?.[actor]?.[kind] ?? null;
}

export function markRead(sessionId: string, actor: string, kind: string, latestId: string): void {
  const prev = cache[sessionId]?.[actor]?.[kind] ?? '';
  if (latestId <= prev) return;
  const sessionLevel = cache[sessionId] ?? {};
  const actorLevel = sessionLevel[actor] ?? {};
  cache = {
    ...cache,
    [sessionId]: {
      ...sessionLevel,
      [actor]: { ...actorLevel, [kind]: latestId },
    },
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // storage may be full / disabled — degrade silently
  }
  notify();
}

export function useReadCursors(): Cursors {
  return useSyncExternalStore(
    subscribe,
    () => cache,
    () => ({}),
  );
}
