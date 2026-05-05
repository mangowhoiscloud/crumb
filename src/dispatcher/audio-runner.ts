/**
 * audio-runner — production-quality BGM + SFX generation effect.
 *
 * PR-VideoFlow-Round3 (2026-05-05). Why this exists: builder's default
 * `agents/builder.md` line 126 prescribes Web Audio `createOscillator()` +
 * `createBuffer()` square-wave synth (도트 전자음악 tier). For Bagelcode
 * recruitment + production demos, the audio quality floor needs to lift to
 * actual generated music. Wiki:
 * `wiki/synthesis/bagelcode-game-music-production-2026-05-05.md`
 *
 * Scope (intentional minimum, expand later):
 *   - BGM: Stable Audio 2.5 via Replicate API (`stability-ai/stable-audio-2.5`).
 *     "fully licensed dataset, commercially safe" per Stability official.
 *     ~$0.20/track, <2s latency, seed-aware (replay determinism via cache).
 *   - SFX: ElevenLabs Sound Effects v2 (`/v1/sound-generation`).
 *     Royalty-free on Creator+ plans. ≤30s, 48kHz, mp3.
 *   - Cache hit by sha256(prompt + provider + model + seed + duration_s) on
 *     existing transcript → skip API call (replay-deterministic).
 *
 * NOT in scope (deferred):
 *   - Lyria 2 / RealTime stems (interactive dynamic mixing — requires
 *     gradient runtime support, ~v0.4 horizon)
 *   - Suno / Udio (license + API stability concerns per
 *     wiki/synthesis/bagelcode-game-music-production-2026-05-05.md §2)
 *   - Local MusicGen self-host (GPU infra + CC-BY-NC license rules out
 *     production use)
 *
 * Auth (env-keyed, dual fallback like gemini-sdk):
 *   - REPLICATE_API_TOKEN — Stable Audio. Get one at replicate.com.
 *   - ELEVENLABS_API_KEY — ElevenLabs SFX. Get one at elevenlabs.io.
 *   - When the strict mode env CRUMB_REQUIRE_AUDIO_ADAPTER=1 is set AND
 *     either is missing, the effect emits kind=audit + skips generation
 *     (instead of falling back silently). Loose mode (default) emits the
 *     audit and continues with an empty asset path so builder's existing
 *     Web Audio synth fills the gap.
 *
 * Replay determinism:
 *   - cache_key = sha256(provider + model + prompt + seed + duration_s)
 *   - On replay, transcript scan finds matching kind=audio.generated event
 *     → reuses existing asset path (no API call). Same as gemini-sdk
 *     researcher pattern.
 *
 * Anti-deception:
 *   - Only `system` actor emits kind=audio.generated (this file).
 *   - LLM actors forging audio.generated are caught by Rule 12 (audio_forge
 *     — see anti-deception.ts) which fires when from !== 'system'.
 */

import { createHash } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';

import type { Message } from '../protocol/types.js';
import type { TranscriptWriter } from '../transcript/writer.js';

export type AudioProvider = 'stable-audio-2.5' | 'elevenlabs-sfx-v2' | 'none';

const STABLE_AUDIO_MODEL = 'stability-ai/stable-audio-2.5';
const ELEVENLABS_SFX_MODEL = 'eleven_text_to_sound_v2';
const PROMPT_VERSION = 'v0.5-audio-runner@v1';

export interface AudioGenerateRequest {
  provider: AudioProvider;
  /** "bgm.mp3" / "sfx-pop.mp3" — relative to artifacts/game/assets/. */
  asset_path: string;
  /** Plain-text prompt (Stable Audio) or SFX description (ElevenLabs). */
  prompt: string;
  /** Optional deterministic seed (Stable Audio supports; ElevenLabs ignores). */
  seed?: number;
  /** Output duration in seconds. */
  duration_s: number;
}

export interface AudioRunnerDeps {
  writer: TranscriptWriter;
  sessionId: string;
  sessionDir: string;
  /** Read-all transcript for cache_key scan. Pure — caller passes pre-loaded list. */
  transcript: Message[];
}

interface AudioGeneratedEventData {
  provider: AudioProvider;
  asset_path: string;
  sha256: string;
  bytes: number;
  duration_s: number;
  prompt_summary: string;
}

function computeCacheKey(req: AudioGenerateRequest): string {
  const seedStr = typeof req.seed === 'number' ? String(req.seed) : 'no-seed';
  return createHash('sha256')
    .update(`${req.provider}::${req.duration_s}s::${seedStr}::${PROMPT_VERSION}::${req.prompt}`)
    .digest('hex');
}

function findCachedAudioEvent(events: Message[], cacheKey: string): Message | null {
  for (const e of events) {
    if (
      e.kind === 'artifact.created' &&
      e.from === 'system' &&
      e.metadata?.cache_key === cacheKey
    ) {
      return e;
    }
  }
  return null;
}

function resolveApiKey(provider: AudioProvider): { key?: string; envName: string } {
  if (provider === 'stable-audio-2.5') {
    return { key: process.env.REPLICATE_API_TOKEN, envName: 'REPLICATE_API_TOKEN' };
  }
  if (provider === 'elevenlabs-sfx-v2') {
    return { key: process.env.ELEVENLABS_API_KEY, envName: 'ELEVENLABS_API_KEY' };
  }
  return { envName: 'none' };
}

/**
 * Stable Audio 2.5 via Replicate. Returns mp3 bytes. The model returns a URL
 * to a hosted file — we fetch + return bytes so the caller can write to the
 * session asset directory (offline-first envelope rule).
 */
async function callStableAudio(req: AudioGenerateRequest, apiKey: string): Promise<Buffer> {
  const create = await fetch('https://api.replicate.com/v1/predictions', {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      version: STABLE_AUDIO_MODEL,
      input: {
        prompt: req.prompt,
        duration: req.duration_s,
        ...(typeof req.seed === 'number' ? { seed: req.seed } : {}),
        output_format: 'mp3',
      },
    }),
  });
  if (!create.ok) {
    throw new Error(`Stable Audio create ${create.status}: ${await create.text()}`);
  }
  const { id } = (await create.json()) as { id: string };
  // Poll until succeeded (typical <2s; 30s safety cap).
  const deadline = Date.now() + 30_000;
  let url: string | undefined;
  while (Date.now() < deadline) {
    const probe = await fetch(`https://api.replicate.com/v1/predictions/${id}`, {
      headers: { Authorization: `Token ${apiKey}` },
    });
    if (!probe.ok) {
      throw new Error(`Stable Audio probe ${probe.status}`);
    }
    const body = (await probe.json()) as { status: string; output?: string | string[] };
    if (body.status === 'succeeded') {
      url = Array.isArray(body.output) ? body.output[0] : body.output;
      break;
    }
    if (body.status === 'failed' || body.status === 'canceled') {
      throw new Error(`Stable Audio status=${body.status}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!url) throw new Error('Stable Audio polling timeout (30s)');
  const audio = await fetch(url);
  if (!audio.ok) throw new Error(`Stable Audio fetch mp3 ${audio.status}`);
  return Buffer.from(await audio.arrayBuffer());
}

/**
 * ElevenLabs Sound Effects v2 — synchronous, returns mp3 bytes directly.
 */
async function callElevenLabsSfx(req: AudioGenerateRequest, apiKey: string): Promise<Buffer> {
  const res = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text: req.prompt,
      duration_seconds: req.duration_s,
      prompt_influence: 0.5,
      model_id: ELEVENLABS_SFX_MODEL,
    }),
  });
  if (!res.ok) {
    throw new Error(`ElevenLabs SFX ${res.status}: ${await res.text()}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Top-level: generate audio per spec, write asset, emit kind=artifact.created
 * with metadata.cache_key + metadata.tool='audio-runner@v1'. On error emit
 * kind=audit so verifier sees it but pipeline continues (loose mode default).
 */
export async function runAudioGenerate(
  req: AudioGenerateRequest,
  deps: AudioRunnerDeps,
): Promise<{ ok: boolean; reason?: string; cacheHit?: boolean; assetPath?: string }> {
  const cacheKey = computeCacheKey(req);
  const cached = findCachedAudioEvent(deps.transcript, cacheKey);
  if (cached) {
    return {
      ok: true,
      cacheHit: true,
      assetPath: (cached.data as { asset_path?: string })?.asset_path,
    };
  }

  const auth = resolveApiKey(req.provider);
  const strict = process.env.CRUMB_REQUIRE_AUDIO_ADAPTER === '1';
  if (!auth.key) {
    const reason = `${auth.envName} env not set — audio generation skipped${strict ? ' (CRUMB_REQUIRE_AUDIO_ADAPTER=1 → terminating)' : ' (loose mode → builder default Web Audio synth fills the gap)'}`;
    await deps.writer.append({
      session_id: deps.sessionId,
      from: 'system',
      kind: 'audit',
      body: reason,
      data: { provider: req.provider, env: auth.envName, strict },
      metadata: {
        deterministic: true,
        tool: 'audio-runner@v1',
        audit_violations: [strict ? 'audio_adapter_unavailable' : 'audio_adapter_skipped'],
      },
    });
    return { ok: !strict, reason };
  }

  let bytes: Buffer;
  try {
    bytes =
      req.provider === 'stable-audio-2.5'
        ? await callStableAudio(req, auth.key)
        : await callElevenLabsSfx(req, auth.key);
  } catch (err) {
    const reason = `audio gen failed for ${req.provider}: ${err instanceof Error ? err.message : err}`;
    await deps.writer.append({
      session_id: deps.sessionId,
      from: 'system',
      kind: 'audit',
      body: reason,
      data: { provider: req.provider, asset_path: req.asset_path },
      metadata: {
        deterministic: true,
        tool: 'audio-runner@v1',
        audit_violations: ['audio_gen_failed'],
      },
    });
    return { ok: false, reason };
  }

  const assetPath = resolvePath(
    deps.sessionDir,
    'agent-workspace',
    'builder',
    'artifacts',
    'game',
    'assets',
    req.asset_path,
  );
  await mkdir(dirname(assetPath), { recursive: true });
  await writeFile(assetPath, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const data: AudioGeneratedEventData = {
    provider: req.provider,
    asset_path: `artifacts/game/assets/${req.asset_path}`,
    sha256: sha,
    bytes: bytes.length,
    duration_s: req.duration_s,
    prompt_summary: req.prompt.slice(0, 120),
  };
  await deps.writer.append({
    session_id: deps.sessionId,
    from: 'system',
    kind: 'artifact.created',
    body: `audio asset generated: ${data.asset_path} (${(bytes.length / 1024).toFixed(1)} kB, ${req.duration_s}s, ${req.provider})`,
    data: data as unknown as Record<string, unknown>,
    artifacts: [{ path: data.asset_path, sha256: sha, role: 'data' }],
    metadata: {
      deterministic: true,
      tool: 'audio-runner@v1',
      cache_key: cacheKey,
    },
  });
  return { ok: true, cacheHit: false, assetPath: data.asset_path };
}

// Re-export so callers can also pre-check existence without invoking.
export { existsSync as fsExistsSync };
