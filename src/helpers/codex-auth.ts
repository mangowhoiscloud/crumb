/**
 * Codex CLI authentication probe — plan-tier extraction + model
 * compatibility check.
 *
 * Why this exists (incident 2026-05-06, session 01KQYX8VPWXX7G5CZ2SYTFGJVK):
 * builder spawned on `codex-local` with `model='gpt-5.5-codex'` against
 * a ChatGPT Pro Lite (`plan='prolite'`) account. Codex API returned 400:
 *   "The 'gpt-5.5-codex' model is not supported when using Codex with
 *    a ChatGPT account."
 * Three consecutive errors tripped circuit-OPEN; recovery wedged. The
 * dispatcher's existing `probeAdapter('codex-local')` only verified
 * `codex --version` + `~/.codex/auth.json` existence — no plan-tier
 * gating. This module adds that gating so a known-incompatible
 * (plan, model) pair fails LOUDLY before the LLM spawn.
 *
 * Sister to `packages/studio/src/server/doctor.ts:probeCodexAuth()`
 * which exposes the same plan extraction in the Studio adapter chip.
 * Both read `~/.codex/auth.json`; the Studio side is purely
 * informational, this side gates spawn.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface CodexAuthFile {
  auth_mode?: 'apikey' | 'chatgpt';
  OPENAI_API_KEY?: string | null;
  tokens?: {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
  };
}

/**
 * Codex plan tiers the auth probe can detect. `'apikey'` for direct
 * API-key auth (no plan restriction). `null` when no auth file exists
 * or the file is malformed.
 *
 * ChatGPT plan strings come from `chatgpt_plan_type` in the JWT id_token's
 * `https://api.openai.com/auth` claim. Observed values:
 *   - `'pro'`         — ChatGPT Pro
 *   - `'plus'`        — ChatGPT Plus
 *   - `'prolite'`     — ChatGPT Pro Lite (the incident plan)
 *   - `'free'`        — ChatGPT Free
 *   - `'enterprise'`  — ChatGPT Enterprise
 *   - `'team'`        — ChatGPT Team
 */
export type CodexPlan = 'apikey' | 'pro' | 'plus' | 'prolite' | 'free' | 'enterprise' | 'team';

/**
 * Plan tiers that allow access to codex-tuned reasoning models
 * (`gpt-5-codex`, `gpt-5.5-codex`). Derived from the 400 error message
 * Codex API returns on disallowed combinations. `prolite` and `free`
 * are explicitly excluded — they fail with the
 *   "The 'gpt-5.5-codex' model is not supported when using Codex with
 *    a ChatGPT account."
 * response.
 */
const CODEX_MODEL_PLAN_RESTRICTIONS: Record<string, ReadonlySet<CodexPlan>> = {
  'gpt-5-codex': new Set(['apikey', 'pro', 'plus', 'enterprise', 'team']),
  'gpt-5.5-codex': new Set(['apikey', 'pro', 'plus', 'enterprise', 'team']),
};

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const padded = parts[1] + '='.repeat((4 - (parts[1].length % 4)) % 4);
    const json = Buffer.from(padded, 'base64url').toString('utf8');
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Read `~/.codex/auth.json` and extract the active plan tier.
 *
 * - apikey auth → returns 'apikey'
 * - chatgpt OAuth auth → decodes id_token JWT, reads
 *   `https://api.openai.com/auth.chatgpt_plan_type`
 * - file missing / malformed → returns null
 *
 * Pure function modulo filesystem read; no network. Cached for the
 * lifetime of the dispatcher process via `cachedPlan` below — auth.json
 * doesn't churn between spawns within a single session.
 */
let cachedPlan: { plan: CodexPlan | null; ts: number } | null = null;
const CACHE_TTL_MS = 60_000;

export function probeCodexPlan(): CodexPlan | null {
  if (cachedPlan && Date.now() - cachedPlan.ts < CACHE_TTL_MS) {
    return cachedPlan.plan;
  }
  const path = join(homedir(), '.codex', 'auth.json');
  let plan: CodexPlan | null = null;
  if (existsSync(path)) {
    try {
      const raw = readFileSync(path, 'utf8');
      const obj = JSON.parse(raw) as CodexAuthFile;
      if (obj.auth_mode === 'apikey' && obj.OPENAI_API_KEY) {
        plan = 'apikey';
      } else if (obj.auth_mode === 'chatgpt' && obj.tokens?.id_token) {
        const payload = decodeJwtPayload(obj.tokens.id_token);
        const auth = (
          payload?.['https://api.openai.com/auth'] as { chatgpt_plan_type?: string } | undefined
        )?.chatgpt_plan_type;
        if (auth && isCodexPlan(auth)) plan = auth;
      }
    } catch {
      plan = null;
    }
  }
  cachedPlan = { plan, ts: Date.now() };
  return plan;
}

function isCodexPlan(s: string): s is CodexPlan {
  return (
    s === 'apikey' ||
    s === 'pro' ||
    s === 'plus' ||
    s === 'prolite' ||
    s === 'free' ||
    s === 'enterprise' ||
    s === 'team'
  );
}

/** Test-only: clear the in-process cache. */
export function resetCodexAuthCacheForTest(): void {
  cachedPlan = null;
}

/**
 * Test-only: prime the cache with a fixed plan so subsequent probe
 * calls return that value without reading `~/.codex/auth.json`. Pass
 * `null` to simulate "no auth file" (gate skipped). Mirrors
 * `primeAdapterHealthCacheForTest` in adapter-health.ts so the
 * dispatcher tests don't depend on the host machine's actual Codex
 * auth state (CI = no auth, dev = whatever the maintainer logged in as).
 */
export function primeCodexPlanForTest(plan: CodexPlan | null): void {
  cachedPlan = { plan, ts: Date.now() };
}

/**
 * Pre-spawn compat check. Returns `{ ok: true }` when the (model, plan)
 * pair is allowed, or `{ ok: false, reason: '...' }` with a user-facing
 * explanation when restricted.
 *
 * Caller (`src/dispatcher/live.ts`) emits `kind=audit` with the reason
 * + substitutes claude-local, exactly mirroring the existing health-
 * probe-fail path. This is just an additional gate.
 *
 * When `model` is not in the restriction table or `plan` is null
 * (no auth file readable), returns `ok: true` — gate is opt-in per
 * known incompatibility.
 */
export function checkCodexModelCompat(
  model: string,
  plan: CodexPlan | null,
): { ok: true } | { ok: false; reason: string } {
  if (plan === null) return { ok: true };
  const allowedPlans = CODEX_MODEL_PLAN_RESTRICTIONS[model];
  if (!allowedPlans) return { ok: true };
  if (allowedPlans.has(plan)) return { ok: true };
  return {
    ok: false,
    reason: `Codex model '${model}' is not supported on ChatGPT '${plan}' plan (allowed: ${[...allowedPlans].join(', ')}). Either bind a model that prolite/free supports (e.g. 'gpt-5.5'), switch to an apikey-mode auth (export OPENAI_API_KEY), or rebind builder/verifier away from codex-local.`,
  };
}
