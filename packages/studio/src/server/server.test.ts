/**
 * SSE server smoke test. Starts a real HTTP server on port 0, hits each endpoint.
 */

import { mkdtemp, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, sep } from 'node:path';

import { describe, it, expect } from 'vitest';

import { startStudioServer } from './server.js';

async function fetchText(url: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
}

// node:fetch is experimental on Node 18 (slow startup; CI hits 5 s timeout).
// Skip the SSE smoke specs there — Node 20 / 22 still cover them.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const describeServer = NODE_MAJOR >= 20 ? describe : describe.skip;

describeServer('studio server', () => {
  it('serves studio HTML at /', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    process.env.CRUMB_HOME = home;
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob });
    try {
      // React client bundle (or the "not built" fallback when dist/client/
      // is absent in CI without a prior `npm run build`).
      const r = await fetchText(server.url);
      expect(r.status === 200 || r.status === 503).toBe(true);
      expect(r.body).toMatch(/<!doctype html>/i);
      // Both the live bundle and the fallback share the "Crumb" title prefix.
      expect(r.body).toContain('Crumb');
    } finally {
      await server.close();
    }
  });

  it('serves /api/sessions JSON', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-A');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, 'transcript.jsonl'),
      JSON.stringify({
        id: '1',
        ts: '2026-05-02T00:00:00.000Z',
        session_id: 'sess-A',
        from: 'user',
        kind: 'goal',
        body: 'hi',
      }) + '\n',
      'utf8',
    );
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob });
    try {
      // Allow chokidar's initial 'add' event to flush.
      await new Promise((r) => setTimeout(r, 200));
      const r = await fetch(server.url + 'api/sessions');
      const json = (await r.json()) as {
        sessions: Array<{ session_id: string; goal: string | null }>;
      };
      expect(json.sessions.some((s) => s.session_id === 'sess-A' && s.goal === 'hi')).toBe(true);
    } finally {
      await server.close();
    }
  });

  // PR-StudioSSE-LastEventId — wiki §10. Browser sends `Last-Event-ID:`
  // automatically on EventSource auto-reconnect. Server must:
  //   1. emit `id: <ulid>` on append events so the browser records them
  //   2. read the header on connect, slice s.history past it
  //   3. emit `gap` event when cursor isn't in the in-memory window
  it('emits `id:` line on append events for cursor tracking (Last-Event-ID)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-leid-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-leid-1');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, 'transcript.jsonl');
    // Pre-seed 3 events so backfill emits them on connect.
    const seedEvents = [
      {
        id: '01H0000000000000000000A001',
        ts: '2026-05-06T00:00:00.000Z',
        session_id: 'sess-leid-1',
        from: 'user',
        kind: 'goal',
        body: 'g',
      },
      {
        id: '01H0000000000000000000A002',
        ts: '2026-05-06T00:00:01.000Z',
        session_id: 'sess-leid-1',
        from: 'system',
        kind: 'session.start',
        body: 's',
      },
      {
        id: '01H0000000000000000000A003',
        ts: '2026-05-06T00:00:02.000Z',
        session_id: 'sess-leid-1',
        from: 'planner-lead',
        kind: 'note',
        body: 'n',
      },
    ];
    await writeFile(
      transcriptPath,
      seedEvents.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob, pollInterval: 50 });

    try {
      await new Promise((r) => setTimeout(r, 200));
      const controller = new AbortController();
      const res = await fetch(server.url + 'api/stream?session=sess-leid-1', {
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const start = Date.now();
      while (Date.now() - start < 3000 && (buf.match(/event: append/g) ?? []).length < 3) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      controller.abort();
      // Each append block should carry an `id:` line with the seed ULID.
      expect(buf).toContain('id: 01H0000000000000000000A001');
      expect(buf).toContain('id: 01H0000000000000000000A002');
      expect(buf).toContain('id: 01H0000000000000000000A003');
      // Heartbeats must NOT carry an id (would clobber the cursor).
      const heartbeatBlocks = buf
        .split('\n\n')
        .filter((block) => block.includes('event: heartbeat'));
      for (const block of heartbeatBlocks) {
        expect(block).not.toMatch(/^id:/m);
      }
    } finally {
      await server.close();
    }
  });

  it('replays only events AFTER Last-Event-ID on reconnect', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-leid2-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-leid-2');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, 'transcript.jsonl');
    const seed = [
      {
        id: '01H0000000000000000000B001',
        ts: '2026-05-06T00:00:00.000Z',
        session_id: 'sess-leid-2',
        from: 'user',
        kind: 'goal',
        body: 'g',
      },
      {
        id: '01H0000000000000000000B002',
        ts: '2026-05-06T00:00:01.000Z',
        session_id: 'sess-leid-2',
        from: 'system',
        kind: 'session.start',
        body: 's',
      },
      {
        id: '01H0000000000000000000B003',
        ts: '2026-05-06T00:00:02.000Z',
        session_id: 'sess-leid-2',
        from: 'planner-lead',
        kind: 'note',
        body: 'n',
      },
      {
        id: '01H0000000000000000000B004',
        ts: '2026-05-06T00:00:03.000Z',
        session_id: 'sess-leid-2',
        from: 'builder',
        kind: 'note',
        body: 'b',
      },
    ];
    await writeFile(transcriptPath, seed.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob, pollInterval: 50 });

    try {
      await new Promise((r) => setTimeout(r, 200));
      const controller = new AbortController();
      const res = await fetch(server.url + 'api/stream?session=sess-leid-2', {
        headers: { 'last-event-id': '01H0000000000000000000B002' },
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const start = Date.now();
      while (Date.now() - start < 3000) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if ((buf.match(/event: append/g) ?? []).length >= 2) break;
      }
      controller.abort();
      // Should NOT replay B001 / B002 (already consumed); should replay B003 + B004.
      expect(buf).not.toContain('id: 01H0000000000000000000B001');
      expect(buf).not.toContain('id: 01H0000000000000000000B002');
      expect(buf).toContain('id: 01H0000000000000000000B003');
      expect(buf).toContain('id: 01H0000000000000000000B004');
    } finally {
      await server.close();
    }
  });

  it('emits `gap` event when Last-Event-ID is outside the window', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-leid3-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-leid-3');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, 'transcript.jsonl');
    const seed = [
      {
        id: '01H0000000000000000000C001',
        ts: '2026-05-06T00:00:00.000Z',
        session_id: 'sess-leid-3',
        from: 'user',
        kind: 'goal',
        body: 'g',
      },
    ];
    await writeFile(transcriptPath, seed.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob, pollInterval: 50 });

    try {
      await new Promise((r) => setTimeout(r, 200));
      const controller = new AbortController();
      // Cursor that doesn't exist in s.history — server should emit `gap`.
      const res = await fetch(server.url + 'api/stream?session=sess-leid-3', {
        headers: { 'last-event-id': '01H0000000000000000000ZZZZ' },
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const start = Date.now();
      while (Date.now() - start < 3000 && !buf.includes('event: gap')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      controller.abort();
      expect(buf).toContain('event: gap');
      expect(buf).toContain('"last_known_id":"01H0000000000000000000ZZZZ"');
      // Crucially, the existing C001 event must NOT be replayed — gap was emitted instead.
      expect(buf).not.toContain('id: 01H0000000000000000000C001');
    } finally {
      await server.close();
    }
  });

  it('streams append events via SSE', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-B');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, 'transcript.jsonl');
    await writeFile(transcriptPath, '', 'utf8');
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({
      port: 0,
      bind: '127.0.0.1',
      glob,
      pollInterval: 50,
    });

    try {
      await new Promise((r) => setTimeout(r, 100));
      const controller = new AbortController();
      const ssePromise = (async () => {
        const res = await fetch(server.url + 'api/stream?session=*', { signal: controller.signal });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        const events: string[] = [];
        const start = Date.now();
        while (Date.now() - start < 3000) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (buf.includes('event: append')) {
            events.push('append');
            break;
          }
        }
        controller.abort();
        return events;
      })();

      // Wait briefly so SSE handshake completes, then append a line.
      await new Promise((r) => setTimeout(r, 200));
      await appendFile(
        transcriptPath,
        JSON.stringify({
          id: '1',
          ts: '2026-05-02T00:00:00.000Z',
          session_id: 'sess-B',
          from: 'user',
          kind: 'goal',
          body: 'hi',
        }) + '\n',
      );
      const events = await ssePromise;
      expect(events).toContain('append');
    } finally {
      await server.close();
    }
  });

  it('serves /api/sessions/:id/sandwich/:actor when assembled file exists', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-S');
    const swDir = join(sessionDir, 'agent-workspace', 'planner-lead');
    await mkdir(swDir, { recursive: true });
    await writeFile(join(sessionDir, 'transcript.jsonl'), '', 'utf8');
    await writeFile(
      join(swDir, 'sandwich.assembled.md'),
      '# planner-lead sandwich (assembled for sess-S)\n',
      'utf8',
    );
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({
      port: 0,
      bind: '127.0.0.1',
      glob,
      pollInterval: 50,
    });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const r = await fetch(server.url + 'api/sessions/sess-S/sandwich/planner-lead');
      expect(r.status).toBe(200);
      const body = await r.text();
      expect(body).toContain('planner-lead sandwich');
    } finally {
      await server.close();
    }
  });

  it('POST /api/sessions/:id/inbox appends to <session>/inbox.txt', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-IN');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'transcript.jsonl'), '', 'utf8');
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({
      port: 0,
      bind: '127.0.0.1',
      glob,
      pollInterval: 50,
    });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const res = await fetch(server.url + 'api/sessions/sess-IN/inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ line: '/goto verifier check D5' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as { ok: boolean; line: string };
      expect(body.ok).toBe(true);
      expect(body.line).toBe('/goto verifier check D5');
      const { readFile: readF } = await import('node:fs/promises');
      const inbox = await readF(join(sessionDir, 'inbox.txt'), 'utf8');
      expect(inbox).toContain('/goto verifier check D5');
    } finally {
      await server.close();
    }
  });

  it('POST /api/sessions/:id/inbox rejects unknown session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({ port: 0, bind: '127.0.0.1', glob });
    try {
      const res = await fetch(server.url + 'api/sessions/nope/inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ line: 'hello' }),
      });
      expect(res.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('rejects sandwich requests with traversal in actor name', async () => {
    const home = await mkdtemp(join(tmpdir(), 'crumb-dash-'));
    const sessionDir = join(home, 'projects', 'p1', 'sessions', 'sess-T');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'transcript.jsonl'), '', 'utf8');
    const glob = posix.join(
      home.split(sep).join('/'),
      'projects',
      '*',
      'sessions',
      '*',
      'transcript.jsonl',
    );
    const server = await startStudioServer({
      port: 0,
      bind: '127.0.0.1',
      glob,
      pollInterval: 50,
    });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const r = await fetch(server.url + 'api/sessions/sess-T/sandwich/..%2Fevil');
      // path-traversal characters survive URL-decoding into the regex check
      expect([400, 404]).toContain(r.status);
    } finally {
      await server.close();
    }
  });
});
