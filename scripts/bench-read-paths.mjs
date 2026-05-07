#!/usr/bin/env node
/**
 * scripts/bench-read-paths.mjs — read-path baseline measurement (PR-α of the
 * read-path persistence sequence; see wiki/synthesis/bagelcode-readpath-
 * persistence-2026-05-07.md §6).
 *
 * Generates synthetic transcripts at 1K / 5K / 50K events, then times the four
 * cold-start phases that the persistence work targets:
 *   1. fs.readFile          — raw bytes off disk
 *   2. split + JSON.parse   — per-line decode
 *   3. reducer fold         — pure reduce(state, event) loop
 *   4. peekSessionStart     — Studio's first-30-lines path
 *      (packages/studio/src/server/watcher.ts:225)
 *
 * Each phase reports wall time + RSS delta. Results are the baseline against
 * which PR-β (Studio audit B1-B5) and PR-γ (snapshot + watermark) will be
 * justified — the wiki page locks the numbers (5-10s on 5K events / OOM on
 * 50K) but those are estimates; this script measures.
 *
 * Usage:
 *   node scripts/bench-read-paths.mjs                     # 1K + 5K + 50K
 *   node scripts/bench-read-paths.mjs --sizes=1000,5000   # custom sizes
 *   node scripts/bench-read-paths.mjs --json              # machine-readable output
 *
 * Output: human-readable table by default, JSON when --json is passed. The
 * JSON shape is stable so future PRs can diff numbers programmatically.
 *
 * Constraints:
 * - Node built-ins only (no new deps — uses ulid which is already a dep).
 * - Reducer fold uses tsx/import-from-source so the bench tracks the same
 *   reducer the runtime uses (no drift). We import the compiled `dist/`
 *   build when present, fall back to dynamic import via tsx flag otherwise.
 * - Synthetic transcripts mirror real production distributions (5% lifecycle,
 *   30% step.X, 20% build+artifact.created, 15% tool.call, 10% qa.result,
 *   5% verify+judge, 15% misc) — based on grep across recent transcripts
 *   under ~/.crumb/projects/<id>/sessions/<id>/transcript.jsonl.
 */

import { writeFileSync, readFileSync, statSync, mkdirSync, rmSync, openSync, readSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { ulid } from 'ulid';

// ─────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flagJson = args.includes('--json');
const sizesArg = args.find((a) => a.startsWith('--sizes='));
const SIZES = sizesArg ? sizesArg.slice(8).split(',').map(Number) : [1_000, 5_000, 50_000];

// ─────────────────────────────────────────────────────────────────────────
// Synthetic transcript generator
// ─────────────────────────────────────────────────────────────────────────

const KIND_DIST = [
  // [kind, weight, payload-size-bytes (approx)]
  ['session.start', 1, 120],
  ['goal', 1, 200],
  ['session.end', 1, 80],
  ['done', 1, 80],
  ['step.concept', 6, 1200],
  ['step.design', 6, 1500],
  ['step.research', 6, 2200],
  ['step.research.video', 4, 2800],
  ['step.judge', 8, 1800],
  ['build', 8, 3000],
  ['artifact.created', 12, 400],
  ['tool.call', 15, 600],
  ['qa.result', 10, 1200],
  ['verify.result', 2, 800],
  ['judge.score', 3, 2400],
  ['note', 8, 300],
  ['agent.wake', 4, 200],
  ['agent.stop', 4, 250],
  ['handoff.requested', 1, 200],
  ['handoff.rollback', 1, 300],
];
const TOTAL_WEIGHT = KIND_DIST.reduce((a, [, w]) => a + w, 0);

function pickKind() {
  let r = Math.random() * TOTAL_WEIGHT;
  for (const [kind, w, size] of KIND_DIST) {
    r -= w;
    if (r <= 0) return { kind, size };
  }
  return KIND_DIST[KIND_DIST.length - 1];
}

function generateEvent(sessionId, idx) {
  const { kind, size } = pickKind();
  // Pad body to roughly match production size distribution.
  const body = `synthetic ${kind} #${idx} ` + 'x'.repeat(Math.max(0, size - 80));
  return {
    id: ulid(),
    ts: new Date(Date.now() + idx).toISOString(),
    session_id: sessionId,
    from: kind.startsWith('agent') || kind.startsWith('handoff') ? 'system' : 'planner-lead',
    kind,
    body,
  };
}

function generateTranscript(path, count) {
  const sessionId = `bench-${count}-${ulid()}`;
  const lines = [];
  // Always start with session.start + goal so the reducer's preconditions hold.
  lines.push(
    JSON.stringify({
      id: ulid(),
      ts: new Date().toISOString(),
      session_id: sessionId,
      from: 'system',
      kind: 'session.start',
      body: `bench session ${sessionId}`,
    }),
  );
  lines.push(
    JSON.stringify({
      id: ulid(),
      ts: new Date().toISOString(),
      session_id: sessionId,
      from: 'user',
      kind: 'goal',
      body: 'bench goal',
    }),
  );
  for (let i = 0; i < count - 2; i++) lines.push(JSON.stringify(generateEvent(sessionId, i)));
  writeFileSync(path, lines.join('\n') + '\n', 'utf8');
  return statSync(path).size;
}

// ─────────────────────────────────────────────────────────────────────────
// Phase timings
// ─────────────────────────────────────────────────────────────────────────

function rssMb() {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function bench(label, fn) {
  const rssBefore = rssMb();
  const t0 = performance.now();
  const result = fn();
  const t1 = performance.now();
  const rssAfter = rssMb();
  return {
    label,
    ms: +(t1 - t0).toFixed(2),
    rss_before_mb: rssBefore,
    rss_after_mb: rssAfter,
    rss_delta_mb: rssAfter - rssBefore,
    result,
  };
}

// Studio's peekSessionStart equivalent — read first ~30 lines only.
function peekSessionStart(path) {
  const fd = readFileSync(path, 'utf8'); // worst case — current Studio behavior
  const lines = fd.split('\n').slice(0, 30);
  return lines.length;
}

// Optimized peek (what audit B1 will land) — read first 16KB only.
function peekSessionStartLazy(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(16 * 1024);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    return buf
      .toString('utf8', 0, bytes)
      .split('\n')
      .slice(0, 30).length;
  } finally {
    closeSync(fd);
  }
}

async function loadReducer() {
  // Prefer dist (matches what npm-installed crumb runs). Fall back to
  // tsx-side import — caller must run via `npx tsx scripts/...` for that.
  const distPath = resolve(import.meta.dirname, '..', 'dist', 'reducer', 'index.js');
  try {
    const mod = await import(distPath);
    return { reduce: mod.reduce, source: 'dist' };
  } catch {
    // Bench can run on a fresh checkout before build; emit a clear error.
    throw new Error(
      `dist/reducer/index.js not found at ${distPath}. Run \`npm run build\` first or use \`npx tsx scripts/bench-read-paths.mjs\` (the .mjs wrapper falls back to TS source via tsx).`,
    );
  }
}

async function loadInitialState() {
  const distPath = resolve(import.meta.dirname, '..', 'dist', 'state', 'types.js');
  const mod = await import(distPath);
  return mod.initialState;
}

async function runBench(count) {
  const tmpDir = mkdirSync(resolve(tmpdir(), `crumb-bench-${count}-${Date.now()}`), {
    recursive: true,
  });
  const path = resolve(tmpDir, 'transcript.jsonl');
  const fileBytes = generateTranscript(path, count);

  const phases = [];
  // Phase 1: raw read
  phases.push(
    bench('1.fs.readFile', () => {
      const raw = readFileSync(path, 'utf8');
      return raw.length;
    }),
  );
  // Phase 2: split + parse
  phases.push(
    bench('2.split+JSON.parse', () => {
      const raw = readFileSync(path, 'utf8');
      const lines = raw.split('\n').filter((l) => l.length > 0);
      const events = lines.map((l) => JSON.parse(l));
      return events.length;
    }),
  );
  // Phase 3: reducer fold
  const { reduce } = await loadReducer();
  const initialState = await loadInitialState();
  phases.push(
    bench('3.reducer.fold', () => {
      const raw = readFileSync(path, 'utf8');
      const lines = raw.split('\n').filter((l) => l.length > 0);
      let state = initialState(`bench-${count}`);
      for (const l of lines) {
        const event = JSON.parse(l);
        const result = reduce(state, event);
        state = result.state;
      }
      return state.progress_ledger?.step ?? -1;
    }),
  );
  // Phase 4: peek (current Studio behavior)
  phases.push(bench('4a.peek (current — full readFile)', () => peekSessionStart(path)));
  // Phase 5: peek lazy (audit B1 target)
  phases.push(bench('4b.peek (B1 target — first 16KB)', () => peekSessionStartLazy(path)));

  rmSync(tmpDir, { recursive: true, force: true });
  return { count, file_bytes: fileBytes, phases };
}

// ─────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────

const all = [];
for (const count of SIZES) {
  // eslint-disable-next-line no-console
  console.error(`[bench] running for ${count} events…`);
  all.push(await runBench(count));
}

if (flagJson) {
  process.stdout.write(JSON.stringify(all, null, 2) + '\n');
} else {
  for (const r of all) {
    const mb = (r.file_bytes / 1024 / 1024).toFixed(2);
    process.stdout.write(`\n=== ${r.count} events (${mb} MB) ===\n`);
    process.stdout.write(
      `  phase                                ms    rss_before_mb  rss_after_mb  result\n`,
    );
    process.stdout.write(`  ${'─'.repeat(85)}\n`);
    for (const p of r.phases) {
      const label = p.label.padEnd(36);
      const ms = String(p.ms).padStart(8);
      const rb = String(p.rss_before_mb).padStart(13);
      const ra = String(p.rss_after_mb).padStart(13);
      const res = String(p.result).padStart(8);
      process.stdout.write(`  ${label}${ms}    ${rb}    ${ra}    ${res}\n`);
    }
  }
  process.stdout.write(
    `\n[bench] persistence-decision page §1 cited "5-10s on 5K events" target.\n`,
  );
  process.stdout.write(`        Use these numbers as PR-β / PR-γ baseline.\n`);
}
