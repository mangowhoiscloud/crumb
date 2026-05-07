/**
 * Service Map panel — actor → actor handoff aggregation.
 *
 * Per migration plan §6.2 + DESIGN.md (Service Map convention from
 * Datadog APM Service Page): each row is `from → to` with req/s,
 * avg latency, error rate. Hover reveals exact stats; rows sort by
 * count desc.
 *
 * Edge fill encodes traffic; left-rule color encodes error rate
 * (green ≤5% / amber ≤25% / red >25%). Cross-provider tint deferred
 * to M6 when metadata.provider is wired into spans.
 *
 * §8.1 quality bar — empty / loading / streaming states explicit.
 */

import type { IDockviewPanelProps } from 'dockview-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranscriptStream, type TranscriptEvent } from '../hooks/useTranscriptStream';
import { useActiveSession } from '../stores/selection';
import { aggregateEdges, deriveSpans, type EdgeStats, type Span } from '../lib/spans';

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
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `$${n.toFixed(3)}`;
}

function errorTone(errorRate: number): { bg: string; bar: string } {
  if (errorRate > 0.25) return { bg: 'rgba(184,67,28,0.10)', bar: 'var(--audit-fg)' };
  if (errorRate > 0.05) return { bg: 'rgba(196,112,32,0.10)', bar: 'var(--warn)' };
  return { bg: 'transparent', bar: 'var(--lime)' };
}

interface ActorHealth {
  actor: string;
  spawns: number;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  avgDurationMs: number;
  state: 'idle' | 'busy' | 'done' | 'never';
  lastEventTs: number;
  primaryProvider: string | null; // most-used provider for this actor's spawns
}

function providerByActor(events: TranscriptEvent[]): Map<string, string> {
  // Most-used provider per actor — read directly from agent.wake/stop
  // metadata stamped by the dispatcher (src/dispatcher/live.ts §
  // inferBindingFromAdapter). NO UI-side inference: when metadata is
  // missing, the lane reports no provider and Provider Mix shows
  // "unknown" — that's the truthful state, not something to paper over.
  const counts = new Map<string, Map<string, number>>();
  for (const e of events) {
    if (!e.from) continue;
    if (e.kind !== 'agent.wake' && e.kind !== 'agent.stop') continue;
    const md = (e.metadata ?? {}) as { provider?: string };
    const p = md.provider;
    if (!p) continue;
    const inner = counts.get(e.from) ?? new Map<string, number>();
    inner.set(p, (inner.get(p) ?? 0) + 1);
    counts.set(e.from, inner);
  }
  const out = new Map<string, string>();
  for (const [actor, inner] of counts) {
    let best = '';
    let bestN = 0;
    for (const [p, n] of inner) {
      if (n > bestN) {
        bestN = n;
        best = p;
      }
    }
    if (best) out.set(actor, best);
  }
  return out;
}

function computeActorHealth(spans: Span[], events: TranscriptEvent[]): ActorHealth[] {
  const byActor = new Map<string, Span[]>();
  for (const s of spans) {
    const arr = byActor.get(s.actor);
    if (arr) arr.push(s);
    else byActor.set(s.actor, [s]);
  }
  // Last-event timestamp per actor (any kind, not just spans) — used to
  // tell idle vs busy if no agent.stop yet but actor woke earlier.
  const lastTsByActor = new Map<string, number>();
  for (const e of events) {
    if (!e.from) continue;
    const ts = Date.parse(e.ts);
    if (!Number.isFinite(ts)) continue;
    const prev = lastTsByActor.get(e.from) ?? 0;
    if (ts > prev) lastTsByActor.set(e.from, ts);
  }
  const providers = providerByActor(events);
  const out: ActorHealth[] = [];
  for (const [actor, arr] of byActor) {
    let inFlightOpen = false;
    let durSum = 0;
    let durN = 0;
    let tin = 0;
    let tout = 0;
    let cost = 0;
    for (const s of arr) {
      tin += s.tokensIn;
      tout += s.tokensOut;
      cost += s.costUsd;
      if (s.inFlight) inFlightOpen = true;
      else {
        durSum += s.endTs - s.startTs;
        durN += 1;
      }
    }
    const primaryProvider = providers.get(actor) ?? null;
    let state: ActorHealth['state'] = 'done';
    if (inFlightOpen) state = 'busy';
    else if (arr.length === 0) state = 'never';
    else state = 'idle';
    out.push({
      actor,
      spawns: arr.length,
      tokensIn: tin,
      tokensOut: tout,
      cost,
      avgDurationMs: durN > 0 ? durSum / durN : 0,
      state,
      lastEventTs: lastTsByActor.get(actor) ?? 0,
      primaryProvider,
    });
  }
  out.sort((a, b) => b.spawns - a.spawns || b.cost - a.cost);
  return out;
}

interface ProviderShare {
  provider: string;
  tokens: number;
  cost: number;
  spawns: number;
}

function computeProviderMix(events: TranscriptEvent[]): ProviderShare[] {
  // PR-VideoFlow-Round3+ (2026-05-05) — sum tokens+cost across ALL events
  // that carry metadata.provider, not just agent.stop. Pre-fix gemini-sdk's
  // step.research.video stamped 27k+ video tokens but the agent.stop
  // bucket was empty (adapter didn't return SpawnResult.usage), so
  // Provider mix showed google 0% despite 27k tokens actually consumed
  // (smoke 01KQVSE9PC). Live transcript proof: 5 google events with
  // metadata stamped (1 step.research.video has tokens_in=27902,
  // tokens_out=779) but agent.stop had nulls.
  //
  // Spawn count remains agent.stop-keyed — that's the canonical "how many
  // subprocess spawns happened per provider" signal independent of token
  // accounting.
  const map = new Map<string, ProviderShare>();
  for (const e of events) {
    const md = (e.metadata ?? {}) as {
      provider?: string;
      tokens_in?: number;
      tokens_out?: number;
      cost_usd?: number;
    };
    if (!md.provider) continue;
    const provider = md.provider;
    const cur = map.get(provider) ?? { provider, tokens: 0, cost: 0, spawns: 0 };
    cur.tokens += (md.tokens_in ?? 0) + (md.tokens_out ?? 0);
    cur.cost += md.cost_usd ?? 0;
    if (e.kind === 'agent.stop') cur.spawns += 1;
    map.set(provider, cur);
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens);
}

interface CrossProviderEdge {
  from: string;
  to: string;
  fromProvider: string | null;
  toProvider: string | null;
  count: number;
}

/**
 * Edges that cross a provider boundary (last spawn's provider for `from`
 * differs from `to`). Surfaces the cross-vendor verifier value — the
 * places in the actor graph where work transferred providers.
 */
function computeCrossProviderEdges(
  edges: EdgeStats[],
  events: TranscriptEvent[],
): CrossProviderEdge[] {
  const providers = providerByActor(events);
  const out: CrossProviderEdge[] = [];
  for (const e of edges) {
    const fp = providers.get(e.from) ?? null;
    const tp = providers.get(e.to) ?? null;
    if (fp && tp && fp !== tp) {
      out.push({ from: e.from, to: e.to, fromProvider: fp, toProvider: tp, count: e.count });
    }
  }
  return out;
}

interface CriticalPathStep {
  actor: string;
  durationMs: number;
  startTs: number;
  endTs: number;
}

/**
 * Critical path — longest sequential chain of spans (each span's start
 * is no earlier than the previous span's end). Picks the chain with the
 * largest total duration; that's the bottleneck-on-the-critical-path
 * Lighthouse / Web Vitals convention.
 */
function computeCriticalPath(spans: Span[]): {
  steps: CriticalPathStep[];
  totalMs: number;
} {
  if (spans.length === 0) return { steps: [], totalMs: 0 };
  const sorted = [...spans].sort((a, b) => a.startTs - b.startTs);
  // Best chain ending at each span; index parallels `sorted`.
  const dp: Array<{ length: number; total: number; prev: number }> = sorted.map((s) => ({
    length: 1,
    total: s.endTs - s.startTs,
    prev: -1,
  }));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = 0; j < i; j++) {
      if (sorted[j]!.endTs <= sorted[i]!.startTs) {
        const candidate = dp[j]!.total + (sorted[i]!.endTs - sorted[i]!.startTs);
        if (candidate > dp[i]!.total) {
          dp[i]!.total = candidate;
          dp[i]!.length = dp[j]!.length + 1;
          dp[i]!.prev = j;
        }
      }
    }
  }
  let bestEnd = 0;
  for (let i = 1; i < dp.length; i++) {
    if (dp[i]!.total > dp[bestEnd]!.total) bestEnd = i;
  }
  const path: CriticalPathStep[] = [];
  let cur = bestEnd;
  while (cur !== -1) {
    const s = sorted[cur]!;
    path.push({
      actor: s.actor,
      durationMs: s.endTs - s.startTs,
      startTs: s.startTs,
      endTs: s.endTs,
    });
    cur = dp[cur]!.prev;
  }
  path.reverse();
  return { steps: path, totalMs: dp[bestEnd]!.total };
}

export function ServiceMap(_props: IDockviewPanelProps) {
  const sessionId = useActiveSession();
  const stream = useTranscriptStream(500);
  const [now, setNow] = useState(() => Date.now());

  // PR-VideoFlow-Round2 — same fix as Waterfall: freeze wall-clock when
  // the session terminates so service-map edge weights / actor health
  // don't keep advancing past `done` / `session.end`. Anchor on the
  // earlier of the two terminal events (dispatcher emits both — see
  // src/dispatcher/live.ts case 'done').
  const sessionEndTs = useMemo<number | null>(() => {
    for (const e of stream.events) {
      if (e.kind === 'done' || e.kind === 'session.end') {
        const t = Date.parse(e.ts);
        if (Number.isFinite(t)) return t;
      }
    }
    return null;
  }, [stream.events]);

  useEffect(() => {
    if (sessionEndTs !== null) return;
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, [sessionEndTs]);

  const effectiveNow = sessionEndTs ?? now;
  const spans = useMemo(
    () => deriveSpans(stream.events, effectiveNow),
    [stream.events, effectiveNow],
  );
  const edges = useMemo<EdgeStats[]>(
    () => aggregateEdges(spans).sort((a, b) => b.count - a.count),
    [spans],
  );
  const actorHealth = useMemo(
    () => computeActorHealth(spans, stream.events),
    [spans, stream.events],
  );
  const providerMix = useMemo(() => computeProviderMix(stream.events), [stream.events]);
  const crossEdges = useMemo(
    () => computeCrossProviderEdges(edges, stream.events),
    [edges, stream.events],
  );
  const criticalPath = useMemo(() => computeCriticalPath(spans), [spans]);

  if (!sessionId) return <Empty>Select a session in the sidebar to see its service map.</Empty>;
  if (edges.length === 0 && actorHealth.length === 0)
    return <Empty>no spans yet — service map fills as actors wake / stop</Empty>;

  const maxCount = Math.max(1, ...edges.map((e) => e.count));
  const totalProviderTokens = providerMix.reduce((acc, p) => acc + p.tokens, 0);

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
        }}
      >
        Service map · {edges.length} edges
      </div>
      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: 'var(--space-3)',
          fontFamily: 'var(--font-mono)',
          fontSize: 11,
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-4)',
        }}
      >
        {/* Section 1 — handoff edges (existing). Layout untouched. */}
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ color: 'var(--ink-muted)', textAlign: 'left' }}>
              <th style={th}>handoff</th>
              <th style={th}>count</th>
              <th style={th}>avg latency</th>
              <th style={th}>err</th>
            </tr>
          </thead>
          <tbody>
            {edges.map((e) => {
              const tone = errorTone(e.errorRate);
              const widthPct = (e.count / maxCount) * 100;
              return (
                <tr key={`${e.from}-${e.to}`} style={{ background: tone.bg }}>
                  <td
                    style={{
                      ...td,
                      borderLeft: `2px solid ${tone.bar}`,
                      paddingLeft: 'var(--space-3)',
                    }}
                  >
                    <span style={{ color: `var(--actor-${e.from}, var(--ink))` }}>{e.from}</span>
                    <span style={{ color: 'var(--ink-tertiary)', margin: '0 6px' }}>→</span>
                    <span style={{ color: `var(--actor-${e.to}, var(--ink))` }}>{e.to}</span>
                  </td>
                  <td style={td}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ color: 'var(--ink)' }}>{e.count}</span>
                      <span
                        style={{
                          width: `${widthPct}%`,
                          maxWidth: 80,
                          height: 4,
                          background: 'var(--surface-2)',
                          borderRadius: 'var(--r-pill)',
                        }}
                      />
                    </div>
                  </td>
                  <td style={{ ...td, color: 'var(--ink-muted)' }}>{formatMs(e.avgLatencyMs)}</td>
                  <td style={{ ...td, color: tone.bar }}>{(e.errorRate * 100).toFixed(0)}%</td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* Section 2 — Actor health (per-node metrics). Datadog APM
            "Service" page top widget — node-level rollup beneath the
            edge graph. State pill: idle / busy / done / never. */}
        {actorHealth.length > 0 && (
          <Section label={`Actor health · ${actorHealth.length} nodes`}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ color: 'var(--ink-muted)', textAlign: 'left' }}>
                  <th style={th}>actor</th>
                  <th style={th}>state</th>
                  <th style={th}>spawns</th>
                  <th style={th}>tokens</th>
                  <th style={th}>cost</th>
                  <th style={th}>avg dur</th>
                  <th style={th}>provider</th>
                </tr>
              </thead>
              <tbody>
                {actorHealth.map((h) => (
                  <tr key={h.actor}>
                    <td style={td}>
                      <span
                        aria-hidden
                        style={{
                          display: 'inline-block',
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: `var(--actor-${h.actor}, var(--ink-muted))`,
                          marginRight: 6,
                        }}
                      />
                      <span style={{ color: 'var(--ink)' }}>{h.actor}</span>
                    </td>
                    <td style={td}>
                      <StatePill state={h.state} />
                    </td>
                    <td style={{ ...td, color: 'var(--ink)' }}>{h.spawns}</td>
                    <td style={{ ...td, color: 'var(--ink-muted)' }}>
                      {formatNum(h.tokensIn)}/{formatNum(h.tokensOut)}
                    </td>
                    <td style={{ ...td, color: 'var(--ink-muted)' }}>{formatCost(h.cost)}</td>
                    <td style={{ ...td, color: 'var(--ink-muted)' }}>
                      {h.avgDurationMs > 0 ? formatMs(h.avgDurationMs) : '—'}
                    </td>
                    <td style={{ ...td, color: 'var(--ink-tertiary)' }}>
                      {h.primaryProvider ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        )}

        {/* Section 3 — Provider mix bar. Cross-provider sessions show
            stacked share by tokens + spawn count + cost. Single-provider
            session collapses to one segment (still useful — shows the
            absolute volume). */}
        {providerMix.length > 0 && totalProviderTokens > 0 && (
          <Section label={`Provider mix · ${providerMix.length} provider${providerMix.length === 1 ? '' : 's'}`}>
            <div
              style={{
                height: 12,
                display: 'flex',
                borderRadius: 'var(--r-pill)',
                overflow: 'hidden',
                background: 'var(--surface-2)',
                marginBottom: 6,
              }}
            >
              {providerMix.map((p) => {
                const pct = (p.tokens / totalProviderTokens) * 100;
                return (
                  <div
                    key={p.provider}
                    style={{
                      width: `${pct}%`,
                      background: `var(--provider-${p.provider}, var(--primary))`,
                      opacity: 0.85,
                    }}
                    title={`${p.provider} · ${formatNum(p.tokens)} tokens · ${formatCost(p.cost)} · ${p.spawns} spawn${p.spawns === 1 ? '' : 's'}`}
                  />
                );
              })}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 10 }}>
              {providerMix.map((p) => {
                const pct = (p.tokens / totalProviderTokens) * 100;
                // PR-LeakAudit-O5 — provider label takes the brand color (was
                // `var(--ink)` neutral). Frontier convention (Datadog APM /
                // Honeycomb / Sentry trace inspector): operator builds muscle
                // memory across sessions when "Anthropic = coral, OpenAI = green,
                // Google = blue" is consistent. Pre-fix the panel had the var
                // declared in markup but the underlying CSS token was missing,
                // so all rows rendered the same neutral color. tokens.css now
                // defines --provider-{anthropic,openai,google,none}.
                const brandFg = `var(--provider-${p.provider}, var(--primary))`;
                return (
                  <span key={p.provider} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span
                      aria-hidden
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: brandFg,
                        opacity: 0.85,
                      }}
                    />
                    <span style={{ color: brandFg, fontWeight: 600 }}>{p.provider}</span>
                    <span style={{ color: 'var(--ink-tertiary)' }}>
                      {pct.toFixed(0)}% · {formatNum(p.tokens)} · {formatCost(p.cost)}
                    </span>
                  </span>
                );
              })}
            </div>
          </Section>
        )}

        {/* Section 4 — Cross-provider edges. Surfaces the cross-vendor
            verifier value: which handoffs cross provider boundaries
            (where cache_carry_over breaks, where cost transfer happens). */}
        {crossEdges.length > 0 && (
          <Section label={`Cross-provider edges · ${crossEdges.length}`}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {crossEdges.map((c) => (
                <div
                  key={`${c.from}-${c.to}`}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr auto',
                    alignItems: 'center',
                    gap: 8,
                    padding: '4px 6px',
                    background: 'color-mix(in oklab, var(--accent-warm, var(--primary)) 8%, transparent)',
                    border: '1px solid color-mix(in oklab, var(--accent-warm, var(--primary)) 40%, var(--hairline))',
                    borderRadius: 'var(--r-sm)',
                    fontSize: 11,
                  }}
                >
                  <div>
                    <span style={{ color: `var(--actor-${c.from}, var(--ink))` }}>{c.from}</span>
                    <span style={{ color: 'var(--ink-tertiary)', margin: '0 4px' }}>
                      ({c.fromProvider})
                    </span>
                    <span style={{ color: 'var(--ink-tertiary)', margin: '0 4px' }}>→</span>
                    <span style={{ color: `var(--actor-${c.to}, var(--ink))` }}>{c.to}</span>
                    <span style={{ color: 'var(--ink-tertiary)', margin: '0 4px' }}>
                      ({c.toProvider})
                    </span>
                  </div>
                  <span style={{ color: 'var(--ink-muted)' }}>{c.count}×</span>
                </div>
              ))}
            </div>
          </Section>
        )}

        {/* Section 5 — Critical path. Longest sequential chain by total
            duration; pinpoints which actors lie on the bottleneck path
            (Lighthouse / Web Vitals critical-path convention). */}
        {criticalPath.steps.length > 0 && (
          <Section
            label={`Critical path · ${criticalPath.steps.length} step${criticalPath.steps.length === 1 ? '' : 's'} · ${formatMs(criticalPath.totalMs)}`}
          >
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
              }}
            >
              {criticalPath.steps.map((s, i) => {
                const pct = (s.durationMs / criticalPath.totalMs) * 100;
                return (
                  <span
                    key={`${s.actor}-${i}`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  >
                    <span
                      title={`${s.actor} · ${formatMs(s.durationMs)} (${pct.toFixed(0)}%)`}
                      style={{
                        padding: '2px 8px',
                        background: `color-mix(in oklab, var(--actor-${s.actor}) 18%, transparent)`,
                        border: `1px solid color-mix(in oklab, var(--actor-${s.actor}) 40%, var(--hairline))`,
                        borderRadius: 'var(--r-sm)',
                        color: 'var(--ink)',
                      }}
                    >
                      {s.actor}
                      <span style={{ color: 'var(--ink-muted)', marginLeft: 4 }}>
                        {formatMs(s.durationMs)}
                      </span>
                    </span>
                    {i < criticalPath.steps.length - 1 && (
                      <span style={{ color: 'var(--ink-tertiary)' }}>→</span>
                    )}
                  </span>
                );
              })}
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div
        style={{
          fontSize: 9,
          color: 'var(--ink-tertiary)',
          textTransform: 'uppercase',
          letterSpacing: '0.4px',
          marginBottom: 6,
          fontFamily: 'var(--font-mono)',
        }}
      >
        {label}
      </div>
      {children}
    </div>
  );
}

function StatePill({ state }: { state: ActorHealth['state'] }) {
  const tone =
    state === 'busy' ? 'var(--warn)' : state === 'done' ? 'var(--lime)' : state === 'never' ? 'var(--ink-tertiary)' : 'var(--ink-muted)';
  return (
    <span
      style={{
        fontSize: 9,
        padding: '1px 6px',
        borderRadius: 'var(--r-pill)',
        border: `1px solid ${tone}`,
        color: tone,
        background: `color-mix(in oklab, ${tone} 10%, transparent)`,
        textTransform: 'uppercase',
        letterSpacing: '0.4px',
        fontWeight: 600,
      }}
    >
      {state}
    </span>
  );
}

const th: React.CSSProperties = {
  fontWeight: 500,
  textTransform: 'uppercase',
  letterSpacing: '0.3px',
  fontSize: 10,
  padding: '6px var(--space-2)',
  borderBottom: '1px solid var(--hairline-soft)',
};
const td: React.CSSProperties = {
  padding: '6px var(--space-2)',
  borderBottom: '1px solid var(--hairline-soft)',
  whiteSpace: 'nowrap',
};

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
