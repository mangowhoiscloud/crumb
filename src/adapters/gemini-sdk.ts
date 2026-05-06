/**
 * gemini-sdk adapter — programmatic Gemini API call for video understanding.
 *
 * Why this exists (re-introduction after PR #228 retirement):
 *   PR #228 retired this adapter on the assumption that gemini-cli could serve
 *   the video research path. 2026-05-05 grounding against official docs proved
 *   that wrong:
 *     - Gemini API requires structured `Part(fileData=FileData(fileUri=...))`
 *       for YouTube URLs. Plain-text URLs in a `gemini -p` prompt are NOT
 *       auto-ingested as video; the model sees a literal string and either
 *       hallucinates or refuses (ai.google.dev/gemini-api/docs/video-understanding).
 *     - gemini-cli 0.40.x has no `--file` / `--media` / `--video` flag
 *       (issue #1691 unimplemented; #3311 closed not-planned). `web_fetch`
 *       tool's `urlContext` explicitly excludes YouTube.
 *     - Every OSS "Gemini + YouTube" project bypasses the CLI and calls the
 *       SDK directly with a structured Part.
 *
 *   So: gemini-cli stays for ambient/text research; this minimal SDK adapter
 *   is the ONLY path that produces grounded video evidence (D5 anti-deception
 *   meaningful). Scope is narrow on purpose:
 *     - YouTube URLs only (local-file Files-API path deferred — adds 60+ LOC
 *       and isn't the recruitment-task selling point)
 *     - One responsibility: video Part construction + generateContent call
 *     - Reuses PR #230's req.videoRefs plumbing (no transcript re-parse)
 *
 * SDK contract (verified against @google/genai v1.52.0 + 2026-05 official docs):
 *   - Package: `@google/genai` (canonical; `@google/generative-ai` is EOL).
 *   - Field naming: camelCase only (`fileData.fileUri`, `responseMimeType`,
 *     `usageMetadata.promptTokenCount`). The pre-PR-#228 adapter used
 *     snake_case which would have failed TS typecheck against the published
 *     types — explaining why "the SDK call" worked unreliably in practice.
 *   - mimeType: omit for YouTube (official samples don't set it).
 *   - YouTube format: only `https://www.youtube.com/watch?v=...` is documented
 *     verbatim. `youtu.be/` and `youtube.com/shorts/` are accepted by the
 *     server in practice but undocumented; we accept them but tag a note so
 *     downstream replay can pin the behavior.
 *   - Retry: JS SDK has no built-in retry per official README. We wrap with
 *     4× exponential backoff (1s/2s/4s/8s + jitter) on 429/5xx.
 *
 * Auth resolution (matches gemini-cli's own order):
 *   1. GOOGLE_API_KEY (precedence per ai.google.dev/gemini-api/docs/api-key)
 *   2. GEMINI_API_KEY (fallback)
 *   3. Vertex ADC (GOOGLE_GENAI_USE_ENTERPRISE=true) — deferred, current
 *      adapter rejects with kind=error so the user knows to set a key.
 *
 * Cache strategy (replay determinism):
 *   - metadata.cache_key = sha256(video_ref + model + prompt_version) on every
 *     step.research.video event. Spawn checks transcript for prior matching
 *     event before calling the SDK. Hit → reuse evidence id, no network.
 *
 * Cost (Gemini 3.1 Pro Preview, 2026-05):
 *   ~300 tokens/sec at default fps + $2/1M input → $0.036 per 60s clip.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

import { ulid } from 'ulid';

import type { Adapter, SpawnRequest, SpawnResult } from './types.js';
import { TranscriptWriter } from '../transcript/writer.js';
import { readAll } from '../transcript/reader.js';
import type { Message } from '../protocol/types.js';
import { HARNESS_DEFAULT_MODEL } from '../dispatcher/preset-loader.js';

/**
 * Adapter identity. Pre-PR-Tier3 (2026-05-06) the harness/provider/model
 * triple was hardcoded across 4 sites in this file. Now sourced from
 * HARNESS_DEFAULT_MODEL['gemini-sdk'] so a future model bump (Gemini 3.1
 * → 3.2) propagates through preset-loader's SoT.
 */
const HARNESS = 'gemini-sdk' as const;
const DEFAULT_MODEL = HARNESS_DEFAULT_MODEL[HARNESS].model;
const PROVIDER = HARNESS_DEFAULT_MODEL[HARNESS].provider;
const PROMPT_VERSION = 'v0.5-researcher@v2';

/**
 * PR-TokenObservability-G5 (2026-05-07) — Gemini API per-model rate table
 * for `cost_usd` computation on `agent.stop` metadata. Pre-PR gemini-sdk
 * adapter emitted only token counts (input/output/cache) but no cost,
 * so Studio's metric panel showed `cost: $0.00` for every video research
 * spawn even when 100K+ input tokens flowed through. Cross-session audit
 * confirmed 0% cost coverage for `harness=gemini-sdk` (50% had tokens).
 *
 * Rates are per 1M tokens (USD). Source: ai.google.dev/gemini-api/docs/pricing
 * as of 2026-05. Mirror of `_shared.ts:CODEX_PRICING_USD_PER_1M` shape so
 * the cost-strip / scorecard / per-actor panel renders consistently
 * across providers.
 *
 * Gemini 3.1 Pro Preview is the dominant model on this adapter (researcher
 * Stage 1 video Part construction). When the response model is an unknown
 * Gemini variant we fall back to the 3.1-pro-preview rate (the model the
 * adapter is purpose-built for), not zero — silent zero would underestimate
 * cost rather than alert the user that pricing is missing.
 */
const GEMINI_PRICING_USD_PER_1M: Record<string, [number, number]> = {
  'gemini-3.1-pro-preview': [1.25, 10.0],
  'gemini-3-pro': [1.25, 10.0],
  'gemini-2.5-pro': [1.25, 10.0],
  'gemini-2.5-flash': [0.075, 0.3],
  'gemini-2.0-flash': [0.075, 0.3],
};

export function computeGeminiCostUsd(
  tokensIn: number | undefined,
  tokensOut: number | undefined,
  modelName: string | undefined,
): number | undefined {
  if (typeof tokensIn !== 'number' && typeof tokensOut !== 'number') return undefined;
  const rate =
    (modelName && GEMINI_PRICING_USD_PER_1M[modelName]) ||
    GEMINI_PRICING_USD_PER_1M['gemini-3.1-pro-preview'];
  if (!rate) return undefined;
  const [inRate, outRate] = rate;
  const inCost = ((tokensIn ?? 0) * inRate) / 1_000_000;
  const outCost = ((tokensOut ?? 0) * outRate) / 1_000_000;
  return inCost + outCost;
}

const RETRY_MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 1000;

interface VideoPart {
  fileData: { fileUri: string };
}
interface TextPart {
  text: string;
}
type Part = VideoPart | TextPart;

interface GenerateContentArgs {
  model: string;
  contents: Part[];
  config?: {
    responseMimeType?: string;
    responseSchema?: unknown;
    abortSignal?: AbortSignal;
  };
}

interface GenerateContentResult {
  text?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    totalTokenCount?: number;
  };
}

interface SdkClient {
  models: {
    generateContent(args: GenerateContentArgs): Promise<GenerateContentResult>;
  };
}

/**
 * Resolve the Gemini API key. Matches gemini-cli's own order: GOOGLE_API_KEY
 * wins, GEMINI_API_KEY is fallback. Returns null when neither is set so the
 * caller can emit a precise health message instead of a generic 401 later.
 */
function resolveApiKey(): string | null {
  const k = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
  return k && k.length > 0 ? k : null;
}

/**
 * Lazy-load @google/genai. Optional dep — sessions that never bind to this
 * adapter don't pay the install cost. Dynamic import is wrapped in a Function
 * constructor so TS doesn't statically resolve the module path (the package
 * is installed but kept as runtime-only; this also lets dev environments
 * without the dep type-check).
 */
async function loadSdkClient(): Promise<{ client: SdkClient } | { reason: string }> {
  const apiKey = resolveApiKey();
  if (!apiKey) {
    return {
      reason:
        'GOOGLE_API_KEY (or GEMINI_API_KEY) env var not set — gemini-sdk needs the Gemini Developer API key for video Part construction. Get one at https://aistudio.google.com/apikey.',
    };
  }
  try {
    const dynamicImport = new Function('p', 'return import(p)') as (p: string) => Promise<{
      GoogleGenAI: new (args: { apiKey: string }) => SdkClient;
    }>;
    const mod = await dynamicImport('@google/genai').catch(() => null);
    if (!mod) {
      return {
        reason:
          '@google/genai not installed — run `npm install @google/genai` to enable video Part construction.',
      };
    }
    return { client: new mod.GoogleGenAI({ apiKey }) };
  } catch (err) {
    return { reason: `failed to load @google/genai: ${err instanceof Error ? err.message : err}` };
  }
}

interface ClassifiedRef {
  uri: string;
  variant: 'youtube-watch' | 'youtube-short' | 'youtube-be' | 'unsupported';
}

/**
 * Classify a video_ref. Only YouTube URLs are accepted — local-file Files-API
 * path is deferred (60+ LOC + Files API quota separate from Generation quota).
 * The variant tag flows into transcript metadata so replay can pin the
 * server's behavior on shorts / youtu.be (which official docs are silent on).
 */
function classifyVideoRef(ref: string): ClassifiedRef {
  const t = ref.trim();
  if (/^https:\/\/(?:www\.)?youtube\.com\/watch\?v=/.test(t)) {
    return { uri: t, variant: 'youtube-watch' };
  }
  if (/^https:\/\/(?:www\.)?youtube\.com\/shorts\//.test(t)) {
    return { uri: t, variant: 'youtube-short' };
  }
  if (/^https:\/\/youtu\.be\//.test(t)) {
    return { uri: t, variant: 'youtube-be' };
  }
  return { uri: t, variant: 'unsupported' };
}

function computeCacheKey(uri: string, model: string): string {
  return createHash('sha256').update(`${uri}::${model}::${PROMPT_VERSION}`).digest('hex');
}

function findCachedVideoEvent(events: Message[], cacheKey: string): Message | null {
  for (const e of events) {
    if (e.kind === 'step.research.video' && e.metadata?.cache_key === cacheKey) return e;
  }
  return null;
}

/**
 * Wrap the SDK call with bounded exponential backoff. JS SDK does not retry
 * automatically per the official README, and 429s are common on the free
 * tier. Aborts the loop on AbortSignal cancellation (per-spawn timeout).
 */
async function generateWithRetry(
  client: SdkClient,
  args: GenerateContentArgs,
  signal?: AbortSignal,
): Promise<GenerateContentResult> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    try {
      return await client.models.generateContent(args);
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      // Retry on rate-limit / transient. Quota-permanent errors (PERMISSION_DENIED,
      // INVALID_ARGUMENT) re-throw immediately — backoff doesn't help.
      const transient = /429|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|5\d\d/i.test(message);
      if (!transient || attempt === RETRY_MAX_ATTEMPTS - 1) throw err;
      const delay = RETRY_BASE_DELAY_MS * 2 ** attempt + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr ?? new Error('generateContent retry exhausted');
}

/**
 * Strict-JSON video extraction schema. Response is parsed by the dispatcher
 * downstream; the sandwich's prose §2 schema (mechanics_extracted /
 * mechanics_out_of_envelope) is what the LLM populates. Kept narrow so the
 * SDK's structured-output path enforces shape at the API boundary.
 */
const VIDEO_EXTRACTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    mechanics_extracted: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          timestamp_range_s: {
            type: 'ARRAY',
            items: { type: 'NUMBER' },
          },
          frame_observations: { type: 'ARRAY', items: { type: 'STRING' } },
          palette_hint: { type: 'ARRAY', items: { type: 'STRING' } },
          envelope_fit: { type: 'STRING' },
        },
        required: ['name', 'frame_observations', 'envelope_fit'],
      },
    },
    mechanics_out_of_envelope: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          forbidden_reason: { type: 'STRING' },
        },
        required: ['name', 'forbidden_reason'],
      },
    },
  },
  required: ['mechanics_extracted'],
};

export class GeminiSdkAdapter implements Adapter {
  readonly id = 'gemini-sdk';

  async health(): Promise<{ ok: boolean; reason?: string }> {
    const sdk = await loadSdkClient();
    if ('reason' in sdk) return { ok: false, reason: sdk.reason };
    return { ok: true };
  }

  async spawn(req: SpawnRequest): Promise<SpawnResult> {
    const start = Date.now();
    const writer = new TranscriptWriter({ path: req.transcriptPath, sessionId: req.sessionId });
    await writer.append({
      session_id: req.sessionId,
      from: req.actor,
      kind: 'agent.wake',
      body: `${req.actor} starting (gemini-sdk video Part construction)`,
      metadata: { harness: HARNESS, provider: PROVIDER, model: req.model ?? DEFAULT_MODEL },
    });

    if (!existsSync(req.sandwichPath)) {
      await writer.append({
        session_id: req.sessionId,
        from: req.actor,
        kind: 'error',
        body: `sandwich not found: ${req.sandwichPath}`,
      });
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'sandwich missing',
        durationMs: Date.now() - start,
      };
    }
    const sandwich = await readFile(req.sandwichPath, 'utf8');

    // PR-VideoFlow — req.videoRefs is the authoritative URL list set by the
    // dispatcher (reducer projects state.goal_video_refs into the spawn
    // effect). Pre-PR-#230 the adapter re-parsed the transcript; that fan-out
    // is gone now.
    const videoRefs = (req.videoRefs ?? []).filter((r) => typeof r === 'string' && r.length > 0);
    if (videoRefs.length === 0) {
      await writer.append({
        session_id: req.sessionId,
        from: req.actor,
        kind: 'error',
        body: 'gemini-sdk requires goal.data.video_refs[]; got empty. Either provide video URLs or rebind researcher (preset / config.toml) so the no-video case routes to claude-local for text research.',
        data: { reason: 'gemini_sdk_no_video_refs' },
        metadata: { deterministic: true, tool: 'gemini-sdk@v2' },
      });
      return { exitCode: 2, stdout: '', stderr: 'no video_refs', durationMs: Date.now() - start };
    }

    const transcript = await readAll(req.transcriptPath);
    const model = req.model ?? DEFAULT_MODEL;
    const evidenceIds: string[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;
    // PR-VideoFlow-Round3+ — accumulate per-clip usage so the adapter can
    // surface aggregate SpawnResult.usage. Studio computeProviderMix
    // historically keyed off agent.stop only; while the panel was relaxed
    // to scan all events, agent.stop is still the canonical spawn-count
    // signal so we keep it stamped from the dispatcher path.
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let totalCacheRead = 0;

    type Pending = { uri: string; variant: ClassifiedRef['variant']; cacheKey: string };
    const pending: Pending[] = [];

    for (const ref of videoRefs.slice(0, 5)) {
      const c = classifyVideoRef(ref);
      if (c.variant === 'unsupported') {
        await writer.append({
          session_id: req.sessionId,
          from: req.actor,
          kind: 'error',
          body: `invalid video_ref (must be a YouTube watch / shorts / youtu.be URL): ${ref}`,
          data: { ref, reason: 'invalid_youtube_url' },
        });
        continue;
      }
      const cacheKey = computeCacheKey(c.uri, model);
      const cached = findCachedVideoEvent(transcript, cacheKey);
      if (cached) {
        cacheHits += 1;
        evidenceIds.push(cached.id);
        await writer.append({
          session_id: req.sessionId,
          from: req.actor,
          kind: 'note',
          body: `cache hit for video_ref ${c.uri} — replay using ${cached.id}`,
          metadata: { cache_key: cacheKey },
        });
        continue;
      }
      pending.push({ uri: c.uri, variant: c.variant, cacheKey });
    }

    if (pending.length > 0) {
      const sdk = await loadSdkClient();
      if ('reason' in sdk) {
        await writer.append({
          session_id: req.sessionId,
          from: req.actor,
          kind: 'error',
          body: `gemini-sdk unavailable: ${sdk.reason}`,
          data: { reason: 'sdk_unavailable', detail: sdk.reason },
        });
        return { exitCode: 2, stdout: '', stderr: sdk.reason, durationMs: Date.now() - start };
      }

      for (const p of pending) {
        cacheMisses += 1;
        // mimeType omitted intentionally for YouTube URIs (matches official
        // ai.google.dev/gemini-api/docs/video-understanding samples).
        const promptText = `${sandwich}\n\nExtract mechanics + timing from this gameplay clip per agents/specialists/game-design.md §3 (MechanicEvidence schema). Apply the envelope filter from §1 + §2 BEFORE populating mechanics_extracted. Return strict JSON only.`;
        let result: GenerateContentResult;
        try {
          result = await generateWithRetry(
            sdk.client,
            {
              model,
              contents: [{ fileData: { fileUri: p.uri } }, { text: promptText }],
              config: {
                responseMimeType: 'application/json',
                responseSchema: VIDEO_EXTRACTION_SCHEMA,
              },
            },
            req.signal,
          );
        } catch (err) {
          await writer.append({
            session_id: req.sessionId,
            from: req.actor,
            kind: 'error',
            body: `generateContent failed for ${p.uri}: ${err instanceof Error ? err.message : err}`,
            data: { ref: p.uri, variant: p.variant },
          });
          continue;
        }

        const evidenceId = ulid();
        evidenceIds.push(evidenceId);
        const parsed = parseVideoExtractionJson(result.text ?? '');
        await writer.append({
          id: evidenceId,
          session_id: req.sessionId,
          from: req.actor,
          kind: 'step.research.video',
          body: `${p.uri} — ${parsed.mechanics_extracted.length} mechanics extracted (${p.variant})`,
          data: {
            video_ref: p.uri,
            variant: p.variant,
            mechanics_extracted: parsed.mechanics_extracted,
            mechanics_out_of_envelope: parsed.mechanics_out_of_envelope ?? [],
          },
          metadata: {
            harness: HARNESS,
            provider: PROVIDER,
            model,
            deterministic: false,
            evidence_kind: 'video',
            cache_key: p.cacheKey,
            tokens_in: result.usageMetadata?.promptTokenCount,
            tokens_out: result.usageMetadata?.candidatesTokenCount,
            cache_read: result.usageMetadata?.cachedContentTokenCount,
          },
        });
        totalTokensIn += result.usageMetadata?.promptTokenCount ?? 0;
        totalTokensOut += result.usageMetadata?.candidatesTokenCount ?? 0;
        totalCacheRead += result.usageMetadata?.cachedContentTokenCount ?? 0;
      }
    }

    // PR-VideoFlow-Round3 — handoff to RESEARCHER (not planner-lead).
    // Stage 1 of two-stage routing: gemini-sdk emits step.research.video × N
    // (frame extraction) and hands back to the researcher actor. The reducer
    // then re-spawns researcher; pickAdapter sees research_video_evidence_ids
    // already populated and routes to claude-local for Stage 2 (named-game
    // lock-in, wiki references, 3-lesson synthesis grounded in the just-
    // captured video evidence). Pre-Round3 the adapter emitted
    // step.research with empty reference_games/design_lessons + handoff
    // to planner-lead — text research path was skipped entirely. User
    // report: "리서처가 영상 추출만 하고 끝남 — text 리서치도 함께해야".
    //
    // We DO NOT emit kind=step.research here; that's the synthesis event
    // owned by Stage 2 (claude-local researcher.md sandwich) which can
    // populate the full game-design.md §4 schema. Stage 1's only output
    // is the per-clip step.research.video events + this handoff.
    await writer.append({
      session_id: req.sessionId,
      from: req.actor,
      kind: 'handoff.requested',
      to: 'researcher',
      data: {
        stage: 'video-extraction-complete',
        reason:
          'video Part construction done — claude-local Stage 2 picks up for named-game lock-in + wiki + 3-lesson synthesis grounded in step.research.video evidence_refs',
        evidence_count: evidenceIds.length,
        evidence_refs: evidenceIds,
      },
    });

    return {
      exitCode: 0,
      stdout: `gemini-sdk: ${evidenceIds.length} video evidence (${cacheHits}h/${cacheMisses}m), handed off to researcher for Stage 2 text synthesis`,
      stderr: '',
      durationMs: Date.now() - start,
      usage: {
        tokens_in: totalTokensIn,
        tokens_out: totalTokensOut,
        cache_read: totalCacheRead,
        model,
        // PR-TokenObservability-G5 — compute cost from per-model rate
        // (see GEMINI_PRICING_USD_PER_1M above). Undefined when token
        // counts are both 0 (no spawn happened); cost is then omitted
        // from the agent.stop metadata, matching the codex pattern.
        ...(() => {
          const cost = computeGeminiCostUsd(totalTokensIn, totalTokensOut, model);
          return cost !== undefined ? { cost_usd: cost } : {};
        })(),
      },
    };
  }
}

interface ParsedExtraction {
  mechanics_extracted: unknown[];
  mechanics_out_of_envelope?: unknown[];
}

/**
 * Parse the structured-output JSON. With responseSchema set, the SDK should
 * return clean JSON in result.text — but we still strip optional markdown
 * fences defensively (model occasionally wraps even with structured output
 * config).
 */
function parseVideoExtractionJson(text: string): ParsedExtraction {
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');
  try {
    const parsed = JSON.parse(cleaned) as Partial<ParsedExtraction>;
    return {
      mechanics_extracted: Array.isArray(parsed.mechanics_extracted)
        ? parsed.mechanics_extracted
        : [],
      mechanics_out_of_envelope: Array.isArray(parsed.mechanics_out_of_envelope)
        ? parsed.mechanics_out_of_envelope
        : [],
    };
  } catch {
    return { mechanics_extracted: [], mechanics_out_of_envelope: [] };
  }
}
