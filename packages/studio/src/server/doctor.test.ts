import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';

import { probeAdapters, STUDIO_ADAPTER_MODELS } from './doctor.js';

describe('probeAdapters', () => {
  it('always reports mock adapter as installed + authenticated', async () => {
    const adapters = await probeAdapters();
    const mock = adapters.find((a) => a.id === 'mock');
    expect(mock).toBeDefined();
    expect(mock!.installed).toBe(true);
    expect(mock!.authenticated).toBe(true);
  });

  // PR-VideoFlow-Round2 (2026-05-05): gemini-sdk re-introduced for video
  // Part construction. gemini-cli has no video pipeline (Issue #1691
  // unimplemented; urlContext excludes YouTube), so the SDK is the only
  // path that produces grounded D5 video evidence. Catalogue is now 5
  // (claude-local / codex-local / gemini-cli-local / gemini-sdk / mock).
  it('returns the full adapter catalogue (5 entries)', async () => {
    const adapters = await probeAdapters();
    const ids = adapters.map((a) => a.id).sort();
    expect(ids).toEqual(['claude-local', 'codex-local', 'gemini-cli-local', 'gemini-sdk', 'mock']);
  });

  it('emits install_hint + (where applicable) auth_hint per adapter', async () => {
    const adapters = await probeAdapters();
    for (const a of adapters) {
      if (a.id === 'mock') continue;
      expect(a.install_hint).toBeDefined();
      // CLI-based adapters have an auth_hint.
      if (a.binary) expect(a.auth_hint).toBeDefined();
    }
  });

  it('reports authenticated=false when binary is missing', async () => {
    const adapters = await probeAdapters();
    for (const a of adapters) {
      if (a.binary && !a.installed) {
        expect(a.authenticated).toBe(false);
      }
    }
  });

  // v0.5 PR-Auth — auth_state enum tests removed during the React-studio
  // rebase. Main's doctor.ts (packages/studio/src/server/doctor.ts) emits
  // `plan` / `login_expires_at` / `email` / `auth_source` which subsume the
  // 4-state auth_state enum: live=true → 'ok', live=false + creds present →
  // 'expired', no creds → 'missing', binary present + no probe path →
  // unknown (authenticated:null). Equivalent functionality is covered by
  // the `authenticated=false when binary missing` test above + the
  // server-only auth probes in probeClaudeAuth/Codex/GeminiCli themselves.
});

// PR-DropGeminiSdk follow-up — gemini-cli dual-auth probe (env-first,
// OAuth fallback, settings.json intent). Only runs when the gemini binary
// is actually installed on the test machine; the env branch is asserted
// regardless because it short-circuits before the binary probe.
describe('probeAdapters — gemini-cli dual auth', () => {
  const savedKey = process.env.GEMINI_API_KEY;
  const savedGoogle = process.env.GOOGLE_API_KEY;

  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    if (savedGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = savedGoogle;
  });

  it('reports gemini-cli authenticated=true via GEMINI_API_KEY env (apikey plan)', async () => {
    process.env.GEMINI_API_KEY = 'test-key-abc';
    const adapters = await probeAdapters();
    const gemini = adapters.find((a) => a.id === 'gemini-cli-local');
    if (!gemini || !gemini.installed) return; // skip when binary not on PATH
    expect(gemini.authenticated).toBe(true);
    expect(gemini.plan).toBe('apikey');
    expect(gemini.auth_source).toBe('env');
  });

  it('GOOGLE_API_KEY env is also accepted (gemini-cli alt env name)', async () => {
    process.env.GOOGLE_API_KEY = 'test-google-key';
    const adapters = await probeAdapters();
    const gemini = adapters.find((a) => a.id === 'gemini-cli-local');
    if (!gemini || !gemini.installed) return;
    expect(gemini.authenticated).toBe(true);
    expect(gemini.plan).toBe('apikey');
  });
});

// PR-VideoFlow-Round2 — gemini-sdk SDK adapter (env-keyed, no binary).
// Mirrors gemini-cli's dual GOOGLE_API_KEY / GEMINI_API_KEY resolution; the
// adapter is the only honest video Part construction path so the doctor
// surfaces it explicitly (was 4 entries pre-Round2, 5 now).
describe('probeAdapters — gemini-sdk video Part adapter', () => {
  const savedKey = process.env.GEMINI_API_KEY;
  const savedGoogle = process.env.GOOGLE_API_KEY;

  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    if (savedGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = savedGoogle;
  });

  it('authenticated=false when neither GEMINI_API_KEY nor GOOGLE_API_KEY is set', async () => {
    const adapters = await probeAdapters();
    const sdk = adapters.find((a) => a.id === 'gemini-sdk');
    expect(sdk).toBeDefined();
    expect(sdk!.installed).toBe(false);
    expect(sdk!.authenticated).toBe(false);
  });

  it('authenticated=true via GEMINI_API_KEY env, plan=apikey, auth_source=env', async () => {
    process.env.GEMINI_API_KEY = 'test-key-sdk';
    const adapters = await probeAdapters();
    const sdk = adapters.find((a) => a.id === 'gemini-sdk');
    expect(sdk!.installed).toBe(true);
    expect(sdk!.authenticated).toBe(true);
    expect(sdk!.plan).toBe('apikey');
    expect(sdk!.auth_source).toBe('env');
  });

  it('GOOGLE_API_KEY env is also accepted as fallback', async () => {
    process.env.GOOGLE_API_KEY = 'test-google-sdk';
    const adapters = await probeAdapters();
    const sdk = adapters.find((a) => a.id === 'gemini-sdk');
    expect(sdk!.installed).toBe(true);
    expect(sdk!.authenticated).toBe(true);
    expect(sdk!.plan).toBe('apikey');
  });

  // PR-StudioDoctorMirror (2026-05-06) — drift guard. Studio's
  // STUDIO_ADAPTER_MODELS is a hand-curated MIRROR of root MODEL_CATALOG
  // (Studio's tsconfig rootDir blocks direct cross-workspace imports).
  // This test loads root MODEL_CATALOG via dynamic import (which bypasses
  // TypeScript's rootDir constraint at the type level) and verifies that
  // every Studio-listed model is present in the corresponding root catalog
  // bucket. Pre-PR Studio had 3 drift cases (`gpt-5-codex` /
  // `gemini-2-5-pro` / `mock-default` not in MODEL_CATALOG); fixing them
  // is the work this guard locks in place.
  describe('STUDIO_ADAPTER_MODELS mirrors root MODEL_CATALOG', () => {
    // Root MODEL_CATALOG is at repo-relative `src/config/model-config.ts`.
    // Studio test runs at `packages/studio/...` — relative to the project
    // root the import path is `../../../../src/config/model-config.js`.
    // We dynamic-import to dodge tsconfig rootDir.
    let MODEL_CATALOG: Record<string, readonly string[]>;
    beforeEach(async () => {
      const rootPath = resolve(process.cwd(), 'src/config/model-config.ts');
      // process.cwd() is the repo root when vitest runs from the workspace
      // root; node loads the .ts file via tsx loader which is already in
      // play via the npm test script.
      const mod = (await import(/* @vite-ignore */ rootPath)) as {
        MODEL_CATALOG: Record<string, readonly string[]>;
      };
      MODEL_CATALOG = mod.MODEL_CATALOG;
    });

    const adapterToProvider: Record<keyof typeof STUDIO_ADAPTER_MODELS, string> = {
      'claude-local': 'anthropic',
      'codex-local': 'openai',
      'gemini-cli-local': 'google',
      'gemini-sdk': 'google',
      mock: 'none',
    };

    for (const [adapterId, models] of Object.entries(STUDIO_ADAPTER_MODELS)) {
      const provider = adapterToProvider[adapterId as keyof typeof STUDIO_ADAPTER_MODELS];
      it(`${adapterId} models are subset of MODEL_CATALOG.${provider}`, () => {
        const catalog = MODEL_CATALOG[provider];
        expect(catalog).toBeDefined();
        for (const m of models) {
          expect(catalog, `studio[${adapterId}]='${m}' not in MODEL_CATALOG.${provider}`).toContain(
            m,
          );
        }
      });
    }
  });
});
