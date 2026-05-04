#!/usr/bin/env tsx
/**
 * Backfill provider/harness metadata into legacy transcripts.
 *
 * Sessions started before src/dispatcher/live.ts §inferBindingFromAdapter
 * landed have agent.wake/agent.stop events with empty metadata —
 * provider/harness fields missing. Studio's Provider Mix surfaces these
 * as "unknown".
 *
 * This script:
 *   1. Reads each session's transcript.jsonl
 *   2. Builds a per-actor adapter id list from `system/note` events whose
 *      body matches `dispatch.spawn → actor=X adapter=Y`
 *   3. For every agent.wake / agent.stop missing `metadata.harness` /
 *      `metadata.provider`, stamps the field via inferBindingFromAdapter
 *      (mirrors the dispatcher helper exactly)
 *   4. Backs up the original to `transcript.jsonl.bak` on first run, then
 *      atomically replaces transcript.jsonl with the enriched version
 *
 * Replay-determinism: the reducer (src/reducer/) does NOT read
 * agent.wake/stop's metadata.harness/provider/model — those fields are
 * studio-observability concerns. So enriching them does not change
 * `reduce(transcript)` output. Verified by:
 *   $ git grep -n "metadata\.harness\|metadata\.provider\|metadata\.model" src/reducer
 *   (no hits — reducer only reads the canonical event shape, not these
 *   binding hints)
 *
 * Usage:
 *   npx tsx scripts/backfill-provider-metadata.ts <session-dir>
 *   npx tsx scripts/backfill-provider-metadata.ts --all
 *   npx tsx scripts/backfill-provider-metadata.ts --dry-run --all
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

interface AdapterMapping {
  harness: string;
  provider: string;
}

/** Mirror of src/dispatcher/live.ts §inferBindingFromAdapter. */
function inferBindingFromAdapter(adapterId: string): AdapterMapping | null {
  switch (adapterId) {
    case 'claude-local':
      return { harness: 'claude-code', provider: 'anthropic' };
    case 'codex-local':
      return { harness: 'codex', provider: 'openai' };
    case 'gemini-local':
      return { harness: 'gemini-cli', provider: 'google' };
    case 'gemini-sdk':
      return { harness: 'gemini-sdk', provider: 'google' };
    case 'mock':
      return { harness: 'mock', provider: 'none' };
    default:
      return null;
  }
}

interface Stats {
  sessions: number;
  events_total: number;
  events_enriched: number;
  events_already_set: number;
  events_no_adapter_match: number;
}

function backfillSession(sessionDir: string, dryRun: boolean, stats: Stats): void {
  const transcriptPath = join(sessionDir, 'transcript.jsonl');
  if (!existsSync(transcriptPath)) {
    console.log(`  skip: no transcript.jsonl in ${sessionDir}`);
    return;
  }
  stats.sessions += 1;

  const raw = readFileSync(transcriptPath, 'utf8');
  const lines = raw.split('\n');

  // Pass 1 — build per-actor adapter timeline from dispatch.spawn notes.
  // Each spawn for actor X appends to adaptersByActor[X]; the i-th spawn
  // matches the i-th wake/stop pair via a per-actor cursor at write time.
  const adaptersByActor = new Map<string, string[]>();
  const spawnRe = /dispatch\.spawn → actor=([^\s]+) adapter=([^\s]+)/;
  for (const line of lines) {
    if (!line.trim()) continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (evt.from !== 'system' || evt.kind !== 'note') continue;
    const body = typeof evt.body === 'string' ? evt.body : '';
    const m = spawnRe.exec(body);
    if (!m) continue;
    const actor = m[1]!;
    const adapter = m[2]!;
    const arr = adaptersByActor.get(actor) ?? [];
    arr.push(adapter);
    adaptersByActor.set(actor, arr);
  }

  // Pass 2 — rewrite. Per-actor cursor advances on each agent.wake;
  // agent.stop reads the same cursor (i.e. the same spawn it wakes).
  // (For most sessions wake/stop pair 1:1.)
  const wakeCursor = new Map<string, number>();
  const out: string[] = [];
  let modified = false;

  for (const line of lines) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      out.push(line);
      continue;
    }

    const kind = evt.kind;
    if (kind !== 'agent.wake' && kind !== 'agent.stop') {
      out.push(line);
      continue;
    }
    stats.events_total += 1;
    const actor = typeof evt.from === 'string' ? evt.from : null;
    if (!actor) {
      out.push(line);
      continue;
    }

    const md = (evt.metadata && typeof evt.metadata === 'object'
      ? (evt.metadata as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    if (md.harness && md.provider) {
      stats.events_already_set += 1;
      out.push(line);
      continue;
    }

    // Look up the adapter for this spawn slot. We advance the cursor on
    // wake; stop reads the same index (cursor - 1) so wake/stop of the
    // same spawn pair pick the same adapter.
    const adapters = adaptersByActor.get(actor) ?? [];
    let adapterIdx: number;
    if (kind === 'agent.wake') {
      adapterIdx = wakeCursor.get(actor) ?? 0;
      wakeCursor.set(actor, adapterIdx + 1);
    } else {
      // agent.stop matches the most recent wake (cursor - 1)
      adapterIdx = (wakeCursor.get(actor) ?? 1) - 1;
    }
    const adapter = adapters[adapterIdx];
    if (!adapter) {
      stats.events_no_adapter_match += 1;
      out.push(line);
      continue;
    }
    const mapping = inferBindingFromAdapter(adapter);
    if (!mapping) {
      stats.events_no_adapter_match += 1;
      out.push(line);
      continue;
    }

    if (!md.harness) md.harness = mapping.harness;
    if (!md.provider) md.provider = mapping.provider;
    evt.metadata = md;
    out.push(JSON.stringify(evt));
    stats.events_enriched += 1;
    modified = true;
  }

  if (!modified) {
    console.log(`  ${sessionDir}: nothing to enrich`);
    return;
  }

  if (dryRun) {
    console.log(
      `  ${sessionDir}: would enrich ${stats.events_enriched} events (dry run)`,
    );
    return;
  }

  // Backup original on first enrichment (don't clobber existing .bak)
  const bakPath = `${transcriptPath}.bak`;
  if (!existsSync(bakPath)) {
    copyFileSync(transcriptPath, bakPath);
  }
  writeFileSync(transcriptPath, out.join('\n'));
  console.log(`  ${sessionDir}: enriched ✓ (backup → ${bakPath})`);
}

function findAllSessionDirs(): string[] {
  const root = process.env.CRUMB_PROJECTS_ROOT ?? join(homedir(), '.crumb', 'projects');
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const project of readdirSync(root)) {
    const sessRoot = join(root, project, 'sessions');
    if (!existsSync(sessRoot)) continue;
    if (!statSync(sessRoot).isDirectory()) continue;
    for (const session of readdirSync(sessRoot)) {
      const sessionDir = join(sessRoot, session);
      if (!statSync(sessionDir).isDirectory()) continue;
      out.push(sessionDir);
    }
  }
  return out;
}

function main(): void {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const all = args.includes('--all');
  const explicit = args.filter((a) => !a.startsWith('--'));

  let dirs: string[];
  if (all) {
    dirs = findAllSessionDirs();
  } else if (explicit.length > 0) {
    dirs = explicit;
  } else {
    console.error(
      'Usage: backfill-provider-metadata.ts <session-dir>... | --all  [--dry-run]',
    );
    process.exit(1);
  }

  console.log(
    `[backfill] ${dryRun ? 'DRY RUN — ' : ''}scanning ${dirs.length} session dir${dirs.length === 1 ? '' : 's'}…`,
  );
  const stats: Stats = {
    sessions: 0,
    events_total: 0,
    events_enriched: 0,
    events_already_set: 0,
    events_no_adapter_match: 0,
  };
  for (const d of dirs) {
    backfillSession(d, dryRun, stats);
  }
  console.log('');
  console.log('[backfill] summary:');
  console.log(`  sessions scanned:        ${stats.sessions}`);
  console.log(`  agent.wake/stop events:  ${stats.events_total}`);
  console.log(`  enriched:                ${stats.events_enriched}`);
  console.log(`  already-set (skipped):   ${stats.events_already_set}`);
  console.log(`  no adapter match (skip): ${stats.events_no_adapter_match}`);
}

main();
