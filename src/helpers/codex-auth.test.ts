import { describe, expect, it } from 'vitest';

import { checkCodexModelCompat } from './codex-auth.js';

describe('checkCodexModelCompat', () => {
  it('PR-CodexPlanGate: gpt-5.5-codex on prolite → not allowed', () => {
    const r = checkCodexModelCompat('gpt-5.5-codex', 'prolite');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("'gpt-5.5-codex'");
      expect(r.reason).toContain("'prolite'");
    }
  });

  it('PR-CodexPlanGate: gpt-5.5-codex on free → not allowed', () => {
    const r = checkCodexModelCompat('gpt-5.5-codex', 'free');
    expect(r.ok).toBe(false);
  });

  it('PR-CodexPlanGate: gpt-5.5-codex on apikey → allowed', () => {
    const r = checkCodexModelCompat('gpt-5.5-codex', 'apikey');
    expect(r.ok).toBe(true);
  });

  it('PR-CodexPlanGate: gpt-5.5-codex on pro → allowed', () => {
    const r = checkCodexModelCompat('gpt-5.5-codex', 'pro');
    expect(r.ok).toBe(true);
  });

  it('PR-CodexPlanGate: gpt-5.5-codex on plus → allowed', () => {
    const r = checkCodexModelCompat('gpt-5.5-codex', 'plus');
    expect(r.ok).toBe(true);
  });

  it('PR-CodexPlanGate: gpt-5-codex on prolite → not allowed', () => {
    const r = checkCodexModelCompat('gpt-5-codex', 'prolite');
    expect(r.ok).toBe(false);
  });

  it('PR-CodexPlanGate: non-codex models pass on any plan (subset rule)', () => {
    expect(checkCodexModelCompat('gpt-5.5', 'prolite').ok).toBe(true);
    expect(checkCodexModelCompat('gpt-4o-mini', 'free').ok).toBe(true);
    expect(checkCodexModelCompat('gpt-4o', 'prolite').ok).toBe(true);
  });

  it('PR-CodexPlanGate: null plan (no auth file) → opt-in, allow all (existing health-probe-fail handles unauthenticated case)', () => {
    expect(checkCodexModelCompat('gpt-5.5-codex', null).ok).toBe(true);
  });
});
