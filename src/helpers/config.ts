/**
 * /crumb config <자연어> — preset 추천 helper.
 *
 * Crumb 추천만 제시, 사용자 선택. 강제 X.
 * See [[bagelcode-system-architecture-v0.1]] §12 (자연어 보조 장치).
 */

import { listPresets } from '../dispatcher/preset-loader.js';

/**
 * Sentinel for "no preset — run ambient (entry host follows)". Surfaced to
 * the user as `ambient` in CLI / Studio recommendations so they understand
 * the recommendation is "omit --preset" rather than "type a preset name".
 * preset-loader treats undefined / missing --preset as ambient — this
 * sentinel only lives in the recommendation surface.
 */
export const AMBIENT_SENTINEL = 'ambient';

export interface ConfigRecommendation {
  recommended: string;
  reason: string;
  alternatives: { preset: string; when: string }[];
}

// PR-DropSoloSdk: solo + sdk-enterprise presets retired (thin labels over
// ambient with no real binding distinction; sdk-enterprise had no dedicated
// adapter — harness values rebound to *-local CLI subprocesses).
// PR-DropCross3Way (2026-05-07): cross-3way removed. The named preset baked
// in builder=codex + verifier=gemini-cli, which forced quality-loss for
// users on Claude Code with Opus available — the entry-host's stronger
// HTML/CSS prior was being overridden by Codex for every build. Without
// cross-3way the only "default" path is ambient (entry host follows for
// every actor), which puts Opus 4.7 on the builder slot for Claude Code
// users — a flat overall-quality lift, no genre branching needed. Users
// who genuinely need 3-vendor cross-assemble can still bind per-actor via
// .crumb/config.toml or `--bind <actor>=<harness>:<model>` flags.
const KEYWORDS: Array<{ patterns: RegExp[]; preset: string; reason: string }> = [
  {
    patterns: [/mock/i, /테스트/, /ci/i, /demo/i, /오프라인/i, /도구.*없/, /미설치/],
    preset: 'mock',
    reason: 'deterministic CI / 평가자 어느 도구도 미설치 시 fallback. README 동작 보장.',
  },
  {
    patterns: [/video/i, /youtube/i, /비디오/, /영상/, /multimodal/i, /멀티모달/],
    preset: 'video-research',
    reason: 'video evidence 가 dominant input. researcher 만 gemini-cli 로 명시 binding.',
  },
];

export function recommendPreset(
  naturalLanguage: string,
  projectRoot: string = process.cwd(),
): ConfigRecommendation {
  const lower = naturalLanguage.toLowerCase();

  for (const rule of KEYWORDS) {
    if (rule.patterns.some((p) => p.test(lower))) {
      const alternatives = [
        ...listPresets(projectRoot)
          .filter((p) => p !== rule.preset)
          .map((p) => ({ preset: p, when: alternativeWhen(p) })),
        rule.preset === AMBIENT_SENTINEL
          ? null
          : { preset: AMBIENT_SENTINEL, when: alternativeWhen(AMBIENT_SENTINEL) },
      ].filter((x): x is { preset: string; when: string } => x !== null);
      return { recommended: rule.preset, reason: rule.reason, alternatives };
    }
  }

  // Default fallback when no keyword matches → recommend ambient. Entry
  // host (Claude Code by default, but any of the 4 hosts) handles every
  // actor, so the user gets the best model their environment offers
  // without paying the multi-CLI auth cost up front.
  const alternatives = listPresets(projectRoot).map((p) => ({
    preset: p,
    when: alternativeWhen(p),
  }));

  return {
    recommended: AMBIENT_SENTINEL,
    reason:
      '키워드 매칭 안 됨 → ambient 추천. entry host (Claude Code / Codex / Gemini CLI 중 하나) 가 모든 actor 를 담당. 단일 인증으로 시작하기 가장 간단한 default.',
    alternatives,
  };
}

function alternativeWhen(preset: string): string {
  switch (preset) {
    case AMBIENT_SENTINEL:
      return 'entry host 가 모든 actor 처리 (default 권장)';
    case 'mock':
      return 'CI / deterministic demo / 어느 도구도 미설치 시';
    case 'video-research':
      return 'video evidence 가 핵심 input + researcher 만 gemini-cli 강제';
    default:
      return '';
  }
}

/** Format recommendation as human-readable text + emit kind=note body. */
export function formatRecommendation(rec: ConfigRecommendation): string {
  const lines = [`추천 preset: ${rec.recommended}`, `근거: ${rec.reason}`, '', '대안:'];
  for (const alt of rec.alternatives) {
    lines.push(`  - ${alt.preset}: ${alt.when}`);
  }
  lines.push('');
  if (rec.recommended === AMBIENT_SENTINEL) {
    lines.push('적용: --preset 없이 실행 (entry host follows)');
  } else {
    lines.push(`적용: --preset ${rec.recommended}`);
  }
  return lines.join('\n');
}
