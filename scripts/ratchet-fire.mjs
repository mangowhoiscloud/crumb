#!/usr/bin/env node
/**
 * Ratchet fire — execute a single ratchet event by id.
 *
 * Reads scripts/ratchet-schedule.toml, matches `--id <slug>`, applies
 * the action's idempotent file edit, and prints a one-line summary.
 *
 * Called by .github/workflows/ratchet-scheduler.yml when today's UTC
 * date matches an event's target_date. The workflow then commits the
 * resulting diff and opens a PR for human review — no silent merges.
 *
 * Usage:
 *   node scripts/ratchet-fire.mjs --id <event-id>          # apply
 *   node scripts/ratchet-fire.mjs --id <event-id> --dry-run # print intent only
 *   node scripts/ratchet-fire.mjs --due-today              # fire all events whose
 *                                                           target_date == UTC today
 *
 * Action handlers are all idempotent — running twice changes nothing the
 * second time. The workflow checks `git diff` after the call; an empty
 * diff signals "already applied" and skips the PR step.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const manifestPath = resolve(repoRoot, 'scripts/ratchet-schedule.toml');
const ciWorkflowPath = resolve(repoRoot, '.github/workflows/ci.yml');
const setupScriptPath = resolve(repoRoot, 'scripts/setup.mjs');

// Tiny TOML parser — only handles the subset our manifest uses (string
// values, [[event]] tables, multi-line triple-quoted strings). A full
// TOML lib would be overkill for one config file.
function parseScheduleToml(src) {
  const events = [];
  const lines = src.split('\n');
  let current = null;
  let inMultilineKey = null;
  let multilineBuffer = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (inMultilineKey) {
      const idx = raw.indexOf('"""');
      if (idx >= 0) {
        multilineBuffer.push(raw.slice(0, idx));
        current[inMultilineKey] = multilineBuffer.join('\n').trim();
        inMultilineKey = null;
        multilineBuffer = [];
      } else {
        multilineBuffer.push(raw);
      }
      continue;
    }
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '[[event]]') {
      current = {};
      events.push(current);
      continue;
    }
    if (!current) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const valueRaw = line.slice(eqIdx + 1).trim();
    if (valueRaw === '"""') {
      inMultilineKey = key;
      multilineBuffer = [];
      continue;
    }
    if (valueRaw.startsWith('"""') && valueRaw.endsWith('"""') && valueRaw.length > 6) {
      current[key] = valueRaw.slice(3, -3).trim();
      continue;
    }
    if (valueRaw.startsWith('"') && valueRaw.endsWith('"')) {
      current[key] = valueRaw.slice(1, -1);
      continue;
    }
    current[key] = valueRaw;
  }
  return events;
}

const ACTIONS = {
  'enable-data-strict-ci': () => {
    if (!existsSync(ciWorkflowPath)) throw new Error(`ci.yml not found: ${ciWorkflowPath}`);
    const src = readFileSync(ciWorkflowPath, 'utf8');
    if (src.includes('CRUMB_DATA_STRICT: "1"')) {
      return { changed: false, summary: 'CRUMB_DATA_STRICT=1 already set in CI test job' };
    }
    // Inject `env: { CRUMB_DATA_STRICT: "1" }` into the test job. The
    // test job's `- run: npm test` line is the marker — we add the env
    // block 2 indents deep on the matching `test:` job.
    const next = src.replace(
      /(\n {2}test:\n {4}name: Test \(Node \$\{\{ matrix\.node \}\}\)\n)/,
      (m) => m + '    env:\n      CRUMB_DATA_STRICT: "1"\n',
    );
    if (next === src) {
      throw new Error('failed to inject CRUMB_DATA_STRICT into ci.yml test job — marker not found');
    }
    writeFileSync(ciWorkflowPath, next);
    return { changed: true, summary: 'CRUMB_DATA_STRICT=1 added to CI test job env' };
  },

  'enable-runtime-strict-ci': () => {
    if (!existsSync(ciWorkflowPath)) throw new Error(`ci.yml not found: ${ciWorkflowPath}`);
    const src = readFileSync(ciWorkflowPath, 'utf8');
    if (src.includes('CRUMB_QA_RUNTIME_STRICT: "1"')) {
      return { changed: false, summary: 'CRUMB_QA_RUNTIME_STRICT=1 already set in CI test job' };
    }
    // Either the env: block already exists (from enable-data-strict-ci)
    // or it doesn't. Cover both cases.
    let next;
    if (src.includes('CRUMB_DATA_STRICT: "1"')) {
      next = src.replace(
        /(CRUMB_DATA_STRICT: "1"\n)/,
        '$1      CRUMB_QA_RUNTIME_STRICT: "1"\n',
      );
    } else {
      next = src.replace(
        /(\n {2}test:\n {4}name: Test \(Node \$\{\{ matrix\.node \}\}\)\n)/,
        (m) => m + '    env:\n      CRUMB_QA_RUNTIME_STRICT: "1"\n',
      );
    }
    if (next === src) {
      throw new Error('failed to inject CRUMB_QA_RUNTIME_STRICT — marker not found');
    }
    writeFileSync(ciWorkflowPath, next);
    return { changed: true, summary: 'CRUMB_QA_RUNTIME_STRICT=1 added to CI test job env' };
  },

  'enable-data-strict-default': () => {
    if (!existsSync(setupScriptPath)) {
      return {
        changed: false,
        summary: `setup.mjs not found at ${setupScriptPath} — skipping (manifest references a path that may have been refactored).`,
      };
    }
    const src = readFileSync(setupScriptPath, 'utf8');
    const banner =
      '\n// PR-Zod + PR-RuntimeSmoke Day 14 ratchet (auto-fired by ratchet-fire.mjs).\n' +
      '// Recommend strict mode at install time; per invariant #11 we never\n' +
      '// set the user\'s env vars without consent.\n' +
      "console.log('\\n💡 v0.5+ runtime ratchet: export CRUMB_DATA_STRICT=1 CRUMB_QA_RUNTIME_STRICT=1 for production sessions.');\n";
    if (src.includes('PR-Zod + PR-RuntimeSmoke Day 14 ratchet')) {
      return { changed: false, summary: 'setup.mjs banner already added' };
    }
    writeFileSync(setupScriptPath, src + banner);
    return { changed: true, summary: 'setup.mjs banner appended (Day 14 ratchet)' };
  },
};

function todayUtcDate() {
  const d = new Date();
  return d.toISOString().slice(0, 10);
}

const args = new Set(process.argv.slice(2));
const idArgIdx = process.argv.indexOf('--id');
const idArg = idArgIdx > 0 ? process.argv[idArgIdx + 1] : null;
const dryRun = args.has('--dry-run');
const dueToday = args.has('--due-today');

if (!existsSync(manifestPath)) {
  console.error(`[ratchet-fire] manifest not found: ${manifestPath}`);
  process.exit(1);
}

const manifest = parseScheduleToml(readFileSync(manifestPath, 'utf8'));
const today = todayUtcDate();

let toFire = [];
if (dueToday) {
  toFire = manifest.filter((e) => e.target_date === today);
  if (toFire.length === 0) {
    console.log(`[ratchet-fire] no events due on ${today} (UTC). Manifest has ${manifest.length} entries.`);
    process.exit(0);
  }
} else if (idArg) {
  const found = manifest.find((e) => e.id === idArg);
  if (!found) {
    console.error(`[ratchet-fire] no event with id="${idArg}". Available:`);
    for (const e of manifest) console.error(`  - ${e.id} (${e.target_date}, ${e.action})`);
    process.exit(1);
  }
  toFire = [found];
} else {
  console.error('[ratchet-fire] usage: --id <event-id> [--dry-run] OR --due-today');
  process.exit(1);
}

const results = [];
for (const event of toFire) {
  const handler = ACTIONS[event.action];
  if (!handler) {
    console.error(`[ratchet-fire] unknown action="${event.action}" for event ${event.id}`);
    process.exit(1);
  }
  if (dryRun) {
    console.log(`[ratchet-fire] DRY-RUN would fire: ${event.id} (${event.action})`);
    continue;
  }
  console.log(`[ratchet-fire] firing: ${event.id} (${event.action})`);
  try {
    const result = handler();
    console.log(`[ratchet-fire]   → ${result.summary}`);
    results.push({ event, ...result });
  } catch (err) {
    console.error(`[ratchet-fire]   ✗ ${err.message}`);
    process.exit(1);
  }
}

const anyChanged = results.some((r) => r.changed);
if (!anyChanged && !dryRun) {
  console.log('[ratchet-fire] all events already applied — no diff produced (idempotent).');
}
