import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SPAWN_PROMPT,
  makeLineSplitter,
  parseClaudeStreamProgress,
  parseCodexStreamProgress,
  resolvePromptWithVideoRefs,
} from './_shared.js';
import type { SpawnRequest } from './types.js';

// Minimal SpawnRequest factory for prompt tests — only the fields the
// prompt resolver reads are populated.
const baseReq = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  actor: 'researcher',
  sessionId: 's1',
  sessionDir: '/tmp/s1',
  sandwichPath: '/tmp/s1/sandwich.md',
  transcriptPath: '/tmp/s1/transcript.jsonl',
  ...overrides,
});

describe('resolvePromptWithVideoRefs', () => {
  it('returns the default kickoff prompt when neither prompt nor videoRefs are set', () => {
    expect(resolvePromptWithVideoRefs(baseReq())).toBe(DEFAULT_SPAWN_PROMPT);
  });

  it('uses req.prompt when provided and skips the video block when no refs', () => {
    expect(resolvePromptWithVideoRefs(baseReq({ prompt: 'do the thing' }))).toBe('do the thing');
  });

  it('appends a video_refs block when videoRefs[] is non-empty', () => {
    const out = resolvePromptWithVideoRefs(
      baseReq({
        prompt: 'extract mechanics',
        videoRefs: ['https://youtube.com/abc', 'https://youtube.com/def'],
      }),
    );
    expect(out).toContain('extract mechanics');
    expect(out).toContain('--- video_refs');
    expect(out).toContain('1. https://youtube.com/abc');
    expect(out).toContain('2. https://youtube.com/def');
    expect(out).toContain('--- end video_refs ---');
  });

  it('drops empty / non-string entries from videoRefs before formatting', () => {
    const out = resolvePromptWithVideoRefs(
      baseReq({
        prompt: 'p',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        videoRefs: ['https://ok', '', null as any, 'https://also'],
      }),
    );
    expect(out).toContain('1. https://ok');
    expect(out).toContain('2. https://also');
    expect(out).not.toMatch(/3\.\s*$/m);
  });

  it('omits the video block entirely when videoRefs is undefined', () => {
    const out = resolvePromptWithVideoRefs(baseReq({ prompt: 'p' }));
    expect(out).toBe('p');
    expect(out).not.toContain('--- video_refs');
  });

  it('omits the video block when videoRefs[] is empty', () => {
    const out = resolvePromptWithVideoRefs(baseReq({ prompt: 'p', videoRefs: [] }));
    expect(out).toBe('p');
  });
});

describe('makeLineSplitter', () => {
  it('yields complete lines and buffers partial trailing input', () => {
    const out: string[] = [];
    const sp = makeLineSplitter();
    sp.feed('first\nsec', (l) => out.push(l));
    expect(out).toEqual(['first']);
    sp.feed('ond\nthird', (l) => out.push(l));
    expect(out).toEqual(['first', 'second']);
    sp.flush((l) => out.push(l));
    expect(out).toEqual(['first', 'second', 'third']);
  });

  it('handles \\r\\n line endings', () => {
    const out: string[] = [];
    const sp = makeLineSplitter();
    sp.feed('alpha\r\nbeta\r\n', (l) => out.push(l));
    expect(out).toEqual(['alpha', 'beta']);
  });
});

describe('parseClaudeStreamProgress', () => {
  it('parses tool_use with file_path into a normalized event', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Write', input: { file_path: 'artifacts/game/index.html' } },
        ],
      },
    });
    const evt = parseClaudeStreamProgress(line);
    expect(evt).toEqual({
      kind: 'tool_use',
      tool: 'Write',
      summary: 'Write artifacts/game/index.html',
      path: 'artifacts/game/index.html',
    });
  });

  it('parses thinking events', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: '...' }] },
    });
    expect(parseClaudeStreamProgress(line)?.kind).toBe('thinking');
  });

  it('parses tool_result events from user role', () => {
    const line = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: 'ok' }] },
    });
    expect(parseClaudeStreamProgress(line)?.kind).toBe('tool_result');
  });

  it('returns null for system / init / non-JSON lines', () => {
    expect(parseClaudeStreamProgress('not json')).toBeNull();
    expect(
      parseClaudeStreamProgress(JSON.stringify({ type: 'system', subtype: 'init' })),
    ).toBeNull();
  });
});

describe('parseCodexStreamProgress', () => {
  it('parses tool_call with path', () => {
    const evt = parseCodexStreamProgress(
      JSON.stringify({ event: 'tool_call', name: 'apply_patch', arguments: { path: 'src/x.ts' } }),
    );
    expect(evt?.kind).toBe('tool_use');
    expect(evt?.path).toBe('src/x.ts');
    expect(evt?.tool).toBe('apply_patch');
  });

  it('parses agent_reasoning as thinking', () => {
    const evt = parseCodexStreamProgress(JSON.stringify({ event: 'agent_reasoning' }));
    expect(evt?.kind).toBe('thinking');
  });

  it('returns null for unknown event names', () => {
    expect(parseCodexStreamProgress(JSON.stringify({ event: 'session.init' }))).toBeNull();
  });
});
