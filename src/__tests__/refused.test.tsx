// @vitest-environment jsdom
// A delivery an on refused, such as a reply past the cost cap: AgentBus records
// delivery.refused in the session the reply was for, with why and no turn. The
// conversation of that session shows why, once, on open and when it streams in.
// Against a fake client API (issue #20).
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { LiveDataSource } from '../data/LiveDataSource';
import { buildTurns } from '../data/turns';
import { CockpitEvent } from '../types';
import { click, ev, flush, render, shownSession } from './helpers';

const BASE = 'http://cockpit.test';
const CAP = 'work started from one session may cost at most $0.25 in all, and it has cost $0.30 (Cost per request tree in Settings, Limits)';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function rowOf(id: string, last: string) {
  return {
    id,
    agent: 'claude',
    folder: '/w',
    started: '2026-11-05T09:00:00Z',
    last,
    open: false,
    resumable: true,
    turns: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

// One finished turn of session.
function finishedTurn(session: string, turn: string, reply: string, agent = 'claude'): CockpitEvent[] {
  return [
    ev({ session, kind: 'run.started', turn, hold: `h_${turn}` }),
    ev({ session, kind: 'turn.started', turn, text: 'hello', agent, folder: '/w' }),
    ev({ session, kind: 'model.requested', turn, exchange: `x_${turn}` }),
    ev({ session, kind: 'model.responded', turn, exchange: `x_${turn}`, status: 200, text: reply }),
    ev({ session, kind: 'run.ended', turn, hold: `h_${turn}`, exit_code: 0 }),
  ];
}

// The event as AgentBus records it (jobs.go): its id is dr_<on>_<turn>, the
// session is the one the reply was for, origin the work whose result it was.
function refusal(session = 's1', id = 'dr_on_1_t_9'): CockpitEvent {
  return ev({ id, session, kind: 'delivery.refused', error: CAP, origin: { kind: 'result', session: 's9', turn: 't_9' } });
}

function apiTurns(session: string, events: CockpitEvent[]) {
  return buildTurns(session, events.filter((e) => e.session === session))
    .filter((t) => t.detail!.events.some((e) => e.kind === 'turn.started'))
    .map((t) => ({
      id: t.id,
      session,
      agent: t.agent ?? '',
      folder: t.folder ?? '',
      prompt: t.detail!.rawPrompt ?? '',
      started_seq: t.startedSeq!,
      started: t.startedAt,
      ended: t.endedAt,
      state: t.state,
      usage: t.usage,
      cost_usd: 0,
    }))
    .reverse();
}

// Two sessions: s1 (the newest, shown first) and s2. The session events route
// answers by kind as the service does; the stream sends what push is given.
function fakeService(events: CockpitEvent[]) {
  const reqs: string[] = [];
  const enc = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let store = 'st_1';
  let pendingTurns: Promise<void> | undefined;
  let seq = 0;
  for (const e of events) e.seq = ++seq;
  const rows = [rowOf('s1', '2026-11-05T09:10:00Z'), rowOf('s2', '2026-11-05T09:05:00Z')];
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const p = url.pathname;
    reqs.push(p + url.search);
    if (p === '/api/v0/sessions') return json({ store, seq, sessions: rows });
    if (p === '/api/v0/turns' && method === 'GET') {
      await pendingTurns;
      return json({ store, seq, turns: apiTurns(url.searchParams.get('session') ?? '', events), next_before: null });
    }
    const m = p.match(/^\/api\/v0\/sessions\/([^/]+)\/events$/);
    if (m) {
      const kinds = url.searchParams.get('kind')?.split(',');
      const turn = url.searchParams.get('turn');
      const list = events.filter(
        (e) => e.session === m[1] && (turn ? e.turn === turn : kinds ? kinds.includes(e.kind) : true)
      );
      return json({ store, events: list, next_after: null });
    }
    if (p === '/api/v0/events') {
      if (url.searchParams.get('store') !== store) return json({ error: 'store changed' }, 409);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          streams.push(c);
          init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({ error: 'not found' }, 404);
  });
  // Streams e. record: false sends it again without adding it to the record,
  // as a stream that resumes before a read already holds it.
  const push = async (e: CockpitEvent, record = true) => {
    if (record) {
      e.seq = ++seq;
      events.push(e);
    }
    await act(async () => {
      for (const c of streams) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
    });
  };
  const replaceStore = (replacement: CockpitEvent[], waitForTurns?: Promise<void>) => {
    store = 'st_2';
    pendingTurns = waitForTurns;
    events = replacement;
    seq = 0;
    for (const e of replacement) e.seq = ++seq;
    for (const c of streams.splice(0)) c.close();
  };
  return { fn, reqs, push, replaceStore };
}

async function settle() {
  for (let i = 0; i < 6; i++) await flush();
}

async function mount(svc: ReturnType<typeof fakeService>, retryBaseMs?: number) {
  vi.stubGlobal('fetch', svc.fn);
  const r = await render(<App dataSource={new LiveDataSource({ baseUrl: BASE, token: 't', retryBaseMs })} />);
  await settle();
  return r;
}

const notices = (r: { container: HTMLElement }) =>
  [...r.container.querySelectorAll('#convo .delivery-refused')].map((n) => n.textContent);
const turnHeads = (r: { container: HTMLElement }) =>
  [...r.container.querySelectorAll('#convo .tb .tb-h b')].map((b) => b.textContent);

async function open(r: { container: HTMLElement }, id: string) {
  await click(r.container.querySelector(`#sessions button.sess[data-session="${id}"]`));
  await settle();
  expect(shownSession(r.container)).toBe(id);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('A refused delivery', () => {
  it('already in the record shows its reason in the conversation on open, outside the numbered turns', async () => {
    const svc = fakeService([...finishedTurn('s1', 'T1', 'hi there'), refusal()]);
    const r = await mount(svc);
    expect(shownSession(r.container)).toBe('s1');
    // Only that session's refusals are read, by kind.
    expect(svc.reqs).toContain('/api/v0/sessions/s1/events?kind=delivery.refused&limit=1000');
    expect(notices(r)).toEqual([`A reply was not delivered: ${CAP}`]);
    expect(r.container.querySelector('#convo .delivery-refused')!.classList.contains('form-error')).toBe(true);
    // After the turn it followed, and not a turn itself.
    expect(turnHeads(r)).toEqual(['Turn 1']);
    expect(r.container.querySelector('#convo .delivery-refused')!.previousElementSibling?.classList.contains('tb')).toBe(true);
    r.unmount();
  });

  it('streamed while the conversation is open shows at once, once', async () => {
    const svc = fakeService(finishedTurn('s1', 'T1', 'hi there'));
    const r = await mount(svc);
    expect(notices(r)).toEqual([]);
    await svc.push(refusal());
    await settle();
    expect(notices(r)).toEqual([`A reply was not delivered: ${CAP}`]);
    expect(turnHeads(r)).toEqual(['Turn 1']);
    r.unmount();
  });

  it('shows a refusal after a shell turn, outside the command row', async () => {
    const svc = fakeService([...finishedTurn('s1', 'T1', 'hi there'), ...finishedTurn('s1', 'T2', 'command done', 'shell'), refusal()]);
    const r = await mount(svc);
    try {
      const command = r.container.querySelector('#convo .cmd-turn[data-turn="T2"]');
      expect(command).not.toBeNull();
      expect(notices(r)).toEqual([`A reply was not delivered: ${CAP}`]);
      expect(command?.nextElementSibling?.classList.contains('delivery-refused')).toBe(true);
      expect(turnHeads(r)).toEqual(['Turn 1']);
    } finally {
      r.unmount();
    }
  });

  it('read on open and streamed again is shown once: the event id is the key', async () => {
    const e = refusal();
    const svc = fakeService([...finishedTurn('s1', 'T1', 'hi there'), e]);
    const r = await mount(svc);
    await svc.push(e, false);
    await settle();
    expect(notices(r)).toEqual([`A reply was not delivered: ${CAP}`]);
    // A second refusal, its own id, is its own line.
    await svc.push(refusal('s1', 'dr_on_2_t_10'));
    await settle();
    expect(notices(r)).toHaveLength(2);
    r.unmount();
  });

  it('streamed, then the page is loaded again: still there, once', async () => {
    const svc = fakeService(finishedTurn('s1', 'T1', 'hi there'));
    const r = await mount(svc);
    await svc.push(refusal());
    await settle();
    r.unmount();
    vi.unstubAllGlobals();
    const again = await mount(svc);
    expect(notices(again)).toEqual([`A reply was not delivered: ${CAP}`]);
    expect(turnHeads(again)).toEqual(['Turn 1']);
    again.unmount();
  });

  it('shows only refusals from the replacement store, even if an event id is reused', async () => {
    const svc = fakeService([...finishedTurn('s1', 'T1', 'old reply'), refusal(), refusal('s1', 'old_only')]);
    const r = await mount(svc, 1);
    let resumeTurns!: () => void;
    const pendingTurns = new Promise<void>((resolve) => { resumeTurns = resolve; });
    try {
      expect(notices(r)).toHaveLength(2);
      const replacement = { ...refusal(), error: 'New refusal reason' };
      await act(async () => {
        svc.replaceStore([...finishedTurn('s1', 'T3', 'new reply'), replacement], pendingTurns);
        await vi.waitFor(() => expect(svc.reqs.some((req) => req.startsWith('/api/v0/events?store=st_2&'))).toBe(true));
      });
      await settle();
      expect(r.container.querySelector('#convo')?.textContent).toContain('old reply');
      expect(notices(r)).toEqual([]);
      await act(async () => { resumeTurns(); });
      await settle();
      expect(r.container.querySelector('#convo')?.textContent).toContain('new reply');
      expect(notices(r)).toEqual(['A reply was not delivered: New refusal reason']);
      expect(turnHeads(r)).toEqual(['Turn 1']);
    } finally {
      r.unmount();
      resumeTurns();
    }
  });

  it('stays with its own session: another session never shows it, on a switch or while it streams', async () => {
    const svc = fakeService([...finishedTurn('s2', 'T2', 'other'), ...finishedTurn('s1', 'T1', 'hi there'), refusal()]);
    const r = await mount(svc);
    expect(notices(r)).toHaveLength(1);
    await open(r, 's2');
    expect(notices(r)).toEqual([]);
    // One more for s1 while s2 is on screen: not here.
    await svc.push(refusal('s1', 'dr_on_2_t_10'));
    await settle();
    expect(notices(r)).toEqual([]);
    await open(r, 's1');
    expect(notices(r)).toHaveLength(2);
    r.unmount();
  });
});
