/**
 * /crumb config <자연어> — preset 추천 helper.
 *
 * Crumb 추천만 제시, 사용자 선택. 강제 X.
 * See [[bagelcode-system-architecture-v0.1]] §12 (자연어 보조 장치).
 */

import { listPresets } from '../dispatcher/preset-loader.js';

export interface ConfigRecommendation {
  recommended: string;
  reason: string;
  alternatives: { preset: string; when: string }[];
}

// PR-DropSoloSdk: solo + sdk-enterprise presets retired. solo was a thin
// label over ambient (no real binding distinction); sdk-enterprise had no
// dedicated SDK adapter implementation (anthropic-sdk / openai-sdk /
// google-sdk harness values just rebound to *-local CLI subprocesses).
// Users who previously used `solo` should run without --preset (ambient
// follows the entry host).
const KEYWORDS: Array<{ patterns: RegExp[]; preset: string; reason: string }> = [
  {
    patterns: [/mock/i, /테스트/, /ci/i, /demo/i, /오프라인/i, /도구.*없/, /미설치/],
    preset: 'mock',
    reason: 'deterministic CI / 평가자 어느 도구도 미설치 시 fallback. README 동작 보장.',
  },
  {
    patterns: [/cross/i, /3.*에이전트/, /codex.*gemini/i, /다양한/, /동시/, /협업/, /default/i],
    preset: 'bagelcode-cross-3way',
    reason: '메일 verbatim 정조준. builder=Codex / verifier=Gemini cross-vendor 협업.',
  },
  {
    patterns: [/video/i, /youtube/i, /비디오/, /영상/, /multimodal/i, /멀티모달/],
    preset: 'bagelcode-video-research',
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
      const alternatives = listPresets(projectRoot)
        .filter((p) => p !== rule.preset)
        .map((p) => ({ preset: p, when: alternativeWhen(p) }));
      return { recommended: rule.preset, reason: rule.reason, alternatives };
    }
  }

  // Default fallback when no keyword matches
  const alternatives = listPresets(projectRoot)
    .filter((p) => p !== 'bagelcode-cross-3way')
    .map((p) => ({ preset: p, when: alternativeWhen(p) }));

  return {
    recommended: 'bagelcode-cross-3way',
    reason:
      '키워드 매칭 안 됨 → default 추천. 메일 verbatim 정조준 (Claude Code + Codex + Gemini 3 에이전트).',
    alternatives,
  };
}

function alternativeWhen(preset: string): string {
  switch (preset) {
    case 'mock':
      return 'CI / deterministic demo / 어느 도구도 미설치 시';
    case 'bagelcode-cross-3way':
      return '3 에이전트 모두 사용 (default)';
    case 'bagelcode-video-research':
      return 'video evidence 가 핵심 input + 1-provider 환경';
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
  lines.push(`적용: --preset ${rec.recommended}`);
  return lines.join('\n');
}
