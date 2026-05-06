/**
 * Lightweight adapter probe for the studio.
 *
 * Mirrors `crumb doctor` (in src/helpers/doctor.ts of the crumb repo) but
 * decoupled — no cross-package import. We extract 6 signals per adapter:
 *   1. binary present in PATH (or env var for SDK)
 *   2. version output (best-effort, doesn't require login)
 *   3. install/auth hint strings for the UI modal
 *   4. authenticated state (read from keychain / config file / env — never
 *      a CLI spawn, so no login-prompt side-effect)
 *   5. plan tier (claude `subscriptionType`, ChatGPT `chatgpt_plan_type`,
 *      etc.) for evaluator-visible display
 *   6. login expiry (for "auth expires in 12h" hint)
 *
 * Auth-state resolution chain (env-first, file-fallback) per the migration
 * plan §13.1 portability invariants:
 *   1. process.env (already exported by user shell)
 *   2. .env.local from cwd (gitignored, per-developer)
 *   3. .env from cwd (committed defaults — should be empty/non-secret)
 *   4. macOS Keychain (claude) / ~/.codex/auth.json (codex) / ~/.gemini/
 *      oauth_creds.json (gemini-cli) — local session credentials
 *   5. unauthenticated
 */

import { spawn } from 'node:child_process';
import { constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { dirname, join, parse } from 'node:path';

export interface AdapterStatus {
  id: string;
  display_name: string;
  /** PATH binary name. Absent for SDK-based adapters that key off env vars. */
  binary?: string;
  /** Env var that grants this adapter access (when no binary). */
  env_var?: string;
  installed: boolean;
  /**
   * Authenticated state:
   *   true  → confirmed (e.g. SDK env var present, mock always true)
   *   null  → unknown (binary installed but we didn't probe login)
   *   false → confirmed not authenticated (binary missing)
   */
  authenticated: boolean | null;
  version?: string;
  /** Models this adapter can drive when fully wired. Static catalogue. */
  models: string[];
  /** UI hint shown in the install/auth modal when `installed` is false. */
  install_hint?: string;
  /** UI hint shown when `installed` is true but auth might be missing. */
  auth_hint?: string;
  /**
   * Subscription / plan tier the user is currently logged into. Examples:
   *   claude → 'max' | 'pro' | 'free' | 'team' | 'enterprise'
   *   codex  → 'pro' | 'plus' | 'prolite' | 'free' | 'enterprise' | 'apikey'
   *   gemini-cli → 'advanced' | 'pro' | 'free' | (often unknown — Gemini
   *               doesn't expose plan in its OAuth token)
   *   mock → 'mock'
   * Absent when the auth source doesn't expose a plan signal.
   */
  plan?: string;
  /** ISO-8601 timestamp when the current OAuth/credential expires. */
  login_expires_at?: string;
  /** Email associated with the active session. Privacy: redact display where appropriate. */
  email?: string;
  /** Where the auth signal came from (env var name, keychain, config file path). */
  auth_source?: 'env' | 'env.local' | 'env-file' | 'keychain' | 'config-file' | 'mock' | 'none';
}

/**
 * Per-adapter model catalogue shown in Studio's New Session form,
 * AdapterSetupModal model chip list, and AdapterRow fallback display.
 *
 * **MIRROR of `src/config/model-config.ts:MODEL_CATALOG`** (root workspace).
 * Studio's `tsconfig.json` rootDir is `packages/studio/src`, so we cannot
 * import root TypeScript modules directly. Instead, this table mirrors
 * the canonical MODEL_CATALOG values for the adapters Studio surfaces
 * in its UI. The drift-guard test
 * (`src/server/doctor.test.ts:'STUDIO_ADAPTER_MODELS mirrors root MODEL_CATALOG'`)
 * pins the exact expected entries — adding a new model in either place
 * without updating the other will fail the test loudly.
 *
 * PR-StudioDoctorMirror (2026-05-06) — pre-PR audit found 3 drift cases:
 *   - codex-local had `'gpt-5-codex'` not in MODEL_CATALOG.openai
 *   - gemini-cli-local had `'gemini-2-5-pro'` (dash form) vs
 *     MODEL_CATALOG.google's `'gemini-2.5-pro'` (dot form)
 *   - mock had `'mock-default'` vs MODEL_CATALOG.none's `'fixture-v1'`
 *
 * Studio's New Session form would surface these stale strings as
 * dropdown options, leading to invalid `--bind` arguments when the user
 * picked them. This commit aligns Studio's view with the root SoT.
 *
 * Subset rule: Studio's per-adapter list is a subset of the
 * provider-keyed MODEL_CATALOG. The drift test enforces subset
 * relationship + first-element identity (canonical default) per adapter.
 */
const STUDIO_ADAPTER_MODELS = {
  'claude-local': ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  'codex-local': ['gpt-5.5-codex', 'gpt-5.5'],
  'gemini-cli-local': ['gemini-3.1-pro-preview', 'gemini-2.5-pro'],
  'gemini-sdk': ['gemini-3.1-pro-preview'],
  mock: ['fixture-v1'],
} as const;

const ADAPTERS: Omit<AdapterStatus, 'installed' | 'authenticated' | 'version'>[] = [
  {
    id: 'claude-local',
    display_name: 'Claude Code',
    binary: 'claude',
    models: [...STUDIO_ADAPTER_MODELS['claude-local']],
    install_hint: 'curl -fsSL claude.ai/install.sh | bash',
    auth_hint: 'claude  (then /login inside the CLI)',
  },
  {
    id: 'codex-local',
    display_name: 'Codex CLI',
    binary: 'codex',
    models: [...STUDIO_ADAPTER_MODELS['codex-local']],
    install_hint: 'npm i -g @openai/codex',
    auth_hint: 'codex login',
  },
  {
    id: 'gemini-cli-local',
    display_name: 'Gemini CLI',
    binary: 'gemini',
    models: [...STUDIO_ADAPTER_MODELS['gemini-cli-local']],
    install_hint: 'npm i -g @google/gemini-cli',
    // Dual auth: Google OAuth via `gemini` /auth, OR API key via env.
    // gemini-cli's own resolution prefers env when both exist, so we
    // mention env first.
    auth_hint: 'export GEMINI_API_KEY=…  OR  gemini  (then /auth inside the CLI)',
  },
  {
    // PR-VideoFlow-Round2 — gemini-sdk re-introduced for video Part
    // construction (gemini-cli has no video pipeline; YouTube URLs as plain
    // text in `gemini -p` are NOT auto-ingested per ai.google.dev docs).
    // Scope is narrow: only the researcher actor on a video session uses it.
    id: 'gemini-sdk',
    display_name: 'Gemini SDK (video Part)',
    env_var: 'GEMINI_API_KEY',
    models: [...STUDIO_ADAPTER_MODELS['gemini-sdk']],
    install_hint:
      'export GEMINI_API_KEY=…  (or GOOGLE_API_KEY)  (get one at https://aistudio.google.com/apikey)',
  },
  {
    id: 'mock',
    display_name: 'Mock (deterministic)',
    models: [...STUDIO_ADAPTER_MODELS['mock']],
  },
];

/**
 * Test-only: expose the mirror table so the drift-guard test can compare
 * it against root MODEL_CATALOG. Plain re-export — no behavior change.
 */
export { STUDIO_ADAPTER_MODELS };

const VERSION_TIMEOUT_MS = 1500;

/** Track whether loadEnvFiles() has already mutated process.env this session. */
let envFilesLoaded = false;

/**
 * Load `.env` and `.env.local` from cwd into `process.env`. Idempotent — only
 * fills in vars that are NOT already exported by the user shell, so explicit
 * exports always win. Per migration plan §13.1: env-first, file-fallback.
 *
 * Format: `KEY=VALUE` per line, `#` comments, blank lines OK. Values with
 * surrounding `"..."` or `'...'` are unquoted. We DO NOT pull a `dotenv`
 * dependency — the parser is ~15 lines.
 *
 * NOTE — there is a sibling implementation at `src/helpers/env-loader.ts` for
 * the CLI entry path (`crumb run` etc.). Studio's package's tsconfig rootDir
 * forbids cross-package imports, so we keep two parallel copies. Both share
 * idempotency latches so a process that calls both (Studio launched from a
 * shell that ran `crumb run` first) never re-parses. PR-EnvLoad-Symmetry
 * (2026-05-06) added the CLI-side copy; pre-PR only this one existed and the
 * dispatcher's adapter-health probe (gemini-sdk needs GEMINI_API_KEY) saw an
 * unloaded process.env, silently substituting to claude-local.
 */
// PR-EnvLoaderWalkUp (2026-05-06) — Studio's `cd packages/studio &&
// npx crumb-studio` started with cwd=/packages/studio while `.env.local`
// lived at repo root, silently missed by cwd-only lookup. Walk up to
// the nearest ancestor containing the file (dotenv / Vite convention).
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

export function loadEnvFiles(cwd: string = process.cwd()): { loaded_files: string[] } {
  if (envFilesLoaded) return { loaded_files: [] };
  envFilesLoaded = true;
  const dir = findEnvDir(cwd);
  if (!dir) return { loaded_files: [] };
  const loaded: string[] = [];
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
      // Malformed .env should not crash the doctor — silently skip.
    }
  }
  return { loaded_files: loaded };
}

export async function probeAdapters(): Promise<AdapterStatus[]> {
  loadEnvFiles();
  return Promise.all(ADAPTERS.map(probeOne));
}

async function probeOne(
  a: Omit<AdapterStatus, 'installed' | 'authenticated' | 'version'>,
): Promise<AdapterStatus> {
  // Mock — always available, no probe needed.
  if (a.id === 'mock') {
    return { ...a, installed: true, authenticated: true, plan: 'mock', auth_source: 'mock' };
  }
  // SDK-based adapter (no binary, env var keyed).
  if (!a.binary && a.env_var) {
    // PR-VideoFlow-Round2 — gemini-sdk accepts both GEMINI_API_KEY and
    // GOOGLE_API_KEY (matches gemini-cli's own dual env resolution). Other
    // SDK adapters that may land later use just env_var.
    const primary = process.env[a.env_var];
    const fallback = a.id === 'gemini-sdk' ? process.env.GOOGLE_API_KEY : undefined;
    const key = (primary && primary.length > 0 ? primary : fallback) ?? '';
    const present = key.length > 0;
    return {
      ...a,
      installed: present,
      authenticated: present,
      ...(present ? { plan: 'apikey', auth_source: 'env' as const } : {}),
    };
  }
  // Binary-based adapter — `which <bin>` then best-effort version.
  if (!a.binary) {
    return { ...a, installed: false, authenticated: false };
  }
  const installed = await hasBinary(a.binary);
  if (!installed) return { ...a, installed: false, authenticated: false };
  const version = await tryVersion(a.binary).catch(() => undefined);
  // Auth-detail probe: read keychain / config file. Never spawns the CLI.
  const detail = await probeAuthDetail(a.id);
  return {
    ...a,
    installed: true,
    ...(version ? { version } : {}),
    ...detail,
  };
}

/**
 * Pure-read auth detail per adapter. Reads keychain (claude on macOS) or
 * config file (codex auth.json, gemini-cli oauth_creds.json) without
 * spawning the CLI. Returns the partial AdapterStatus fields.
 */
async function probeAuthDetail(
  id: string,
): Promise<
  Pick<AdapterStatus, 'authenticated' | 'plan' | 'login_expires_at' | 'email' | 'auth_source'>
> {
  switch (id) {
    case 'claude-local':
      return probeClaudeAuth();
    case 'codex-local':
      return probeCodexAuth();
    case 'gemini-cli-local':
      return probeGeminiCliAuth();
    default:
      return { authenticated: null };
  }
}

/**
 * Claude Code: macOS Keychain entry "Claude Code-credentials" holds an OAuth
 * blob with `subscriptionType` (max/pro/free), `rateLimitTier` (granular —
 * "default_claude_max_20x" etc.), and `expiresAt` (epoch ms). On Linux/Win
 * the install layer typically writes ~/.claude/credentials.json with the
 * same JSON shape — we fall back to that.
 */
async function probeClaudeAuth(): Promise<
  Pick<AdapterStatus, 'authenticated' | 'plan' | 'login_expires_at' | 'auth_source'>
> {
  // Linux / Windows / non-keychain fallback first (cheaper).
  const fallbackPath = join(homedir(), '.claude', 'credentials.json');
  if (existsSync(fallbackPath)) {
    try {
      const raw = readFileSync(fallbackPath, 'utf8');
      return parseClaudeOauthBlob(raw, 'config-file');
    } catch {
      // fall through to keychain
    }
  }
  if (platform() !== 'darwin') {
    return { authenticated: null };
  }
  // macOS Keychain — `security find-generic-password -s ... -w` prints just the
  // password (the OAuth JSON blob).
  const blob = await readKeychainPassword('Claude Code-credentials');
  if (!blob) return { authenticated: false };
  return parseClaudeOauthBlob(blob, 'keychain');
}

function parseClaudeOauthBlob(
  raw: string,
  source: 'keychain' | 'config-file',
): Pick<AdapterStatus, 'authenticated' | 'plan' | 'login_expires_at' | 'auth_source'> {
  try {
    const obj = JSON.parse(raw) as {
      claudeAiOauth?: { subscriptionType?: string; expiresAt?: number };
    };
    const oauth = obj.claudeAiOauth;
    if (!oauth) return { authenticated: false };
    const expiresAt = typeof oauth.expiresAt === 'number' ? oauth.expiresAt : 0;
    const live = expiresAt > Date.now();
    return {
      authenticated: live,
      ...(oauth.subscriptionType ? { plan: oauth.subscriptionType } : {}),
      ...(expiresAt ? { login_expires_at: new Date(expiresAt).toISOString() } : {}),
      auth_source: source,
    };
  } catch {
    return { authenticated: false };
  }
}

/**
 * Codex CLI: ~/.codex/auth.json holds `{ auth_mode, OPENAI_API_KEY, tokens.id_token }`.
 * `auth_mode === "apikey"` → API key; `auth_mode === "chatgpt"` → JWT id_token
 * (decode payload for `chatgpt_plan_type`, `email`, `exp`).
 */
function probeCodexAuth(): Pick<
  AdapterStatus,
  'authenticated' | 'plan' | 'login_expires_at' | 'email' | 'auth_source'
> {
  const p = join(homedir(), '.codex', 'auth.json');
  if (!existsSync(p)) return { authenticated: false };
  try {
    const raw = readFileSync(p, 'utf8');
    const obj = JSON.parse(raw) as {
      auth_mode?: string;
      OPENAI_API_KEY?: string | null;
      tokens?: { id_token?: string; access_token?: string; refresh_token?: string };
    };
    if (obj.auth_mode === 'apikey' && obj.OPENAI_API_KEY) {
      return { authenticated: true, plan: 'apikey', auth_source: 'config-file' };
    }
    if (obj.auth_mode === 'chatgpt' && obj.tokens?.id_token) {
      const payload = decodeJwtPayload(obj.tokens.id_token);
      const exp = typeof payload?.exp === 'number' ? payload.exp * 1000 : 0;
      // Codex CLI auto-refreshes the id_token from refresh_token at spawn
      // time. The id_token's `exp` is short (≈ 1 h); we treat the session
      // as authenticated whenever a refresh_token is on disk, even if the
      // id_token has lapsed since the last interactive session — refresh
      // is silent and the spawn will succeed. Plan / email are read from
      // the *last* id_token payload (best-effort; if the user changed
      // plan since last refresh the chip shows stale value until next
      // codex invocation rewrites auth.json).
      const idTokenLive = exp > Date.now();
      const refreshAvailable = !!obj.tokens.refresh_token;
      const auth = (
        payload?.['https://api.openai.com/auth'] as { chatgpt_plan_type?: string } | undefined
      )?.chatgpt_plan_type;
      return {
        authenticated: idTokenLive || refreshAvailable,
        ...(auth ? { plan: auth } : {}),
        ...(typeof payload?.email === 'string' ? { email: payload.email } : {}),
        ...(exp ? { login_expires_at: new Date(exp).toISOString() } : {}),
        auth_source: 'config-file',
      };
    }
    return { authenticated: false };
  } catch {
    return { authenticated: false };
  }
}

/**
 * Gemini CLI: dual auth — Google OAuth (file) OR API key (env). We probe
 * both and prefer whichever the CLI itself would actually use:
 *
 *   1. `GEMINI_API_KEY` / `GOOGLE_API_KEY` env — gemini-cli reads these
 *      directly when present, regardless of OAuth state. Matches the CLI's
 *      env-first resolution. Returns plan='apikey'.
 *   2. `~/.gemini/oauth_creds.json` (or `credentials.json`) — Google OAuth
 *      blob with `expiry_date`. Returns authenticated based on liveness.
 *      Plan tier is NOT exposed in the OAuth blob, so plan stays undefined
 *      (the UI shows just "logged in").
 *   3. `~/.gemini/settings.json` `auth.selectedType` — when neither env
 *      nor OAuth is present, settings.json reveals user *intent* (e.g.
 *      `"gemini-api-key"` — they configured the CLI for API-key auth but
 *      haven't exported the key yet). We return `authenticated: false`
 *      with a hint so the UI can prompt the right next step instead of
 *      a generic "log in".
 *   4. Otherwise → unknown (`authenticated: null`).
 *
 * PR-DropGeminiSdk follow-up: gemini-cli now serves the video research
 * path (was gemini-sdk). The user's API key — if previously set for the
 * SDK adapter — is reused by gemini-cli verbatim, no re-auth needed.
 */
function probeGeminiCliAuth(): Pick<
  AdapterStatus,
  'authenticated' | 'plan' | 'login_expires_at' | 'auth_source'
> {
  // 1. env-first (matches gemini-cli's own resolution order)
  const envKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (envKey && envKey.length > 0) {
    return { authenticated: true, plan: 'apikey', auth_source: 'env' };
  }
  // 2. OAuth blob
  const candidates = [
    join(homedir(), '.gemini', 'oauth_creds.json'),
    join(homedir(), '.gemini', 'credentials.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8');
      const obj = JSON.parse(raw) as { expiry_date?: number; expires_at?: number };
      const exp = obj.expiry_date ?? obj.expires_at ?? 0;
      const live = exp > Date.now();
      return {
        authenticated: live,
        ...(exp ? { login_expires_at: new Date(exp).toISOString() } : {}),
        auth_source: 'config-file',
      };
    } catch {
      // try next candidate
    }
  }
  // 3. settings.json intent — distinguishes "configured but missing key"
  // from "never set up". The CLI writes settings.json on first /auth
  // selection so its presence + selectedType is the user's declared
  // preference, not a default.
  const settingsPath = join(homedir(), '.gemini', 'settings.json');
  if (existsSync(settingsPath)) {
    try {
      const raw = readFileSync(settingsPath, 'utf8');
      const obj = JSON.parse(raw) as { security?: { auth?: { selectedType?: string } } };
      const selected = obj.security?.auth?.selectedType;
      if (selected === 'gemini-api-key') {
        // User picked API-key auth but the env var isn't exported. Mark
        // as not-authenticated so the UI surfaces the install_hint
        // (export GEMINI_API_KEY=...) instead of "log in".
        return { authenticated: false, auth_source: 'config-file' };
      }
    } catch {
      // ignore
    }
  }
  // 4. unknown
  return { authenticated: null };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  const payload = parts[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readKeychainPassword(service: string): Promise<string | null> {
  return new Promise((resolve) => {
    const p = spawn('security', ['find-generic-password', '-s', service, '-w'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        p.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve(null);
    }, 1000);
    p.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
    });
    p.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code === 0 ? out.trim() : null);
    });
    p.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * Cross-platform `which`-equivalent — walks $PATH, checks `fs.access`.
 * `spawn('which', …)` fails on Windows (no `which`); `spawn('where', …)`
 * works there but errors on POSIX. Doing the lookup ourselves removes
 * the platform dependency entirely (the result also matches what Node's
 * `child_process.spawn(name, …)` would resolve when invoking the CLI).
 *
 * Windows: append `.exe` / `.cmd` / `.bat` etc. via `PATHEXT` so the
 * lookup finds `codex.cmd` (npm shim) the same way the OS would.
 */
function hasBinary(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const pathEnv = process.env.PATH ?? '';
    const sep = process.platform === 'win32' ? ';' : ':';
    const dirs = pathEnv.split(sep).filter((d) => d.length > 0);
    const exts =
      process.platform === 'win32'
        ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((e) => e.length > 0)
        : [''];
    let pending = 0;
    let settled = false;
    const settle = (v: boolean) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    if (dirs.length === 0) return settle(false);
    for (const dir of dirs) {
      for (const ext of exts) {
        pending++;
        const candidate = join(dir, name + ext);
        access(candidate, fsConstants.X_OK).then(
          () => settle(true),
          () => {
            pending--;
            if (pending === 0) settle(false);
          },
        );
      }
    }
  });
}

function tryVersion(name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(name, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        p.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error('version timeout'));
    }, VERSION_TIMEOUT_MS);
    p.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
    });
    p.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(out.trim().split('\n')[0] ?? '');
      else reject(new Error(`version exit ${code}`));
    });
    p.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}
