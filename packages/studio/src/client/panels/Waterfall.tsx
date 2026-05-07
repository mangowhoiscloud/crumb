/**
 * Waterfall panel — wall-clock spans + per-actor swimlane (stacked).
 *
 * Top half — `agent.wake → agent.stop` bars on a wall-clock axis with
 *   nested tool.call stripes, click → DetailRail NodeInspector for that
 *   actor.
 * Bottom half — swimlane chips: every event from each actor as a chip
 *   collapsed by consecutive same-kind. Click → DetailRail
 *   EventGroupDetail with paginator.
 *
 * Both sections share the lane order (8 actors, left-aligned label
 * column) so the eye maps between the two readings of the same data.
 */

import type { IDockviewPanelProps } from 'dockview-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranscriptStream, type TranscriptEvent } from '../hooks/useTranscriptStream';
import { useReadCursors, getReadCursor } from '../hooks/useReadCursor';
import { useActiveSession, setSelectedNodeActor, setSelectedEventGroup } from '../stores/selection';
import { deriveSpans, type Span, type Verdict } from '../lib/spans';

const LANE_ORDER = [
  'user',
  'coordinator',
  'planner-lead',
  'researcher',
  'builder',
  'verifier',
  'validator',
  'system',
] as const;

interface ChipGroup {
  kind: string;
  ids: string[];
  firstId: string;
  latestId: string;
  deterministic: boolean;
  audit: boolean;
}

/**
 * Per-actor, per-kind grouping. Every event of the same kind in this lane
 * collapses into ONE chip; the chip's count = total events of that kind.
 * Chips are ordered by first-occurrence of the kind so the lane still
 * reads left-to-right chronologically (the *first* time each kind
 * appeared). ids[] keeps the full ULID-sorted list so the EventGroupDetail
 * paginator can step through every occurrence.
 *
 * Trade-off vs consecutive grouping: loses the "tool.call burst before
 * vs after step.judge" temporal texture. User feedback (2026-05-04) —
 * the chronology was less valuable than the density compression.
 */
function groupByKind(events: TranscriptEvent[]): ChipGroup[] {
  const byKind = new Map<string, ChipGroup>();
  const order: string[] = [];
  for (const e of events) {
    const md = (e.metadata ?? {}) as { deterministic?: boolean; audit_violations?: unknown[] };
    const isAudit =
      e.kind === 'audit' || (Array.isArray(md.audit_violations) && md.audit_violations.length > 0);
    let g = byKind.get(e.kind);
    if (!g) {
      g = {
        kind: e.kind,
        ids: [e.id],
        firstId: e.id,
        latestId: e.id,
        deterministic: !!md.deterministic,
        audit: isAudit,
      };
      byKind.set(e.kind, g);
      order.push(e.kind);
    } else {
      g.ids.push(e.id);
      g.latestId = e.id;
      if (md.deterministic) g.deterministic = true;
      if (isAudit) g.audit = true;
    }
  }
  return order.map((k) => byKind.get(k)!);
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} m`;
}
function formatNum(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toString();
}
function formatCost(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '—';
  return `$${n.toFixed(3)}`;
}
function verdictTone(v: Verdict | null): 'pass' | 'partial' | 'fail' | 'pending' {
  if (v === 'PASS') return 'pass';
  if (v === 'PARTIAL') return 'partial';
  if (v === 'FAIL' || v === 'REJECT') return 'fail';
  return 'pending';
}
function costOpacity(span: Span, maxCost: number): number {
  if (maxCost <= 0) return 1;
  const ratio = span.costUsd / maxCost;
  return 0.55 + ratio * 0.45;
}

const LANE_LABEL_W = 110;

export function Waterfall(_props: IDockviewPanelProps) {
  const sessionId = useActiveSession();
  const stream = useTranscriptStream(500);
  const [now, setNow] = useState(() => Date.now());
  useReadCursors();

  // PR-VideoFlow-Round2 (UX fix): freeze the wall-clock when the session
  // terminates. Pre-fix the 1Hz ticker kept advancing `now` after `done` /
  // `session.end` arrived, which made `t1 = max(...spans.endTs, now)` grow
  // unboundedly while the underlying spans stayed fixed — visually all
  // existing bars *shrank* relative to the lengthening axis. The dispatcher
  // already emits `kind=done` + `kind=session.end` (`src/dispatcher/live.ts`
  // case 'done'), so we anchor on the earlier of those two, parsed once.
  const sessionEndTs = useMemo<number | null>(() => {
    for (const e of stream.events) {
      if (e.kind === 'done' || e.kind === 'session.end') {
        const t = Date.parse(e.ts);
        if (Number.isFinite(t)) return t;
      }
    }
    return null;
  }, [stream.events]);

  // Tick every second only while the session is live; once `done` arrives
  // we never re-arm the interval — bar widths freeze at the terminal axis.
  useEffect(() => {
    if (sessionEndTs !== null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sessionEndTs]);

  // Use the frozen end-ts for both span derivation (caps in-flight bars at
  // the session terminal) and axis layout (caps t1).
  const effectiveNow = sessionEndTs ?? now;
  const spans = useMemo(
    () => deriveSpans(stream.events, effectiveNow),
    [stream.events, effectiveNow],
  );
  const lanes = useMemo(() => {
    const byActor = new Map<string, TranscriptEvent[]>();
    for (const e of stream.events) {
      if (!e.from) continue;
      const arr = byActor.get(e.from);
      if (arr) arr.push(e);
      else byActor.set(e.from, [e]);
    }
    return LANE_ORDER.map((actor) => ({
      actor,
      groups: groupByKind(byActor.get(actor) ?? []),
      spans: spans.filter((s) => s.actor === actor),
    }));
  }, [stream.events, spans]);

  // Cascade-animate chip lanes when sessionId changes (left-first stagger).
  const [cascade, setCascade] = useState(false);
  const lastSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      if (sessionId) {
        setCascade(true);
        const t = setTimeout(() => setCascade(false), 320);
        return () => clearTimeout(t);
      }
    }
  }, [sessionId]);

  if (!sessionId) return <Empty>Select a session in the sidebar to see its waterfall.</Empty>;
  if (stream.events.length === 0)
    return <Empty>no events yet — bars + chips appear as actors emit transcript lines</Empty>;

  const hasSpans = spans.length > 0;
  const t0 = hasSpans ? Math.min(...spans.map((s) => s.startTs)) : 0;
  const t1 = hasSpans ? Math.max(...spans.map((s) => s.endTs), effectiveNow) : 0;
  const total = Math.max(1, t1 - t0);
  const maxCost = Math.max(0, ...spans.map((s) => s.costUsd));
  const totalCost = spans.reduce((acc, s) => acc + s.costUsd, 0);
  const totalTokensIn = spans.reduce((acc, s) => acc + s.tokensIn, 0);
  const totalTokensOut = spans.reduce((acc, s) => acc + s.tokensOut, 0);
  const totalToolCalls = spans.reduce((acc, s) => acc + s.toolCalls.length, 0);
  const activeLanes = lanes.filter((l) => l.groups.length > 0).length;

  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--canvas)',
      }}
    >
      <div
        style={{
          padding: '4px var(--space-3)',
          fontSize: 10,
          color: 'var(--ink-muted)',
          fontFamily: 'var(--font-mono)',
          textTransform: 'uppercase',
          letterSpacing: '0.4px',
          borderBottom: '1px solid var(--hairline-soft)',
          display: 'flex',
          gap: 'var(--space-3)',
          alignItems: 'center',
        }}
      >
        <span>Waterfall</span>
        {hasSpans && (
          <span style={{ color: 'var(--ink-tertiary)' }}>
            {spans.length} spans · {formatMs(total)} · {formatCost(totalCost)} ·{' '}
            {formatNum(totalTokensIn)} in / {formatNum(totalTokensOut)} out · {totalToolCalls}{' '}
            tool.calls
          </span>
        )}
        <span style={{ flex: 1 }} />
        <span style={{ color: 'var(--ink-tertiary)' }}>
          {stream.events.length} event{stream.events.length === 1 ? '' : 's'} · {activeLanes}/
          {LANE_ORDER.length} active
        </span>
      </div>

      <div
        style={{
          flex: 1,
          overflow: 'auto',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* Wall-clock bar section */}
        <SectionHeader>Wall-clock spans</SectionHeader>
        <div
          style={{
            padding: 'var(--space-2) var(--space-3)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-2)',
          }}
        >
          {hasSpans ? (
            lanes
              .filter((l) => l.spans.length > 0)
              .map(({ actor, spans: aSpans }) => (
                <BarLane
                  key={actor}
                  actor={actor}
                  spans={aSpans}
                  t0={t0}
                  total={total}
                  maxCost={maxCost}
                />
              ))
          ) : (
            <span style={{ color: 'var(--ink-tertiary)', fontSize: 11 }}>
              no agent.wake / agent.stop pairs yet
            </span>
          )}
        </div>

        {/* Swimlane chip section */}
        <SectionHeader>Event swimlane</SectionHeader>
        <div
          style={{
            padding: 'var(--space-2) var(--space-3)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {lanes.map(({ actor, groups, spans: laneSpans }) => {
            // Wiki §O5 — left-border in the actor's most-recent spawn's
            // provider color. Same actor across spawns picks up the
            // CURRENT provider, so a session that swaps builders mid-run
            // (e.g. circuit-OPEN claude-local fallback) shows the swap
            // visually. null when the actor has no spans yet (chips only).
            const lastProvider =
              laneSpans.length > 0 ? (laneSpans[laneSpans.length - 1]!.provider ?? null) : null;
            return (
              <ChipLane
                key={actor}
                actor={actor}
                groups={groups}
                sessionId={sessionId}
                cascade={cascade}
                provider={lastProvider}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function SectionHeader({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        position: 'sticky',
        top: 0,
        zIndex: 1,
        background: 'var(--canvas)',
        padding: '6px var(--space-3) 4px',
        fontSize: 9,
        fontFamily: 'var(--font-mono)',
        color: 'var(--ink-tertiary)',
        textTransform: 'uppercase',
        letterSpacing: '0.4px',
        borderBottom: '1px solid var(--hairline-soft)',
      }}
    >
      {children}
    </div>
  );
}

function ActorLabel({ actor }: { actor: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        justifyContent: 'flex-start',
      }}
    >
      <span
        aria-hidden
        style={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: `var(--actor-${actor}, var(--ink-muted))`,
          flex: '0 0 8px',
        }}
      />
      <span
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 11,
          color: 'var(--ink-muted)',
          textTransform: 'uppercase',
          letterSpacing: '0.3px',
          fontWeight: 600,
        }}
      >
        {actor}
      </span>
    </div>
  );
}

function BarLane({
  actor,
  spans,
  t0,
  total,
  maxCost,
}: {
  actor: string;
  spans: Span[];
  t0: number;
  total: number;
  maxCost: number;
}) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: `${LANE_LABEL_W}px 1fr`,
        gap: 'var(--space-3)',
        alignItems: 'center',
      }}
    >
      <ActorLabel actor={actor} />
      <div
        style={{
          position: 'relative',
          height: 22,
          background: 'var(--surface-1)',
          borderRadius: 'var(--r-xs)',
        }}
      >
        {spans.map((s) => (
          <SpanBar key={s.id} span={s} actor={actor} t0={t0} total={total} maxCost={maxCost} />
        ))}
      </div>
    </div>
  );
}

function SpanBar({
  span,
  actor,
  t0,
  total,
  maxCost,
}: {
  span: Span;
  actor: string;
  t0: number;
  total: number;
  maxCost: number;
}) {
  const left = ((span.startTs - t0) / total) * 100;
  const width = Math.max(0.5, ((span.endTs - span.startTs) / total) * 100);
  const isQaError = span.qaExitCode !== null && span.qaExitCode !== 0;
  const failed = span.errored || isQaError;
  const tone = verdictTone(span.verdict);
  const opacity = costOpacity(span, maxCost);
  const tooltip = [
    `${actor} · ${formatMs(span.endTs - span.startTs)}${span.inFlight ? ' (in flight)' : ''}`,
    `tokens ${formatNum(span.tokensIn)} in / ${formatNum(span.tokensOut)} out`,
    `cache ${formatNum(span.cacheRead)} · cost ${formatCost(span.costUsd)}`,
    span.verdict ? `verdict ${span.verdict}` : null,
    isQaError ? `qa exit ${span.qaExitCode}` : null,
    `${span.toolCalls.length} tool.call${span.toolCalls.length === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join('\n');
  // Wiki §O5 — when the span has a known provider, the border picks up
  // the provider brand color (Anthropic coral / OpenAI green / Google
  // blue). Background still uses the actor color for kind-discrimination
  // (preserves the existing per-actor lane intuition); the border adds
  // the provider discriminator at-a-glance. failed spans still get the
  // audit-fail border so failure reads first.
  const providerBorder =
    !failed && span.provider ? `var(--provider-${span.provider}, var(--hairline-strong))` : null;
  return (
    <button
      type="button"
      onClick={() => setSelectedNodeActor(actor)}
      title={tooltip}
      style={{
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: `${left}%`,
        width: `${width}%`,
        background: failed
          ? 'var(--audit-fg)'
          : `color-mix(in oklab, var(--actor-${actor}) ${(opacity * 100).toFixed(0)}%, transparent)`,
        border: `1px solid ${failed ? 'var(--tone-fail)' : (providerBorder ?? 'var(--hairline-strong)')}`,
        borderRadius: 'var(--r-xs)',
        cursor: 'pointer',
        opacity: span.inFlight ? 0.7 : 1,
        padding: 0,
        color: 'var(--surface-card)',
        fontSize: 9,
        fontFamily: 'var(--font-mono)',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <span>{width > 4 ? formatMs(span.endTs - span.startTs) : ''}</span>
      </div>
      <div
        style={{
          height: 3,
          background: span.verdict ? `var(--tone-${tone})` : 'transparent',
        }}
      />
    </button>
  );
}

function ChipLane({
  actor,
  groups,
  sessionId,
  cascade,
  provider,
}: {
  actor: string;
  groups: ChipGroup[];
  sessionId: string;
  cascade: boolean;
  /** Wiki §O5 — provider of the actor's most-recent spawn for the lane left-border. null = no spans yet (neutral). */
  provider: string | null;
}) {
  // Determine the lane's "fresh" chip — the chip that holds the
  // single most-recent unread event in this lane. Each chip keeps its
  // own per-(actor, kind) cursor, so we check unread per-chip.
  let freshIdx = -1;
  let freshLatestId = '';
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    const c = getReadCursor(sessionId, actor, g.kind);
    if (!c || g.latestId > c) {
      if (g.latestId > freshLatestId) {
        freshLatestId = g.latestId;
        freshIdx = i;
      }
    }
  }
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: `${LANE_LABEL_W}px 1fr`,
        gap: 'var(--space-3)',
        alignItems: 'center',
        borderBottom: '1px solid var(--hairline-soft)',
        // Wiki §O5 — 4px left-stripe in the actor's most-recent spawn's
        // provider color. Operator scanning a cross-vendor session for
        // "which lane is on Anthropic" / "which switched to mock" gets
        // a per-row visual without reading tooltips. Falls back to
        // hairline when provider is null (legacy session / no spawn).
        borderLeft: provider
          ? `4px solid var(--provider-${provider}, var(--hairline))`
          : '4px solid var(--hairline-soft)',
        paddingLeft: 6,
        // Top padding holds the chip badge (top: -7) so it doesn't bleed
        // into the previous row. Bottom padding leaves room for hover.
        padding: '12px 0 6px 6px',
      }}
    >
      <ActorLabel actor={actor} />
      <div
        className={`swim-lane-events${cascade ? ' cascade' : ''}`}
        style={{
          display: 'flex',
          flexWrap: 'nowrap',
          gap: 4,
          // overflow-x: auto creates a clipping context that would cut
          // the badge's negative top-offset. Add inner top padding inside
          // the scroll container so the badge sits within the box.
          overflowX: 'auto',
          overflowY: 'visible',
          paddingTop: 8,
          paddingBottom: 4,
          alignItems: 'center',
          minHeight: 22,
        }}
      >
        {groups.length === 0 ? (
          <span
            style={{ color: 'var(--ink-tertiary)', fontSize: 11, fontFamily: 'var(--font-mono)' }}
          >
            —
          </span>
        ) : (
          groups.map((g, i) => (
            <Chip
              // D2 — key includes latestId so when an existing chip
              // gains a new event, React remounts the DOM node and the
              // CSS `.fresh` slide-in re-fires. Pure firstId key would
              // keep the same DOM and skip the animation on append.
              key={`${g.firstId}-${g.latestId}`}
              actor={actor}
              group={g}
              sessionId={sessionId}
              isFresh={i === freshIdx}
            />
          ))
        )}
      </div>
    </div>
  );
}

function Chip({
  actor,
  group,
  sessionId,
  isFresh,
}: {
  actor: string;
  group: ChipGroup;
  sessionId: string;
  isFresh: boolean;
}) {
  const total = group.ids.length;
  const cursor = getReadCursor(sessionId, actor, group.kind);
  const unread = cursor ? group.ids.filter((id) => id > cursor).length : total;
  const isRead = unread === 0;
  // D1 — show badge for ANY unread (was `unread > 1`, hiding single-unread
  // chips entirely). iMessage / Slack / vanilla studio all show a "1"
  // badge for a single unread message.
  const showBadge = unread > 0;
  const display = unread > 99 ? '99+' : String(unread);

  const cls = ['swim-chip'];
  if (group.deterministic) cls.push('deterministic');
  if (group.audit) cls.push('audit');
  if (isRead) cls.push('read');
  else cls.push('unread'); // persistent highlight whenever unread > 0
  if (total > 1) cls.push('grouped');
  if (isFresh && !isRead) cls.push('fresh');

  return (
    <button
      type="button"
      className={cls.join(' ')}
      onClick={() => {
        // Don't advance the read cursor on chip click — only when the
        // user actually pages past an event in EventGroupDetail does
        // the cursor advance to that event's id (per-page read).
        setSelectedEventGroup({ actor, kind: group.kind, ids: group.ids });
      }}
      title={total > 1 ? `${group.kind} × ${total}` : group.kind}
    >
      <span>{group.kind}</span>
      {showBadge && (
        <span className="swim-chip-count" aria-label={`${unread} unread`}>
          {display}
        </span>
      )}
    </button>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        padding: 'var(--space-4)',
        fontSize: 12,
        fontFamily: 'var(--font-mono)',
        color: 'var(--ink-tertiary)',
        background: 'var(--canvas)',
        height: '100%',
      }}
    >
      {children}
    </div>
  );
}
