/**
 * EventGroupDetail — DetailRail mode 0 (highest precedence).
 *
 * Surfaces the events behind a Swimlane chip click. Per-group state:
 *   • header — kind label + actor + (N/M) cursor
 *   • body  — selected event's body text + data + metadata
 *   • nav   — ← prev / next → buttons; ←/→ keyboard while focused
 *
 * Frontier convergence — Datadog log row drilldown / Sentry breadcrumb
 * detail / VS Code Problems-pane Go-to-next: chip is the entry, detail
 * pane is where you read. Group-wide vs kind-wide is a deliberate scope
 * choice — chip click here groups by *consecutive run* (per the
 * vanilla studio §PR-7 convention), not kind-wide.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  useSelectedEventGroup,
  setSelectedEventGroup,
  useActiveSession,
} from '../stores/selection';
import { useTranscriptStream, type TranscriptEvent } from '../hooks/useTranscriptStream';
import { markRead, getReadCursor, useReadCursors } from '../hooks/useReadCursor';

export function EventGroupDetail() {
  const group = useSelectedEventGroup();
  const sessionId = useActiveSession();
  const stream = useTranscriptStream(500);
  // Subscribe to cursor changes so the "all" toggle re-evaluates after
  // markRead advances during paging.
  useReadCursors();
  // Default scope = unread (matches the chip badge count). User toggles
  // to "all" if they want to revisit already-read events.
  const [showAll, setShowAll] = useState(false);
  const [idx, setIdx] = useState(0);

  // openCursor snapshot — frozen *for the duration of viewing this
  // chip group*. Re-snapshots when the user picks a different chip
  // (Slack/Element pattern: room switch reloads the read-marker).
  // useState lazy init only runs once per mount, which was a bug — chip
  // A → chip B without rail close kept A's cursor. useEffect on group
  // identity change is the canonical fix.
  const [openCursor, setOpenCursor] = useState<string | null>(null);
  useEffect(() => {
    if (sessionId && group) {
      setOpenCursor(getReadCursor(sessionId, group.actor, group.kind));
    } else {
      setOpenCursor(null);
    }
    setIdx(0);
    setShowAll(false);
  }, [sessionId, group?.actor, group?.kind, group?.ids?.[0]]);

  const allEvents = useMemo<TranscriptEvent[]>(() => {
    if (!group) return [];
    const byId = new Map(stream.events.map((e) => [e.id, e]));
    return group.ids.map((id) => byId.get(id)).filter((e): e is TranscriptEvent => Boolean(e));
  }, [group, stream.events]);

  const events = useMemo<TranscriptEvent[]>(() => {
    if (showAll) return allEvents;
    if (!openCursor) return allEvents;
    return allEvents.filter((e) => e.id > openCursor);
  }, [allEvents, openCursor, showAll]);

  const total = events.length;
  const allTotal = allEvents.length;
  const safeIdx = Math.min(Math.max(0, idx), Math.max(0, total - 1));
  const cur = events[safeIdx];

  // markRead — wired to explicit prev/next handlers below, NOT to a
  // useEffect on `cur`. Mount-time auto-advance was a defect: opening
  // a chip with 33 unread immediately decremented to 32 even though the
  // user hadn't navigated yet (Zulip / Sentry / Linear all only advance
  // on explicit user gesture). Initial open just *reveals* the first
  // event — the user must press → / ← to acknowledge advancing.

  if (!group) return null;

  // Advance cursor to the event the user navigated TO (explicit gesture).
  // markRead is monotonic so prev() also "marks read" if the new index
  // happens to land on an id past the cursor — that's the right
  // semantics: "I looked at this event" regardless of direction.
  const navigateTo = (newIdx: number): void => {
    setIdx(newIdx);
    if (sessionId && group) {
      const target = events[newIdx];
      if (target) markRead(sessionId, group.actor, group.kind, target.id);
    }
  };
  const prev = (): void => navigateTo(Math.max(0, safeIdx - 1));
  const next = (): void => navigateTo(Math.min(total - 1, safeIdx + 1));

  return (
    <div
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          prev();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          next();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setSelectedEventGroup(null);
        }
      }}
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--canvas)',
        outline: 'none',
        fontFamily: 'var(--font-mono)',
        fontSize: 11,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: 'var(--space-2) var(--space-3)',
          borderBottom: '1px solid var(--hairline-soft)',
        }}
      >
        <span
          aria-hidden
          style={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: `var(--actor-${group.actor}, var(--ink-muted))`,
          }}
        />
        <span
          style={{
            textTransform: 'uppercase',
            letterSpacing: '0.4px',
            fontSize: 10,
            color: 'var(--ink-muted)',
          }}
        >
          {group.actor}
        </span>
        <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{group.kind}</span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={() => setSelectedEventGroup(null)}
          aria-label="Close detail"
          title="Esc"
          style={{
            background: 'transparent',
            border: '1px solid var(--hairline)',
            color: 'var(--ink-muted)',
            borderRadius: 'var(--r-sm)',
            cursor: 'pointer',
            fontSize: 11,
            width: 22,
            height: 22,
            lineHeight: 1,
          }}
        >
          ×
        </button>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '4px var(--space-3)',
          borderBottom: '1px solid var(--hairline-soft)',
          background: 'var(--surface-1)',
          fontSize: 10,
          color: 'var(--ink-muted)',
        }}
      >
        <button
          type="button"
          onClick={prev}
          disabled={safeIdx <= 0}
          aria-label="Previous event"
          style={navBtnStyle(safeIdx <= 0)}
        >
          ←
        </button>
        <span style={{ minWidth: 60, textAlign: 'center' }}>
          {total === 0 ? '0 / 0' : `${safeIdx + 1} / ${total}`}
        </span>
        <button
          type="button"
          onClick={next}
          disabled={safeIdx >= total - 1}
          aria-label="Next event"
          style={navBtnStyle(safeIdx >= total - 1)}
        >
          →
        </button>
        <span style={{ flex: 1 }} />
        {allTotal !== total && (
          <span style={{ color: 'var(--ink-tertiary)' }}>{allTotal} total</span>
        )}
        {/* Scope toggle — flip between "unread only" (matches chip badge)
            and "all" (full history of this kind in this lane). Hidden
            when the chip is fully read or there's no read history. */}
        {allTotal !== total || showAll ? (
          <button
            type="button"
            onClick={() => {
              setShowAll((v) => !v);
              setIdx(0);
            }}
            style={navBtnStyle(false)}
          >
            {showAll ? 'unread only' : `show all ${allTotal}`}
          </button>
        ) : null}
      </div>

      <div
        style={{
          flex: 1,
          overflow: 'auto',
          padding: 'var(--space-3)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-3)',
        }}
      >
        {!cur ? (
          <span style={{ color: 'var(--ink-tertiary)', fontStyle: 'italic' }}>
            event not in current rolling window
          </span>
        ) : (
          <>
            <TagPills event={cur} />

            <div
              style={{
                fontSize: 9,
                color: 'var(--ink-tertiary)',
                fontFamily: 'var(--font-mono)',
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <span>{formatTs(cur.ts)}</span>
              <span>·</span>
              <span title={cur.id}>id {cur.id.slice(0, 14)}…</span>
              <span style={{ flex: 1 }} />
              <CopyBtn label="copy id" text={cur.id} />
              <CopyBtn label="copy line" text={JSON.stringify(cur)} />
            </div>

            {cur.body && (
              <Field label="body">
                <pre
                  style={{
                    margin: 0,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    fontSize: 11,
                    color: 'var(--ink)',
                    background: 'var(--surface-1)',
                    border: '1px solid var(--hairline-soft)',
                    borderRadius: 'var(--r-sm)',
                    padding: 'var(--space-2)',
                    maxHeight: 360,
                    overflow: 'auto',
                  }}
                >
                  {cur.body}
                </pre>
              </Field>
            )}
            {cur.data !== undefined && cur.data !== null && (
              <Field label="data">
                <JsonBlock value={cur.data} />
              </Field>
            )}
            {cur.metadata && Object.keys(cur.metadata).length > 0 && (
              <Field label="metadata">
                <JsonBlock value={cur.metadata} />
              </Field>
            )}
            {cur.scores && Object.keys(cur.scores).length > 0 && (
              <Field label="scores">
                <JsonBlock value={cur.scores} />
              </Field>
            )}
            {(() => {
              // `artifacts` is on the canonical schema (protocol/types) but
              // not exposed via TranscriptEvent's narrow surface — surface
              // it defensively in case server includes it via extension.
              const art = (cur as unknown as { artifacts?: Record<string, unknown> }).artifacts;
              if (!art || Object.keys(art).length === 0) return null;
              return (
                <Field label="artifacts">
                  <JsonBlock value={art} />
                </Field>
              );
            })()}

            <NeighborStrip current={cur} all={stream.events} />
          </>
        )}
      </div>
    </div>
  );
}

function TagPills({ event }: { event: TranscriptEvent }) {
  const md = (event.metadata ?? {}) as Record<string, unknown>;
  const pills: Array<{ key: string; value: string; tone?: 'pass' | 'fail' | 'warn' }> = [];
  if (md.harness) pills.push({ key: 'harness', value: String(md.harness) });
  if (md.provider) pills.push({ key: 'provider', value: String(md.provider) });
  if (md.model) pills.push({ key: 'model', value: String(md.model) });
  if (typeof md.tokens_in === 'number') pills.push({ key: 'in', value: formatNum(md.tokens_in) });
  if (typeof md.tokens_out === 'number') pills.push({ key: 'out', value: formatNum(md.tokens_out) });
  if (typeof md.cache_read === 'number' && md.cache_read > 0)
    pills.push({ key: 'cache', value: formatNum(md.cache_read) });
  if (typeof md.cost_usd === 'number')
    pills.push({ key: 'cost', value: `$${md.cost_usd.toFixed(4)}` });
  if (typeof md.latency_ms === 'number')
    pills.push({ key: 'latency', value: formatMs(md.latency_ms) });
  if (md.cross_provider) pills.push({ key: 'cross-provider', value: 'yes', tone: 'warn' });
  if (md.deterministic) pills.push({ key: 'deterministic', value: 'yes', tone: 'pass' });
  if (Array.isArray(md.audit_violations) && md.audit_violations.length > 0)
    pills.push({ key: 'audit', value: `${md.audit_violations.length}`, tone: 'fail' });
  if (typeof md.exec_exit_code === 'number')
    pills.push({
      key: 'exit',
      value: String(md.exec_exit_code),
      tone: md.exec_exit_code === 0 ? 'pass' : 'fail',
    });

  if (pills.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {pills.map((p) => (
        <span
          key={p.key + p.value}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '1px 6px',
            borderRadius: 'var(--r-pill)',
            border: `1px solid ${p.tone ? `var(--tone-${p.tone})` : 'var(--hairline)'}`,
            background: p.tone
              ? `color-mix(in oklab, var(--tone-${p.tone}) 12%, transparent)`
              : 'var(--surface-1)',
            color: p.tone ? `var(--tone-${p.tone})` : 'var(--ink-muted)',
            fontFamily: 'var(--font-mono)',
            fontSize: 9,
            letterSpacing: 0.2,
          }}
        >
          <span style={{ opacity: 0.65 }}>{p.key}</span>
          <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{p.value}</span>
        </span>
      ))}
    </div>
  );
}

function CopyBtn({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          // clipboard write may be blocked in non-secure contexts; ignore
        }
      }}
      style={{
        background: 'transparent',
        border: '1px solid var(--hairline)',
        color: done ? 'var(--tone-pass)' : 'var(--ink-muted)',
        padding: '0 6px',
        height: 16,
        fontSize: 9,
        borderRadius: 'var(--r-sm)',
        cursor: 'pointer',
        fontFamily: 'var(--font-mono)',
        letterSpacing: 0.2,
      }}
    >
      {done ? '✓ copied' : label}
    </button>
  );
}

function NeighborStrip({
  current,
  all,
}: {
  current: TranscriptEvent;
  all: TranscriptEvent[];
}) {
  // Show ±3 surrounding events FROM THE SAME ACTOR (chronological per
  // lane). Was global cross-actor ±3 — read confused users into thinking
  // chip grouping was kind-only. Lane-scoped ±3 keeps the (actor, kind)
  // semantics intact and is closer to how users mentally read swimlanes.
  const sameActor = all.filter((e) => e.from === current.from);
  const idx = sameActor.findIndex((e) => e.id === current.id);
  if (idx < 0) return null;
  const start = Math.max(0, idx - 3);
  const end = Math.min(sameActor.length, idx + 4);
  const slice = sameActor.slice(start, end);
  return (
    <div>
      <div
        style={{
          fontSize: 9,
          color: 'var(--ink-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.4px',
          marginBottom: 4,
        }}
      >
        nearby (same actor)
      </div>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--hairline-soft)',
          borderRadius: 'var(--r-sm)',
          background: 'var(--surface-1)',
          fontSize: 10,
        }}
      >
        {slice.map((e) => {
          const isCur = e.id === current.id;
          return (
            <div
              key={e.id}
              style={{
                display: 'grid',
                gridTemplateColumns: '60px 100px 1fr',
                gap: 6,
                padding: '2px 6px',
                borderTop: '1px solid var(--hairline-soft)',
                background: isCur ? 'color-mix(in oklab, var(--primary) 10%, transparent)' : 'transparent',
                color: isCur ? 'var(--ink)' : 'var(--ink-muted)',
                fontWeight: isCur ? 600 : 400,
              }}
            >
              <span style={{ color: 'var(--ink-tertiary)' }}>{e.ts.slice(11, 19)}</span>
              <span>{e.from}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {e.kind}
                {e.body ? ` · ${e.body.slice(0, 60)}` : ''}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatNum(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toString();
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function navBtnStyle(disabled: boolean): React.CSSProperties {
  return {
    background: 'transparent',
    border: '1px solid var(--hairline)',
    color: disabled ? 'var(--ink-tertiary)' : 'var(--ink)',
    borderRadius: 'var(--r-sm)',
    cursor: disabled ? 'not-allowed' : 'pointer',
    width: 24,
    height: 18,
    fontSize: 11,
    lineHeight: 1,
    fontFamily: 'var(--font-mono)',
    opacity: disabled ? 0.4 : 1,
  };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div
        style={{
          fontSize: 9,
          color: 'var(--ink-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.4px',
          marginBottom: 2,
        }}
      >
        {label}
      </div>
      <div>{children}</div>
    </div>
  );
}

function JsonBlock({ value }: { value: unknown }) {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return (
    <pre
      style={{
        margin: 0,
        padding: '6px 8px',
        background: 'var(--surface-1)',
        border: '1px solid var(--hairline-soft)',
        borderRadius: 'var(--r-sm)',
        fontSize: 10,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        color: 'var(--ink)',
        maxHeight: 240,
        overflow: 'auto',
      }}
    >
      {text}
    </pre>
  );
}

function formatTs(ts: string): string {
  // Show date+time in user's locale; tooltip-friendly verbose form.
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)}`;
}
