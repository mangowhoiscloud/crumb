/**
 * ReopenClosedTabsButton — VSCode "Reopen Closed Editor" header control.
 *
 * Sits on the right side of the header (next to ThemeToggle / DensityToggle)
 * and renders a counter chip showing how many closed tabs are eligible
 * for reopen. Click toggles a dropdown menu listing each closed tab
 * (most-recent first, matching VSCode's File → Open Recent ordering);
 * click an entry to reopen.
 *
 * Quiet when stack is empty — no badge, button is dimmed and disabled.
 * That follows the brand surface convention (don't shout about empty
 * state — the existing `0 sessions` chip in the header does the same).
 *
 * Reopen wiring: the App owns the dockview api, so this component
 * receives a callback `onReopen(tab)`. The store handles dedup +
 * persistence; the App handles `api.addPanel({...})` + the
 * removeClosedTab call after a successful reopen.
 */

import { useEffect, useRef, useState } from 'react';
import { useClosedTabs, type ClosedTab } from '../stores/closedTabs';

interface Props {
  onReopen: (tab: ClosedTab) => void;
  onReopenAll?: () => void;
}

export function ReopenClosedTabsButton({ onReopen, onReopenAll }: Props) {
  const closed = useClosedTabs();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const empty = closed.length === 0;

  // Click-outside / Escape closes the dropdown — same convention as the
  // SlashBar completion menu (panels/SlashBar.tsx) so the muscle memory
  // carries across the app.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent): void => {
      if (!wrapRef.current) return;
      if (e.target instanceof Node && wrapRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} style={{ position: 'relative' }}>
      <button
        type="button"
        disabled={empty}
        title={empty ? 'No recently closed tabs' : `${closed.length} recently closed tab(s)`}
        aria-label="Reopen closed tab"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => {
          if (empty) return;
          setOpen((v) => !v);
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 8px',
          height: 22,
          fontFamily: 'var(--font-mono)',
          fontSize: 11,
          color: empty ? 'var(--ink-tertiary)' : 'var(--ink-muted)',
          background: 'transparent',
          border: '1px solid var(--hairline)',
          borderRadius: 'var(--r-pill)',
          cursor: empty ? 'default' : 'pointer',
          opacity: empty ? 0.5 : 1,
        }}
      >
        <span aria-hidden="true">↺</span>
        <span>{empty ? 'closed' : `closed ${closed.length}`}</span>
      </button>
      {open && !empty && (
        <div
          role="menu"
          aria-label="Recently closed tabs"
          style={{
            position: 'absolute',
            top: '100%',
            right: 0,
            marginTop: 6,
            minWidth: 220,
            maxWidth: 320,
            background: 'var(--surface-1)',
            border: '1px solid var(--hairline)',
            borderRadius: 'var(--r-md)',
            boxShadow: 'var(--shadow-pop, 0 4px 16px rgba(0,0,0,0.12))',
            zIndex: 100,
            fontSize: 12,
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '6px 10px',
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              textTransform: 'uppercase',
              letterSpacing: '0.5px',
              color: 'var(--ink-tertiary)',
              borderBottom: '1px solid var(--hairline)',
            }}
          >
            Recently closed
          </div>
          {closed.map((tab) => (
            <button
              key={tab.id}
              role="menuitem"
              type="button"
              onClick={() => {
                onReopen(tab);
                setOpen(false);
              }}
              style={{
                display: 'flex',
                width: '100%',
                alignItems: 'center',
                gap: 8,
                padding: '6px 10px',
                background: 'transparent',
                border: 'none',
                textAlign: 'left',
                cursor: 'pointer',
                color: 'var(--ink)',
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'var(--surface-2)';
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'transparent';
              }}
            >
              <span aria-hidden="true" style={{ color: 'var(--ink-tertiary)' }}>
                ↗
              </span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {tab.title}
              </span>
              <span
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10,
                  color: 'var(--ink-tertiary)',
                }}
              >
                {formatRelative(tab.closedAt)}
              </span>
            </button>
          ))}
          {onReopenAll && (
            <button
              type="button"
              onClick={() => {
                onReopenAll();
                setOpen(false);
              }}
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 10px',
                fontFamily: 'var(--font-mono)',
                fontSize: 10,
                textAlign: 'left',
                color: 'var(--ink-muted)',
                background: 'transparent',
                border: 'none',
                borderTop: '1px solid var(--hairline)',
                cursor: 'pointer',
              }}
            >
              Reopen all ({closed.length})
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}
