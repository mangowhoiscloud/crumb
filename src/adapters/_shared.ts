/**
 * Shared subprocess-adapter helpers — extracted from claude-local /
 * codex-local / gemini-local where the same 4 patterns were duplicated 3×
 * (jscpd flagged 414 duplicated lines / 2.92% across the three files).
 *
 * Frontier rationale: SWE-Bench Pro (arXiv 2509.16941) shows files-touched
 * scales 11× from Easy → Hard task difficulty. A coordinated change to the
 * spawn lifecycle (e.g., adding a new env var) previously required editing
 * 3 files in lockstep. Consolidating to one shared module + 3 thin adapters
 * collapses the fan-out cost.
 *
 * Each helper has zero CLI-specific knowledge — flag construction stays in
 * the adapter (or in adapter-local builders like buildCodexArgs).
 */

import { spawn, type ChildProcess } from 'node:child_process';

import type { ProgressEvent, SpawnRequest } from './types.js';

/**
 * Default action-oriented kickoff prompt — used when the dispatcher passes
 * no explicit prompt (typical for goal → planner-lead, spec → builder,
 * qa.result → verifier, etc., where the actor's job is fully described by
 * the sandwich).
 *
 * Why this specific text: "Continue your role per the system prompt." (the
 * v0.3.0 first attempt) sometimes produced "awaiting input" stalls — Claude
 * treated it as a status check and emitted "Planner-lead spawn ready.
 * Awaiting kind=goal input..." instead of acting on the transcript. Naming
 * the transcript file + telling the actor to execute the next step removes
 * that ambiguity. Verified across all 3 local adapters.
 */
export const DEFAULT_SPAWN_PROMPT =
  'Begin your turn now. Read $CRUMB_TRANSCRIPT_PATH for full context (latest goal, spec, qa.result, etc.) and execute the next step per the system prompt. Do not wait for additional input.';

/** Pick req.prompt if non-empty, else DEFAULT_SPAWN_PROMPT. */
export function resolvePrompt(req: SpawnRequest): string {
  return req.prompt && req.prompt.trim().length > 0 ? req.prompt : DEFAULT_SPAWN_PROMPT;
}

/**
 * PR-VideoFlow — produce the prompt body the LLM sees. When `req.videoRefs`
 * is non-empty, append a `--- video_refs ---` block listing each URL on
 * its own line. The researcher sandwich (`agents/researcher.md`) reads
 * this block via prompt body instead of relying on tool-use to pull
 * `data.video_refs` out of `$CRUMB_TRANSCRIPT_PATH` — matches the gemini-cli
 * subprocess pattern (no native multipart input) and keeps the URLs
 * visible to claude-local / codex-local fallbacks too.
 *
 * The block format is intentionally simple (numbered list, one URL per
 * line) so any LLM can parse it without tool-call. The header + footer
 * markers let the sandwich's regex / structured-prompt rules find the
 * block deterministically.
 *
 * Why concat into the prompt instead of a separate flag/file: each adapter
 * has a different multipart story (gemini-cli has no native YouTube URL
 * flag exposed in `-p` mode; claude-local / codex-local have none at all).
 * Inline-in-prompt works for every binary CLI uniformly.
 */
export function resolvePromptWithVideoRefs(req: SpawnRequest): string {
  const base = resolvePrompt(req);
  const refs = (req.videoRefs ?? []).filter((s) => typeof s === 'string' && s.length > 0);
  if (refs.length === 0) return base;
  const lines = refs.map((r, i) => `${i + 1}. ${r}`);
  return [
    base,
    '',
    '--- video_refs (process each per agents/researcher.md §2 multi-modal extraction) ---',
    ...lines,
    '--- end video_refs ---',
  ].join('\n');
}

/**
 * Build the env object passed to spawned subprocesses. Layers CRUMB_*
 * convention vars (transcript path / session id / session dir / actor) on
 * top of the parent process env. Identical across all 3 local adapters.
 */
export function buildAdapterEnv(req: SpawnRequest): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CRUMB_TRANSCRIPT_PATH: req.transcriptPath,
    CRUMB_SESSION_ID: req.sessionId,
    CRUMB_SESSION_DIR: req.sessionDir,
    CRUMB_ACTOR: req.actor,
    // v0.3.1: forward binding's harness/provider/model so `crumb event` can
    // stamp metadata.harness/provider/model on actor-emitted events
    // (AGENTS.md §135 invariant). CRUMB_BUILDER_PROVIDER is set only when
    // spawning the verifier (dispatcher resolves it from the latest build
    // event's metadata.provider) so cross_provider can be computed
    // server-side without trusting the LLM to declare it.
    ...(req.harness ? { CRUMB_HARNESS: req.harness } : {}),
    ...(req.provider ? { CRUMB_PROVIDER: req.provider } : {}),
    ...(req.model ? { CRUMB_MODEL: req.model } : {}),
    ...(req.builderProvider ? { CRUMB_BUILDER_PROVIDER: req.builderProvider } : {}),
    // v0.3.1: verifier-only minimal-context bundle. Set by the dispatcher when
    // spawning the verifier so the sandwich reads the bundle instead of the
    // full transcript. Hard isolation against framing / anchor / preference
    // leakage biases. See [[bagelcode-verifier-context-isolation-2026-05-03]].
    ...(req.judgeInputPath ? { CRUMB_JUDGE_INPUT_PATH: req.judgeInputPath } : {}),
    // v0.5 PR-LeakAudit P3 — planner-lead Phase B minimal-context bundle.
    // Mirror of CRUMB_JUDGE_INPUT_PATH (verifier hard isolation) for the
    // planner-lead resume path. Sandwich reads this instead of re-reading
    // the full transcript. Set only on phase-B planner-lead spawns.
    ...(req.plannerInputPath ? { CRUMB_PLAN_INPUT_PATH: req.plannerInputPath } : {}),
    // PR-BuilderInputBundle (2026-05-07) — minimal-context bundle for
    // the builder actor. Same pattern as CRUMB_JUDGE_INPUT_PATH /
    // CRUMB_PLAN_INPUT_PATH; sandwich reads the bundle instead of the
    // full transcript. Skipped on legacy spawns (path unset) — sandwich
    // falls back to "read transcript.jsonl" for backwards compat.
    ...(req.builderInputPath ? { CRUMB_BUILD_INPUT_PATH: req.builderInputPath } : {}),
    // v0.5 PR-Inbox-Console — Tier 3 pairing. csv of user.* event ids drained
    // at spawn-start; `crumb event`'s stampEnvMetadata stamps them onto every
    // emission so the studio inbox panel groups actor responses under the
    // originating user input.
    ...(req.consumedIntervenIds && req.consumedIntervenIds.length > 0
      ? { CRUMB_CONSUMED_INTERVENE_IDS: req.consumedIntervenIds.join(',') }
      : {}),
    // PR-LeakAudit-O8 — wake event id for parent_event_id auto-stamp.
    // crumb event's stampEnvMetadata fills parent_event_id from this env
    // when the actor's draft doesn't set it (analogous to consumed
    // _intervene_ids). Closes the 0/2 step.socratic + step.concept gap.
    ...(req.wakeEventId ? { CRUMB_WAKE_EVENT_ID: req.wakeEventId } : {}),
    // PR-SubstitutionEnv (2026-05-06) — propagate adapter substitution flag
    // + intended model so the subprocess's stampEnvMetadata can stamp them
    // on every actor-emit event. Pre-PR only the dispatcher-emit events
    // wake/stop/dispatch.spawn-note carried these (tool.call missed them
    // entirely until PR-ResolveSpawnBinding 2026-05-06 closed that gap as
    // well); actor-emit events (step.research / step.judge / build /
    // handoff.requested) lost the flag, causing Studio's NodeInspector chip
    // to flicker on/off as the latest event alternated between dispatcher
    // and actor sources.
    ...(req.adapterSubstituted ? { CRUMB_ADAPTER_SUBSTITUTED: '1' } : {}),
    ...(req.intendedModel ? { CRUMB_INTENDED_MODEL: req.intendedModel } : {}),
  };
}

/**
 * Wire the dispatcher's per-spawn AbortSignal to a SIGTERM on the child.
 * Idempotent — already-aborted signals fire immediately. Returns a cleanup
 * callback the caller should invoke on close() to avoid signal-listener
 * leaks across long-lived sessions.
 *
 * Pattern source: dispatcher's per-spawn timeout (autoresearch P3) — the
 * AbortSignal fires when the spawn exceeds its budget. SIGTERM gives the
 * CLI a chance to flush stdout before exit.
 */
export function attachAbortHandler(child: ChildProcess, signal?: AbortSignal): () => void {
  if (!signal) return () => undefined;
  const onAbort = (): void => {
    if (!child.killed) child.kill('SIGTERM');
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/**
 * Spawn `<cmd> --version`, resolve to {ok, reason} based on exit code.
 * Identical pattern in all 3 local adapters' health() methods.
 */
export function checkAdapterHealth(cmd: string): Promise<{ ok: boolean; reason?: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString()));
    child.on('error', (err) => resolve({ ok: false, reason: err.message }));
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, reason: `${cmd} --version exited ${code}: ${out}` });
    });
  });
}

/**
 * Line-buffered chunk splitter. Adapters call `feed(buf)` with each stdout
 * chunk; the splitter yields zero or more complete lines (newline-terminated)
 * and buffers any incomplete trailing line for the next call. Necessary
 * because Node child_process emits arbitrary chunk sizes — a JSON event
 * may straddle multiple chunks. Returns a closure with two methods:
 *
 *   const split = makeLineSplitter();
 *   child.stdout.on('data', (b) => split.feed(b, line => parse(line)));
 *   child.on('close', () => split.flush(line => parse(line)));
 */
export function makeLineSplitter(): {
  feed: (buf: Buffer | string, onLine: (line: string) => void) => void;
  flush: (onLine: (line: string) => void) => void;
} {
  let pending = '';
  return {
    feed(buf, onLine) {
      pending += typeof buf === 'string' ? buf : buf.toString('utf-8');
      let nl = pending.indexOf('\n');
      while (nl >= 0) {
        const line = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        if (line.length > 0) onLine(line);
        nl = pending.indexOf('\n');
      }
    },
    flush(onLine) {
      const tail = pending.replace(/\r$/, '');
      pending = '';
      if (tail.length > 0) onLine(tail);
    },
  };
}

/**
 * Parse one stream-json line into a normalized ProgressEvent.
 *
 * Provider conventions covered:
 *  - claude-local: {"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","input":{"file_path":"..."}}]}}
 *                  {"type":"assistant","message":{"content":[{"type":"thinking","thinking":"..."}]}}
 *                  {"type":"user","message":{"content":[{"type":"tool_result","content":"..."}]}}
 *  - codex-local : {"event":"agent.message","content":"..."} / {"event":"tool_call","name":"...","arguments":...}
 *                  (codex experimental_json shape — coverage best-effort)
 *  - gemini-local: similar to claude (gemini CLI 2026 follows the Anthropic
 *                  stream-json schema in its `--show-progress` mode).
 *
 * Returns null when the line isn't recognizable as a progress event (system
 * banners, hook events, init blobs). The caller drops nulls silently.
 */
export function parseClaudeStreamProgress(line: string): ProgressEvent | null {
  let evt: unknown;
  try {
    evt = JSON.parse(line);
  } catch {
    return null;
  }
  if (!evt || typeof evt !== 'object') return null;
  const e = evt as Record<string, unknown>;
  // Anthropic / Claude Code stream-json:
  //   { type: "assistant", message: { content: [ {type:"tool_use", name, input}, ...] } }
  if (e.type === 'assistant' && e.message && typeof e.message === 'object') {
    const msg = e.message as { content?: unknown };
    const content = Array.isArray(msg.content)
      ? (msg.content as Array<Record<string, unknown>>)
      : [];
    for (const c of content) {
      if (c.type === 'tool_use') {
        const tool = typeof c.name === 'string' ? c.name : 'tool';
        const input = (c.input ?? {}) as Record<string, unknown>;
        const path =
          (typeof input.file_path === 'string' && input.file_path) ||
          (typeof input.path === 'string' && input.path) ||
          undefined;
        const summary = path ? `${tool} ${path}` : tool;
        return {
          kind: 'tool_use',
          tool,
          summary: summary.slice(0, 200),
          ...(path ? { path } : {}),
        };
      }
      if (c.type === 'thinking') {
        return { kind: 'thinking', summary: 'thinking' };
      }
    }
  }
  if (e.type === 'user' && e.message && typeof e.message === 'object') {
    const msg = e.message as { content?: unknown };
    const content = Array.isArray(msg.content)
      ? (msg.content as Array<Record<string, unknown>>)
      : [];
    for (const c of content) {
      if (c.type === 'tool_result') {
        return { kind: 'tool_result', summary: 'tool_result' };
      }
    }
  }
  return null;
}

/**
 * Codex CLI experimental_json shape. Best-effort: codex emits diverse event
 * names ("agent_reasoning", "tool_call", "function_call_output"). We only
 * surface the user-meaningful ones.
 */
export function parseCodexStreamProgress(line: string): ProgressEvent | null {
  let evt: unknown;
  try {
    evt = JSON.parse(line);
  } catch {
    return null;
  }
  if (!evt || typeof evt !== 'object') return null;
  const e = evt as Record<string, unknown>;
  const kind = (typeof e.event === 'string' && e.event) || (typeof e.type === 'string' && e.type);
  if (!kind) return null;
  if (kind === 'tool_call' || kind === 'function_call' || kind === 'shell_call') {
    const tool = typeof e.name === 'string' ? e.name : kind;
    const args = (e.arguments ?? e.args ?? {}) as Record<string, unknown>;
    const path =
      (typeof args.path === 'string' && args.path) ||
      (typeof args.file === 'string' && args.file) ||
      undefined;
    return {
      kind: 'tool_use',
      tool,
      summary: (path ? `${tool} ${path}` : tool).slice(0, 200),
      ...(path ? { path } : {}),
    };
  }
  if (kind === 'tool_result' || kind === 'function_call_output' || kind === 'shell_call_output') {
    return { kind: 'tool_result', summary: kind };
  }
  if (kind === 'agent_reasoning' || kind === 'reasoning') {
    return { kind: 'thinking', summary: 'thinking' };
  }
  return null;
}

/**
 * v0.5 PR-XProvider — codex experimental_json usage extractor.
 *
 * Codex CLI emits a final event (kind=`task_complete` or kind=`session_done`,
 * varies by version) carrying `usage: { input_tokens, output_tokens,
 * cached_input_tokens }` at the end of the stream. Some versions stash the
 * same fields in the top-level event with `total_tokens` instead. Walk the
 * concatenated stdout looking for any line that has at least one of these
 * fields; later occurrences overwrite earlier ones (we want the final
 * tally).
 *
 * Returns null if nothing parses — caller falls back to existing best-effort
 * (which today is "no usage at all"). The few tokens we do extract feed
 * the dispatcher's agent.stop metadata fold (live.ts:507-514) so studio
 * surfaces real numbers for codex sessions, not zeros.
 */
/**
 * PR-LeakAudit-O3 — codex per-model rate table for `cost_usd` computation.
 *
 * Pre-fix codex-local agent.stop emitted with `cost_usd=null`. Pricing
 * sourced from openai.com/api/pricing as of 2026-05; pin in
 * wiki/references/bagelcode-codex-pricing-2026-05.md and update both
 * together when rates change.
 *
 * Schema: `[input_per_million_usd, output_per_million_usd]`. Cached input
 * is billed at the input rate per OpenAI's convention (no separate cache
 * discount as of pricing-v2026-05).
 *
 * Default fallback when model is unknown: gpt-5 rates (most common in
 * codex-local default).
 */
export const CODEX_PRICING_USD_PER_1M: Record<string, [number, number]> = {
  'gpt-5': [1.25, 10],
  'gpt-5-codex': [1.25, 10],
  'gpt-5.5': [1.25, 10],
  'gpt-5.5-codex': [1.25, 10],
};

export function computeCodexCostUsd(
  tokensIn: number | undefined,
  tokensOut: number | undefined,
  model: string | undefined,
): number | undefined {
  if (typeof tokensIn !== 'number' && typeof tokensOut !== 'number') return undefined;
  const rate = (model && CODEX_PRICING_USD_PER_1M[model]) || CODEX_PRICING_USD_PER_1M['gpt-5'];
  if (!rate) return undefined;
  const [inRate, outRate] = rate;
  const inCost = ((tokensIn ?? 0) * inRate) / 1_000_000;
  const outCost = ((tokensOut ?? 0) * outRate) / 1_000_000;
  return inCost + outCost;
}

export function parseCodexStreamUsage(stdout: string): {
  tokens_in?: number;
  tokens_out?: number;
  cache_read?: number;
  model?: string;
  cost_usd?: number;
} | null {
  if (!stdout || stdout.length === 0) return null;
  const lines = stdout.split('\n');
  const acc: { tokens_in?: number; tokens_out?: number; cache_read?: number; model?: string } = {};
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let evt: unknown;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt !== 'object') continue;
    const e = evt as Record<string, unknown>;
    // Usage may live at root or under .usage / .response_usage / .session /
    // .usage_metadata (Gemini CLI / Google AI SDK convention). Walk all
    // candidate sub-objects looking for the canonical fields.
    const candidates: Array<Record<string, unknown>> = [e];
    for (const key of ['usage', 'response_usage', 'token_usage', 'session', 'usage_metadata']) {
      const sub = e[key];
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
        candidates.push(sub as Record<string, unknown>);
      }
    }
    for (const c of candidates) {
      const tIn =
        (typeof c.input_tokens === 'number' && c.input_tokens) ||
        (typeof c.prompt_tokens === 'number' && c.prompt_tokens) ||
        (typeof c.prompt_token_count === 'number' && c.prompt_token_count) ||
        (typeof c.tokens_in === 'number' && c.tokens_in);
      // PR-TokenObservability-G3 (2026-05-07) — codex `turn.completed.usage`
      // emits `output_tokens` AND `reasoning_output_tokens` separately for
      // codex-tuned thinking models (gpt-5.5-codex, gpt-5-codex). Pre-fix
      // we read only `output_tokens`, dropping the reasoning portion —
      // substantial undercount for high-effort runs (reasoning often
      // exceeds final output by 3-10×). Sum both when both present;
      // otherwise fall back to the existing single-source order.
      const baseOut =
        (typeof c.output_tokens === 'number' && c.output_tokens) ||
        (typeof c.completion_tokens === 'number' && c.completion_tokens) ||
        (typeof c.candidates_token_count === 'number' && c.candidates_token_count) ||
        (typeof c.tokens_out === 'number' && c.tokens_out);
      const reasoningOut =
        typeof c.reasoning_output_tokens === 'number' ? c.reasoning_output_tokens : 0;
      const tOut =
        typeof baseOut === 'number'
          ? baseOut + reasoningOut
          : reasoningOut > 0
            ? reasoningOut
            : false;
      const cached =
        (typeof c.cached_input_tokens === 'number' && c.cached_input_tokens) ||
        (typeof c.cached_content_token_count === 'number' && c.cached_content_token_count) ||
        (typeof c.cache_read === 'number' && c.cache_read);
      const mdl = typeof c.model === 'string' ? c.model : undefined;
      if (typeof tIn === 'number') acc.tokens_in = tIn;
      if (typeof tOut === 'number') acc.tokens_out = tOut;
      if (typeof cached === 'number') acc.cache_read = cached;
      if (mdl) acc.model = mdl;
    }
  }
  if (
    acc.tokens_in === undefined &&
    acc.tokens_out === undefined &&
    acc.cache_read === undefined &&
    !acc.model
  ) {
    return null;
  }
  // PR-LeakAudit-O3 — compute cost_usd from token counts × per-model rate
  // when at least one token field is present. Pre-fix codex agent.stop had
  // cost_usd=null, so Studio cost-strip + session totals undercounted by
  // the full builder cost (97% of session input in 01KQV4CC).
  const cost = computeCodexCostUsd(acc.tokens_in, acc.tokens_out, acc.model);
  return cost !== undefined ? { ...acc, cost_usd: cost } : acc;
}
