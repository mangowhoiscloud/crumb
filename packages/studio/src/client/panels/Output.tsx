/**
 * Output panel — iframe live render of session OR version artifacts.
 *
 * Per migration plan §6 + §14.6 + DESIGN.md §4. Source toggle (Session |
 * Version) follows the `outputSource` selection slice — M7 Versions panel
 * sets `mode: 'version'` on row click; switching session resets to live.
 *
 * Session mode  → /api/sessions/:id/artifact/* (live, via watcher snapshot)
 * Version mode  → /api/projects/:pid/versions/:dir/artifact/* (frozen)
 *
 * §8.1 quality bar: iframe sandboxed, empty / error states explicit, clear
 * source attribution in header so an evaluator never confuses a frozen
 * version preview for live builder output.
 */

import type { IDockviewPanelProps } from 'dockview-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useActiveSession, useOutputSource } from '../stores/selection';
import { useTranscriptStream } from '../hooks/useTranscriptStream';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useSessions } from '../hooks/useSessions';

/**
 * v0.5 PR-IframeSandbox — soft-isolation defenses for the artifact preview.
 *
 * Capybara session 01KQS37Z surfaced the failure mode where a runaway leaky
 * game (per-event ParticleEmitterManager + delayedCall queue) consumed
 * enough memory to make the parent Studio sluggish. Same-origin iframes
 * share the renderer process; site-isolation isn't strict for 127.0.0.1.
 *
 * Defenses below — each independent and safe to ship:
 *   1. `credentialless` attribute (Chrome 110+) — opaque storage partition,
 *      preventing iframe ↔ Studio storage cross-pollution. No-op on
 *      browsers that don't support it.
 *   2. Lazy-load: iframe `src` populated only after a 250ms paint settle
 *      so opening the panel doesn't block the main UI thread.
 *   3. Manual "Unload preview" button — sets `iframe.src='about:blank'`
 *      to release the renderer's working set. The most reliable escape
 *      hatch when a leaky game eats the panel.
 *   4. Memory pressure warning — after 2 minutes of preview, show an
 *      advisory that the user can unload to recover Studio responsiveness.
 *
 * Stronger defenses (separate origin / port for game-artifact server +
 * COOP/COEP headers) are deferred — they require server-side architectural
 * change. Current scope is client-side only.
 */
const PREVIEW_LAZY_LOAD_DELAY_MS = 250;
const PREVIEW_MEMORY_WARNING_MS = 120_000;

interface ArtifactsListResponse {
  files: Array<{ path: string; size: number }>;
}

export function Output(_props: IDockviewPanelProps) {
  const sessionId = useActiveSession();
  const outputSource = useOutputSource();
  const stream = useTranscriptStream(500);
  const sessions = useSessions();
  const [diskFiles, setDiskFiles] = useState<string[]>([]);
  const [diskError, setDiskError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  // Reset selection when source pointer changes — old `selected` may not
  // exist in the new artifact set.
  useEffect(() => {
    setSelected(null);
  }, [outputSource]);

  const isVersion = outputSource.mode === 'version';
  const projectId = isVersion ? outputSource.projectId : null;
  const versionDir = isVersion ? outputSource.versionDir : null;

  // Version mode reads artifacts_sha256 from the manifest — no disk listing
  // needed because frozen manifests are exhaustive.
  const versionsQ = useQuery({
    queryKey: ['projectVersions', projectId],
    queryFn: () => api.projectVersions(projectId!),
    enabled: !!projectId,
    staleTime: 30_000,
  });

  const versionPaths = useMemo<string[]>(() => {
    if (!isVersion) return [];
    const v = versionsQ.data?.versions.find((x) => x.dir_name === versionDir);
    return Object.keys(v?.artifacts_sha256 ?? {});
  }, [isVersion, versionsQ.data, versionDir]);

  // Collect session-mode artifact paths from transcript + disk fallback.
  const artifactsFromTranscript = useMemo(() => {
    const paths = new Set<string>();
    for (const e of stream.events) {
      const arr = (e as { artifacts?: Array<{ path?: string }> }).artifacts;
      if (Array.isArray(arr)) for (const a of arr) if (a.path) paths.add(a.path);
    }
    return Array.from(paths);
  }, [stream.events]);

  const allHtmlPaths = useMemo(() => {
    if (isVersion) return versionPaths.filter((p) => /\.html$/.test(p));
    const set = new Set<string>([...artifactsFromTranscript, ...diskFiles]);
    return Array.from(set).filter((p) => /\.html$/.test(p));
  }, [isVersion, versionPaths, artifactsFromTranscript, diskFiles]);

  // Disk fallback only in session mode — version manifests are exhaustive.
  useEffect(() => {
    if (!sessionId || isVersion) return;
    let cancelled = false;
    setDiskError(null);
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/list`)
      .then((r) => (r.ok ? (r.json() as Promise<ArtifactsListResponse>) : null))
      .then((j) => {
        if (cancelled || !j) return;
        setDiskFiles(j.files.map((f) => f.path));
      })
      .catch((err: unknown) => {
        if (!cancelled) setDiskError((err as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, isVersion, stream.events.length]);

  // Pick the renderable head: prefer index.html → game.html → first .html.
  const head = useMemo(() => {
    const idx = allHtmlPaths.find((p) => /(^|\/)index\.html$/.test(p));
    if (idx) return idx;
    const game = allHtmlPaths.find((p) => /(^|\/)game\.html$/.test(p));
    if (game) return game;
    return allHtmlPaths[0] ?? null;
  }, [allHtmlPaths]);

  useEffect(() => {
    if (head && !selected) setSelected(head);
  }, [head, selected]);

  // Compute iframeSrc unconditionally so the hook order below is stable
  // (React's rules-of-hooks forbids hooks after early-return). When sessionId
  // or head is missing we still mount the hooks; they no-op via the guards
  // below + the early-return UI later in the component.
  const target = selected ?? head ?? null;
  const sessionProjectId = sessionId
    ? (sessions.data?.sessions.find((s) => s.session_id === sessionId)?.project_id ?? null)
    : null;
  const iframeSrc = useMemo(() => {
    if (!sessionId || !target) return null;
    const rel = target.replace(/^artifacts\//, '');
    const encodedRel = rel.split('/').map(encodeURIComponent).join('/');
    return isVersion
      ? `/api/projects/${encodeURIComponent(projectId!)}/versions/${encodeURIComponent(
          versionDir!,
        )}/artifact/${encodedRel}`
      : `/api/sessions/${encodeURIComponent(sessionId)}/artifact/${encodedRel}`;
  }, [sessionId, target, isVersion, projectId, versionDir]);
  const sourceLabel = isVersion
    ? `version · ${versionDir}`
    : `session · ${sessionProjectId ?? sessionId?.slice(0, 10) ?? 'none'}`;

  // PR-IframeSandbox — lazy-load + manual unload + 2-min memory pressure
  // advisory. Reset on src change; persistent unloaded state survives the
  // same src (user explicitly unloaded — keep it unloaded until reload).
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [unloaded, setUnloaded] = useState(false);
  const [showMemWarning, setShowMemWarning] = useState(false);
  const [delayedSrc, setDelayedSrc] = useState<string | null>(null);
  // PR-VideoFlow-Round3+ (2026-05-05) — capture iframe runtime errors so
  // builders + evaluators can immediately see why a render is "blackbox".
  // Live smoke 01KQVSE9PC was diagnosed as `SyntaxError: Identifier
  // 'remaining' has already been declared` only via Playwright probe;
  // the Studio iframe sat blackbox with no signal. With sandbox="allow-
  // same-origin", contentWindow access is permitted → we hook console.error
  // + window 'error' + 'unhandledrejection' on iframe load and surface the
  // first ~5 to a fixed-height rail under the iframe.
  type RailMsg = { ts: number; level: 'error' | 'warn' | 'log'; text: string };
  const [errorRail, setErrorRail] = useState<RailMsg[]>([]);
  useEffect(() => {
    setUnloaded(false);
    setShowMemWarning(false);
    setDelayedSrc(null);
    if (!iframeSrc) return;
    const t = window.setTimeout(() => setDelayedSrc(iframeSrc), PREVIEW_LAZY_LOAD_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [iframeSrc]);
  useEffect(() => {
    if (!delayedSrc || unloaded) return;
    const t = window.setTimeout(() => setShowMemWarning(true), PREVIEW_MEMORY_WARNING_MS);
    return () => window.clearTimeout(t);
  }, [delayedSrc, unloaded]);

  // Hook the iframe's contentWindow on every src load. Same-origin iframe
  // (sandbox includes allow-same-origin) lets us proxy console + listen to
  // 'error' / 'unhandledrejection'. Cross-origin or sandboxed-without-same-
  // origin attempts throw — caught silently, rail just stays empty.
  useEffect(() => {
    setErrorRail([]);
    if (!delayedSrc || unloaded) return;
    const iframe = iframeRef.current;
    if (!iframe) return;
    let detached = false;
    const onLoad = () => {
      if (detached) return;
      try {
        const win = iframe.contentWindow as (Window & typeof globalThis) | null;
        if (!win) return;
        const push = (level: RailMsg['level'], text: string) => {
          const trimmed = text.length > 240 ? text.slice(0, 237) + '…' : text;
          setErrorRail((prev) =>
            prev.length >= 50 ? prev : [...prev, { ts: Date.now(), level, text: trimmed }],
          );
        };
        const origError = win.console.error.bind(win.console);
        const origWarn = win.console.warn.bind(win.console);
        win.console.error = (...args: unknown[]) => {
          push('error', args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
          origError(...args);
        };
        win.console.warn = (...args: unknown[]) => {
          push('warn', args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
          origWarn(...args);
        };
        win.addEventListener('error', (e) => {
          push(
            'error',
            `${e.message}${e.filename ? ` @ ${e.filename.split('/').pop()}:${e.lineno}` : ''}`,
          );
        });
        win.addEventListener('unhandledrejection', (e) => {
          const r = (e as PromiseRejectionEvent).reason;
          push('error', `unhandledrejection: ${typeof r === 'string' ? r : String(r)}`);
        });
      } catch {
        // Cross-origin / sandboxed without same-origin — silently no-op.
      }
    };
    iframe.addEventListener('load', onLoad);
    return () => {
      detached = true;
      iframe.removeEventListener('load', onLoad);
    };
  }, [delayedSrc, unloaded]);

  if (!sessionId) return <Empty>Select a session in the sidebar.</Empty>;
  if (!head || !iframeSrc)
    return (
      <Empty>
        {isVersion
          ? `no HTML artifact in version ${versionDir}`
          : diskError
            ? `error: ${diskError}`
            : 'no HTML artifact found yet'}
      </Empty>
    );

  const handleUnload = () => {
    setUnloaded(true);
    setShowMemWarning(false);
    if (iframeRef.current) iframeRef.current.src = 'about:blank';
  };
  const handleReload = () => {
    setUnloaded(false);
    setShowMemWarning(false);
    setDelayedSrc(null);
    window.setTimeout(() => setDelayedSrc(iframeSrc), PREVIEW_LAZY_LOAD_DELAY_MS);
  };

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
          borderBottom: '1px solid var(--hairline-soft)',
          display: 'flex',
          gap: 'var(--space-2)',
          alignItems: 'center',
        }}
      >
        <span
          title={isVersion ? 'frozen release artifact' : 'live session artifact'}
          style={{
            fontSize: 9,
            fontFamily: 'var(--font-mono)',
            textTransform: 'uppercase',
            letterSpacing: '0.4px',
            padding: '2px 6px',
            borderRadius: 'var(--r-pill)',
            color: isVersion ? 'var(--accent-warm)' : 'var(--ink-muted)',
            border: `1px solid ${isVersion ? 'var(--accent-warm)' : 'var(--hairline)'}`,
            background: isVersion
              ? 'color-mix(in oklab, var(--accent-warm) 12%, transparent)'
              : 'var(--surface-1)',
          }}
        >
          {sourceLabel}
        </span>
        <select
          value={target ?? ''}
          onChange={(e) => setSelected(e.target.value)}
          style={{
            flex: 1,
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            padding: '4px 8px',
            border: '1px solid var(--hairline)',
            borderRadius: 'var(--r-sm)',
            background: 'var(--canvas)',
            color: 'var(--ink)',
          }}
        >
          {allHtmlPaths.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <button
          onClick={unloaded ? handleReload : handleUnload}
          title={
            unloaded
              ? 'reload preview'
              : 'unload preview to free renderer memory (recommended after long sessions)'
          }
          style={{
            fontSize: 10,
            color: unloaded ? 'var(--accent-warm)' : 'var(--ink-muted)',
            fontFamily: 'var(--font-mono)',
            background: 'transparent',
            border: `1px solid ${unloaded ? 'var(--accent-warm)' : 'var(--hairline)'}`,
            borderRadius: 'var(--r-sm)',
            padding: '3px 8px',
            cursor: 'pointer',
          }}
        >
          {unloaded ? '↻ reload' : '⊘ unload'}
        </button>
        <a
          href={iframeSrc}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            fontSize: 10,
            color: 'var(--ink-muted)',
            fontFamily: 'var(--font-mono)',
            textDecoration: 'none',
            border: '1px solid var(--hairline)',
            borderRadius: 'var(--r-sm)',
            padding: '3px 8px',
          }}
        >
          ↗ open
        </a>
      </div>
      {showMemWarning && !unloaded && (
        <div
          style={{
            padding: '6px var(--space-3)',
            background: 'color-mix(in oklab, var(--accent-warm) 8%, transparent)',
            borderBottom: '1px solid var(--hairline-soft)',
            fontSize: 10,
            fontFamily: 'var(--font-mono)',
            color: 'var(--ink-muted)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <span>preview alive &gt; 2 min — unload to free renderer memory if Studio feels slow</span>
          <button
            onClick={() => setShowMemWarning(false)}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--ink-tertiary)',
              cursor: 'pointer',
              fontSize: 11,
              padding: 0,
            }}
            title="dismiss"
          >
            ×
          </button>
        </div>
      )}
      {unloaded ? (
        <Empty>
          preview unloaded to free renderer memory. click{' '}
          <strong style={{ color: 'var(--accent-warm)' }}>↻ reload</strong> to restore.
        </Empty>
      ) : (
        <iframe
          ref={iframeRef}
          title="artifact"
          src={delayedSrc ?? 'about:blank'}
          /* allow-same-origin needed for Phaser ES module imports + game
             localStorage best-score persistence. credentialless gives
             opaque storage partition on Chrome 110+ (no-op elsewhere). */
          sandbox="allow-scripts allow-pointer-lock allow-same-origin"
          // @ts-expect-error — credentialless is a valid attribute on Chrome 110+
          // but not yet typed in React's HTMLIFrameAttributes (issue facebook/react#28755).
          credentialless=""
          style={{
            flex: 1,
            width: '100%',
            border: 'none',
            background: 'var(--surface-card)',
          }}
        />
      )}
      {/* PR-VideoFlow-Round3+ — runtime error/warning rail. Surfaces the
          first SyntaxError / pageerror / console.error / unhandledrejection
          from the iframe so a "blackbox" preview self-explains. Empty when
          no events captured (most healthy renders). */}
      {!unloaded && errorRail.length > 0 && (
        <ErrorRail
          messages={errorRail}
          onClear={() => setErrorRail([])}
          onOpenInTab={() => iframeSrc && window.open(iframeSrc, '_blank')}
        />
      )}
    </div>
  );
}

function ErrorRail({
  messages,
  onClear,
  onOpenInTab,
}: {
  messages: { ts: number; level: 'error' | 'warn' | 'log'; text: string }[];
  onClear: () => void;
  onOpenInTab: () => void;
}) {
  const errors = messages.filter((m) => m.level === 'error');
  const warns = messages.filter((m) => m.level === 'warn');
  return (
    <div
      style={{
        maxHeight: 140,
        overflowY: 'auto',
        borderTop: `1px solid ${errors.length > 0 ? 'var(--audit-fg)' : 'var(--hairline)'}`,
        background:
          errors.length > 0
            ? 'color-mix(in oklab, var(--audit-fg) 6%, var(--canvas))'
            : 'var(--surface-1)',
        padding: 'var(--space-2) var(--space-3)',
        fontFamily: 'var(--font-mono)',
        fontSize: 11,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <strong style={{ color: errors.length > 0 ? 'var(--audit-fg)' : 'var(--ink-muted)' }}>
          iframe console
        </strong>
        <span style={{ color: 'var(--ink-tertiary)' }}>
          {errors.length} error{errors.length === 1 ? '' : 's'} · {warns.length} warning
          {warns.length === 1 ? '' : 's'}
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onOpenInTab}
          title="open in new browser tab (full devtools, no sandbox)"
          style={pillBtn}
        >
          ↗ new tab
        </button>
        <button type="button" onClick={onClear} title="clear messages" style={pillBtn}>
          clear
        </button>
      </div>
      {messages.map((m, i) => (
        <div
          key={i}
          style={{
            color:
              m.level === 'error'
                ? 'var(--audit-fg)'
                : m.level === 'warn'
                  ? 'var(--warn)'
                  : 'var(--ink-muted)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            lineHeight: 1.4,
          }}
        >
          [{m.level}] {m.text}
        </div>
      ))}
    </div>
  );
}

const pillBtn: React.CSSProperties = {
  fontSize: 10,
  fontFamily: 'var(--font-mono)',
  background: 'transparent',
  border: '1px solid var(--hairline)',
  borderRadius: 'var(--r-sm)',
  padding: '2px 8px',
  color: 'var(--ink-muted)',
  cursor: 'pointer',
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
