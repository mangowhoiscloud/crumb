import { describe, expect, it } from 'vitest';

import { computeGeminiCostUsd } from './gemini-sdk.js';

describe('computeGeminiCostUsd (PR-TokenObservability-G5)', () => {
  // Pre-PR gemini-sdk emitted tokens but no cost — Studio cost-strip /
  // scorecard / per-actor panel showed $0.00 even on 100K+ token spawns.
  // 50% tokens-coverage but 0% cost-coverage measured cross-session.

  it('gemini-3.1-pro-preview rate (1.25/10 USD per 1M)', () => {
    const cost = computeGeminiCostUsd(1_000_000, 100_000, 'gemini-3.1-pro-preview');
    // 1M × $1.25 + 100K × $10 = $1.25 + $1.00 = $2.25
    expect(cost).toBeCloseTo(2.25, 5);
  });

  it('gemini-2.5-flash rate (0.075/0.3 USD per 1M)', () => {
    const cost = computeGeminiCostUsd(1_000_000, 100_000, 'gemini-2.5-flash');
    // 1M × $0.075 + 100K × $0.30 = $0.075 + $0.03 = $0.105
    expect(cost).toBeCloseTo(0.105, 5);
  });

  it('unknown model falls back to gemini-3.1-pro-preview rate (NOT zero)', () => {
    const cost = computeGeminiCostUsd(1_000_000, 100_000, 'gemini-future-X');
    expect(cost).toBeCloseTo(2.25, 5);
  });

  it('undefined model falls back to gemini-3.1-pro-preview rate', () => {
    const cost = computeGeminiCostUsd(1_000_000, 100_000, undefined);
    expect(cost).toBeCloseTo(2.25, 5);
  });

  it('both token counts undefined → returns undefined (no spawn happened)', () => {
    expect(computeGeminiCostUsd(undefined, undefined, 'gemini-3.1-pro-preview')).toBeUndefined();
  });

  it('only tokens_in present → cost computed with 0 output', () => {
    const cost = computeGeminiCostUsd(1_000_000, undefined, 'gemini-3.1-pro-preview');
    // 1M × $1.25 + 0 = $1.25
    expect(cost).toBeCloseTo(1.25, 5);
  });

  it('zero tokens both → cost is 0 (not undefined; failed-spawn case is distinguishable from in-flight)', () => {
    const cost = computeGeminiCostUsd(0, 0, 'gemini-3.1-pro-preview');
    expect(cost).toBe(0);
  });
});
