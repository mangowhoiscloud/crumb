# Crumb

<p align="center">
  <img src="docs/assets/crumb-logo.png" alt="Crumb logo — bagel-bread mascot with the wordmark CRUMB" width="520">
</p>

> A **multi-agent Studio-style harness** for casual game prototyping. Pitch a game in one line; AI coding agents (Claude Code / Codex / Gemini CLI) collaborate through Planner → Builder → deterministic QA → Verifier, while you observe the full pipeline — events, logs, artifacts — in the live Studio and intervene in natural language whenever you want. Every step is a replay-deterministic transcript.

[![CI](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml/badge.svg)](https://github.com/mangowhoiscloud/crumb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Built for an AI Developer recruitment task at a casual-game studio (deadline 2026-05-03 23:59 KST). 한국어 문서 (default): [README.md](./README.md).

## Why "Crumb"

The name owes itself to a quiet development pattern that shapes most systems built on top of an LLM. Logs, event schemas, and tool descriptions guide the model's next Action — the model walks forward by following its own breadcrumbs, and the small traces it leaves behind eventually compose a path. That pattern is where the name begins.

This way of building leads naturally to a second image. The *Hansel & Gretel* metaphor — two children who scattered breadcrumbs through the forest so they would not lose their way — overlaps almost exactly with the shape of this harness, where every line of the transcript becomes a stepping stone for the next actor. Thirty-five event kinds and eight actors leave their crumbs across `transcript.jsonl`, and each next spawn's sandwich is assembled on top of that trail.

The hope is that the name itself carries a hint about how the agent system is constructed.

## Development walkthrough + live demo

Crumb + Crumb Studio's design evolution and a live session walkthrough.

[![Crumb + Crumb Studio — development walkthrough + live demo](https://img.youtube.com/vi/WbGNpE9TClI/maxresdefault.jpg)](https://youtu.be/WbGNpE9TClI)

▶️ **[Watch on YouTube](https://youtu.be/WbGNpE9TClI)**

---

## What you'll get in 5 minutes

After running two commands you'll have:

1. **A live Studio** at `http://127.0.0.1:7321/` (Crumb Studio) — fully interactive observation + intervention surface, in the lineage of Android Studio / n8n / Google AI Studio / Upstage Studio. Watch the full pipeline progress (Planner → Researcher → Builder → deterministic QA → Verifier), drill into per-actor real-time events on the swimlane, follow the live transcript and per-actor logs, preview the actual artifacts (`game.html` / `spec.md` / `DESIGN.md` / `tuning.json`) inside a sandboxed iframe, see the scorecard with anti-deception source attribution, and intervene mid-run via the slash bar (`/approve`, `/veto`, `/pause`, `/redo`, `@actor …`) — every action lands as a transcript event the agents pick up on their next spawn.
2. **A first session** that you can spawn with one CLI line — even with zero auth (mock adapter, deterministic in ~1 second).
3. **A real game** when you're ready: log into Claude Code (Max subscription **strongly recommended** — see below), pitch in natural language, and watch the agents collaborate.

The same transcript powers replay (`crumb replay`), debugging (`crumb debug`), and OTel export (`crumb export`) — there is no hidden state.

---

## Quickstart (zero auth)

> Requires **Node 18+** (works on macOS / Linux / Windows / WSL2).

```bash
git clone https://github.com/mangowhoiscloud/crumb.git
cd crumb
npm run setup
```

`npm run setup` is a single idempotent command that:

1. Installs npm dependencies (the `postinstall` hook pre-caches Playwright Chromium so the deterministic `qa_check` D6 portability gate works on first run).
2. Builds both the root package and `@crumb/studio` workspace (TypeScript compile + Vite client bundle).
3. Runs `crumb doctor` — a read-only environment probe that tells you which presets your machine can run (best-effort; partial auth is fine on first install).

**Skip the Chromium download** (CI / air-gapped):

```bash
CRUMB_SKIP_PLAYWRIGHT_INSTALL=1 npm run setup
```

Then run a deterministic smoke session — **no auth required**, finishes in ~1 second:

```bash
npx crumb run --goal "60-second match-3 with combo bonus" --adapter mock --idle-timeout 5000
```

You'll see a 26-event transcript and a `PASS` verdict. Replay yields identical state:

```bash
npx crumb replay <session-id>      # the session-id is printed at the top of the run output
```

> **Why `npx`, not `npm link` or `npm i -g`?** Global symlinks tangle Node's resolution under monorepo workspaces and leak across user accounts. `npx <bin>` resolves the workspace bin directly with zero global state, so removing the clone is enough to uninstall every Crumb file.

> **`crumb` on npm is a different package.** The npm package named `crumb` (v7.x) is unrelated to this repository. Crumb is **clone-only** until after the recruitment evaluation. Do not `npm i -g crumb` — it will not install this codebase.

---

## Live Studio

Crumb Studio is the interactive observation + intervention surface — same idea as **Android Studio** (drill-down into a running build), **n8n** (interactive workflow with mid-flight controls), **Google AI Studio** (live agent + artifact preview), **Upstage Studio** (per-actor lane + scorecard + transcript co-located). Single-binary Node HTTP + SSE server. Default port `7321`, bound to `127.0.0.1` only — no firewall prompt on macOS / Windows.

```bash
npx crumb-studio                   # http://127.0.0.1:7321/  (auto-opens browser)
npx crumb-studio --no-open         # headless / SSH / CI    (just print the URL)
npx crumb-studio --port 8080       # alternate port
```

What the browser surface gives you:

| Surface | What it shows |
|---|---|
| **Sidebar** | Project-grouped session list. ＋ button starts a new `crumb run` (cascading goal + preset + per-actor binding form). HealthBadge + theme + density toggles in the header. |
| **Scorecard strip** | D1–D6 composite headline + 6-axis radar + drilldown rows + sparkline trajectory + verdict pill. Every score row carries a `LLM` / `QA` / `AUTO` source-attribution chip per AGENTS.md anti-deception invariant. |
| **Error budget strip** | respec / verify / token bars; tone shifts amber at 60%, red at 85% so you can intervene before the reducer cuts the run off. |
| **Pipeline tab** (interactive) | React Flow + dagre canvas. 8 actor nodes with lane colors, drag-to-rearrange, layout persists per session and per project. Click a node → DetailRail flips to NodeInspector. **Sticky-Note annotations**, **Save default layout**, **Export / Import JSON** (M9 polish). |
| **Waterfall + Service Map tabs** | Wall-clock per-actor lanes; handoff edge aggregation. |
| **Logs / Output / Transcript tabs** | Per-actor spawn-log tail; sandboxed iframe game preview; grep-filtered transcript flat scroll. **Output Source toggle** (Session ↔ Version) so you can swap to any frozen release manifest's artifacts in one click. |
| **Tool Trace tab** | Per-actor grouped `tool.call` events with cumulative ms — useful when an adapter is "thinking" and you want to know what it's actually doing. |
| **Versions tab** | Released milestone browser. Click a row → Output panel pins to that frozen release; ↩ button returns to live. |
| **Bottom panels** | Agent Narrative + Live Execution Feed (independently dockable, drag-out into popout windows). |
| **Slash bar** | `/approve`, `/veto <reason>`, `/pause [@actor]`, `/goto <actor>`, `/swap <from>=<adapter>`, `/append <text>`, `@<actor> <body>`, plain text → `kind=user.intervene`. |
| **Detail rail** | Quad-mode dispatch: Pipeline node inspector → DesignCheckPanel (when qa.result has design_check) → event detail → outlier mode (future). |

Drag any tab out of the dock for a popout window (`window.open` + `BroadcastChannel`). Theme + density + minimap state all persist in `localStorage`.

### Slash bar — user intervention grammar

The bottom slash bar (and the headless `inbox.txt` watcher) share one grammar. Both surfaces append a single line; the in-session inbox watcher parses it via `src/inbox/parser.ts` and emits the corresponding `kind=user.*` (or `kind=note`) event into the transcript. The active session's coordinator process then routes off that event — the same flow whether you typed it in the browser, in the TUI, or `echo`'d into `inbox.txt` from a script.

| Command | What it does | Transcript kind |
|---|---|---|
| `/approve` | Promote the latest verifier `PARTIAL` verdict to `PASS` so the session can finish. Useful when the verdict is gated on a soft criterion you've already verified manually. | `user.approve` |
| `/veto <reason>` | Reject the latest verdict. Reducer drops the artifact and routes to a builder respawn (or planner-lead Phase B for Critical), with `reason` captured on the event. | `user.veto` |
| `/pause [@<actor>] [reason]` | Pause global or per-actor. Bare `/pause` halts every spawn until `/resume`; `/pause @builder waiting` halts builder only and lets the rest continue. | `user.pause` (`data.actor` if scoped) |
| `/resume [@<actor>]` | Inverse of `/pause`. Resumes either the global queue or the named actor. | `user.resume` |
| `/goto <actor> [body]` | Force `next_speaker = <actor>` and emit a one-shot spawn — LangGraph's `Command(goto)` analogue. Use it to skip ahead (e.g. straight to verifier) or to re-spawn a stuck actor. | `user.intervene` (`data.goto`) |
| `/swap <from>=<adapter>` | Live-swap an actor's adapter binding (Paperclip-style BYO). e.g. `/swap builder=mock` to deterministically reproduce a build. The override lives on `progress_ledger.adapter_override[<actor>]` until the session ends. | `user.intervene` (`data.swap`) |
| `/append [@<actor>] <text>` | Inject a sandwich-append for the next spawn(s). `data.sandwich_append` is concatenated onto the system prompt — preferred way to nudge an actor without restarting. Codex `APPEND_SYSTEM.md` analogue. | `user.intervene` (`data.sandwich_append`) |
| `/note <text>` | Record a free-form constraint or comment on the timeline. Doesn't change routing — purely an annotation that future actors see in the transcript history. | `note` (from `user`) |
| `/redo [body]` | Re-emit the last actor's spawn with optional override body. Useful when an actor's last response was incomplete due to a transient adapter failure. | `user.intervene` |
| `/reset-circuit <actor\|all>` | Clear a tripped circuit-breaker. Use when the dispatcher cut an actor off after consecutive failures and you want to retry. | `user.intervene` (`data.reset_circuit`) |
| `@<actor> <body>` | Free-text mention — the body becomes a `user.intervene` tagged with `data.target_actor`, surfaced to that actor's next sandwich. e.g. `@builder use red palette` constrains the next builder spawn. | `user.intervene` (`data.target_actor`) |
| `<plain text>` | Anything that doesn't start with `/` or `@`. Treated as a generic intervention — visible in the transcript, no routing change. | `user.intervene` |

The same lines work via the headless surface:

```bash
echo "/pause @builder waiting" >> ~/.crumb/projects/<id>/sessions/<sid>/inbox.txt
echo "@builder use red palette" >> ~/.crumb/projects/<id>/sessions/<sid>/inbox.txt
echo "/note hold off until I review the spec" >> ~/.crumb/projects/<id>/sessions/<sid>/inbox.txt
```

Constraints:

- The session must be **live** (`status: "running"`); a `done` / `errored` session has no inbox watcher running, so lines are appended to the file but never parsed. The Studio slash bar greys itself out when the active session is terminal.
- The reducer is the single source of truth — the slash bar **never** writes the transcript directly. Read-only invariant from AGENTS.md is preserved on every surface.
- Lines are processed strictly in order; `/pause` followed by `/resume` 1 ms later is fine.

---

## Run with real agents

Crumb is built around the recruiter mail's "Claude Code, Codex, Gemini CLI 등 동시 사용" requirement. Authenticate the providers you have — **any subset is fine**, and Crumb never forces a default. `crumb doctor` shows you exactly which presets your environment can actually run.

> **Recommended: Claude Code with a Max plan.** The default ambient binding pairs Crumb with whichever host CLI you launched from; if that's Claude Code, every actor goes through Anthropic's Claude. The free `claude` plan rate-limits hard during multi-step planning + verification flows, so Max (or higher) is what we use for evaluator-grade runs. If you only have the free tier, prefer `--adapter mock` for the smoke run and `solo` preset (single-host single-model) for full sessions.

```bash
# Authenticate the providers you have:
claude login            # Anthropic Claude Max — recommended baseline
codex login             # OpenAI Codex Plus    — optional (enables cross-3way)
gemini login            # Google Gemini Advanced — optional (enables cross-3way)

# Then either pitch in natural language from inside Claude Code:
$ claude
> /crumb 60초 매치-3 콤보 보너스 게임 만들어줘

# …or run headless from any directory (pin to a stable project ULID first):
mkdir -p ~/projects/match3 && cd ~/projects/match3
npx --prefix /path/to/crumb crumb init --pin --label "match3"
npx --prefix /path/to/crumb crumb run --goal "60-second match-3 with combo bonus" --preset solo

# Promote the result to a frozen release + export to a checkable folder:
npx --prefix /path/to/crumb crumb release <session-ulid> --as v1 --label "demo"
npx --prefix /path/to/crumb crumb copy-artifacts v1 --to ./demo
```

Use `alias crumb='npx --prefix /path/to/crumb crumb'` in your shell rc to drop the `--prefix` once you've used Crumb a few times.

### Preset options (you choose; Crumb never forces)

`provider × harness × model` per actor — picked by **you**. Run `crumb doctor` to see which are reachable in your environment.

| Preset | Binding | Use case |
|---|---|---|
| **(no preset)** ambient | Every actor follows the entry host (e.g. claude-code + claude-opus) | Simplest path; whatever you have authenticated |
| **`bagelcode-cross-3way`** | builder=Codex / verifier=Gemini / rest=ambient | 3-provider cross-assemble — Claude Code / Codex / Gemini CLI concurrently |
| **`mock`** | All actors = mock adapter, deterministic | CI / no auth / 1-second smoke |
| **`sdk-enterprise`** | API key direct (subscription bypass) | Production / ToS-safe / enterprise key holders |
| **`solo`** | Single entry host, single model | Minimal-setup demo |

Cross-provider is **not a separate flag** — it's just one preset's use case. Preset files live at `.crumb/presets/*.toml`.

---

## Inspect a session

```bash
npx crumb ls                                      # every session under ~/.crumb/projects/*/sessions/
npx crumb status <session-id>                     # progress + last 10 events + D1-D6 scorecard
npx crumb suggest <session-id>                    # recommend the next user action (approve / veto / pause / wait)
npx crumb explain <kind>                          # transcript-kind schema lookup
npx crumb replay <session-id>                     # re-derive state deterministically
npx crumb debug <session-id>                      # F1-F7 routing fault diagnosis
npx crumb export <session-id> --format otel       # OTel GenAI / Anthropic / chrome-trace
npx crumb tui <session-id>                        # blessed-based live observer (terminal)

# raw transcript — JSONL with 35 kinds:
jq -r '"\(.kind)\t\(.from)\t\(.body // "")"' \
   ~/.crumb/projects/<project-id>/sessions/<session-id>/transcript.jsonl
```

---

## CLI cheat sheet

Every command is invoked via `npx crumb …` from the cloned repo (or `npx --prefix /path/to/crumb crumb …` from any other directory). `npx crumb --help` prints the same table.

| Command | What it does |
|---|---|
| `crumb run --goal "<pitch>" [--preset <name>] [--adapter <id>]` | Start a session |
| `crumb event` | Subprocess agents pipe a JSON event in via stdin (transcript append) |
| `crumb event tail [--all] [--kinds ...]` | Stream transcript events; private events filtered by default |
| `crumb replay <session>` | Re-derive state from `transcript.jsonl` (proves determinism) |
| `crumb resume <session>` | Re-derive state + surface mid-flight resume command |
| `crumb status <session>` | Progress + last 10 events + D1-D6 scorecard |
| `crumb explain <kind>` | Transcript-kind schema lookup |
| `crumb suggest <session>` | Recommend the next user action |
| `crumb tui <session>` | Blessed-based live observer (terminal) |
| `crumb model [--show \| --apply "NL"]` | Per-actor model + effort + provider activation |
| `crumb doctor` | Full environment check (3 host OAuth + adapter health + preset gating) |
| `crumb config <NL>` | Preset recommendation from natural-language description |
| `crumb debug <session>` | F1-F7 routing fault diagnosis from a transcript |
| `crumb export <session>` | OTel GenAI / Anthropic / chrome-trace export |
| `crumb init [--pin]` | Verify host entries / pin cwd to a stable project ULID |
| `crumb ls` | List the current project's sessions |
| `crumb release <session> [--as vN]` | Snapshot artifacts into versions/ + emit `kind=version.released` |
| `crumb versions` | List released milestones with parent chain |
| `crumb copy-artifacts <session\|vN> --to <dest>` | Copy frozen artifacts (evaluator submission) |
| `crumb migrate [--dry-run]` | Move legacy `<cwd>/sessions/` into `~/.crumb/projects/<id>/sessions/` |
| `crumb-studio [--port 7321] [--bind 127.0.0.1] [--no-open]` | Live observability studio (HTTP + SSE) |

### Lifecycle scripts (npm)

| Command | What it does |
|---|---|
| `npm run setup` | install + build + doctor (idempotent — also the update path) |
| `npm run update` | `git pull --ff-only` then re-run setup; refuses a dirty tree |
| `npm run uninstall [-- --purge-data] [-- --purge-browsers]` | Remove build artifacts; opt-in flags remove `~/.crumb` and Playwright cache |
| `npm run reset` | Remove `dist/` + `node_modules/`; preserves `~/.crumb` + chromium cache |

### Cross-platform env knobs

| Variable | Effect |
|---|---|
| `CRUMB_HOME` | Override `~/.crumb` (sandbox / CI / multi-user setups) |
| `CRUMB_HOMES` | Path-list of multiple homes (the studio merges sessions across all) |
| `CRUMB_POLL=1` | Force chokidar polling (WSL2 / Docker / NFS / SMB) |
| `CRUMB_NO_OPEN=1` | Don't auto-launch a browser (equivalent to `--no-open`) |
| `CRUMB_SKIP_PLAYWRIGHT_INSTALL=1` | Skip the Chromium download in `npm run setup` |

---

## Architecture (v0.4, one screen)

```
USER (natural language) ─ goal / intervene ───▶ COORDINATOR (host harness, inline)
                                                    │ Task tool spawn (depth=1)
              ┌──────────────────┬─────────┬────────┴─────────┬──────────────────┐
              ▼                  ▼         ▼                  ▼                  ▼
        PLANNER LEAD ◀───── RESEARCHER ★              BUILDER ★              VERIFIER ★
        (2-phase spawn —   (gemini-sdk                (sandwich +            (CourtEval inline
         A: Socratic +      Gemini 3.1 Pro            5 procedural           4 sub-step:
         Concept;           native YouTube            skills —               grader → critic →
         handoff to         URL @ 10fps,              tdd-iron-law,          defender → regrader,
         researcher;        OR text-only              verification-          reviewer persona).
         B: Design +        claude-local              before-completion,     judge-input.jsonl
         Synth, resumes     fallback)                 code-review,           bundle for hard
         after researcher                             parallel-dispatch,     input isolation (v0.4)
         handoff)                                     subagent-spawn)
         · Inline: concept-
           designer +
           visual-designer
           specialists
         · game-design.md
           contract (read by
           4 actors inline)
              │                  │                       │                       │
              └──────────────────┴───────────┬───────────┴───────────────────────┘
                                             │
                       qa_check effect (★ deterministic, no LLM)
                       emits kind=qa.result + judge-input.jsonl bundle
                       (D2 / D6 ground truth + AC8 portability gate +
                        verifier hard input isolation)
                                             │
                                             ▼
                       transcript.jsonl (35 kinds × 11 fields, append-only,
                       ULID-sorted, replay-deterministic)
                                             │
                                             ▼
                       control plane (pure reducer + state)
                       reduce(transcript) → byte-identical replay
```

- **5 actors** (planner-lead / researcher / builder / verifier / coordinator) + **2 specialists** (planner inline: concept-designer / visual-designer) + **1 contract** (`agents/specialists/game-design.md`, read by 4 actors inline) + **5 procedural skills** (sandwich-loaded)
- **Multi-host 4 entry**: Claude Code skill / Codex CLI / Gemini CLI / headless `crumb run`
- **Schema**: 35 kinds × 11 fields × 13 specialist steps × 8 actors × OTel GenAI alias
- **3-layer scoring (D1–D6 source-of-truth matrix)**: reducer-auto (D4 + auto components of D3/D5) + qa-check-effect (D2/D6, deterministic ground truth) + verifier-llm (D1 + LLM components of D3/D5). D3/D5 split into LLM + auto components combined deterministically by `combineDimScore()`.
- **v0.4 reinforcements**: AC predicates promoted to first-class / judge-input.jsonl bundle (hard input isolation; closes the ~50% gap of prompt-only enforcement) / numerical self-bias discount (D1 −0.5 when `cross_provider=false`)
- **PR-Prune-2 (removed)**: the previous diagram's `builder-fallback` actor is gone; circuit-OPEN now performs an **adapter swap** on the same builder actor (zero spawns ever in production sessions, pruned)
- **Cost**: $0/session via subscriptions (Claude Max + Codex Plus + Gemini Advanced) — or `--adapter mock` for free
- **Configurability**: `(harness × provider × model)` 3-tuple per actor; user picks via preset; ambient fallback follows entry host

For the canonical spec, see [`wiki/concepts/bagelcode-system-architecture-v0.1.md`](./wiki/concepts/bagelcode-system-architecture-v0.1.md).

---

## Output (what a session produces)

### On-disk hierarchy

```
~/.crumb/                                 # CRUMB_HOME (override via env; multi-home via CRUMB_HOMES)
└── projects/
    └── <project-id>/                     # Project — owns BOTH live sessions AND frozen releases
        ├── sessions/
        │   └── <session-ulid>/           # WIP attempt (mutable lifecycle)
        │       ├── transcript.jsonl              # Replay-deterministic event log (35 × 11)
        │       ├── meta.json                     # Lifecycle status (running/paused/done/error)
        │       ├── inbox.txt                     # Slash-command + free-text user input (single-writer)
        │       ├── ledgers/
        │       │   ├── task.json                 # Cumulative facts (transcript-derivable)
        │       │   └── progress.json             # Per-turn state (transcript-derivable)
        │       ├── agent-workspace/              # Per-actor sandbox + assembled sandwich
        │       │   └── <actor>/
        │       │       └── sandwich.assembled.md # System prompt that the host CLI received via
        │       │                                 # --append-system-prompt (envelope XML + actor
        │       │                                 # sandwich + procedural skills + sandwich_append).
        │       │                                 # See AGENTS.md §"Subprocess injection over
        │       │                                 # CLAUDE.md auto-load" for why this exists.
        │       ├── artifacts/
        │       │   ├── game/                     # Phaser 3.80 multi-file PWA — open game/index.html
        │       │   │   ├── index.html            #   entry (viewport, manifest, sw.js register)
        │       │   │   ├── manifest.webmanifest
        │       │   │   ├── sw.js                 #   cache-first service worker (offline)
        │       │   │   ├── icon-192.svg / icon-512.svg
        │       │   │   └── src/main.js + src/{config,scenes,entities,systems}/
        │       │   ├── spec.md                   # Acceptance criteria + rule book
        │       │   ├── DESIGN.md                 # Color / mechanics / motion spec
        │       │   └── tuning.json               # Balance numbers
        │       ├── exports/
        │       │   ├── otel.jsonl                # OpenTelemetry GenAI Semantic Conventions
        │       │   ├── anthropic-trace.json
        │       │   └── chrome-trace.json         # chrome://tracing visualization
        │       └── index.html                    # Auto-generated post-session HTML summary
        └── versions/
            └── <vN>[-<label>]/                   # Released milestone (immutable)
                ├── manifest.toml                 # Scorecard + parent_version + artifacts_sha256
                └── artifacts/                    # Frozen copy of the source session's artifacts/
```

### How `<project-id>` is derived (this is a frequent question)

```
1.  If <cwd>/.crumb/project.toml exists  → use its `id` field (a ULID).
2.  Otherwise (ambient)                  → sha256(path.resolve(cwd))[:16]
```

**Two modes — choose deliberately:**

| Mode | When to use | Cross-machine consistency |
|---|---|---|
| **Ambient** (default) | Throwaway / single-machine work | ❌ Different machine or different absolute cwd → different `<project-id>`. The 16-hex prefix is purely a local cache key. |
| **Pinned** (`crumb init --pin`) | Evaluator submission, shared evaluator demo, anything you want to reproduce | ✅ Writes a stable ULID into `<cwd>/.crumb/project.toml`. **Commit that file to git** → every clone of the repo on every machine resolves to the same `<project-id>`, so sessions land in the same `~/.crumb/projects/<id>/sessions/` bucket regardless of where the clone lives on disk. |

```bash
# In the directory you'll iterate from:
mkdir -p ~/projects/match3 && cd ~/projects/match3
crumb init --pin --label "match3"        # writes .crumb/project.toml
git add .crumb/project.toml && git commit -m "chore: pin project id"
```

After that, every `crumb run` from any clone of the same repo writes to the same project bucket. `<session-ulid>` always remains per-run (ULIDs are time-sorted; new run = new ulid).

### Session → Version flow

`crumb release <session-ulid> --as v1 [--label "demo"]` snapshots the source session's `artifacts/` tree into `~/.crumb/projects/<project-id>/versions/v1[-demo]/`, writes `manifest.toml` (scorecard from the most recent `judge.score` event + per-file sha256), and appends `kind=version.released` to the source session's `transcript.jsonl`. Versions stay frozen even if you delete the source session.

`crumb copy-artifacts <session|vN> --to <dest>` is the submission line: copies the chosen artifacts/ tree out of `~/.crumb/...` into a plain folder you can zip up.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Studio bundle not built` page on `http://127.0.0.1:7321/` | Run `npm run build --workspace=@crumb/studio` and reload, or just re-run `npm run setup`. |
| `port 7321 already in use` | `lsof -ti:7321 \| xargs -r kill -9` (one-shot), or pass `--port 8080`. |
| `claude doctor` shows broken auth even after `claude login` | Open Claude Code's settings, confirm the active org has Max access; the free plan rate-limits multi-step flows. |
| Playwright Chromium download fails | Re-run with `CRUMB_SKIP_PLAYWRIGHT_INSTALL=1 npm run setup`. The qa-check D6 portability gate then stays signal-only; D2 lint + size still runs. |
| `CRUMB_POLL=1` is needed under WSL2 / Docker / NFS / SMB | chokidar's native watcher misses some virtualized filesystems; polling fixes it. |
| Sessions vanish from the sidebar after restart | Studio dismisses are volatile — the transcript on disk is untouched; restart picks up everything under `~/.crumb/projects/*/sessions/`. |

---

## Frontier references

Every architectural choice maps to a specific frontier source. The matrix below is a one-way ticket from a Crumb design point to the paper / OSS / case study that justifies it. The full citation chain lives in the wiki — links in the right column resolve to the canonical synthesis or reference page.

| Crumb design point | Frontier source | Wiki page |
|---|---|---|
| Multi-host × `(harness × provider × model)` 3-tuple | Claude Code / Codex / Gemini / OpenCode CLI convergence on 7 common primitives (2026-04) | [references/bagelcode-frontier-cli-convergence-2026.md](./wiki/references/bagelcode-frontier-cli-convergence-2026.md) |
| Actor split (builder ⫶ verifier) | 20-source × 4-dim isolation matrix; actor-level boundary needed for true cross-assemble | [concepts/bagelcode-verifier-isolation-matrix.md](./wiki/concepts/bagelcode-verifier-isolation-matrix.md) |
| 3-layer scoring (verifier-llm / qa-check-effect / reducer-auto) | CourtEval ACL 2025 + G-Eval + position-bias IJCNLP 2025 + self-bias NeurIPS 2024 + multi-judge consensus 97–98% F1 | [references/bagelcode-llm-judge-frontier-2026.md](./wiki/references/bagelcode-llm-judge-frontier-2026.md) |
| Deterministic `qa_check` *before* the verifier (no pre-verifier LLM scoring) | DeepSeek-R1 (PRM saturation → rule-based reward), Cognition retreat from multi-agent debate, Eisenstein 2024 Goodhart-on-LLM-judge | [synthesis/bagelcode-pre-verifier-no-scoring-frontier-2026-05-03.md](./wiki/synthesis/bagelcode-pre-verifier-no-scoring-frontier-2026-05-03.md) |
| Hub-Ledger-Spoke topology (single coordinator + spoke actors) | Lanham 2026-04: centralized 4.4× error containment vs independent 17.2× amplification | [concepts/bagelcode-orchestration-topology.md](./wiki/concepts/bagelcode-orchestration-topology.md) |
| 3-surface user intervention (TUI slash bar / `inbox.txt` / JSON event) | LangGraph `Command(goto/update={...})` + AutoGen UserProxy + Codex `APPEND_SYSTEM.md` (12-system survey) | [synthesis/bagelcode-user-intervention-frontier-2026-05-02.md](./wiki/synthesis/bagelcode-user-intervention-frontier-2026-05-02.md) |
| Subprocess injection over CLAUDE.md auto-load | Karpathy LLM.txt + AGENTS.md (Linux Foundation Agentic AI Foundation standard) | [synthesis/bagelcode-identity-files-decomposition-2026-05-02.md](./wiki/synthesis/bagelcode-identity-files-decomposition-2026-05-02.md) |
| OTel GenAI semantic conventions | Datadog APM / Vertex / Anthropic Console / Phoenix / Langfuse export readiness | [references/bagelcode-observability-frontier-2026.md](./wiki/references/bagelcode-observability-frontier-2026.md) |
| Verifier hard input isolation (judge-input.jsonl bundle) | Anthropic 2026 Hybrid Normalization — prompt-only mitigation ≈ 50%, file-level enforcement closes the gap | [synthesis/bagelcode-verifier-context-isolation-2026-05-03.md](./wiki/synthesis/bagelcode-verifier-context-isolation-2026-05-03.md) |
| pass@N rejected | DeepSeek-R1 + outcome-level deterministic AC8 already serves as the multi-sample gate | [synthesis/bagelcode-no-pass-n-decision-2026-05-03.md](./wiki/synthesis/bagelcode-no-pass-n-decision-2026-05-03.md) |
| User-controlled preset (no forced default) | Anthropic 2026-03 "wrong tradeoff": `provider × harness × model` belongs to the user | [synthesis/bagelcode-paperclip-vs-alternatives.md](./wiki/synthesis/bagelcode-paperclip-vs-alternatives.md) |
| CourtEval inline 4-step (Grader → Critic → Defender → Re-grader) | ACL 2025 paper, judge-bias mitigation | [references/bagelcode-llm-judge-frontier-2026.md](./wiki/references/bagelcode-llm-judge-frontier-2026.md) |
| Multi-agent communication protocol (transcript-as-SOT) | TradingAgents (arXiv 2412.20138) | [references/bagelcode-tradingagents-paper.md](./wiki/references/bagelcode-tradingagents-paper.md) |

For the full README-statement-by-statement citation, see [synthesis/bagelcode-frontier-rationale-5-claims.md](./wiki/synthesis/bagelcode-frontier-rationale-5-claims.md).

## Timeline of decisions

The architecture moved fast — three days, three phases. The matrix below is the chronological lock list, with each row pointing to the synthesis page that captures the decision and the alternatives considered.

| Phase | Date | Lock | Wiki page |
|---|---|---|---|
| **1 — Direction** | 2026-05-01 | Custom transcript JSONL + reducer over Paperclip / LangGraph / CrewAI / Mastra (5-way comparison) | [synthesis/bagelcode-paperclip-vs-alternatives.md](./wiki/synthesis/bagelcode-paperclip-vs-alternatives.md) |
| 1 | 2026-05-01 | PDCA rejected → Hierarchical Hybrid (Hub-Ledger-Spoke) | [concepts/bagelcode-orchestration-topology.md](./wiki/concepts/bagelcode-orchestration-topology.md) |
| 1 | 2026-05-01 | Naming: bagel crumb + breadcrumb pattern + transcript trail (triple metaphor) | [synthesis/bagelcode-naming-crumb.md](./wiki/synthesis/bagelcode-naming-crumb.md) |
| 1 | 2026-05-01 | F1–F5 fault categories defined; 3-tier caching strategy locked | [concepts/bagelcode-fault-tolerance-design.md](./wiki/concepts/bagelcode-fault-tolerance-design.md) · [concepts/bagelcode-caching-strategy.md](./wiki/concepts/bagelcode-caching-strategy.md) |
| **2 — Architecture lock** | 2026-05-02 | Hybrid host harness — Claude Code skill (default) + headless `crumb run` | [synthesis/bagelcode-host-harness-decision.md](./wiki/synthesis/bagelcode-host-harness-decision.md) |
| 2 | 2026-05-02 | 5 actors locked; Engineering Lead → builder + verifier actor split | [synthesis/bagelcode-agents-fixed.md](./wiki/synthesis/bagelcode-agents-fixed.md) |
| 2 | 2026-05-02 | Identity files — AGENTS.md + CLAUDE.md + GEMINI.md decomposition (universal + host-specific) | [synthesis/bagelcode-identity-files-decomposition-2026-05-02.md](./wiki/synthesis/bagelcode-identity-files-decomposition-2026-05-02.md) |
| 2 | 2026-05-02 | 3-surface NL intervention (TUI / inbox / JSON event) — frontier 12-system survey synthesis | [synthesis/bagelcode-user-intervention-frontier-2026-05-02.md](./wiki/synthesis/bagelcode-user-intervention-frontier-2026-05-02.md) |
| 2 | 2026-05-02 | Verifier isolation matrix (13 sources × 2 dims) → actor-level cross-provider opt-in | [concepts/bagelcode-verifier-isolation-matrix.md](./wiki/concepts/bagelcode-verifier-isolation-matrix.md) |
| 2 | 2026-05-02 | System architecture v0.1 — multi-host × 3-tuple + 3-layer scoring | [concepts/bagelcode-system-architecture-v0.1.md](./wiki/concepts/bagelcode-system-architecture-v0.1.md) |
| **3 — Frontier alignment + pruning** | 2026-05-03 | Pre-verifier LLM scoring rejected — `qa_check` is the ratchet | [synthesis/bagelcode-pre-verifier-no-scoring-frontier-2026-05-03.md](./wiki/synthesis/bagelcode-pre-verifier-no-scoring-frontier-2026-05-03.md) |
| 3 | 2026-05-03 | pass@N rejected — deterministic ground truth × 4 layer + single-shot CourtEval + Reflexion respawn | [synthesis/bagelcode-no-pass-n-decision-2026-05-03.md](./wiki/synthesis/bagelcode-no-pass-n-decision-2026-05-03.md) |
| 3 | 2026-05-03 | Verifier hard isolation — judge-input.jsonl bundle, not prompt-only | [synthesis/bagelcode-verifier-context-isolation-2026-05-03.md](./wiki/synthesis/bagelcode-verifier-context-isolation-2026-05-03.md) |
| 3 | 2026-05-03 | Same-provider numerical self-bias discount (D1 −0.5 when `cross_provider=false`) | [synthesis/bagelcode-same-provider-discount-2026-05-03.md](./wiki/synthesis/bagelcode-same-provider-discount-2026-05-03.md) |
| 3 | 2026-05-03 | 4×4 genre × persistence profile matrix; default `casual-portrait` × `local-only` | [synthesis/bagelcode-genre-profile-decision-2026-05-03.md](./wiki/synthesis/bagelcode-genre-profile-decision-2026-05-03.md) |
| 3 | 2026-05-03 | Pipeline pruning — 9 schema kinds removed; reducer routing simplified | [synthesis/bagelcode-pipeline-pruning-handoff-2026-05-03.md](./wiki/synthesis/bagelcode-pipeline-pruning-handoff-2026-05-03.md) |
| 3 | 2026-05-03 | Studio big-bang — vanilla JS → React + dockview migration | [synthesis/bagelcode-studio-big-bang-update-2026-05-03.md](./wiki/synthesis/bagelcode-studio-big-bang-update-2026-05-03.md) |
| 3 | 2026-05-03 | Studio Datadog-grade redesign — new-session form + pipeline visualization spec | [synthesis/bagelcode-studio-datadog-grade-redesign-2026-05-03.md](./wiki/synthesis/bagelcode-studio-datadog-grade-redesign-2026-05-03.md) |
| 3 | 2026-05-03 | System architecture v0.4 — AC predicates + judge-input isolation + self-bias discount integrated | [concepts/bagelcode-system-architecture-v0.4.md](./wiki/concepts/bagelcode-system-architecture-v0.4.md) |

## How to read the wiki

The `wiki/` directory is a Karpathy-style compiled knowledge base — distilled once, kept current. Each page carries YAML frontmatter and Obsidian-compatible `[[wikilinks]]`. Three categories matter for first-time readers:

| Category | Purpose | When to read |
|---|---|---|
| `concepts/` | System architecture, schema specs, mental models | You want the canonical "this is how Crumb is built" answer |
| `synthesis/` | Cross-cutting decision pages — alternatives compared, lock recorded, rationale cited | You want to know *why* a particular choice was made (and what was rejected) |
| `references/` | Single-source summaries (a paper, an OSS project, a CLI doc, a case study) | You want the original frontier source behind a Crumb design point |
| `findings/` | Empirical investigations (benchmarks, real-session evidence) | You want concrete numbers / measured behavior |
| `diagrams/` | Mermaid + .mmd source for architecture diagrams | You want to render or remix a diagram |

**Read primitives — escalate from cheapest to most expensive:**

1. `wiki/index.md` (when present) for one-line summaries by category
2. The `summary:` field in a page's frontmatter for a 1–2 sentence preview
3. `grep -A 10 -B 2 "<term>" wiki/**/*.md` for a specific claim with surrounding context
4. Full-page `Read` only when the previous primitives can't answer the question

A 200-page vault will not survive full-vault scans — the primitives above are how the wiki scales. The same advice lives in [.skills/llm-wiki/SKILL.md](./.skills/llm-wiki/SKILL.md) (gitignored — the maintainer's runtime).

**Two highest-value entry points:**

1. [concepts/bagelcode-system-architecture-v0.1.md](./wiki/concepts/bagelcode-system-architecture-v0.1.md) — the canonical v0.1 spec
2. [synthesis/bagelcode-frontier-rationale-5-claims.md](./wiki/synthesis/bagelcode-frontier-rationale-5-claims.md) — every README claim cited back to a frontier source

---

## Documentation

- [AGENTS.md](./AGENTS.md) — universal contributor + AI-agent identity (Linux Foundation Agentic AI Foundation standard)
- [agents/_event-protocol.md](./agents/_event-protocol.md) — sandwich agents emit transcript events via `crumb event`
- [protocol/schema.md](./protocol/schema.md) — 1-page transcript spec
- [protocol/schemas/message.schema.json](./protocol/schemas/message.schema.json) — JSON Schema (draft 2020-12)
- [.claude/skills/crumb/SKILL.md](./.claude/skills/crumb/SKILL.md) — Claude Code host harness entry
- [.crumb/presets/](./.crumb/presets/) — `bagelcode-cross-3way` / `mock` / `sdk-enterprise` / `solo`
- [wiki/](./wiki/) — Design rationale (subset of mango-wiki, 35 pages)
- [CHANGELOG.md](./CHANGELOG.md) — release notes (Keep a Changelog 1.1.0)

---

## License

MIT — see [LICENSE](./LICENSE).
