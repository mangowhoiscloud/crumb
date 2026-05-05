/**
 * NewSessionForm — cascading harness × model new-session creation.
 *
 * Per DESIGN.md §4.3 and migration plan §6 (PR #143 redesign spec).
 * Layout:
 *   ┌── Goal (multi-line textarea) ─────────────────────────────┐
 *   ├── Preset chips (full-width row) ──────────────────────────┤
 *   └── (advanced) Per-actor cascade table:
 *         actor │ harness ▾ │ model ▾  (model disabled until harness picked)
 *
 * Cascading rules (DESIGN.md §4.3 state matrix):
 *   - Preset chip selected → bindings auto-fill (read-only badge)
 *   - Custom mode → harness dropdown active, model dropdown disabled until
 *     harness chosen
 *   - Harness picked → model dropdown populates with the harness's models
 *     only (filtered from adapterCache)
 *   - Unhealthy adapter → harness option visible with red dot; selecting
 *     it surfaces install/auth hint inline
 */

import { useMemo, useState } from 'react';
import { api, type AdapterStatus } from '../lib/api';

interface Props {
  adapters: AdapterStatus[];
  onSpawned: () => void;
}

const ACTORS = ['planner-lead', 'researcher', 'builder', 'verifier'] as const;
type Actor = (typeof ACTORS)[number];

interface Preset {
  id: string;
  label: string;
  description: string;
  requires: string[];
}

// PR-DropSoloSdk: solo + sdk-enterprise retired. solo was a thin label
// over ambient; sdk-enterprise had no dedicated SDK adapter
// implementation. Users who previously used `solo` should run with
// preset='' (ambient — follows the entry host).
const PRESETS: Preset[] = [
  { id: '', label: 'ambient', description: 'follow the entry host', requires: [] },
  { id: 'mock', label: 'mock', description: 'deterministic, $0', requires: ['mock'] },
  {
    id: 'bagelcode-cross-3way',
    label: 'cross-3way',
    description: 'builder=codex · verifier=gemini-cli · rest=claude-local',
    // v0.5 PR-Bindings — all 3 providers must be installed + authenticated.
    // claude-local is required because planner-lead / researcher /
    // coordinator slots fall back to ambient (= claude-local in the typical
    // Claude Code entry). Was missing in the pre-v0.5 vanilla studio.
    requires: ['claude-local', 'codex-local', 'gemini-cli-local'],
  },
  {
    id: 'bagelcode-video-research',
    label: 'video-research',
    description: 'researcher=gemini-sdk (Gemini 3.1 Pro video Part), rest=ambient',
    // PR-VideoFlow-Round2 — gemini-sdk is the only path that ingests
    // YouTube as a structured fileData.fileUri Part. Requires GEMINI_API_KEY
    // (or GOOGLE_API_KEY) — gemini-cli's OAuth doesn't unlock the SDK path.
    requires: ['claude-local', 'gemini-sdk'],
  },
];

interface Binding {
  harness?: string;
  model?: string;
}

export function NewSessionForm({ adapters, onSpawned }: Props) {
  const [goal, setGoal] = useState('');
  const [preset, setPreset] = useState('');
  const [bindings, setBindings] = useState<Record<Actor, Binding>>({
    'planner-lead': {},
    researcher: {},
    builder: {},
    verifier: {},
  });
  // v0.5 PR-Video — research video URLs (YouTube / mp4 / file path) sent
  // as goal.data.video_refs. Toggle hides itself unless gemini-cli-local
  // is available + authenticated; researcher actor routes to gemini-cli's
  // native YouTube URL path (Gemini 3.1 Pro) when set, else stays
  // text-only.
  const [videoOn, setVideoOn] = useState(false);
  const [videoRefsText, setVideoRefsText] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [pending, setPending] = useState(false);

  const installedAdapters = useMemo(
    () => adapters.filter((a) => a.installed && a.authenticated !== false),
    [adapters],
  );

  // Video research requires gemini-sdk (Gemini API key) — gemini-cli has no
  // video pipeline. PR-VideoFlow-Round2 grounding (2026-05-05) confirmed
  // YouTube URLs in `gemini -p` text aren't auto-ingested as video; only the
  // SDK's structured `Part(fileData.fileUri)` produces grounded D5 evidence.
  // The toggle is rendered always (so the feature is discoverable) but
  // disabled with an inline guidance message until GEMINI_API_KEY (or
  // GOOGLE_API_KEY) is exported and Studio is restarted.
  const geminiSdkAvailable = useMemo(
    () => installedAdapters.some((a) => a.id === 'gemini-sdk'),
    [installedAdapters],
  );

  const presetIsRunnable = (p: Preset): boolean =>
    p.requires.every((req) => installedAdapters.some((a) => a.id === req));

  const submit = async (): Promise<void> => {
    if (!goal.trim()) {
      setFeedback({ text: 'goal is required', tone: 'err' });
      return;
    }
    setPending(true);
    setFeedback({ text: 'spawning crumb run…', tone: 'ok' });
    try {
      const body: {
        goal: string;
        preset?: string;
        bindings?: typeof bindings;
        video_refs?: string[];
      } = {
        goal: goal.trim(),
      };
      if (preset) body.preset = preset;
      // v0.5 PR-Bindings — bindings overlay applies even with a preset
      // (preset-loader.ts §applyCliBindings overlays cliBindings on top
      // of preset.actors[*]); pre-v0.5 the form blocked this branch
      // because the backend ignored body.bindings unless ambient. Now
      // forwarded as-is — repeated `--bind` CLI flags reach
      // src/dispatcher/preset-loader.ts → highest-priority overlay.
      const customized = Object.values(bindings).some((b) => b.harness || b.model);
      if (customized) body.bindings = bindings;
      // PR-VideoFlow-Round2 — video_refs only when gemini-sdk is
      // authenticated AND toggle is on AND textarea has at least one
      // non-empty line. Goal reducer flips state.goal_has_video_refs which
      // routes researcher to the gemini-sdk video Part construction path
      // (Gemini 3.1 Pro structured fileData.fileUri ingestion).
      if (videoOn && geminiSdkAvailable) {
        const refs = videoRefsText
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (refs.length > 0) body.video_refs = refs;
      }
      await api.spawnRun(body);
      setFeedback({ text: 'spawned. transcript will appear below.', tone: 'ok' });
      setGoal('');
      setPreset('');
      setBindings({ 'planner-lead': {}, researcher: {}, builder: {}, verifier: {} });
      setVideoOn(false);
      setVideoRefsText('');
      onSpawned();
    } catch (err: unknown) {
      setFeedback({ text: (err as Error).message, tone: 'err' });
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--space-3)',
        padding: 'var(--space-3)',
        background: 'var(--surface-card)',
        border: '1px solid var(--hairline)',
        borderRadius: 'var(--r-md)',
      }}
    >
      <textarea
        value={goal}
        onChange={(e) => setGoal(e.target.value)}
        rows={3}
        placeholder="game goal — e.g., '60s 고양이 퍼즐, 콤보 보너스 포함'"
        style={{
          width: '100%',
          fontFamily: 'var(--font-body)',
          fontSize: 13,
          padding: 'var(--space-2)',
          border: '1px solid var(--hairline)',
          borderRadius: 'var(--r-sm)',
          background: 'var(--canvas)',
          color: 'var(--ink)',
          resize: 'vertical',
          minHeight: 60,
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
        }}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
        {PRESETS.map((p) => {
          const runnable = presetIsRunnable(p);
          const active = preset === p.id;
          return (
            <button
              key={p.id || 'ambient'}
              type="button"
              disabled={!runnable}
              onClick={() => setPreset(p.id)}
              title={p.description + (p.requires.length ? ` · needs ${p.requires.join(', ')}` : '')}
              style={{
                ...presetChipStyle,
                background: active ? 'var(--surface-2)' : 'transparent',
                borderColor: active ? 'var(--primary)' : 'var(--hairline)',
                color: runnable ? 'var(--ink)' : 'var(--ink-tertiary)',
                opacity: runnable ? 1 : 0.4,
                cursor: runnable ? 'pointer' : 'not-allowed',
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {/* PR-VideoFlow-Round2 — Video research toggle is always rendered for
          discoverability. When gemini-sdk is unauthenticated (no
          GEMINI_API_KEY / GOOGLE_API_KEY env), the checkbox is disabled
          and an inline hint explains how to enable. The researcher actor
          routes to gemini-sdk's structured fileData.fileUri Part when refs
          are non-empty (Gemini 3.1 Pro frame extraction); otherwise stays
          text-only via claude-local. */}
      <div style={{ fontSize: 12 }}>
        <label
          style={{
            display: 'flex',
            gap: 6,
            alignItems: 'center',
            color: geminiSdkAvailable ? 'var(--ink-muted)' : 'var(--ink-tertiary)',
            cursor: geminiSdkAvailable ? 'pointer' : 'not-allowed',
            opacity: geminiSdkAvailable ? 1 : 0.6,
          }}
          title={
            geminiSdkAvailable
              ? 'Researcher routes to gemini-sdk for structured video Part construction'
              : 'Requires GEMINI_API_KEY (or GOOGLE_API_KEY) — see hint below'
          }
        >
          <input
            type="checkbox"
            checked={videoOn && geminiSdkAvailable}
            disabled={!geminiSdkAvailable}
            onChange={(e) => setVideoOn(e.target.checked)}
          />
          <span>Video research (YouTube / mp4)</span>
        </label>
        {!geminiSdkAvailable && (
          <div
            style={{
              marginTop: 'var(--space-1)',
              padding: 'var(--space-2)',
              border: '1px dashed var(--hairline)',
              borderRadius: 'var(--r-sm)',
              background: 'var(--surface-2)',
              color: 'var(--ink-muted)',
              fontSize: 11,
              lineHeight: 1.45,
            }}
          >
            Video research uses Gemini 3.1 Pro&apos;s native YouTube URL ingestion via the
            Gemini SDK — gemini-cli has no video pipeline (
            <a
              href="https://github.com/google-gemini/gemini-cli/issues/1691"
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--primary)' }}
            >
              issue #1691
            </a>
            ), so the SDK is the only path that produces grounded video evidence.
            <ol style={{ margin: 'var(--space-1) 0 0 var(--space-3)', paddingLeft: 0 }}>
              <li>
                Get a key at{' '}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: 'var(--primary)' }}
                >
                  aistudio.google.com/apikey
                </a>
                .
              </li>
              <li>
                Export it before launching Studio:{' '}
                <code
                  style={{
                    fontFamily: 'var(--font-mono)',
                    background: 'var(--canvas)',
                    padding: '0 4px',
                    borderRadius: 2,
                  }}
                >
                  export GEMINI_API_KEY=…
                </code>{' '}
                (or <code style={{ fontFamily: 'var(--font-mono)' }}>GOOGLE_API_KEY</code>).
              </li>
              <li>
                Restart Studio. The Adapters panel should show <em>Gemini SDK</em> as
                authenticated.
              </li>
            </ol>
          </div>
        )}
        {videoOn && geminiSdkAvailable && (
          <textarea
            value={videoRefsText}
            onChange={(e) => setVideoRefsText(e.target.value)}
            rows={2}
            placeholder="YouTube URLs (watch / shorts / youtu.be), one per line"
            style={{
              marginTop: 'var(--space-1)',
              width: '100%',
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              padding: 'var(--space-2)',
              border: '1px solid var(--hairline)',
              borderRadius: 'var(--r-sm)',
              background: 'var(--canvas)',
              color: 'var(--ink)',
              resize: 'vertical',
            }}
          />
        )}
      </div>

      <details
        style={{ fontSize: 12 }}
        onToggle={(e) => {
          if (!(e.currentTarget as HTMLDetailsElement).open && !preset) setPreset('');
        }}
      >
        <summary style={{ cursor: 'pointer', color: 'var(--ink-muted)', userSelect: 'none' }}>
          Custom binding (per-actor harness × model) — applied as override
        </summary>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '110px 1fr 1fr',
            gap: 'var(--space-2)',
            marginTop: 'var(--space-3)',
            alignItems: 'center',
          }}
        >
          {ACTORS.map((actor) => {
            const harnessChoice = bindings[actor].harness ?? '';
            const harnessAdapter = installedAdapters.find((a) => a.id === harnessChoice);
            return (
              <ActorBindingRow
                key={actor}
                actor={actor}
                adapters={installedAdapters}
                harnessChoice={harnessChoice}
                modelChoice={bindings[actor].model ?? ''}
                harnessAdapter={harnessAdapter}
                onHarnessChange={(value) =>
                  setBindings((prev) => ({
                    ...prev,
                    [actor]: { harness: value, model: undefined },
                  }))
                }
                onModelChange={(value) =>
                  setBindings((prev) => ({ ...prev, [actor]: { ...prev[actor], model: value } }))
                }
              />
            );
          })}
        </div>
      </details>

      <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
        <button
          type="button"
          onClick={submit}
          disabled={pending || !goal.trim()}
          style={{
            ...primaryBtnStyle,
            opacity: pending || !goal.trim() ? 0.5 : 1,
            cursor: pending || !goal.trim() ? 'not-allowed' : 'pointer',
          }}
        >
          {pending ? '…' : 'Run'}
        </button>
      </div>

      {feedback && (
        <div
          style={{
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: feedback.tone === 'err' ? 'var(--audit-fg)' : 'var(--ink-subtle)',
          }}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}

function ActorBindingRow({
  actor,
  adapters,
  harnessChoice,
  modelChoice,
  harnessAdapter,
  onHarnessChange,
  onModelChange,
}: {
  actor: Actor;
  adapters: AdapterStatus[];
  harnessChoice: string;
  modelChoice: string;
  harnessAdapter: AdapterStatus | undefined;
  onHarnessChange: (value: string) => void;
  onModelChange: (value: string) => void;
}) {
  return (
    <>
      <span
        style={{
          fontSize: 11,
          fontFamily: 'var(--font-mono)',
          color: 'var(--ink-muted)',
          textTransform: 'uppercase',
          letterSpacing: '0.3px',
        }}
      >
        {actor}
      </span>
      <select
        value={harnessChoice}
        onChange={(e) => onHarnessChange(e.target.value)}
        style={selectStyle}
      >
        <option value="">ambient</option>
        {adapters.map((a) => (
          <option key={a.id} value={a.id}>
            {a.display_name}
            {a.plan ? ` · ${a.plan}` : ''}
          </option>
        ))}
      </select>
      <select
        value={modelChoice}
        onChange={(e) => onModelChange(e.target.value)}
        disabled={!harnessAdapter}
        style={{
          ...selectStyle,
          opacity: harnessAdapter ? 1 : 0.45,
          cursor: harnessAdapter ? 'pointer' : 'not-allowed',
        }}
      >
        {!harnessAdapter ? (
          <option value="">pick harness first</option>
        ) : (
          <>
            <option value="">default</option>
            {(harnessAdapter.models ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </>
        )}
      </select>
    </>
  );
}

const presetChipStyle: React.CSSProperties = {
  fontSize: 11,
  fontFamily: 'var(--font-mono)',
  padding: '4px 10px',
  borderRadius: 'var(--r-pill)',
  border: '1px solid var(--hairline)',
};

const selectStyle: React.CSSProperties = {
  fontSize: 11,
  fontFamily: 'var(--font-mono)',
  padding: '4px 8px',
  border: '1px solid var(--hairline)',
  borderRadius: 'var(--r-sm)',
  background: 'var(--canvas)',
  color: 'var(--ink)',
  width: '100%',
};

const primaryBtnStyle: React.CSSProperties = {
  background: 'var(--primary)',
  color: 'var(--surface-card)',
  fontSize: 13,
  fontWeight: 600,
  padding: 'var(--space-2) var(--space-4)',
  border: 'none',
  borderRadius: 'var(--r-sm)',
};
