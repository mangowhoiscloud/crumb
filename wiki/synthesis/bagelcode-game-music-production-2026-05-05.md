---
title: 게임 음악 production-quality path 리서치
date: 2026-05-05
type: synthesis
tags: [audio, music, generation, gemini-sdk-followup, bagelcode-recruitment]
status: decision-pending
---

# 게임 음악 Production-Quality Path — Crumb 적용 리서치

> **요약**: Crumb builder가 현재 Web Audio `createOscillator()` square-wave 합성으로 음악을 생성 (도트 전자음 수준). 평가자 demo + Bagelcode portfolio review에서 production quality를 시연하려면 외부 음악 생성 모델 통합이 필요. **권장 1순위 = Stable Audio 2.5 (BGM) + ElevenLabs Sound Effects v2 (SFX) build-time pre-bake** — 라이선스 클린, 비용 < $0.50/세션, replay 결정성과 envelope 둘 다 살 수 있음. 다만 envelope 변경 + 비용 발생 + 외부 API 결정성 trade-off가 있어 **사용자 결정 필요 영역**.

## 1. 현재 상태

| 영역 | default 동작 | 위치 |
|---|---|---|
| BGM | Web Audio `createOscillator()` 1 lead + `createBuffer()` | `agents/builder.md:126` |
| SFX | jsfxr 4-int seed → `AudioContext.decodeAudioData` | `agents/specialists/game-vibe.md:38, 154, 164` |
| Asset cap | ≤500KB combined audio @ ≤96kbps | `agents/specialists/game-design.md` §1 |
| 라이선스 | jsfxr MIT (cleanest path) | — |

`game-design.md`는 이미 ElevenLabs / Suno v4 / Stable Audio 2.0 / MusicGen / ChipTone를 후보로 *언급은 하지만*, `builder.md` line 126이 "Web Audio synth, no external mp3/ogg"를 default로 강제 → frontier 모델 path는 사실상 dead code.

## 2. 모델 매트릭스 (2026-05)

| 모델 | API 가용 | 인증 | 가격 | 출력 | 라이선스 (게임 상업) | 결정성 | 게임 BGM 적합 |
|---|---|---|---|---|---|---|---|
| **Suno v5/v5.5** | 비공식 wrapper만 (PiAPI/sunoapi.org); Suno 자체는 enterprise tier 직접 API | OAuth 우회 / 3rd-party API key | Pro $10/mo 2.5K credits, Premier $30/mo 10K | mp3, ≤4min, vocal+inst | **불확실** (UMG 소송 진행 중) | seed 비공식, 동일 prompt 재생성 변동 | 품질 1위 (ELO 1293), 4분 vocal 강점, 30초 loop 약점 |
| **Udio** | **다운로드 차단** (UMG 합의, 2025-10~) | — | — | — | 사실상 사용 불가 | — | **제외** |
| **Google Lyria 2 / 3 / RealTime** | Vertex AI GA (`lyria-002:predict`) | GCP service account | Vertex AI Pricing per-clip (단가 미공시) | WAV 48kHz, **30s** (Lyria 2). Lyria 3 Pro 184s + vocals. RealTime stems on/off chunk-based | enterprise 라이선스, 학습 데이터 클린 | seed 미공개 | **stems separation** = 인터랙티브 게임 우위 |
| **Stable Audio 2.5** ★ | Stability API + Replicate + fal + ComfyUI | API key | **Replicate $0.20/track** | WAV/mp3, ≤3min, **<2초 latency** | "fully licensed dataset, commercially safe" (공식) | seed param 있음 | **loop / BPM / bar-length 키워드 명시 지원** — *게임 BGM 1순위* |
| **Meta MusicGen-stereo-melody-large** | HF + audiocraft self-host | 없음 | GPU 인프라 비용 | wav 32kHz, ≤30s | **CC-BY-NC 4.0 → 비상업** | seed 가능 | Bagelcode 포트폴리오는 NC 위반 — **권장 X** |
| **ElevenLabs Music** ★ | 공식 API (paid tier) | API key | **~$0.80/min** | mp3, section-level control | Self-Serve = online/offline OK, "large studio games" Enterprise 필요 — Bagelcode mid-size publisher는 회색 영역 | seed 미공개 | Merlin/Kobalt partner = Suno 대비 합법성 우위 |
| **ElevenLabs Sound Effects v2** ★ | 공식 API (2025-09 출시) | API key | Creator $22/mo 100K credits | mp3 ≤30s 48kHz royalty-free | 유료 plan 전부 commercial OK | — | **SFX 1순위** — text-to-SFX seamless loop 명시 |
| **jsfxr / ChipTone** | 브라우저/JS lib | 없음 | 무료 | 4-int seed → 런타임 합성 | MIT | 100% deterministic | 현재 default — SFX zero-asset 유지 시 최적 |

## 3. 게임 BGM 전용 prompt 구조

게임 BGM은 일반 음악과 3가지가 다름:
1. **Seamless loop** — 8/16/32-bar 끊김 없이 반복
2. **Intro 없이 즉시 hook** — 30~60초 세션 안에 분위기 즉시 전달
3. **Layer 분리** (drums/bass/lead/pad) — 인터랙티브 dynamic mixing

### Stable Audio 2.5 권장 템플릿

```
{genre} {mood}, BPM {N}, key {K} {minor|major},
{instrument_list}, seamless loop, {bars}-bar phrase,
no intro no outro, game background music,
{energy_level} energy, {era_reference}
```

**예시 — 매치-3 60초 콤보 게임**:
```
upbeat chiptune electro-pop, BPM 128, key F# minor,
square-wave lead + sub bass + hi-hat 16ths + claps,
seamless loop, 8-bar phrase, no intro no outro,
game background music, high energy rising tension,
2010s mobile arcade vibe (Candy Crush / Geometry Dash)
```

ElevenLabs Music은 section-level composition API: `intro=0s, hook=0s, loop=24s` 식으로 명시 가능. Lyria RealTime은 `stems on/off`로 빌드 시점에 drums-only / no-drums 두 버전 생성 → 게임 내 콤보 단계에 따라 layer in/out.

## 4. 2026 shipping 사례 (현실 체크)

| 게임 | 음악 출처 | AI 사용? |
|---|---|---|
| **Balatro** (LocalThunk, 2024) | LouisF / Luis Clemente, Fiverr 외주, 5트랙 7/4박자 | ❌ 인간 작곡가 |
| **Vampire Survivors** (poncle) | Daniele Zandara + Filippo Vicarelli + Will Davies. 처음엔 "simple digital software", 흥행 후 Budapest Art Orchestra 56인 재녹음 | ❌ 인간 + 오케스트라 |
| **Buckshot Roulette** (Mike Klubnika, 2023) | 개발자 본인 (Vol I) + Alex Peipman (Vol II) | ❌ 1인 개발자 self |
| **Business Tycoon** (mobile) | ElevenLabs Music **4 트랙 $3.20** 총비용, "thousands of hours of player listening" — ElevenLabs 직접 인용 case study | ✅ AI BGM |
| AAA mobile (Genshin / Diablo Immortal) | HoYoMix / Walter Mair 등 인하우스+오케스트라 | ❌ |

**의미**: 메이저 인디 3개는 모두 인간 작곡 — AI music이 *유일한 프로덕션 표준*은 아님. 단, **mobile 캐주얼 (Bagelcode 도메인)** 에서는 ElevenLabs Music이 실제 shipping case study로 인용되는 유일한 frontier 도구. Bagelcode 한국 캐주얼 publisher 사례는 공개 자료 없음 — 평가자에게 "Bagelcode 환경에서 mid-tier mobile 캐주얼 게임 BGM 외주를 AI로 대체 가능"을 demo로 보이는 것이 angle.

## 5. Crumb 적용 권장 — 3-Tier

### Tier 0 — Free / local-only (현재 default 유지)
- BGM: Web Audio square-wave + jsfxr seeds
- SFX: jsfxr 4-int seed, AudioManager.js에 직접 embed
- 비용: $0, asset 0KB, 100% deterministic
- 한계: "도트 전자음악" — 평가자 가산점 X

### Tier 1 — Mid-tier API ★ 권장
- BGM: **Stable Audio 2.5 via Replicate** ($0.20/track, <2s 생성, seed 지원, loop keyword, "fully licensed")
- SFX: **ElevenLabs Sound Effects v2** (≤30s, 48kHz, royalty-free, Creator $22/mo)
- 비용: 세션당 BGM 1트랙 + SFX 4개 ≈ **$0.20 + $22/mo amortized**
- asset: mp3 96kbps stereo 30초 loop ≈ 360KB + SFX 4×~30KB ≈ 480KB → **현 envelope ≤500KB 안에서 빠듯하게 fit**
- replay 결정성: 외부 API non-deterministic → `kind=artifact.created` sha256 캡처 + replay는 캐시된 mp3 재사용 (regenerate 안 함)

### Tier 2 — Premium
- BGM: **ElevenLabs Music** ($0.80/min) — Merlin/Kobalt partner = legal risk 가장 낮음
- 또는 **Lyria 2 + RealTime stems** (Vertex AI) — 인터랙티브 dynamic mixing 데모 강점
- 비용: 세션당 ~$1.00, GCP/ElevenLabs Enterprise 인증 필요

### Best-fit 1개 path

**Tier 1 (Stable Audio 2.5 + ElevenLabs SFX) — Bagelcode 평가에 최적**:
- Stability AI 공식 "fully licensed dataset, commercially safe" → 평가자 라이선스 질문 시 답 가능
- $0.20/세션 = subscription-first 정책과 충돌 적음 (사용자 옵션으로 두면 됨)
- Replicate API 표준 = 한 줄 fetch + seed 파라미터 → 결정성 절반 회복
- ElevenLabs SFX v2의 seamless loop + 30s + royalty-free는 게임 SFX에 정확히 맞춤

## 6. Minimum integration sketch (~80 LOC)

**원칙**: builder는 손대지 않음. 별도 actor 신설보다 **`src/dispatcher/` effect 추가**가 최소 변경.

1. **envelope 변경** (`agents/specialists/game-design.md`):
   - §1: ≤500KB → **≤1.0MB combined audio** (BGM mp3 ≤500KB + SFX 합 ≤200KB)
   - §1.4 (신설): `audio_provider` enum: `none` (default, current jsfxr only) / `stable-audio-2.5` / `elevenlabs-music` / `elevenlabs-sfx`
   - §3 (신설 schema): `kind=audio.generated` body = `{provider, prompt, seed, duration_s, sha256, bytes}`

2. **신규 effect** (`src/dispatcher/audio-runner.ts`, ~60 LOC):
   - reducer가 `kind=spec` body의 `audio_provider != 'none'`일 때 `effect{type:'audio_generate', prompt, seed}` emit
   - dispatcher는 Replicate API key 환경변수로 fetch → mp3 byte → `sessions/<id>/agent-workspace/builder/artifacts/game/assets/bgm.mp3` 쓰기 → `kind=audio.generated` emit
   - sha256 계산 → `kind=artifact.created`도 같이 emit (anti-deception 추적)
   - **builder.md 변경 X** — builder는 단순히 `assets/bgm.mp3`가 있으면 `<audio>` 또는 Phaser sound manager로 로드 (envelope §1 "no external URLs" 유지: 이미 build-time에 다운받아 asset로 묶임)

3. **preset 추가** (`.crumb/presets/audio-stable.toml`, ~10 LOC):
   - actor 바인딩은 그대로, `audio.provider="stable-audio-2.5"` + `audio.api_key_env="REPLICATE_API_TOKEN"` 만 추가
   - mock preset은 `audio.provider="none"` 강제 (CI 결정성 유지)

4. **replay 결정성**:
   - replay 시 `audio-runner.ts`는 `sessions/<id>/agent-workspace/builder/artifacts/game/assets/*.mp3` 존재 + sha256 일치 시 **regenerate 건너뛰기**
   - 이 캐시 hit 검증으로 "외부 API non-deterministic" 문제 우회
   - 새 환경에서 replay 시도 시 `replay --regenerate-audio` 플래그로 명시적 재생성 (sha256 mismatch는 anti-deception 위반으로 막음)

5. **anti-deception 보강** (`validator/anti-deception.ts`):
   - `kind=audio.generated`가 있는데 같은 ULID 이전에 `kind=artifact.created`(sha256 동일)가 없으면 reject
   - LLM 액터가 임의로 `audio.generated` forge 못하게 — `audio-runner.ts` (system actor만) 발행 강제

**총 변경**: dispatcher 신규 파일 1 (~60 LOC) + game-design.md envelope §1 두 줄 + preset 신규 1 + anti-deception.ts 룰 1개 = **~80 LOC**. builder.md / planner-lead.md / verifier.md 손 안 댐.

## 7. 결정 권장 (사용자 confirm 필요 영역)

| 항목 | 현재 default | 권장 변경 | 결정 필요 이유 |
|---|---|---|---|
| Envelope ≤500KB audio | 유지 | ≤1.0MB | mobile 평가자 PWA 5MB 한도 안에서 추가 500KB는 OK. 평가자 hardware 정책에 따라 결정 |
| BGM 합성 방식 | Web Audio square-wave (default) | `audio_provider` opt-in, default 유지 | 비용 발생 + Replicate API key 환경 의존 → 사용자가 켜야 함 |
| Replay 결정성 | 100% (오프라인) | sha256 캐시 검증으로 deterministic 보장 | "동일 prompt+seed로 재현"은 Stable Audio도 100% 보장 안 함 — 캐시 우선 정책으로 우회 |
| 라이선스 | jsfxr MIT (clean) | Stable Audio 2.5 "commercially safe" / ElevenLabs SFX royalty-free | Bagelcode 평가자 라이선스 질문 시 답변 가능해야 — Suno/MusicGen 회피 |
| 평가자 demo 효과 | 낮음 (도트 전자음악) | 높음 (mobile-quality BGM) | "프로덕션 음악 레벨" 자체가 목표 |

**음악 path는 사용자 결정 후 작은 PR 1개** (envelope 변경 + audio-runner effect + 1 preset)로 시작하기 좋음. 권장 우선순위:
1. Stable Audio 2.5 BGM 옵션 추가
2. ElevenLabs SFX v2 옵션
3. Lyria RealTime stems는 v0.4+ 향후 인터랙티브 게임 기능 도입 시점에 검토

## 8. 출처

**Suno**: [pricing](https://suno.com/pricing) / [API docs](https://docs.sunoapi.org/) / [Suno V5 PiAPI](https://piapi.ai/suno-v5)
**Vertex Lyria**: [model ref](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/lyria/lyria-002) / [DeepMind Lyria](https://deepmind.google/models/lyria/) / [Magenta RealTime](https://magenta.withgoogle.com/lyria-realtime) / [arXiv 2508.04651](https://arxiv.org/html/2508.04651v1)
**Stability**: [Stable Audio 2.5 announcement](https://stability.ai/news-updates/stability-ai-introduces-stable-audio-25-the-first-audio-model-built-for-enterprise-sound-production-at-scale) / [Replicate](https://replicate.com/stability-ai/stable-audio-2.5) / [prompt guide](https://openmusicprompt.com/blog/stable-audio-2-5-prompt-guide) / [ComfyUI integration](https://blog.comfy.org/p/stable-audio-25-is-now-in-comfyui)
**ElevenLabs**: [Music API](https://elevenlabs.io/music-api) / [Sound Effects](https://elevenlabs.io/sound-effects) / [TechCrunch 2026-04-02](https://techcrunch.com/2026/04/02/elevenlabs-releases-a-new-ai-powered-music-generation-app/) / [pricing](https://elevenlabs.io/pricing)
**Open**: [MusicGen HF](https://huggingface.co/facebook/musicgen-stereo-melody-large) (CC-BY-NC) / [jsfxr](https://github.com/chr15m/jsfxr) / [ChipTone](https://sfbgames.itch.io/chiptone)
**Sites**: [Udio 2026 status](https://www.soundverse.ai/blog/article/is-udio-free-understanding-udios-pricing-and-access-options-0931) / [Suno vs Udio vs ElevenLabs 2026](https://fullstackcreators.com/ai-music-generation-in-2026-every-tool-ranked-honestly/)
**사례**: [Balatro Music](https://balatrowiki.org/w/Music) / [Vampire Survivors orchestra](https://gonintendo.com/contents/25796-vampire-survivors-videos-showcase-the-orchestral-soundtrack-recording) / [Buckshot Roulette OST devlog](https://mikeklubnika.itch.io/buckshot-roulette/devlog/657400/original-soundtrack)
