/**
 * closedTabs store — VSCode-style "Reopen Closed Editor" memory.
 *
 * dockview lets the user close any tab via the X on the tab. When they
 * close it accidentally (or change their mind), they need a way to
 * reopen — VSCode's pattern is `Ctrl+Shift+T` (reopen most-recently
 * closed) plus a "Recently Closed" submenu. Studio mirrors the second
 * half: a dropdown on the header bar listing the closed-tab stack so
 * the user can pick a specific one.
 *
 * Stack semantics:
 * - LIFO push on close (most-recent-first display).
 * - Cap at 10 entries (older entries drop off — the rail is a quick
 *   recovery, not full history; if the user wants the layout back from
 *   3 weeks ago, that's a separate "reset to default layout" feature).
 * - Persist to localStorage so the list survives reload (same surface
 *   as theme/density/pipeline-layout per packages/studio/src/client/
 *   components/ThemeToggle.tsx + Pipeline.tsx).
 *
 * Same hand-rolled subscription pattern as selection.ts (no Zustand
 * dep yet, per CLAUDE.md "no new abstraction unless 2+ call sites").
 */

import { useSyncExternalStore } from 'react';

/**
 * One entry on the closed-tab stack. `componentKey` indexes
 * App.tsx's PANEL_COMPONENTS map — that's what we hand back to
 * dockview's addPanel({ component }) call when reopening.
 */
export interface ClosedTab {
  id: string;
  title: string;
  componentKey: string;
  closedAt: number;
}

const STORAGE_KEY = 'crumb.studio.closedTabs';
const STACK_CAP = 10;

function readPersisted(): ClosedTab[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    // Defensive: schema-check each entry; drop malformed ones rather
    // than crashing the app on a bad localStorage write from a prior
    // version. Same defensive shape that Pipeline.tsx readPersisted uses.
    return parsed
      .filter(
        (e): e is ClosedTab =>
          typeof e === 'object' &&
          e !== null &&
          typeof (e as ClosedTab).id === 'string' &&
          typeof (e as ClosedTab).title === 'string' &&
          typeof (e as ClosedTab).componentKey === 'string' &&
          typeof (e as ClosedTab).closedAt === 'number',
      )
      .slice(0, STACK_CAP);
  } catch {
    return [];
  }
}

function writePersisted(stack: ClosedTab[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stack));
  } catch {
    /* localStorage may be blocked / quota exceeded — non-critical. */
  }
}

let stack: ClosedTab[] = readPersisted();
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) fn();
}

/**
 * Push a closed tab onto the stack. If an entry with the same id
 * already exists (re-closed after reopen), it's lifted to the top
 * instead of duplicating — same dedup as VSCode's recent files.
 */
export function pushClosedTab(tab: Omit<ClosedTab, 'closedAt'>): void {
  const filtered = stack.filter((t) => t.id !== tab.id);
  stack = [{ ...tab, closedAt: Date.now() }, ...filtered].slice(0, STACK_CAP);
  writePersisted(stack);
  notify();
}

/** Remove an entry by id — call when the tab is reopened. */
export function removeClosedTab(id: string): void {
  const next = stack.filter((t) => t.id !== id);
  if (next.length === stack.length) return;
  stack = next;
  writePersisted(stack);
  notify();
}

/** Pop the most-recently-closed entry (Ctrl+Shift+T equivalent). */
export function popClosedTab(): ClosedTab | null {
  if (stack.length === 0) return null;
  const [head, ...rest] = stack;
  if (!head) return null;
  stack = rest;
  writePersisted(stack);
  notify();
  return head;
}

export function clearClosedTabs(): void {
  if (stack.length === 0) return;
  stack = [];
  writePersisted(stack);
  notify();
}

export function useClosedTabs(): ClosedTab[] {
  return useSyncExternalStore(
    subscribe,
    () => stack,
    () => [],
  );
}
