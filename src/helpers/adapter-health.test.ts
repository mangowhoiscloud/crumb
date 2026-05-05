import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { probeAdapter, resetAdapterHealthCache } from './adapter-health.js';

beforeEach(() => {
  resetAdapterHealthCache();
});

afterEach(() => {
  resetAdapterHealthCache();
});

describe('probeAdapter', () => {
  it('mock adapter is always healthy without I/O', async () => {
    const r = await probeAdapter('mock');
    expect(r.healthy).toBe(true);
    expect(r.reason).toContain('mock');
  });

  // PR-DropGeminiSdk: gemini-sdk health probe was removed alongside the
  // adapter. Legacy presets that still carry harness="gemini-sdk" rebind
  // to gemini-local at dispatch time, so probeAdapter is never called
  // with that id during a live session.

  it('unknown adapter id returns healthy with skip note (no surprise blocking)', async () => {
    const r = await probeAdapter('something-novel');
    expect(r.healthy).toBe(true);
    expect(r.reason).toContain('skipping');
  });

  it('caches results within the process lifetime', async () => {
    const a = await probeAdapter('mock');
    const b = await probeAdapter('mock');
    expect(a).toBe(b);
  });
});
