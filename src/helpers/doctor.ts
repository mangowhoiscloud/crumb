/**
 * /crumb doctor — environment readiness check.
 *
 * Inspects:
 *   - ~/.claude/ (Claude Code OAuth)
 *   - ~/.codex/auth.json (Codex CLI ChatGPT login)
 *   - ~/.gemini/auth.json or ~/.config/gcloud/ (Gemini CLI Google AI / ADC)
 *   - playwright browser binary
 *   - htmlhint (built-in regex fallback, always OK)
 *
 * Returns table + recommended preset based on what's available.
 *
 * See [[bagelcode-system-architecture-v0.1]] §3 (auth-manager spec).
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join as joinPath } from 'node:path';
import { spawn } from 'node:child_process';

export interface HostStatus {
  host: string;
  status: 'OK' | 'MISSING' | 'DEGRADED';
  detail: string;
  action_required?: string;
}

export interface DoctorReport {
  hosts: HostStatus[];
  recommended_presets: { preset: string; viable: boolean; reason: string }[];
}

async function tryRun(
  cmd: string,
  args: string[],
  timeoutMs = 2000,
): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    proc.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf-8')));
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout });
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout: '' });
    });
  });
}

async function checkClaude(): Promise<HostStatus> {
  const home = homedir();
  const claudeDir = joinPath(home, '.claude');
  if (!existsSync(claudeDir)) {
    return {
      host: 'Claude Code',
      status: 'MISSING',
      detail: '~/.claude/ 없음',
      action_required: 'npm install -g @anthropic-ai/claude-code && claude auth login',
    };
  }
  const v = await tryRun('claude', ['--version']);
  if (v.exitCode !== 0) {
    return {
      host: 'Claude Code',
      status: 'DEGRADED',
      detail: 'claude CLI 실행 실패',
      action_required: 'claude --version 으로 직접 확인',
    };
  }
  return { host: 'Claude Code', status: 'OK', detail: v.stdout.trim() || 'installed' };
}

async function checkCodex(): Promise<HostStatus> {
  const home = homedir();
  const authPath = joinPath(home, '.codex', 'auth.json');
  if (!existsSync(authPath)) {
    return {
      host: 'Codex CLI',
      status: 'MISSING',
      detail: '~/.codex/auth.json 없음',
      action_required: 'codex login (또는 OPENAI_API_KEY env)',
    };
  }
  const v = await tryRun('codex', ['--version']);
  if (v.exitCode !== 0) {
    return {
      host: 'Codex CLI',
      status: 'DEGRADED',
      detail: 'codex CLI 실행 실패',
      action_required: 'codex --version 으로 직접 확인',
    };
  }
  return { host: 'Codex CLI', status: 'OK', detail: v.stdout.trim() || 'installed' };
}

async function checkGemini(): Promise<HostStatus> {
  const home = homedir();
  const auth = joinPath(home, '.gemini', 'auth.json');
  const adc = joinPath(home, '.config', 'gcloud');
  if (!existsSync(auth) && !existsSync(adc) && !process.env.GEMINI_API_KEY) {
    return {
      host: 'Gemini CLI',
      status: 'MISSING',
      detail: '~/.gemini/ + gcloud ADC + GEMINI_API_KEY 모두 없음',
      action_required: 'gemini login (Google AI Pro/Ultra) 또는 GEMINI_API_KEY env',
    };
  }
  const v = await tryRun('gemini', ['--version']);
  if (v.exitCode !== 0) {
    return {
      host: 'Gemini CLI',
      status: 'DEGRADED',
      detail: 'gemini CLI 실행 실패',
      action_required: 'gemini --version 으로 직접 확인',
    };
  }
  return { host: 'Gemini CLI', status: 'OK', detail: v.stdout.trim() || 'installed' };
}

async function checkPlaywright(): Promise<HostStatus> {
  // v0.3.5 — playwright is now an optionalDependency with auto-postinstall.
  // Detect via npm package presence (not env var) so the doctor reflects
  // ground truth: did `npm install` actually pull the package down?
  // Legacy `PLAYWRIGHT_AVAILABLE=1` still honored as an opt-in override.
  if (process.env.PLAYWRIGHT_AVAILABLE === '1') {
    return { host: 'playwright', status: 'OK', detail: 'PLAYWRIGHT_AVAILABLE=1 (env override)' };
  }
  try {
    const req = (await import('node:module')).createRequire(import.meta.url);
    req.resolve('playwright/package.json');
    return { host: 'playwright', status: 'OK', detail: 'npm package resolvable' };
  } catch {
    return {
      host: 'playwright',
      status: 'MISSING',
      detail: 'npm package not installed (D6 portability skipped)',
      action_required:
        '`npm install` 다시 — playwright 가 optionalDependencies 에 있어 자동 설치됨. 명시적 설치는 `npm i -D playwright`.',
    };
  }
}

async function checkChromiumBinary(): Promise<HostStatus> {
  // qa-check-playwright launches chromium headless. Detect cached binary at
  // the standard playwright cache locations across platforms.
  const { existsSync, readdirSync } = await import('node:fs');
  const { homedir, platform } = await import('node:os');
  const { join } = await import('node:path');
  const macCache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const linuxCache = join(homedir(), '.cache', 'ms-playwright');
  const winCache = join(process.env.LOCALAPPDATA ?? homedir(), 'ms-playwright');
  const envCache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const candidates = [envCache, macCache, linuxCache, winCache].filter((p): p is string => !!p);
  for (const root of candidates) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    if (entries.some((e) => /^chromium(_headless_shell)?(-\d+)?$/.test(e))) {
      return { host: 'chromium binary', status: 'OK', detail: `cached at ${root}` };
    }
  }
  return {
    host: 'chromium binary',
    status: 'MISSING',
    detail: `not found in playwright cache (${platform()})`,
    action_required:
      '`npx playwright install chromium` 또는 `npm install` (postinstall 훅이 자동 설치 시도)',
  };
}

async function checkHtmlhint(): Promise<HostStatus> {
  // qa-check 의 lint 는 자체 regex 사용 — htmlhint dep 불필요
  return { host: 'htmlhint (built-in)', status: 'OK', detail: '자체 regex (4 lint rule)' };
}

/**
 * v0.5 — Crumb Studio readiness. Three observable signals so the user knows
 * `crumb run` will be able to auto-spawn Studio (PR #115):
 *   1. `crumb-studio` binary present at workspace dist or via PATH
 *   2. port 7321 free (or already serving Crumb Studio — both are OK)
 *   3. ~/.crumb/projects/ exists and is watchable (chokidar source)
 */
async function checkStudio(): Promise<HostStatus> {
  const { existsSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { resolve, join } = await import('node:path');
  const { request } = await import('node:http');
  const here = fileURLToPath(import.meta.url);
  // helpers/doctor.ts → walk up to repo root (3 levels: helpers → src → root).
  const repoRoot = resolve(here, '..', '..', '..');
  const dist = resolve(repoRoot, 'packages', 'studio', 'dist', 'cli.js');
  const envBin = process.env.CRUMB_STUDIO_BIN;
  const binPresent = (envBin && existsSync(envBin)) || existsSync(dist);
  if (!binPresent) {
    return {
      host: 'crumb-studio (binary)',
      status: 'MISSING',
      detail: 'dist/cli.js absent — run `npm run build` to enable Studio auto-spawn',
      action_required:
        'cd ' + repoRoot + ' && npm run build (or set CRUMB_STUDIO_BIN to a packaged shim)',
    };
  }

  // Probe :7321 — running Crumb instance (any 2xx/3xx/4xx) or free port both OK.
  const port = Number(process.env.CRUMB_STUDIO_PORT ?? 7321);
  const probe = await new Promise<'running' | 'free' | 'occupied'>((res) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/', method: 'HEAD', timeout: 200 },
      (response) => {
        response.resume();
        const sc = response.statusCode ?? 0;
        // Crumb Studio responds 200 on /; if something else is on this port we
        // surface it so the user can free it before `crumb run`.
        res(sc < 500 ? 'running' : 'occupied');
      },
    );
    req.on('error', () => res('free'));
    req.on('timeout', () => {
      req.destroy();
      res('free');
    });
    req.end();
  });

  // ~/.crumb/projects/ existence — chokidar watch root. (ensureCrumbHome
  // creates it on first `crumb run`, but doctor runs before that, so a missing
  // dir here is only a hint, not a fail.)
  const { homedir } = await import('node:os');
  const projectsDir = join(homedir(), '.crumb', 'projects');
  const projectsPresent = existsSync(projectsDir);

  if (probe === 'occupied') {
    return {
      host: 'crumb-studio (port 7321)',
      status: 'DEGRADED',
      detail: `port ${port} occupied by another process — Studio auto-spawn will fail`,
      action_required: `lsof -i :${port}  →  kill the offender, or set CRUMB_STUDIO_PORT=<free-port>`,
    };
  }

  const detailParts = [
    binPresent ? 'binary OK' : 'binary missing',
    probe === 'running' ? `running at :${port}` : `port ${port} free`,
    projectsPresent ? '~/.crumb/projects ready' : '~/.crumb/projects not yet created',
  ];
  return {
    host: 'crumb-studio (auto-spawn)',
    status: 'OK',
    detail: detailParts.join(' / '),
  };
}

export async function runDoctor(): Promise<DoctorReport> {
  const hosts = await Promise.all([
    checkClaude(),
    checkCodex(),
    checkGemini(),
    checkPlaywright(),
    checkChromiumBinary(),
    checkStudio(),
    checkHtmlhint(),
  ]);
  const claudeOk = hosts[0].status === 'OK';
  const codexOk = hosts[1].status === 'OK';
  const geminiOk = hosts[2].status === 'OK';

  // PR-DropSoloSdk: solo retired (was ambient + claude binary requires).
  // sdk-enterprise also retired pending real SDK adapter implementation.
  // PR-DropCross3Way (2026-05-07): cross-3way preset removed too. The named
  // preset baked builder=codex / verifier=gemini-cli into the default path,
  // which forced quality regression on Claude Code users (Codex's HTML/CSS
  // prior < Opus 4.7's). For "Claude only" environments OR for the broad
  // default case, run without --preset (ambient follows the entry host).
  // Cross-vendor verifier still available via per-actor binding override:
  // `crumb run --bind verifier=gemini-cli:gemini-3.1-pro-preview`.
  const recommended_presets = [
    {
      preset: 'ambient (no --preset)',
      viable: claudeOk || codexOk || geminiOk,
      reason:
        claudeOk || codexOk || geminiOk
          ? '✅ entry host 가 모든 actor 담당 (default 권장). 단일 인증으로 시작 가능.'
          : '❌ 어느 host 도 로그인 안 됨 — mock preset 필요',
    },
    {
      preset: 'video-research',
      viable: claudeOk && geminiOk,
      reason:
        claudeOk && geminiOk
          ? '✅ video evidence 모드 — researcher 만 gemini-cli, 나머지 ambient.'
          : '❌ Claude 또는 Gemini 미로그인',
    },
    {
      preset: 'mock',
      viable: true,
      reason: '✅ 항상 동작 (deterministic, 외부 의존 0)',
    },
  ];

  return { hosts, recommended_presets };
}

export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push('🔍 Crumb 환경 점검');
  lines.push('');
  lines.push('| Host                | Status     | Detail                          |');
  lines.push('|---------------------|------------|---------------------------------|');
  for (const h of report.hosts) {
    const sym = h.status === 'OK' ? '✅ OK' : h.status === 'MISSING' ? '⚠ MISSING' : '⚠ DEGRADED';
    lines.push(
      `| ${h.host.padEnd(19)} | ${sym.padEnd(10)} | ${h.detail.slice(0, 31).padEnd(31)} |`,
    );
  }
  lines.push('');
  for (const h of report.hosts) {
    if (h.action_required) lines.push(`  • ${h.host}: ${h.action_required}`);
  }
  lines.push('');
  lines.push('## 추천 preset (현재 환경 기준)');
  for (const p of report.recommended_presets) {
    lines.push(`  - ${p.preset}  ${p.viable ? '✅' : '❌'}  ${p.reason}`);
  }
  return lines.join('\n');
}
