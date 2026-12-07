# Crumb

<p align="center">
  <img src="docs/assets/crumb-logo.png" alt="Crumb logo" width="520">
</p>

**Crumb** is a multi-agent studio harness for casual game prototyping. You provide a one-line pitch, and AI coding agents (Claude Code, Codex, Gemini CLI) collaborate across Planner, Researcher, Builder, deterministic QA, and Verifier stages. Every event writes to `transcript.jsonl`, so you can observe, steer, and replay runs in the live Studio.

[![CI](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml/badge.svg)](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

한국어: [README.md](./README.md)

[![Crumb + Crumb Studio development walkthrough and live demo](https://img.youtube.com/vi/WbGNpE9TClI/maxresdefault.jpg)](https://youtu.be/WbGNpE9TClI)

[Watch on YouTube](https://youtu.be/WbGNpE9TClI)

---

## Quickstart (zero auth, ~1 second)

Crumb requires **Node 18+** on macOS, Linux, Windows, or WSL2. Run workspace binaries through `npx` without global symlinks.

> The `crumb` package on npm is an unrelated project. Clone this repository instead of running `npm i -g crumb`.

```bash
git clone https://github.com/mangowhoiscloud/crumb.git && cd crumb
npm run setup
```

`npm run setup` installs dependencies (including Playwright Chromium cache), builds the root and `@crumb/studio` packages, and runs `crumb doctor`. Set `CRUMB_SKIP_PLAYWRIGHT_INSTALL=1 npm run setup` to skip the Chromium download in CI or air-gapped environments.

```bash
# Deterministic mock smoke run (no auth, ~1s, 26-event transcript + PASS)
npx crumb run --goal "60-second match-3 with combo bonus" --adapter mock --idle-timeout 5000

# Replay the same session state deterministically
npx crumb replay <session-id>

# Launch live Studio at http://127.0.0.1:7321/
npx crumb-studio
```

### Run with live coding agents

Sign in to the providers you want to use (`claude login`, `codex login`, or `gemini login`), then run from any project directory:

```bash
mkdir -p ~/projects/match3 && cd ~/projects/match3
npx --prefix /path/to/crumb crumb init --pin --label "match3"
npx --prefix /path/to/crumb crumb run --goal "60-second match-3 with combo bonus"

# Freeze a release milestone and copy artifacts out
npx --prefix /path/to/crumb crumb release <session-ulid> --as v1 --label "demo"
npx --prefix /path/to/crumb crumb copy-artifacts v1 --to ./demo
```

Inside Claude Code, invoke `/crumb <goal>` via `.claude/skills/crumb/SKILL.md`.

---

## Architecture (v0.4)

<p align="center">
  <img src="docs/assets/architecture-pipeline.png" alt="Crumb v0.4 pipeline architecture" width="100%">
</p>

- **Pipeline flow**: `user` -> `coordinator` -> `planner-lead` (`spec`) -> `researcher` (`evidence`) -> `planner-lead` (`synth`) -> `builder` (`build`) -> deterministic `qa_check` -> `verifier` (CourtEval 4-step) -> `validator` (`audit`) -> `done`.
- **Rollback paths**: A Critical verifier finding or validator audit failure routes back to `planner-lead` for re-specification.
- **Single source of truth**: All messages, tool calls, artifacts, user interventions, QA checks, and scores append to `transcript.jsonl` (`35 kind x 11 field x 13 step x 8 actor`). Only the reducer updates state.
- **3-layer scoring (D1-D6)**: Separates `reducer-auto` (D4 and automatic parts of D3/D5), `qa-check-effect` (D2/D6 via HTML lint and Playwright headless smoke), and `verifier-llm` (D1 and LLM parts of D3/D5) with explicit source chips.
- **Isolation and bias guards**: The verifier reads an isolated `judge-input.jsonl` bundle. When `cross_provider=false`, D1 receives a `-0.5` self-bias discount.

### Presets and per-actor bindings

Users control every `(harness x provider x model)` binding. Run `npx crumb doctor` to check available adapters on your machine.

| Preset / Flag | Binding | Use case |
|---|---|---|
| Default (ambient) | All actors inherit the entry host default model | Recommended default for single-provider setups |
| `--preset video-research` | `researcher=gemini-sdk`, remaining actors ambient | Sessions that analyze gameplay video input |
| `--preset mock` | All actors use the mock adapter | CI, zero-auth smoke checks, deterministic replay |
| `--bind verifier=gemini-cli:gemini-3.1-pro-preview` | Bind only the verifier to a second provider | Cross-vendor grading to reduce self-bias |

---

## Live Studio and User Intervention

`npx crumb-studio` starts a local Node HTTP + SSE server bound to `127.0.0.1:7321`. Use `--no-open` for headless or SSH runs, `--port 8080` to change ports, and `--bind 0.0.0.0` to expose on LAN.

- **Views**: Project sidebar, D1-D6 scorecard strip, interactive 9-actor Pipeline DAG, per-actor live `spawn-*.log` tail, sandboxed iframe game preview (`Output`), `Live execution feed`, and event detail rail.
- **Intervention grammar** (shared by the Studio slash bar and headless `inbox.txt`):
  - `/approve`, `/veto <reason>`: Accept a `PARTIAL` verdict or reject and trigger a rebuild.
  - `/pause [@<actor>]`, `/resume [@<actor>]`: Pause or resume globally or for one actor.
  - `/goto <actor>`, `/redo`, `/swap <actor>=<adapter>`, `/append [@<actor>] <text>`, `/reset-circuit <actor|all>`.
  - `/note <text>`, `@<actor> <body>`, or plain text: Appends to `transcript.jsonl` for subsequent actor spawns.
- **Environment variables**: `CRUMB_HOME` (override `~/.crumb`), `CRUMB_POLL=1` (force polling on WSL2/Docker/NFS), `CRUMB_NO_OPEN=1`.

---

## Key CLI and Lifecycle Scripts

| Command | Action |
|---|---|
| `npx crumb run --goal "<pitch>" [--preset ...] [--adapter ...]` | Start a new session |
| `npx crumb ls` / `status <ulid>` / `replay <ulid>` / `resume <ulid>` | List sessions, inspect scores, replay deterministically, resume |
| `npx crumb doctor` / `debug <ulid>` / `explain <kind>` | Probe environment, diagnose F1-F7 routing faults, look up schema |
| `npx crumb export <ulid> [--format ...]` | Export OTel GenAI, Anthropic, or `chrome://tracing` traces |
| `npx crumb release <ulid> --as vN` / `copy-artifacts vN --to <dir>` | Freeze artifacts into an immutable milestone and copy out |
| `npm run update` / `reset` / `uninstall` | Fast-forward update, clean `dist/`+`node_modules/`, uninstall (`-- --purge-data`, `-- --purge-browsers`) |

---

## Status and Limits

- **Verified**: Schema v0.1 (`35 kind x 11 field`), pure reducer with circuit breaker and rollback (`vitest`), `claude-local`/`codex-local`/`gemini-local`/`mock` adapters, deterministic `qa_check` (htmlhint + Playwright), preset loader, CLI, live Studio, Claude Code skill, trace exports, and Node 18/20/22 CI.
- **In progress**: Full 3-host live env-propagation E2E, `flock`-backed live `crumb resume`, `localhost:8765` MCP fan-in, and `--strict-cross-provider` enforced cross-assembly.

---

## Documentation

- [AGENTS.md](./AGENTS.md): Repository rules and read-only invariants
- [protocol/schema.md](./protocol/schema.md) · [message.schema.json](./protocol/schemas/message.schema.json): Transcript schema specification
- [agents/_event-protocol.md](./agents/_event-protocol.md): Subprocess event emission contract
- [.claude/skills/crumb/SKILL.md](./.claude/skills/crumb/SKILL.md) · [.crumb/presets/](./.crumb/presets/): Host entry point and preset files
- [wiki/](./wiki/): Design rationale and decision records ([v0.4 architecture](./wiki/concepts/bagelcode-system-architecture-v0.4.md), [v0.1 spec](./wiki/concepts/bagelcode-system-architecture-v0.1.md), [Verifier isolation matrix](./wiki/concepts/bagelcode-verifier-isolation-matrix.md), [5 core claims](./wiki/synthesis/bagelcode-frontier-rationale-5-claims.md))

## License

MIT
