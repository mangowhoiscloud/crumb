/**
 * Dispatcher tests — two coupled focuses:
 *
 *   1. v0.2.0 G4 sandwich override pipeline. Verifies the spawn case assembles
 *      base + agents/<actor>.local.md + effect.sandwich_appends into
 *      sessions/<id>/agent-workspace/<actor>/sandwich.assembled.md and passes
 *      that path (not the base path) to the adapter.
 *
 *   2. v0.2.0 per_spawn_timeout guardrail. Stub adapters cover (a) fast adapter
 *      under budget, (b) hanging adapter ignoring abort (timeout fires but
 *      adapter still returns; dispatcher records timeout in transcript), and
 *      (c) cooperative hanging adapter exiting 124 on signal (matches live
 *      adapters wired to child.kill('SIGTERM')).
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';

import {
  buildBuilderInputBundle,
  buildPlannerInputBundle,
  buildVerifierInputBundle,
  dispatch,
  parseInlineRefs,
  readLatestBuildProvider,
  type DispatcherDeps,
} from './live.js';
import { TranscriptWriter } from '../transcript/writer.js';
import {
  AdapterRegistry,
  type Adapter,
  type SpawnRequest,
  type SpawnResult,
} from '../adapters/types.js';
import type { Effect } from '../effects/types.js';
import { FOLLOW_BINDING_ADAPTER } from '../effects/types.js';
import {
  primeAdapterHealthCacheForTest,
  resetAdapterHealthCache,
} from '../helpers/adapter-health.js';
import { primeCodexPlanForTest, resetCodexAuthCacheForTest } from '../helpers/codex-auth.js';
import type { Message } from '../protocol/types.js';
import { TEST_MODELS } from '../test-helpers/providers.js';

class CaptureAdapter implements Adapter {
  readonly id = 'capture';
  lastRequest: SpawnRequest | null = null;
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async spawn(req: SpawnRequest): Promise<SpawnResult> {
    this.lastRequest = req;
    return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
  }
}

async function makeSandwichDeps(): Promise<{
  deps: DispatcherDeps;
  capture: CaptureAdapter;
  repoRoot: string;
  sessionDir: string;
}> {
  const repoRoot = await mkdtemp(resolve(tmpdir(), 'crumb-disp-repo-'));
  const sessionDir = await mkdtemp(resolve(tmpdir(), 'crumb-disp-sess-'));
  await mkdir(resolve(repoRoot, 'agents'), { recursive: true });
  const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
  await writeFile(transcriptPath, '');
  const writer = new TranscriptWriter({
    path: transcriptPath,
    sessionId: 'sess-disp-test',
  });
  const registry = new AdapterRegistry();
  const capture = new CaptureAdapter();
  registry.register(capture);
  const deps: DispatcherDeps = {
    writer,
    registry,
    sessionId: 'sess-disp-test',
    sessionDir,
    transcriptPath,
    repoRoot,
  };
  return { deps, capture, repoRoot, sessionDir };
}

class FastAdapter implements Adapter {
  readonly id = 'stub-fast';
  spawnCount = 0;
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async spawn(): Promise<SpawnResult> {
    this.spawnCount += 1;
    return { exitCode: 0, stdout: 'fast', stderr: '', durationMs: 1 };
  }
}

class HangingIgnoresSignal implements Adapter {
  readonly id = 'stub-hang-ignore';
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async spawn(_req: SpawnRequest): Promise<SpawnResult> {
    const start = Date.now();
    await new Promise((r) => setTimeout(r, 200));
    return { exitCode: 0, stdout: '', stderr: '', durationMs: Date.now() - start };
  }
}

class HangingCooperative implements Adapter {
  readonly id = 'stub-hang-coop';
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
  async spawn(req: SpawnRequest): Promise<SpawnResult> {
    return new Promise<SpawnResult>((resolveResult) => {
      const start = Date.now();
      const finish = (exitCode: number, stderr: string): void => {
        resolveResult({ exitCode, stdout: '', stderr, durationMs: Date.now() - start });
      };
      const timer = setTimeout(() => finish(0, ''), 5000);
      timer.unref?.();
      req.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          finish(124, 'aborted by signal');
        },
        { once: true },
      );
    });
  }
}

async function readEvents(path: string): Promise<Message[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Message);
}

async function makeTimeoutDeps(
  adapter: Adapter,
  perSpawnTimeoutMs: number,
): Promise<DispatcherDeps> {
  const dir = await mkdtemp(resolve(tmpdir(), 'crumb-dispatch-test-'));
  const sessionDir = resolve(dir, 'session');
  await mkdir(sessionDir, { recursive: true });
  const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
  await writeFile(transcriptPath, '');
  const writer = new TranscriptWriter({ path: transcriptPath, sessionId: 'sess-test' });
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const repoRoot = resolve(dir, 'repo');
  await mkdir(resolve(repoRoot, 'agents'), { recursive: true });
  await writeFile(resolve(repoRoot, 'agents', 'builder.md'), '# stub builder sandwich\n');
  return {
    writer,
    registry,
    sessionId: 'sess-test',
    sessionDir,
    transcriptPath,
    repoRoot,
    perSpawnTimeoutMs,
  };
}

const spawnEffect: Effect = {
  type: 'spawn',
  actor: 'builder',
  adapter: '',
};

describe('dispatcher — v0.2.0 G4 sandwich override', () => {
  it('passes base sandwich path unchanged when no local + no appends', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    const basePath = resolve(repoRoot, 'agents/builder.md');
    await writeFile(basePath, '# base builder sandwich\n');
    const eff: Effect = {
      type: 'spawn',
      actor: 'builder',
      adapter: 'capture',
      sandwich_appends: [],
    };
    await dispatch(eff, deps);
    expect(capture.lastRequest?.sandwichPath).toBe(basePath);
  });

  it('assembles base + appends into sessions/<id>/agent-workspace/<actor>/sandwich.assembled.md', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    const basePath = resolve(repoRoot, 'agents/builder.md');
    await writeFile(basePath, '# base builder sandwich\n');
    const eff: Effect = {
      type: 'spawn',
      actor: 'builder',
      adapter: 'capture',
      sandwich_appends: [
        { source_id: '01H0000000000000000000001A', text: 'rule one' },
        { source_id: '01H0000000000000000000002A', text: 'rule two' },
      ],
    };
    await dispatch(eff, deps);
    const expected = resolve(sessionDir, 'agent-workspace', 'builder', 'sandwich.assembled.md');
    expect(capture.lastRequest?.sandwichPath).toBe(expected);
    const assembled = await readFile(expected, 'utf-8');
    expect(assembled).toContain('# base builder sandwich');
    expect(assembled).toContain('rule one');
    expect(assembled).toContain('rule two');
    expect(assembled).toContain('source=01H0000000000000000000001A');
  });

  it('includes agents/<actor>.local.md when present', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    const basePath = resolve(repoRoot, 'agents/builder.md');
    const localPath = resolve(repoRoot, 'agents/builder.local.md');
    await writeFile(basePath, '# base builder sandwich\n');
    await writeFile(localPath, '# local override — phaser 4 forbidden\n');
    const eff: Effect = {
      type: 'spawn',
      actor: 'builder',
      adapter: 'capture',
      sandwich_appends: [],
    };
    await dispatch(eff, deps);
    const expected = resolve(sessionDir, 'agent-workspace', 'builder', 'sandwich.assembled.md');
    expect(capture.lastRequest?.sandwichPath).toBe(expected);
    const assembled = await readFile(expected, 'utf-8');
    expect(assembled).toContain('# base builder sandwich');
    expect(assembled).toContain('phaser 4 forbidden');
    expect(assembled).toContain(`begin local override (${localPath})`);
  });

  it('orders parts: base → local → appends', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    const basePath = resolve(repoRoot, 'agents/builder.md');
    const localPath = resolve(repoRoot, 'agents/builder.local.md');
    await writeFile(basePath, 'BASE_MARKER');
    await writeFile(localPath, 'LOCAL_MARKER');
    const eff: Effect = {
      type: 'spawn',
      actor: 'builder',
      adapter: 'capture',
      sandwich_appends: [{ source_id: '01H0000000000000000000003A', text: 'APPEND_MARKER' }],
    };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    const baseIdx = assembled.indexOf('BASE_MARKER');
    const localIdx = assembled.indexOf('LOCAL_MARKER');
    const appendIdx = assembled.indexOf('APPEND_MARKER');
    expect(baseIdx).toBeGreaterThanOrEqual(0);
    expect(localIdx).toBeGreaterThan(baseIdx);
    expect(appendIdx).toBeGreaterThan(localIdx);
    expect(basename(capture.lastRequest!.sandwichPath)).toBe('sandwich.assembled.md');
    expect(existsSync(capture.lastRequest!.sandwichPath)).toBe(true);
  });
});

describe('dispatcher usage forwarding', () => {
  class UsageAdapter implements Adapter {
    readonly id = 'stub-usage';
    async health(): Promise<{ ok: boolean }> {
      return { ok: true };
    }
    async spawn(): Promise<SpawnResult> {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 42,
        usage: {
          tokens_in: 1500,
          tokens_out: 800,
          cache_read: 1200,
          cache_write: 200,
          cost_usd: 0.0123,
          model: TEST_MODELS.claudeOpus,
        },
      };
    }
  }

  it('folds adapter SpawnResult.usage into agent.stop metadata', async () => {
    const adapter = new UsageAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const stop = events.find((e) => e.kind === 'agent.stop');
    expect(stop).toBeDefined();
    expect(stop?.metadata).toMatchObject({
      latency_ms: 42,
      tokens_in: 1500,
      tokens_out: 800,
      cache_read: 1200,
      cache_write: 200,
      cost_usd: 0.0123,
      model: TEST_MODELS.claudeOpus,
    });
  });

  it('omits token fields when adapter does not surface usage', async () => {
    const adapter = new FastAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const stop = events.find((e) => e.kind === 'agent.stop');
    expect(stop?.metadata?.latency_ms).toBeDefined();
    expect(stop?.metadata?.tokens_in).toBeUndefined();
    expect(stop?.metadata?.cost_usd).toBeUndefined();
  });

  // PR-LeakAudit-O1 follow-up — pre-fix agent.wake / agent.stop emitted
  // metadata.model only when the active preset had a binding entry.
  // Ambient (no preset) sessions left model=null on every wake/stop —
  // researcher (0/39) + verifier (0/58) full blackout in 01KQV4CC.
  it('stamps inferred model on agent.wake + agent.stop in ambient mode (no preset binding)', async () => {
    // Use an adapter id that maps to a known fallback (claude-local →
    // claude-sonnet-4-6) but DON'T pass a binding effect — so we
    // exercise the inferBindingFromAdapter() fallback path.
    class AmbientClaudeAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(): Promise<SpawnResult> {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new AmbientClaudeAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    const stop = events.find((e) => e.kind === 'agent.stop');
    // Pre-fix: metadata.model was undefined on both. Post-fix: stamped
    // from inferBindingFromAdapter('claude-local') = claude-sonnet-4-6.
    expect(wake?.metadata?.model).toBe(TEST_MODELS.claudeSonnet);
    expect(stop?.metadata?.model).toBe(TEST_MODELS.claudeSonnet);
    expect(wake?.metadata?.harness).toBe('claude-code');
    expect(wake?.metadata?.provider).toBe('anthropic');
    expect(stop?.metadata?.harness).toBe('claude-code');
    expect(stop?.metadata?.provider).toBe('anthropic');
  });

  // PR-CodexPlanGate (2026-05-07) — Codex plan-tier model gating. The
  // dispatcher reads `~/.codex/auth.json` plan via probeCodexPlan + matches
  // against checkCodexModelCompat; incompatible (model, plan) pairs get
  // substituted to claude-local with kind=audit BEFORE the LLM spawn. This
  // guards against the session-01KQYX8VPWXX7G5CZ2SYTFGJVK incident where
  // builder spawned on codex-local with gpt-5.5-codex against a ChatGPT
  // Pro Lite account → 400 error 3× → circuit OPEN → wedge.
  describe('codex plan-tier model gate (PR-CodexPlanGate)', () => {
    it('codex-local + prolite + gpt-5.5-codex → substituted to claude-local with kind=audit body=codex_plan_model_incompatible', async () => {
      // Stub adapter that pretends to be claude-local (so the substitution
      // target resolves). codex-local registration is implicit — gate
      // detects mismatch BEFORE registry.get(adapterId) on the substituted
      // adapter, so we just need the swap target installed.
      class StubClaudeLocal implements Adapter {
        readonly id = 'claude-local';
        async health(): Promise<{ ok: boolean }> {
          return { ok: true };
        }
        async spawn(): Promise<SpawnResult> {
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        }
      }
      const adapter = new StubClaudeLocal();
      const deps = await makeTimeoutDeps(adapter, 1000);
      // Bind builder to codex with gpt-5.5-codex (the incident shape).
      deps.preset = {
        actors: {
          builder: {
            harness: 'codex',
            provider: 'openai',
            model: 'gpt-5.5-codex',
            sandwich: 'agents/builder.md',
          },
        },
      } as unknown as typeof deps.preset;
      // Probe healthy + plan='prolite' (the disallowed combo).
      resetAdapterHealthCache();
      primeAdapterHealthCacheForTest('codex-local', { healthy: true, reason: 'test-fixture' });
      resetCodexAuthCacheForTest();
      primeCodexPlanForTest('prolite');

      await dispatch({ ...spawnEffect, adapter: 'codex-local' }, deps);

      const events = await readEvents(deps.transcriptPath);
      const audit = events.find(
        (e) => e.kind === 'audit' && /codex_plan_model_incompatible/.test(e.body ?? ''),
      );
      expect(audit, 'codex_plan_model_incompatible audit not emitted').toBeDefined();
      expect(audit?.body).toContain("'gpt-5.5-codex'");
      expect(audit?.body).toContain("'prolite'");
      expect(audit?.metadata?.adapter_substituted).toBe(true);
      // The actual spawn must have run on claude-local (not codex).
      const wake = events.find((e) => e.kind === 'agent.wake');
      expect(wake?.metadata?.harness).toBe('claude-code');
    });

    it('codex-local + apikey + gpt-5.5-codex → no substitution (apikey allows codex-tuned)', async () => {
      class StubCodex implements Adapter {
        readonly id = 'codex-local';
        async health(): Promise<{ ok: boolean }> {
          return { ok: true };
        }
        async spawn(): Promise<SpawnResult> {
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        }
      }
      const adapter = new StubCodex();
      const deps = await makeTimeoutDeps(adapter, 1000);
      deps.preset = {
        actors: {
          builder: {
            harness: 'codex',
            provider: 'openai',
            model: 'gpt-5.5-codex',
            sandwich: 'agents/builder.md',
          },
        },
      } as unknown as typeof deps.preset;
      resetAdapterHealthCache();
      primeAdapterHealthCacheForTest('codex-local', { healthy: true, reason: 'test-fixture' });
      resetCodexAuthCacheForTest();
      primeCodexPlanForTest('apikey');

      await dispatch({ ...spawnEffect, adapter: 'codex-local' }, deps);

      const events = await readEvents(deps.transcriptPath);
      const audit = events.find(
        (e) => e.kind === 'audit' && /codex_plan_model_incompatible/.test(e.body ?? ''),
      );
      expect(audit).toBeUndefined();
      // Spawn ran on codex-local (no substitution).
      const wake = events.find((e) => e.kind === 'agent.wake');
      expect(wake?.metadata?.harness).toBe('codex');
    });
  });

  // PR-Tier2-Drift-Consolidation (2026-05-06) — inferBindingFromAdapter
  // was a 5-case switch with hardcoded provider+model strings that mirrored
  // HARNESS_DEFAULT_MODEL in preset-loader.ts. Post-PR they share one SoT.
  // This test pins the contract: every adapter id known to the dispatcher
  // resolves to a non-null binding whose (harness, provider, model) match
  // the same fields HARNESS_DEFAULT_MODEL exposes for the resolved harness.
  // Drift = test fails. Adding a new adapter requires touching both
  // ADAPTER_PRIMARY_HARNESS and HARNESS_DEFAULT_MODEL.
  it('PR-Tier2-Drift: every known adapter id resolves via shared HARNESS_DEFAULT_MODEL SoT', async () => {
    // Cover each adapter id by spawning an adapter with that id under
    // ambient mode (no preset binding) → wake metadata is sourced from
    // inferBindingFromAdapter → derived from HARNESS_DEFAULT_MODEL.
    type AdapterId = 'claude-local' | 'codex-local' | 'gemini-local' | 'gemini-sdk' | 'mock';
    const expected: Record<AdapterId, { harness: string; provider: string; model: string }> = {
      'claude-local': {
        harness: 'claude-code',
        provider: 'anthropic',
        model: TEST_MODELS.claudeSonnet,
      },
      'codex-local': { harness: 'codex', provider: 'openai', model: TEST_MODELS.codex },
      'gemini-local': {
        harness: 'gemini-cli',
        provider: 'google',
        model: TEST_MODELS.gemini,
      },
      'gemini-sdk': { harness: 'gemini-sdk', provider: 'google', model: TEST_MODELS.gemini },
      mock: { harness: 'mock', provider: 'none', model: TEST_MODELS.mock },
    };
    for (const adapterId of Object.keys(expected) as AdapterId[]) {
      class Stub implements Adapter {
        readonly id = adapterId;
        async health(): Promise<{ ok: boolean }> {
          return { ok: true };
        }
        async spawn(): Promise<SpawnResult> {
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        }
      }
      const adapter = new Stub();
      const deps = await makeTimeoutDeps(adapter, 1000);
      // Pre-spawn probe spawns the adapter's CLI binary (codex --version etc.)
      // which CI doesn't have. Prime the cache so the probe short-circuits to
      // healthy. claude-local + mock skip the probe entirely (live.ts:296).
      resetAdapterHealthCache();
      primeAdapterHealthCacheForTest(adapterId, { healthy: true, reason: 'test-fixture' });
      // PR-CodexPlanGate (2026-05-07) — prime codex plan as null so the gate
      // is opt-in (matches "no ~/.codex/auth.json" runtime case). Without
      // this, the dispatcher would read the host machine's actual auth.json
      // and might restrict gpt-5.5-codex on prolite plans → substitution
      // path triggers, registry doesn't have claude-local for the swap.
      resetCodexAuthCacheForTest();
      primeCodexPlanForTest(null);
      await dispatch({ ...spawnEffect, adapter: adapterId }, deps);
      const events = await readEvents(deps.transcriptPath);
      const wake = events.find((e) => e.kind === 'agent.wake');
      const exp = expected[adapterId];
      expect(wake?.metadata?.harness, `adapter=${adapterId}`).toBe(exp.harness);
      expect(wake?.metadata?.provider, `adapter=${adapterId}`).toBe(exp.provider);
      expect(wake?.metadata?.model, `adapter=${adapterId}`).toBe(exp.model);
    }
  });

  // PR-SubstitutionStamp (B option, 2026-05-06) — when reducer sets
  // adapter_override (e.g. circuit-OPEN swap to claude-local) but a preset
  // binding still says harness=codex, dispatcher should detect the mismatch
  // and stamp metadata.model from the ACTUAL adapter's default + preserve
  // the binding's intended_model. Pre-PR observed in 01KQWJT1: researcher
  // metadata showed (harness=claude-code, provider=anthropic, model=
  // gemini-3.1-pro-preview) — incoherent because the dispatcher used the
  // binding's model regardless of which adapter actually ran.
  it('marks adapter_substituted + stamps actual model when reducer override differs from binding', async () => {
    class TruthAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(): Promise<SpawnResult> {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new TruthAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    // Simulate reducer: effect.adapter='claude-local' (override applied)
    // but the active preset binding still says builder.harness='codex'.
    deps.preset = {
      actors: {
        builder: {
          harness: 'codex',
          provider: 'openai',
          model: TEST_MODELS.codex,
          sandwich: 'agents/builder.md',
        },
      },
    } as unknown as typeof deps.preset;
    await dispatch({ ...spawnEffect, adapter: 'claude-local' }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    const stop = events.find((e) => e.kind === 'agent.stop');
    // metadata.model = ACTUAL adapter's default (claude-sonnet-4-6 for
    // claude-local), NOT binding.model (gpt-5.5-codex).
    expect(wake?.metadata?.model).toBe(TEST_MODELS.claudeSonnet);
    expect(stop?.metadata?.model).toBe(TEST_MODELS.claudeSonnet);
    expect(wake?.metadata?.harness).toBe('claude-code');
    expect(stop?.metadata?.harness).toBe('claude-code');
    // intended_model preserves the user's binding intent for OTel
    // gen_ai.request.model semantics.
    expect(wake?.metadata?.intended_model).toBe(TEST_MODELS.codex);
    expect(stop?.metadata?.intended_model).toBe(TEST_MODELS.codex);
    expect(wake?.metadata?.adapter_substituted).toBe(true);
    expect(stop?.metadata?.adapter_substituted).toBe(true);
  });

  // PR-ResearcherStage2Binding (2026-05-06) — `@ambient` sentinel from
  // pickAdapter('researcher') Stage 2 means "follow binding". Dispatcher
  // resolves to binding's adapter WITHOUT marking substitution. Pre-fix the
  // reducer returned 'claude-local' which the substitution gate then swapped
  // against any non-claude binding (e.g. researcher=gemini-cli was overridden
  // to claude-local with adapter_substituted=true), silently ignoring user
  // intent.
  it('PR-ResearcherStage2Binding: @ambient sentinel + binding=gemini-cli → resolves to gemini-local without flagging substitution', async () => {
    let captured: SpawnRequest | null = null;
    class GeminiCaptureAdapter implements Adapter {
      readonly id = 'gemini-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(req: SpawnRequest): Promise<SpawnResult> {
        captured = req;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new GeminiCaptureAdapter();
    // Pin gemini-local to healthy so dispatcher's pre-spawn probe doesn't
    // spawn `gemini --version` (CI may not have the binary; an unhealthy
    // probe would substitute claude-local + adapter_substituted=true and
    // mask the behavior under test).
    resetAdapterHealthCache();
    primeAdapterHealthCacheForTest('gemini-local', { healthy: true, reason: 'test-fixture' });
    const deps = await makeTimeoutDeps(adapter, 1000);
    deps.preset = {
      actors: {
        researcher: {
          harness: 'gemini-cli',
          provider: 'google',
          model: TEST_MODELS.gemini,
          sandwich: 'agents/researcher.md',
        },
      },
    } as unknown as typeof deps.preset;
    // Provide a researcher sandwich so assembleSandwich doesn't fail.
    await writeFile(resolve(deps.repoRoot, 'agents', 'researcher.md'), '# stub researcher\n');
    await dispatch({ type: 'spawn', actor: 'researcher', adapter: FOLLOW_BINDING_ADAPTER }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    const stop = events.find((e) => e.kind === 'agent.stop');
    // Resolves to binding's adapter, NOT claude-local.
    expect(wake?.metadata?.harness).toBe('gemini-cli');
    expect(wake?.metadata?.provider).toBe('google');
    expect(wake?.metadata?.model).toBe(TEST_MODELS.gemini);
    expect(stop?.metadata?.harness).toBe('gemini-cli');
    // NOT a substitution — sentinel resolution is the intended path.
    expect(wake?.metadata?.adapter_substituted).toBeUndefined();
    expect(stop?.metadata?.adapter_substituted).toBeUndefined();
    expect(wake?.metadata?.intended_model).toBeUndefined();
    // SpawnRequest also reflects binding (not claude-local).
    expect(captured).not.toBeNull();
    expect(captured!.harness).toBe('gemini-cli');
    expect(captured!.provider).toBe('google');
    expect(captured!.model).toBe(TEST_MODELS.gemini);
  });

  it('PR-ResearcherStage2Binding: @ambient sentinel + no preset binding → falls back to claude-local without flagging substitution', async () => {
    class AmbientFallbackAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(): Promise<SpawnResult> {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new AmbientFallbackAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    // No preset binding — pure ambient. Sentinel must resolve to the universal
    // claude-local fallback, NOT throw or treat as substitution.
    await writeFile(resolve(deps.repoRoot, 'agents', 'researcher.md'), '# stub researcher\n');
    await dispatch({ type: 'spawn', actor: 'researcher', adapter: FOLLOW_BINDING_ADAPTER }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    expect(wake?.metadata?.harness).toBe('claude-code');
    expect(wake?.metadata?.model).toBe(TEST_MODELS.claudeSonnet);
    expect(wake?.metadata?.adapter_substituted).toBeUndefined();
    expect(wake?.metadata?.intended_model).toBeUndefined();
  });

  // PR-OptB-ResearchPlan + Hardening (2026-05-06) — `phase_hint='research-plan'`
  // prepends a `## Phase 1.5 ACTIVE` marker to the assembled sandwich so
  // planner-lead dispatches into the research_plan emission path. Without this
  // the LLM reads the default Phase A (Socratic+Concept) flow even when the
  // reducer routed to it post-Stage-1. The marker is plain markdown — it has
  // no behavior gate beyond what the planner-lead.md sandwich does with it.
  it('PR-OptB-ResearchPlan: phase_hint=research-plan injects ## Phase 1.5 ACTIVE marker into assembled sandwich', async () => {
    let captured: SpawnRequest | null = null;
    class PlannerCaptureAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(req: SpawnRequest): Promise<SpawnResult> {
        captured = req;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new PlannerCaptureAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    // Provide a planner-lead sandwich so assembleSandwich doesn't fail.
    await writeFile(
      resolve(deps.repoRoot, 'agents', 'planner-lead.md'),
      '# stub planner-lead sandwich\n',
    );
    await dispatch(
      {
        type: 'spawn',
        actor: 'planner-lead',
        adapter: 'claude-local',
        phase_hint: 'research-plan',
      },
      deps,
    );

    expect(captured).not.toBeNull();
    const assembled = await readFile(captured!.sandwichPath, 'utf-8');
    expect(assembled).toContain('## Phase 1.5 ACTIVE — emit step.research_plan only');
    expect(assembled).toContain('Do NOT emit step.design / spec');
    // Base sandwich text is still present (the marker is appended, not a replace).
    expect(assembled).toContain('# stub planner-lead sandwich');
  });

  it('PR-OptB-ResearchPlan: no phase_hint → no Phase 1.5 marker (default Phase A/B path)', async () => {
    let captured: SpawnRequest | null = null;
    class CaptureAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(req: SpawnRequest): Promise<SpawnResult> {
        captured = req;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new CaptureAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await writeFile(
      resolve(deps.repoRoot, 'agents', 'planner-lead.md'),
      '# stub planner-lead sandwich\n',
    );
    await dispatch({ type: 'spawn', actor: 'planner-lead', adapter: 'claude-local' }, deps);

    expect(captured).not.toBeNull();
    const assembled = await readFile(captured!.sandwichPath, 'utf-8');
    expect(assembled).not.toContain('Phase 1.5 ACTIVE');
  });

  // PR-SubstitutionStamp-spawnArgs (2026-05-06) — same flag also rewires the
  // SpawnRequest harness/provider/model so the subprocess's CRUMB_* env vars
  // reflect the actual adapter (not binding intent). Pre-PR wake/stop were
  // correct (PR #253) but actor-emit events (step.research / step.judge etc)
  // got binding.model stamped via subprocess's stampEnvMetadata.
  it('passes substituted adapter values to adapter.spawn() so subprocess env reflects actual run', async () => {
    let captured: SpawnRequest | null = null;
    class CaptureAdapter implements Adapter {
      readonly id = 'claude-local';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(req: SpawnRequest): Promise<SpawnResult> {
        captured = req;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      }
    }
    const adapter = new CaptureAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    deps.preset = {
      actors: {
        builder: {
          harness: 'codex',
          provider: 'openai',
          model: TEST_MODELS.codex,
          sandwich: 'agents/builder.md',
        },
      },
    } as unknown as typeof deps.preset;
    await dispatch({ ...spawnEffect, adapter: 'claude-local' }, deps);

    expect(captured).not.toBeNull();
    // The CRUMB_* env vars come from these SpawnRequest fields. Post-PR they
    // reflect the substituted adapter (claude-local) not binding intent.
    expect(captured!.harness).toBe('claude-code');
    expect(captured!.provider).toBe('anthropic');
    expect(captured!.model).toBe(TEST_MODELS.claudeSonnet);
  });

  // PR-LeakAudit-O7 — pre-fix `tool.call` events lacked `parent_event_id`,
  // breaking Studio waterfall sub-bar pairing + OTel parent-span attr.
  // 0/126 tool.call events had a backref in 01KQV4CC.
  it('stamps tool.call parent_event_id = wakeId for sub-span pairing', async () => {
    // Adapter that emits one tool.call via onProgress, then exits.
    class ProgressAdapter implements Adapter {
      readonly id = 'mock';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(req: SpawnRequest): Promise<SpawnResult> {
        req.onProgress?.({
          kind: 'tool_use',
          summary: 'Bash test command',
          tool: 'Bash',
          elapsed_ms: 42,
        });
        // Wait one tick so the writer flushes the tool.call before the
        // dispatcher writes agent.stop (preserves transcript order).
        await new Promise((r) => setTimeout(r, 10));
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 50 };
      }
    }
    const adapter = new ProgressAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    const toolCall = events.find((e) => e.kind === 'tool.call');
    expect(wake?.id).toBeDefined();
    expect(toolCall?.parent_event_id).toBe(wake?.id);
  });
});

describe('dispatcher — G-C length bias firewall (verifier-only)', () => {
  it('injects artifact length context into verifier sandwich when artifacts exist', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    await writeFile(resolve(repoRoot, 'agents/verifier.md'), '# verifier base\n');
    const artifactsDir = resolve(sessionDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(resolve(artifactsDir, 'spec.md'), '# spec\n'.repeat(50));
    await writeFile(resolve(artifactsDir, 'game.html'), '<html>'.repeat(200));
    const eff: Effect = { type: 'spawn', actor: 'verifier', adapter: 'capture' };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    expect(assembled).toContain('# verifier base');
    expect(assembled).toContain('Artifact length context');
    expect(assembled).toContain('spec.md:');
    expect(assembled).toContain('game.html:');
    expect(assembled).toContain('source=system:length-context@v1');
    // Reminds the judge not to use length as a quality signal
    expect(assembled).toContain('length is not quality');
  });

  it('does NOT inject length context for builder spawns (D2/D6 immune per Rubric-Anchored Judging NeurIPS 2025)', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    await writeFile(resolve(repoRoot, 'agents/builder.md'), '# builder base\n');
    const artifactsDir = resolve(sessionDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(resolve(artifactsDir, 'spec.md'), '# spec\n');
    const eff: Effect = { type: 'spawn', actor: 'builder', adapter: 'capture' };
    await dispatch(eff, deps);
    // Builder gets the base sandwich path unchanged (no length context to inject).
    expect(capture.lastRequest!.sandwichPath).toBe(resolve(repoRoot, 'agents/builder.md'));
  });

  it('verifier without artifacts emits no length context (graceful no-op)', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    await writeFile(resolve(repoRoot, 'agents/verifier.md'), '# verifier base\n');
    // No artifacts dir → length context list is empty → assembleSandwich's
    // additive-only fast path returns the base sandwich path.
    const eff: Effect = { type: 'spawn', actor: 'verifier', adapter: 'capture' };
    await dispatch(eff, deps);
    expect(capture.lastRequest!.sandwichPath).toBe(resolve(repoRoot, 'agents/verifier.md'));
  });

  it('reports byte + token counts for present artifacts only', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    await writeFile(resolve(repoRoot, 'agents/verifier.md'), '# verifier base\n');
    const artifactsDir = resolve(sessionDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    // Only spec.md exists; DESIGN.md / tuning.json / game.html absent
    await writeFile(resolve(artifactsDir, 'spec.md'), 'x'.repeat(800));
    const eff: Effect = { type: 'spawn', actor: 'verifier', adapter: 'capture' };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    expect(assembled).toContain('spec.md: 800B (~200 tokens)');
    expect(assembled).not.toContain('DESIGN.md:');
    expect(assembled).not.toContain('game.html:');
  });

  it('length context appends BEFORE user-supplied sandwich_appends so user notes win', async () => {
    const { deps, capture, repoRoot, sessionDir } = await makeSandwichDeps();
    await writeFile(resolve(repoRoot, 'agents/verifier.md'), '# verifier base\n');
    const artifactsDir = resolve(sessionDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(resolve(artifactsDir, 'spec.md'), 'x');
    const eff: Effect = {
      type: 'spawn',
      actor: 'verifier',
      adapter: 'capture',
      sandwich_appends: [{ source_id: '01H0000000000USERNOTE', text: 'USER_NOTE_LAST' }],
    };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    const lengthIdx = assembled.indexOf('Artifact length context');
    const userIdx = assembled.indexOf('USER_NOTE_LAST');
    expect(lengthIdx).toBeGreaterThan(0);
    expect(userIdx).toBeGreaterThan(lengthIdx);
  });
});

describe('dispatcher — adapter.spawn() throw recovery (PR #258)', () => {
  // Pre-PR: 4 throw paths in gemini-local + gemini-sdk would skip the
  // post-spawn error event + agent.stop emit, leaving the session with
  // only `dispatch.spawn note` + `agent.wake` and then silence forever
  // (coordinator's IIFE .catch(fail) rejected the run promise).
  // Post-PR: catch synthesizes SpawnResult{exitCode=-1, stderr=err.message}
  // → existing post-spawn code emits kind=error + kind=agent.stop normally.
  it('catches adapter.spawn throw, emits kind=error + agent.stop', async () => {
    class ThrowingAdapter implements Adapter {
      readonly id = 'mock';
      async health(): Promise<{ ok: boolean }> {
        return { ok: true };
      }
      async spawn(): Promise<SpawnResult> {
        throw new Error('sandwich not found: /missing/path');
      }
    }
    const adapter = new ThrowingAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    // Should NOT throw — dispatcher catches, synthesizes result, emits stop.
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const wake = events.find((e) => e.kind === 'agent.wake');
    const error = events.find((e) => e.kind === 'error');
    const stop = events.find((e) => e.kind === 'agent.stop');
    expect(wake).toBeDefined();
    expect(error).toBeDefined();
    expect(error?.body).toContain('exited -1');
    expect(stop).toBeDefined();
    // Stop event should reflect the synthesized exit code.
    expect(stop?.body).toContain('exit=-1');
  });
});

describe('dispatcher per_spawn_timeout', () => {
  it('fast spawn completes without recording an error', async () => {
    const adapter = new FastAdapter();
    const deps = await makeTimeoutDeps(adapter, 1000);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    expect(adapter.spawnCount).toBe(1);
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    const stop = events.find((e) => e.kind === 'agent.stop');
    expect(stop).toBeDefined();
    expect(stop?.body).not.toMatch(/timed out/);
  }, 5_000);

  it('records per_spawn_timeout error when adapter ignores the abort signal', async () => {
    const adapter = new HangingIgnoresSignal();
    const deps = await makeTimeoutDeps(adapter, 50);
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);

    const events = await readEvents(deps.transcriptPath);
    const err = events.find((e) => e.kind === 'error');
    expect(err).toBeDefined();
    expect(err?.body).toMatch(/per_spawn_timeout/);
    expect(err?.data).toMatchObject({ reason: 'per_spawn_timeout', timeout_ms: 50 });
    const stop = events.find((e) => e.kind === 'agent.stop');
    expect(stop?.body).toMatch(/timed out/);
  }, 5_000);

  it('cooperative adapter exits early on abort and dispatcher records timeout', async () => {
    const adapter = new HangingCooperative();
    const deps = await makeTimeoutDeps(adapter, 50);
    const t0 = Date.now();
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(2000);

    const events = await readEvents(deps.transcriptPath);
    const err = events.find((e) => e.kind === 'error');
    expect(err).toBeDefined();
    expect(err?.body).toMatch(/per_spawn_timeout/);
    expect(err?.data).toMatchObject({
      reason: 'per_spawn_timeout',
      timeout_ms: 50,
      exit_code: 124,
    });
  }, 5_000);
});

describe('parseInlineRefs', () => {
  it('extracts inline_skills + inline_specialists from frontmatter', () => {
    const md = [
      '---',
      'name: planner-lead',
      'inline_skills:',
      '  - skills/parallel-dispatch.md',
      'inline_specialists:',
      '  - agents/specialists/concept-designer.md',
      '  - agents/specialists/visual-designer.md',
      '  - agents/specialists/game-design.md',
      '---',
      '',
      '# body',
    ].join('\n');
    const { skills, specialists } = parseInlineRefs(md);
    expect(skills).toEqual(['skills/parallel-dispatch.md']);
    expect(specialists).toEqual([
      'agents/specialists/concept-designer.md',
      'agents/specialists/visual-designer.md',
      'agents/specialists/game-design.md',
    ]);
  });

  it('returns empty when no frontmatter', () => {
    expect(parseInlineRefs('# just a heading\n')).toEqual({ skills: [], specialists: [] });
  });

  it('returns empty when frontmatter unterminated', () => {
    expect(parseInlineRefs('---\nname: x\ninline_skills:\n  - a.md\n')).toEqual({
      skills: [],
      specialists: [],
    });
  });

  it('stops list parsing at the next non-list line', () => {
    const md = [
      '---',
      'name: x',
      'inline_skills:',
      '  - skills/a.md',
      '  - skills/b.md',
      'activation_condition: |',
      '  some block',
      '---',
    ].join('\n');
    const { skills } = parseInlineRefs(md);
    expect(skills).toEqual(['skills/a.md', 'skills/b.md']);
  });
});

describe('dispatcher — inline-read assembler (v0.3.1)', () => {
  it('embeds files declared in inline_skills + inline_specialists', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    await mkdir(resolve(repoRoot, 'agents/specialists'), { recursive: true });
    await mkdir(resolve(repoRoot, 'skills'), { recursive: true });
    await writeFile(
      resolve(repoRoot, 'agents/builder.md'),
      [
        '---',
        'name: builder',
        'inline_skills:',
        '  - skills/tdd-iron-law.md',
        'inline_specialists:',
        '  - agents/specialists/game-design.md',
        '---',
        '',
        '# Builder',
      ].join('\n'),
    );
    await writeFile(resolve(repoRoot, 'skills/tdd-iron-law.md'), 'TDD_IRON_LAW_BODY');
    await writeFile(
      resolve(repoRoot, 'agents/specialists/game-design.md'),
      'GAME_DESIGN_CONTRACT_BODY',
    );
    const eff: Effect = { type: 'spawn', actor: 'builder', adapter: 'capture' };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    expect(assembled).toContain('TDD_IRON_LAW_BODY');
    expect(assembled).toContain('GAME_DESIGN_CONTRACT_BODY');
    expect(assembled).toContain('begin inlined skill (skills/tdd-iron-law.md)');
    expect(assembled).toContain('begin inlined specialist (agents/specialists/game-design.md)');
  });

  it('emits a MISSING marker when a declared inline file is absent', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    await writeFile(
      resolve(repoRoot, 'agents/builder.md'),
      [
        '---',
        'name: builder',
        'inline_specialists:',
        '  - agents/specialists/does-not-exist.md',
        '---',
        '',
        '# Builder',
      ].join('\n'),
    );
    const eff: Effect = { type: 'spawn', actor: 'builder', adapter: 'capture' };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    expect(assembled).toContain('inline specialist MISSING: agents/specialists/does-not-exist.md');
  });

  it('places inlined refs after base but before event-protocol', async () => {
    const { deps, capture, repoRoot } = await makeSandwichDeps();
    await mkdir(resolve(repoRoot, 'skills'), { recursive: true });
    await writeFile(resolve(repoRoot, 'agents/_event-protocol.md'), 'EVENT_PROTOCOL_BODY');
    await writeFile(
      resolve(repoRoot, 'agents/builder.md'),
      [
        '---',
        'name: builder',
        'inline_skills:',
        '  - skills/tdd-iron-law.md',
        '---',
        '',
        'BASE_MARKER',
      ].join('\n'),
    );
    await writeFile(resolve(repoRoot, 'skills/tdd-iron-law.md'), 'SKILL_MARKER');
    const eff: Effect = { type: 'spawn', actor: 'builder', adapter: 'capture' };
    await dispatch(eff, deps);
    const assembled = await readFile(capture.lastRequest!.sandwichPath, 'utf-8');
    const baseIdx = assembled.indexOf('BASE_MARKER');
    const skillIdx = assembled.indexOf('SKILL_MARKER');
    const protoIdx = assembled.indexOf('EVENT_PROTOCOL_BODY');
    expect(baseIdx).toBeGreaterThanOrEqual(0);
    expect(skillIdx).toBeGreaterThan(baseIdx);
    expect(protoIdx).toBeGreaterThan(skillIdx);
  });
});

describe('dispatcher idle-timeout (v0.3.1)', () => {
  class SilentHangAdapter implements Adapter {
    readonly id = 'silent-hang';
    async health(): Promise<{ ok: boolean }> {
      return { ok: true };
    }
    async spawn(req: SpawnRequest): Promise<SpawnResult> {
      return new Promise<SpawnResult>((resolveResult) => {
        const start = Date.now();
        const finish = (exitCode: number, stderr: string): void => {
          resolveResult({ exitCode, stdout: '', stderr, durationMs: Date.now() - start });
        };
        const timer = setTimeout(() => finish(0, ''), 5000);
        timer.unref?.();
        req.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            finish(124, 'aborted');
          },
          { once: true },
        );
      });
    }
  }

  class ChattyHangAdapter implements Adapter {
    readonly id = 'chatty-hang';
    async health(): Promise<{ ok: boolean }> {
      return { ok: true };
    }
    async spawn(req: SpawnRequest): Promise<SpawnResult> {
      return new Promise<SpawnResult>((resolveResult) => {
        const start = Date.now();
        const ping = setInterval(() => req.onStdoutActivity?.(), 30);
        ping.unref?.();
        const finish = (exitCode: number, stderr: string): void => {
          clearInterval(ping);
          resolveResult({ exitCode, stdout: '', stderr, durationMs: Date.now() - start });
        };
        const wallTimer = setTimeout(() => finish(0, ''), 5000);
        wallTimer.unref?.();
        req.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(wallTimer);
            finish(124, 'aborted');
          },
          { once: true },
        );
      });
    }
  }

  async function makeIdleDeps(
    adapter: Adapter,
    perSpawnTimeoutMs: number,
    perSpawnIdleTimeoutMs: number,
  ): Promise<DispatcherDeps> {
    const dir = await mkdtemp(resolve(tmpdir(), 'crumb-dispatch-idle-'));
    const sessionDir = resolve(dir, 'session');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
    await writeFile(transcriptPath, '');
    const writer = new TranscriptWriter({ path: transcriptPath, sessionId: 'sess-idle' });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const repoRoot = resolve(dir, 'repo');
    await mkdir(resolve(repoRoot, 'agents'), { recursive: true });
    await writeFile(resolve(repoRoot, 'agents', 'builder.md'), '# stub\n');
    return {
      writer,
      registry,
      sessionId: 'sess-idle',
      sessionDir,
      transcriptPath,
      repoRoot,
      perSpawnTimeoutMs,
      perSpawnIdleTimeoutMs,
    };
  }

  it('idle-timeout fires when adapter is silent past idle budget', async () => {
    const adapter = new SilentHangAdapter();
    const deps = await makeIdleDeps(adapter, 5000, 100);
    const t0 = Date.now();
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(2000);
    const events = await readEvents(deps.transcriptPath);
    const err = events.find((e) => e.kind === 'error');
    expect(err?.data).toMatchObject({
      reason: 'per_spawn_timeout',
      timeout_kind: 'idle',
      timeout_ms: 100,
    });
    expect(err?.body).toMatch(/silent for 100ms/);
  }, 5_000);

  it('idle-timeout does NOT fire while adapter pings stdout activity', async () => {
    const adapter = new ChattyHangAdapter();
    const deps = await makeIdleDeps(adapter, 200, 100);
    const t0 = Date.now();
    await dispatch({ ...spawnEffect, adapter: adapter.id }, deps);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(2000);
    const events = await readEvents(deps.transcriptPath);
    const err = events.find((e) => e.kind === 'error');
    // wall-clock fires before idle because activity keeps idle reset
    expect(err?.data).toMatchObject({
      reason: 'per_spawn_timeout',
      timeout_kind: 'wall_clock',
      timeout_ms: 200,
    });
  }, 5_000);
});

describe('readLatestBuildProvider', () => {
  async function writeTranscript(lines: string[]): Promise<string> {
    const dir = await mkdtemp(resolve(tmpdir(), 'crumb-buildprov-'));
    const path = resolve(dir, 'transcript.jsonl');
    await writeFile(path, lines.join('\n') + '\n');
    return path;
  }

  it('returns metadata.provider from the most recent kind=build event', async () => {
    const path = await writeTranscript([
      JSON.stringify({ id: '1', kind: 'goal', body: 'x' }),
      JSON.stringify({ id: '2', kind: 'build', metadata: { provider: 'openai' } }),
      JSON.stringify({ id: '3', kind: 'qa.result' }),
    ]);
    expect(await readLatestBuildProvider(path)).toBe('openai');
  });

  it('walks backwards: returns the latest build provider when multiple exist', async () => {
    const path = await writeTranscript([
      JSON.stringify({ id: '1', kind: 'build', metadata: { provider: 'openai' } }),
      JSON.stringify({ id: '2', kind: 'build', metadata: { provider: 'anthropic' } }),
    ]);
    expect(await readLatestBuildProvider(path)).toBe('anthropic');
  });

  it('returns undefined when no build event exists yet', async () => {
    const path = await writeTranscript([
      JSON.stringify({ id: '1', kind: 'goal' }),
      JSON.stringify({ id: '2', kind: 'spec' }),
    ]);
    expect(await readLatestBuildProvider(path)).toBeUndefined();
  });

  it('returns undefined when build event omits metadata.provider', async () => {
    const path = await writeTranscript([JSON.stringify({ id: '1', kind: 'build' })]);
    expect(await readLatestBuildProvider(path)).toBeUndefined();
  });

  it('returns undefined for missing transcript file', async () => {
    expect(await readLatestBuildProvider('/tmp/does-not-exist-' + Date.now())).toBeUndefined();
  });

  it('skips malformed lines without crashing', async () => {
    const path = await writeTranscript([
      'not json {',
      JSON.stringify({ id: '1', kind: 'build', metadata: { provider: 'google' } }),
      'also not json',
    ]);
    expect(await readLatestBuildProvider(path)).toBe('google');
  });
});

describe('buildVerifierInputBundle', () => {
  async function makeBundleEnv(): Promise<{ transcriptPath: string; sessionDir: string }> {
    const dir = await mkdtemp(resolve(tmpdir(), 'crumb-judge-input-'));
    const sessionDir = resolve(dir, 'session');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
    return { transcriptPath, sessionDir };
  }

  async function readBundle(path: string): Promise<{ kind?: string; id?: string }[]> {
    const raw = await readFile(path, 'utf-8');
    return raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as { kind?: string; id?: string });
  }

  it('whitelists goal / spec / build / qa.result / artifact.created / step.research.video', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal', body: 'g' }),
        JSON.stringify({ id: '2', kind: 'step.concept', body: 'planner reasoning' }),
        JSON.stringify({ id: '3', kind: 'spec', body: 's' }),
        JSON.stringify({ id: '4', kind: 'step.research.video', body: 'v1' }),
        JSON.stringify({ id: '5', kind: 'step.research', body: 'planner synthesis' }),
        JSON.stringify({ id: '6', kind: 'step.research.video', body: 'v2' }),
        JSON.stringify({ id: '7', kind: 'build', body: 'b' }),
        JSON.stringify({ id: '8', kind: 'qa.result', data: { exec_exit_code: 0 } }),
        JSON.stringify({ id: '9', kind: 'artifact.created' }),
      ].join('\n') + '\n',
    );
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    const bundle = await readBundle(bundlePath);
    const kinds = bundle.map((e) => e.kind);
    expect(kinds).toEqual([
      'goal',
      'spec',
      'build',
      'qa.result',
      'artifact.created',
      'step.research.video',
      'step.research.video',
    ]);
  });

  it('blocks planner reasoning and prior verifier output', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal' }),
        JSON.stringify({ id: '2', kind: 'step.concept', body: 'framing' }),
        JSON.stringify({ id: '3', kind: 'step.design', body: 'design' }),
        JSON.stringify({ id: '4', kind: 'step.research', body: 'synth' }),
        JSON.stringify({ id: '5', kind: 'step.judge', body: 'grader' }),
        JSON.stringify({ id: '6', kind: 'judge.score', body: 'prior round' }),
        JSON.stringify({ id: '7', kind: 'verify.result', body: 'legacy alias' }),
        JSON.stringify({ id: '8', kind: 'agent.thought_summary', body: 'private cot' }),
        JSON.stringify({ id: '9', kind: 'note', body: 'dispatcher' }),
        JSON.stringify({ id: '10', kind: 'audit', body: 'validator' }),
        JSON.stringify({ id: '11', kind: 'user.intervene', body: 'user hint' }),
      ].join('\n') + '\n',
    );
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    const bundle = await readBundle(bundlePath);
    expect(bundle.map((e) => e.kind)).toEqual(['goal']);
  });

  it('keeps only the LATEST spec / build / qa.result / artifact.created', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'spec', body: 'old spec' }),
        JSON.stringify({ id: '2', kind: 'build', body: 'old build' }),
        JSON.stringify({ id: '3', kind: 'qa.result', data: { exec_exit_code: 1 } }),
        JSON.stringify({ id: '4', kind: 'spec', body: 'new spec' }),
        JSON.stringify({ id: '5', kind: 'build', body: 'new build' }),
        JSON.stringify({ id: '6', kind: 'qa.result', data: { exec_exit_code: 0 } }),
      ].join('\n') + '\n',
    );
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    const bundle = await readBundle(bundlePath);
    expect(bundle).toHaveLength(3);
    expect(bundle.map((e) => e.id)).toEqual(['4', '5', '6']);
  });

  it('treats spec.update as an updated spec (latest in the spec slot)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'spec', body: 'v1' }),
        JSON.stringify({ id: '2', kind: 'spec.update', body: 'v2' }),
      ].join('\n') + '\n',
    );
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    const bundle = await readBundle(bundlePath);
    expect(bundle).toHaveLength(1);
    expect(bundle[0].kind).toBe('spec.update');
    expect(bundle[0].id).toBe('2');
  });

  it('keeps ALL step.research.video events (D5 evidence is multi-source)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'step.research.video', body: 'v1' }),
        JSON.stringify({ id: '2', kind: 'step.research.video', body: 'v2' }),
        JSON.stringify({ id: '3', kind: 'step.research.video', body: 'v3' }),
      ].join('\n') + '\n',
    );
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    const bundle = await readBundle(bundlePath);
    expect(bundle).toHaveLength(3);
  });

  it('writes empty bundle when transcript is missing', async () => {
    const { sessionDir } = await makeBundleEnv();
    const missing = resolve(sessionDir, 'no-such.jsonl');
    const bundlePath = await buildVerifierInputBundle(missing, sessionDir);
    const raw = await readFile(bundlePath, 'utf-8');
    expect(raw).toBe('');
  });

  it('writes the bundle into agent-workspace/verifier/judge-input.jsonl', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(transcriptPath, JSON.stringify({ id: '1', kind: 'goal' }) + '\n');
    const bundlePath = await buildVerifierInputBundle(transcriptPath, sessionDir);
    expect(bundlePath).toBe(
      resolve(sessionDir, 'agent-workspace', 'verifier', 'judge-input.jsonl'),
    );
  });
});

// PR-LeakAudit P3 (audit GAP-1) — buildPlannerInputBundle is the planner
// counterpart of buildVerifierInputBundle. Phase A spawns get no bundle
// (only `goal` exists, so the cold path's "read the goal directly" works).
// Phase B spawns get a curated subset: goal + step.socratic + step.concept
// + step.research synthesis + user.intervene (NOT step.research.video frames).
describe('buildPlannerInputBundle — PR-LeakAudit P3 plan-input bundle', () => {
  async function makeBundleEnv(): Promise<{ transcriptPath: string; sessionDir: string }> {
    const dir = await mkdtemp(resolve(tmpdir(), 'crumb-plan-input-'));
    const sessionDir = resolve(dir, 'sess');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
    return { transcriptPath, sessionDir };
  }

  async function readBundle(path: string): Promise<{ kind?: string; id?: string }[]> {
    const raw = await readFile(path, 'utf-8');
    return raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  }

  it('writes the bundle into agent-workspace/planner-lead/plan-input.jsonl', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(transcriptPath, JSON.stringify({ id: '1', kind: 'goal' }) + '\n');
    const bundlePath = await buildPlannerInputBundle(transcriptPath, sessionDir);
    expect(bundlePath).toBe(
      resolve(sessionDir, 'agent-workspace', 'planner-lead', 'plan-input.jsonl'),
    );
  });

  it('writes empty bundle when transcript is missing', async () => {
    const { sessionDir } = await makeBundleEnv();
    const missing = resolve(sessionDir, 'no-such.jsonl');
    const bundlePath = await buildPlannerInputBundle(missing, sessionDir);
    const raw = await readFile(bundlePath, 'utf-8');
    expect(raw).toBe('');
  });

  it('Phase A — bundle contains only goal (no step.research yet)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      JSON.stringify({ id: '1', kind: 'goal', body: 'match-3 game' }) + '\n',
    );
    const bundle = await readBundle(await buildPlannerInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual(['goal']);
  });

  it('Phase B — bundle contains goal + step.socratic + step.concept + step.research', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal' }),
        JSON.stringify({ id: '2', kind: 'step.socratic' }),
        JSON.stringify({ id: '3', kind: 'step.concept' }),
        JSON.stringify({ id: '4', kind: 'step.research' }),
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildPlannerInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual([
      'goal',
      'step.socratic',
      'step.concept',
      'step.research',
    ]);
  });

  it('drops step.research.video frames (Phase B should NOT re-introduce video tool noise)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal' }),
        JSON.stringify({ id: '2', kind: 'step.research.video', body: 'frame 1' }),
        JSON.stringify({ id: '3', kind: 'step.research.video', body: 'frame 2' }),
        JSON.stringify({ id: '4', kind: 'step.research', body: 'synthesis' }),
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildPlannerInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual(['goal', 'step.research']);
    expect(bundle.some((e) => e.kind === 'step.research.video')).toBe(false);
  });

  it('preserves all user.intervene events (operator may steer between Phase A and B)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal' }),
        JSON.stringify({ id: '2', kind: 'step.research' }),
        JSON.stringify({ id: '3', kind: 'user.intervene', body: 'use red palette' }),
        JSON.stringify({ id: '4', kind: 'user.intervene', body: 'add safe-zone' }),
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildPlannerInputBundle(transcriptPath, sessionDir));
    const interveneCount = bundle.filter((e) => e.kind === 'user.intervene').length;
    expect(interveneCount).toBe(2);
  });

  it('drops planner-lead tool.call / note tool noise (the actual leak it closes)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ id: '1', kind: 'goal' }),
        JSON.stringify({ id: '2', kind: 'tool.call', body: 'Bash' }),
        JSON.stringify({ id: '3', kind: 'tool.call', body: 'Read' }),
        JSON.stringify({ id: '4', kind: 'note', body: 'dispatcher meta' }),
        JSON.stringify({ id: '5', kind: 'step.research' }),
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildPlannerInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual(['goal', 'step.research']);
  });
});

describe('buildBuilderInputBundle — PR-BuilderInputBundle builder-input bundle', () => {
  async function makeBundleEnv(): Promise<{ transcriptPath: string; sessionDir: string }> {
    const dir = await mkdtemp(resolve(tmpdir(), 'crumb-build-input-'));
    const sessionDir = resolve(dir, 'sess');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = resolve(sessionDir, 'transcript.jsonl');
    return { transcriptPath, sessionDir };
  }

  async function readBundle(path: string): Promise<{ kind?: string; id?: string }[]> {
    const raw = await readFile(path, 'utf-8');
    return raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as { kind?: string; id?: string });
  }

  it('empty transcript → empty bundle', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(transcriptPath, '');
    const bundle = await readBundle(await buildBuilderInputBundle(transcriptPath, sessionDir));
    expect(bundle).toHaveLength(0);
  });

  it('initial build (goal + spec + step.design + step.research only) → those 4 in declared order', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        '{"id":"01H0000000000000000000000A","kind":"goal","body":"hearthstone clone"}',
        '{"id":"01H0000000000000000000000B","kind":"step.design","body":"two-board portrait"}',
        '{"id":"01H0000000000000000000000C","kind":"step.research","body":"3 lessons"}',
        '{"id":"01H0000000000000000000000D","kind":"spec","body":"sealed seed"}',
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildBuilderInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual(['goal', 'spec', 'step.design', 'step.research']);
  });

  it('rollback respawn (qa.result + verify.result + step.judge present) → all 7 + user.intervene appended', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        '{"id":"01H0000000000000000000000A","kind":"goal","body":"g"}',
        '{"id":"01H0000000000000000000000B","kind":"spec","body":"s"}',
        '{"id":"01H0000000000000000000000C","kind":"step.design","body":"d"}',
        '{"id":"01H0000000000000000000000D","kind":"step.research","body":"r"}',
        '{"id":"01H0000000000000000000000E","kind":"build","body":"b1"}',
        '{"id":"01H0000000000000000000000F","kind":"qa.result","body":"FAIL"}',
        '{"id":"01H0000000000000000000000G","kind":"step.judge","body":"Re-grader"}',
        '{"id":"01H0000000000000000000000H","kind":"verify.result","body":"FAIL"}',
        '{"id":"01H0000000000000000000000I","kind":"user.intervene","body":"focus on boot path"}',
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildBuilderInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual([
      'goal',
      'spec',
      'step.design',
      'step.research',
      'qa.result',
      'verify.result',
      'step.judge',
      'user.intervene',
    ]);
  });

  it('blocklist: build / artifact.created / step.research.video / agent.thought_summary / handoff.* / dispatch.spawn note are dropped', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        '{"id":"01H0000000000000000000000A","kind":"goal","body":"g"}',
        '{"id":"01H0000000000000000000000B","kind":"spec","body":"s"}',
        '{"id":"01H0000000000000000000000C","kind":"build","body":"b"}',
        '{"id":"01H0000000000000000000000D","kind":"artifact.created","body":"a"}',
        '{"id":"01H0000000000000000000000E","kind":"step.research.video","body":"v"}',
        '{"id":"01H0000000000000000000000F","kind":"agent.thought_summary","body":"private"}',
        '{"id":"01H0000000000000000000000G","kind":"handoff.requested","body":"h"}',
        '{"id":"01H0000000000000000000000H","kind":"note","body":"dispatch.spawn"}',
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildBuilderInputBundle(transcriptPath, sessionDir));
    expect(bundle.map((e) => e.kind)).toEqual(['goal', 'spec']);
  });

  it('spec.update supersedes spec slot (latest wins)', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(
      transcriptPath,
      [
        '{"id":"01H0000000000000000000000A","kind":"goal","body":"g"}',
        '{"id":"01H0000000000000000000000B","kind":"spec","body":"v1"}',
        '{"id":"01H0000000000000000000000C","kind":"spec.update","body":"v2"}',
      ].join('\n') + '\n',
    );
    const bundle = await readBundle(await buildBuilderInputBundle(transcriptPath, sessionDir));
    const specEntry = bundle.find((e) => e.id === '01H0000000000000000000000C');
    expect(specEntry).toBeDefined();
    expect(specEntry?.kind).toBe('spec.update');
  });

  it('writes build-input.jsonl under <sessionDir>/agent-workspace/builder/', async () => {
    const { transcriptPath, sessionDir } = await makeBundleEnv();
    await writeFile(transcriptPath, '{"kind":"goal","body":"g"}\n');
    const path = await buildBuilderInputBundle(transcriptPath, sessionDir);
    expect(path).toContain('/agent-workspace/builder/build-input.jsonl');
  });
});
