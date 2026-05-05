#!/usr/bin/env node
/**
 * Lockfile cross-platform sanity check (P1-3 from PR #222 post-mortem).
 *
 * Scans `package-lock.json` for the Linux-only-native-optional-deps drift
 * that broke PR #222's first CI run. Concretely: when `npm install` is run
 * on macOS, Linux-only optional native packages (e.g. `@emnapi/core` from
 * `@napi-rs/wasm-runtime`) are referenced as dependencies in the lock but
 * their corresponding `node_modules/<name>` entry is omitted. CI on Ubuntu
 * then `npm ci`-fails with "Missing: <pkg> from lock file".
 *
 * This script is the cheap pre-push catch. It looks at every dep reference
 * in the lock and asserts the package has its own entry.
 *
 * Run via:
 *   npm run check-lockfile         # exit 1 on drift
 *   node scripts/check-lockfile-platform-deps.mjs --fix   # advisory: print remediation
 *
 * Belt + suspenders to the CI preflight job (.github/workflows/ci.yml
 * `preflight-deps` runs `npm ci --dry-run`); this script catches drift
 * BEFORE push, the CI job catches it AFTER push.
 */

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const lockPath = resolve(repoRoot, 'package-lock.json');

if (!existsSync(lockPath)) {
  console.error('[check-lockfile] package-lock.json missing — run `npm install` first.');
  process.exit(1);
}

const lock = JSON.parse(readFileSync(lockPath, 'utf8'));

if (lock.lockfileVersion < 3) {
  console.error(
    `[check-lockfile] lockfileVersion=${lock.lockfileVersion} not supported. ` +
      'Re-generate with npm 9+ (`rm -rf node_modules package-lock.json && npm install`).',
  );
  process.exit(1);
}

const packages = lock.packages ?? {};
const referenced = new Set();
const declared = new Set(Object.keys(packages));

// Walk REQUIRED dependencies only. peerDependencies / optionalDependencies
// are correctly absent in valid lockfiles (vite has `less` as optional peer
// but most projects don't install it; that's not drift). devDependencies
// are only meaningful at the root and root is a workspace.
//
// The PR #222 failure mode was specifically a `dependencies` (required)
// reference whose target was missing — npm ci treats that as fatal.
for (const info of Object.values(packages)) {
  if (!info || typeof info !== 'object') continue;
  // Skip workspace roots (they are the project itself, not an installed dep).
  if (info.workspaces || info.link) continue;
  const block = info.dependencies;
  if (!block || typeof block !== 'object') continue;
  for (const name of Object.keys(block)) referenced.add(name);
}

// A dep counts as "present" when EITHER:
//  (a) it has its own `node_modules/<name>` entry, OR
//  (b) it has a nested `node_modules/<parent>/node_modules/<name>` entry
//      (npm doppelganger resolution — fine for our drift check).
function hasEntry(pkgName) {
  if (declared.has(`node_modules/${pkgName}`)) return true;
  const suffix = `/node_modules/${pkgName}`;
  for (const k of declared) {
    if (k.endsWith(suffix)) return true;
  }
  return false;
}

const missing = [];
for (const pkgName of referenced) {
  if (!hasEntry(pkgName)) missing.push(pkgName);
}

if (missing.length === 0) {
  console.log(
    `[check-lockfile] OK — ${referenced.size} referenced deps all have lockfile entries ` +
      `(${declared.size} packages tracked).`,
  );
  process.exit(0);
}

console.error('[check-lockfile] FAIL — referenced packages missing from lockfile:');
for (const pkg of missing.slice(0, 20)) {
  console.error(`  - ${pkg}`);
}
if (missing.length > 20) console.error(`  ... and ${missing.length - 20} more`);
console.error('');
console.error(
  'This is the PR #222 failure mode (macOS skip Linux-only native optional deps).\n' +
    'Remediation:\n' +
    '  rm -rf node_modules package-lock.json && npm install\n' +
    'then re-add and commit the regenerated lockfile.',
);
process.exit(1);
