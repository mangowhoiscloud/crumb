/**
 * env-loader unit test — pins the parsing + idempotency contract that the
 * CLI entry path (src/cli.ts:main) and Studio's doctor route both depend on.
 *
 * Pre-PR-EnvLoad-Symmetry the CLI never loaded .env.local, so dispatcher's
 * adapter-health probe (which reads process.env.GEMINI_API_KEY directly) saw
 * an empty env and silently substituted gemini-sdk → claude-local. Test
 * coverage prevents that regression.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadEnvFiles, _resetEnvFilesLoadedForTests } from './env-loader.js';

describe('loadEnvFiles', () => {
  beforeEach(() => {
    _resetEnvFilesLoadedForTests();
    delete process.env.LOADER_TEST_KEY_A;
    delete process.env.LOADER_TEST_KEY_B;
    delete process.env.LOADER_TEST_KEY_C;
  });

  it('populates process.env from .env.local', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crumb-envloader-'));
    writeFileSync(
      join(dir, '.env.local'),
      'LOADER_TEST_KEY_A=value-from-local\n# comment\nLOADER_TEST_KEY_B="quoted"\n',
    );
    const result = loadEnvFiles(dir);
    expect(result.loaded_files).toEqual(['.env.local']);
    expect(process.env.LOADER_TEST_KEY_A).toBe('value-from-local');
    expect(process.env.LOADER_TEST_KEY_B).toBe('quoted');
  });

  it('does NOT overwrite an explicitly exported shell value (env-first)', () => {
    process.env.LOADER_TEST_KEY_A = 'shell-export-wins';
    const dir = mkdtempSync(join(tmpdir(), 'crumb-envloader-'));
    writeFileSync(join(dir, '.env.local'), 'LOADER_TEST_KEY_A=file-value\n');
    loadEnvFiles(dir);
    expect(process.env.LOADER_TEST_KEY_A).toBe('shell-export-wins');
  });

  it('layers .env under .env.local (local wins, .env fills gaps)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crumb-envloader-'));
    writeFileSync(join(dir, '.env'), 'LOADER_TEST_KEY_B=base\nLOADER_TEST_KEY_C=base-only\n');
    writeFileSync(join(dir, '.env.local'), 'LOADER_TEST_KEY_B=override\n');
    loadEnvFiles(dir);
    expect(process.env.LOADER_TEST_KEY_B).toBe('override');
    expect(process.env.LOADER_TEST_KEY_C).toBe('base-only');
  });

  it('is idempotent — second call is a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crumb-envloader-'));
    writeFileSync(join(dir, '.env.local'), 'LOADER_TEST_KEY_A=first-call\n');
    loadEnvFiles(dir);
    expect(process.env.LOADER_TEST_KEY_A).toBe('first-call');
    // Mutate process.env between calls; second loadEnvFiles should NOT re-read.
    process.env.LOADER_TEST_KEY_A = 'mutated-after-first';
    const result = loadEnvFiles(dir);
    expect(result.loaded_files).toEqual([]);
    expect(process.env.LOADER_TEST_KEY_A).toBe('mutated-after-first');
  });

  it('handles missing .env.local without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crumb-envloader-empty-'));
    const result = loadEnvFiles(dir);
    expect(result.loaded_files).toEqual([]);
  });
});
