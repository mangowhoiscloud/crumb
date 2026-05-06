/**
 * env-loader — shared `.env` / `.env.local` loader for both the CLI entry
 * (src/cli.ts) and the Studio doctor route (packages/studio/src/server/doctor.ts).
 *
 * Pre-PR-EnvLoad-Symmetry, this lived only in Studio's doctor.ts and was
 * called only from `serveDoctor()` / `probeAdapters()`. The dispatcher's
 * own adapter-health probe (`src/helpers/adapter-health.ts:probeAdapter`)
 * read `process.env` directly without any `.env.local` fallback, so a
 * session that started from a shell that didn't `source .env.local` saw
 * `gemini-sdk` flagged unhealthy and silently substituted to claude-local
 * (root-cause of 01KQWJT1's "harness=claude-code, model=gemini-3.1-pro-preview"
 * incoherent stamping in researcher metadata).
 *
 * Now: this module is the single source-of-truth for env-file loading.
 * `src/cli.ts:main()` calls it once at process start; Studio's doctor
 * re-exports it for backward compat.
 *
 * Format: `KEY=VALUE` per line, `#` comments, blank lines OK. Values with
 * surrounding `"..."` or `'...'` are unquoted. No dotenv dep — the parser
 * is ~15 lines and there are now two consumers.
 *
 * env-first: never overwrites a key the shell already exported (so an
 * explicit `export GEMINI_API_KEY=` in the shell always wins over the
 * file's value).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';

/** Track whether loadEnvFiles() has already mutated process.env this process. */
let envFilesLoaded = false;

/** Test-only: reset the idempotency latch. */
export function _resetEnvFilesLoadedForTests(): void {
  envFilesLoaded = false;
}

/**
 * Walk up from `start` to filesystem root, returning the first ancestor that
 * contains `.env.local` or `.env`. Returns null when neither exists in any
 * ancestor. Pre-PR-EnvLoaderWalkUp the loader checked only `cwd` exactly —
 * Studio's `cd packages/studio && npx crumb-studio` started with cwd=
 * /packages/studio while `.env.local` lived at repo root, so the file was
 * silently missed and gemini-sdk health probe failed. This walk-up matches
 * the dotenv / pnpm / Vite convention of "find the nearest project root."
 */
function findEnvDir(start: string): string | null {
  let dir = start;
  const root = parse(dir).root;
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, '.env.local')) || existsSync(join(dir, '.env'))) {
      return dir;
    }
    if (dir === root) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/**
 * Load `.env.local` then `.env` from the nearest ancestor that contains them
 * (walking up from `cwd` to filesystem root). Idempotent — only fills in vars
 * that are NOT already exported by the shell, so explicit exports always win.
 * Returns the list of files actually loaded (filenames only, no path).
 */
export function loadEnvFiles(cwd: string = process.cwd()): { loaded_files: string[] } {
  if (envFilesLoaded) return { loaded_files: [] };
  envFilesLoaded = true;
  const dir = findEnvDir(cwd);
  if (!dir) return { loaded_files: [] };
  const loaded: string[] = [];
  // Order matters: `.env.local` > `.env` (later only fills gaps).
  for (const name of ['.env.local', '.env']) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
      loaded.push(name);
    } catch {
      // Malformed env file should not crash the entry path — silently skip.
    }
  }
  return { loaded_files: loaded };
}
