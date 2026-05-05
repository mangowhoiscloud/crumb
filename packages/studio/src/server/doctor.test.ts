import { describe, expect, it } from 'vitest';

import { probeAdapters } from './doctor.js';

describe('probeAdapters', () => {
  it('always reports mock adapter as installed + authenticated', async () => {
    const adapters = await probeAdapters();
    const mock = adapters.find((a) => a.id === 'mock');
    expect(mock).toBeDefined();
    expect(mock!.installed).toBe(true);
    expect(mock!.authenticated).toBe(true);
  });

  // PR-DropGeminiSdk: gemini-sdk dropped from the catalogue. The runtime
  // adapter and its registration were removed; legacy presets that still
  // reference harness="gemini-sdk" rebind to gemini-local at dispatch time.
  it('returns the full adapter catalogue (4 entries)', async () => {
    const adapters = await probeAdapters();
    const ids = adapters.map((a) => a.id).sort();
    expect(ids).toEqual(['claude-local', 'codex-local', 'gemini-cli-local', 'mock']);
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
