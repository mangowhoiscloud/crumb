/**
 * Shared test fixtures for provider/model literals.
 *
 * Pre-PR-Tier4 (2026-05-06) the canonical model strings (`'claude-opus-4-7'`,
 * `'gpt-5.5-codex'`, `'gemini-3.1-pro-preview'`, `'fixture-v1'`, etc.)
 * were hardcoded across 40+ test sites in `src/dispatcher/live.test.ts`,
 * `src/cli.test.ts`, `src/config/model-config.test.ts`,
 * `src/exporter/otel.test.ts`, `src/summary/render.test.ts`,
 * `src/helpers/ask-formatter.test.ts`, `src/tui/*.test.ts`, and
 * `src/adapters/claude-local.test.ts`. When the canonical model bumped
 * (e.g. Sonnet 4.5 → 4.6), 40+ search/replace edits were the cost — and
 * a forgotten site broke a test silently.
 *
 * The values here mirror `HARNESS_DEFAULT_MODEL` in
 * `src/dispatcher/preset-loader.ts` plus `MODEL_CATALOG` in
 * `src/config/model-config.ts`. We intentionally DO NOT import those
 * production tables — tests pin specific values they expect to
 * appear in metadata stamps, and binding the test fixture to the
 * production SoT would defeat the regression-test purpose (a wrong
 * production change would silently update the test expectation).
 *
 * The split is deliberate: production hardcoding lives in
 * `HARNESS_DEFAULT_MODEL` (one place), test hardcoding lives here
 * (one place), and a model bump touches BOTH explicitly — that
 * second touch is what the test is for.
 */

export const TEST_MODELS = {
  /** Anthropic top-tier reasoning. */
  claudeOpus: 'claude-opus-4-7',
  /** Anthropic mid-tier balanced (HARNESS_DEFAULT_MODEL['claude-code'] default). */
  claudeSonnet: 'claude-sonnet-4-6',
  /** Anthropic small/fast (coordinator default per .crumb/config.toml). */
  claudeHaiku: 'claude-haiku-4-5',
  /** OpenAI Codex top-tier (HARNESS_DEFAULT_MODEL['codex'] default). */
  codex: 'gpt-5.5-codex',
  /** Google Gemini multimodal top-tier (researcher / verifier video path). */
  gemini: 'gemini-3.1-pro-preview',
  /** Mock adapter fixture (HARNESS_DEFAULT_MODEL['mock'] default). */
  mock: 'fixture-v1',
} as const;

export type TestModelKey = keyof typeof TEST_MODELS;

export const TEST_PROVIDERS = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  none: 'none',
} as const;

export const TEST_HARNESSES = {
  claudeCode: 'claude-code',
  codex: 'codex',
  geminiCli: 'gemini-cli',
  geminiSdk: 'gemini-sdk',
  mock: 'mock',
} as const;
