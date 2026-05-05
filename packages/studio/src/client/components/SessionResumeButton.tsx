/**
 * SessionResumeButton — header right-side one-click resume for terminal /
 * done sessions.
 *
 * The backend endpoint (POST /api/sessions/:id/resume, PR-G7-B) has been
 * available since v0.5; this component is the UI surface that turns it
 * into a one-click action instead of "switch to terminal, type
 * `crumb resume <id> --run --force`". User feedback (2026-05-06): "this
 * is frequently used, put a button on the session header."
 *
 * Visibility logic — only shown when:
 *   - a session is selected (no point resuming nothing)
 *   - the session is in a state where resume actually does something:
 *     done / terminal / interrupted / abandoned. Live / idle / paused
 *     sessions don't need resume — pause/resume is a different surface.
 *
 * After click: optimistic toast ("Resuming…"), invalidate the sessions
 * query so react-query refetches and the state pill flips to live once
 * the spawned `crumb resume` child emits its first event.
 */

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useActiveSession } from '../stores/selection';
import { useSessions } from '../hooks/useSessions';
import { api } from '../lib/api';

const RESUMABLE_STATES = new Set(['done', 'terminal', 'interrupted', 'abandoned', 'errored']);

export function SessionResumeButton() {
  const sessionId = useActiveSession();
  const sessionsQuery = useSessions();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const session = sessionsQuery.data?.sessions.find((s) => s.session_id === sessionId);
  const state = session?.derived_state;
  const visible = !!session && RESUMABLE_STATES.has(state ?? '');

  if (!visible) return null;

  const handleClick = async (): Promise<void> => {
    if (!sessionId || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      // force=true is the default — the session is in a terminal state, so
      // the CLI's plain `resume` would refuse. Wiki §10 + PR #238/#239
      // gate fixes ensure the kicked user.resume actually drains.
      await api.sessionResume(sessionId, { force: true });
      setFeedback('resuming…');
      // The spawned child writes new events to disk; the watcher picks
      // them up via tail and pushes via SSE. Invalidate the sessions
      // query so the state pill flips to `live` on next refetch.
      await qc.invalidateQueries({ queryKey: ['sessions'] });
      // Auto-clear the toast after 3s.
      setTimeout(() => setFeedback(null), 3000);
    } catch (err) {
      setFeedback(`failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={busy}
      title={
        feedback ?? `Resume session ${sessionId?.slice(-8) ?? ''} (force re-enter from ${state})`
      }
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 10px',
        height: 22,
        fontFamily: 'var(--font-mono)',
        fontSize: 11,
        fontWeight: 600,
        color: busy ? 'var(--ink-tertiary)' : 'var(--primary)',
        background: 'transparent',
        border: `1px solid ${busy ? 'var(--hairline)' : 'var(--primary)'}`,
        borderRadius: 'var(--r-pill)',
        cursor: busy ? 'wait' : 'pointer',
        opacity: busy ? 0.7 : 1,
      }}
    >
      <span aria-hidden="true">▶</span>
      <span>{busy ? 'resuming…' : (feedback ?? 'resume')}</span>
    </button>
  );
}
