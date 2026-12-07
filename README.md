# Crumb

<p align="center">
  <img src="docs/assets/crumb-logo.png" alt="Crumb 로고" width="520">
</p>

**Crumb**는 캐주얼 게임 프로토타이핑을 위한 멀티 에이전트 스튜디오 하네스입니다. 한 줄 피치를 입력하면 여러 AI 코딩 에이전트(Claude Code, Codex, Gemini CLI)가 Planner, Researcher, Builder, 결정론 QA, Verifier 순서로 협업합니다. 모든 실행 단계는 `transcript.jsonl` 한 줄로 기록되어 라이브 Studio에서 관찰, 개입, 재현할 수 있습니다.

[![CI](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml/badge.svg)](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

English: [README.eng.md](./README.eng.md)

[![Crumb + Crumb Studio 개발 과정과 라이브 시연](https://img.youtube.com/vi/WbGNpE9TClI/maxresdefault.jpg)](https://youtu.be/WbGNpE9TClI)

[YouTube 시연 영상 보기](https://youtu.be/WbGNpE9TClI)

---

## 빠른 시작 (인증 없이 1초 스모크)

Node 18 이상(macOS, Linux, Windows, WSL2)이 필요합니다. 전역 심링크 없이 클론 폴더에서 `npx`로 실행합니다.

> npm 레지스트리의 `crumb` 패키지는 무관한 다른 프로젝트입니다. `npm i -g crumb` 대신 이 저장소를 클론해 사용하세요.

```bash
git clone https://github.com/mangowhoiscloud/crumb.git && cd crumb
npm run setup
```

`npm run setup`은 의존성 설치(Playwright Chromium 사전 캐시 포함), 루트·`@crumb/studio` 빌드, `crumb doctor` 환경 점검을 한 번에 수행합니다. Chromium 다운로드를 건너뛰려면 `CRUMB_SKIP_PLAYWRIGHT_INSTALL=1 npm run setup`을 실행합니다.

```bash
# 인증 없이 결정론 스모크 실행 (약 1초, 26-event transcript + PASS)
npx crumb run --goal "60-second match-3 with combo bonus" --adapter mock --idle-timeout 5000

# 동일 세션 상태 재현
npx crumb replay <session-id>

# 라이브 Studio 실행 (http://127.0.0.1:7321/)
npx crumb-studio
```

### 실 에이전트 실행

사용할 제공자(`claude login`, `codex login`, `gemini login`)를 인증한 뒤 원하는 작업 폴더에서 실행합니다.

```bash
mkdir -p ~/projects/match3 && cd ~/projects/match3
npx --prefix /path/to/crumb crumb init --pin --label "match3"
npx --prefix /path/to/crumb crumb run --goal "60-second match-3 with combo bonus"

# 산출물 버전 동결 및 외부 폴더 복사
npx --prefix /path/to/crumb crumb release <session-ulid> --as v1 --label "demo"
npx --prefix /path/to/crumb crumb copy-artifacts v1 --to ./demo
```

Claude Code 안에서는 `.claude/skills/crumb/SKILL.md`를 통해 `/crumb <게임 설명>`으로 바로 실행할 수 있습니다.

---

## 아키텍처 (v0.4)

<p align="center">
  <img src="docs/assets/architecture-pipeline.png" alt="Crumb v0.4 파이프라인 아키텍처" width="100%">
</p>

- **실행 흐름**: `user` → `coordinator` → `planner-lead` (`spec`) → `researcher` (`evidence`) → `planner-lead` (`synth`) → `builder` (`build`) → 결정론 `qa_check` → `verifier` (CourtEval 4단계) → `validator` (`audit`) → `done`.
- **롤백 경로**: `verifier`의 Critical 판정 또는 `validator`의 감사 실패 시 `planner-lead` 재명세 단계로 되돌립니다.
- **프로토콜·단일 진실원**: 모든 메시지, 도구 호출, 산출물, 사용자 개입, QA 결과, 채점 점수는 `35 kind × 11 field × 13 step × 8 actor` JSONL 로그(`transcript.jsonl`)에 기록합니다. Reducer만 상태를 갱신합니다.
- **3계층 채점 (D1–D6)**: `reducer-auto`(D4 및 D3/D5 자동 항목), `qa-check-effect`(D2/D6, HTML lint + Playwright 헤드리스 스모크), `verifier-llm`(D1 및 D3/D5 LLM 항목)을 분리해 출처 칩을 표시합니다.
- **편향·격리 가드**: Verifier는 별도 `judge-input.jsonl` 번들로 입력을 격리하며, 동일 제공자 검증(`cross_provider=false`) 시 D1에 `-0.5` 자기 편향 할인을 적용합니다.

### Preset과 모델 바인딩

액터별 `(harness × provider × model)` 선택은 사용자가 제어합니다. `npx crumb doctor`로 현재 환경에서 실행 가능한 조합을 확인합니다.

| Preset / 옵션 | 바인딩 | 용도 |
|---|---|---|
| 기본값 (ambient) | 모든 액터가 실행 호스트 기본 모델 사용 | 단일 인증 환경의 권장 기본값 |
| `--preset video-research` | `researcher=gemini-sdk`, 나머지 ambient | 게임플레이 영상 참고가 핵심인 경우 |
| `--preset mock` | 모든 액터가 `mock` 어댑터 사용 | CI, 무인증 스모크, 결정론 재현 |
| `--bind verifier=gemini-cli:gemini-3.1-pro-preview` | Verifier만 다른 제공자로 지정 | 교차 벤더 검증으로 자기 편향 완화 |

---

## 라이브 Studio와 사용자 개입

`npx crumb-studio`는 로컬 전용(`127.0.0.1:7321`) Node HTTP + SSE 서버를 띄웁니다. 헤드리스 환경에서는 `--no-open`, 포트 변경은 `--port 8080`, 외부 바인드는 `--bind 0.0.0.0`을 씁니다.

- **관찰 화면**: 프로젝트별 세션 사이드바, D1–D6 스코어카드, 9-actor DAG Pipeline, 액터별 실시간 `spawn-*.log` tail, sandboxed iframe 게임 미리보기(`Output`), `Live execution feed`, 이벤트 상세 패널.
- **개입 문법** (Studio 슬래시 바와 `inbox.txt` 공통):
  - `/approve`, `/veto <reason>`: Verifier 판정 승인 또는 거부 후 재빌드
  - `/pause [@<actor>]`, `/resume [@<actor>]`: 전체 또는 특정 액터 일시 정지·재개
  - `/goto <actor>`, `/redo`, `/swap <actor>=<adapter>`, `/append [@<actor>] <text>`, `/reset-circuit <actor|all>`
  - `/note <text>`, `@<actor> <body>`, 일반 텍스트: `transcript.jsonl`에 기록해 다음 spawn에 반영
- **환경 변수**: `CRUMB_HOME`(기본 `~/.crumb` 변경), `CRUMB_POLL=1`(WSL2/Docker/NFS 폴링 강제), `CRUMB_NO_OPEN=1`.

---

## 주요 CLI와 라이프사이클

| 명령 | 동작 |
|---|---|
| `npx crumb run --goal "<피치>" [--preset ...] [--adapter ...]` | 새 세션 실행 |
| `npx crumb ls` / `status <ulid>` / `replay <ulid>` / `resume <ulid>` | 세션 목록, 상태·점수 확인, 결정론 재실행, 중단 재개 |
| `npx crumb doctor` / `debug <ulid>` / `explain <kind>` | 환경 점검, F1–F7 라우팅 진단, 이벤트 스키마 조회 |
| `npx crumb export <ulid> [--format ...]` | OTel GenAI, Anthropic, `chrome://tracing` 내보내기 |
| `npx crumb release <ulid> --as vN` / `copy-artifacts vN --to <dir>` | 산출물 스냅샷 동결 및 외부 디렉터리 복사 |
| `npm run update` / `reset` / `uninstall` | fast-forward 갱신, `dist/`+`node_modules/` 초기화, 제거(`-- --purge-data`, `-- --purge-browsers`) |

---

## 구현 상태와 한계

- **구현·검증 완료**: 스키마 v0.1(`35 kind × 11 field`), 순수 Reducer(회로 차단·롤백·`user.veto`, vitest), `claude-local`/`codex-local`/`gemini-local`/`mock` 어댑터, 결정론 `qa_check`(htmlhint + Playwright), Preset 로더, CLI·Studio·Claude Code Skill, OTel/Chrome 트레이스 내보내기, Node 18/20/22 CI.
- **진행 중·미완료**: 3개 실 호스트 어댑터 동시 환경 전파 E2E, `flock` 기반 라이브 `crumb resume` 보강, `localhost:8765` MCP 팬인, `--strict-cross-provider` 강제 교차 조립.

---

## 문서

- [AGENTS.md](./AGENTS.md): 저장소 작업 규칙과 불변 조건
- [protocol/schema.md](./protocol/schema.md) · [message.schema.json](./protocol/schemas/message.schema.json): Transcript 스키마 명세
- [agents/_event-protocol.md](./agents/_event-protocol.md): 서브프로세스 이벤트 기록 규약
- [.claude/skills/crumb/SKILL.md](./.claude/skills/crumb/SKILL.md) · [.crumb/presets/](./.crumb/presets/): 호스트 진입점과 Preset 정의
- [wiki/](./wiki/): 설계 근거와 결정 기록 ([v0.4 아키텍처](./wiki/concepts/bagelcode-system-architecture-v0.4.md), [v0.1 스펙](./wiki/concepts/bagelcode-system-architecture-v0.1.md), [Verifier 격리 매트릭스](./wiki/concepts/bagelcode-verifier-isolation-matrix.md), [핵심 근거 요약](./wiki/synthesis/bagelcode-frontier-rationale-5-claims.md))

## License

MIT
