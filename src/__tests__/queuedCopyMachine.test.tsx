// @vitest-environment jsdom
// The API names the offline machine holding a queued turn's copy. Every
// waiting view uses that fact, and forgets it when the API no longer says it.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ConvoColumn, Pending, QUEUED_POLL_MS, QueuedRow } from '../components/ConvoColumn';
import { askedDoing, askedLine, askedWork } from '../data/askedWork';
import { ApiTurn, QueueSource, waitingForText } from '../data/jobs';
import { LiveDataSource } from '../data/LiveDataSource';
import { createEmptyUsage } from '../data/turns';
import { SavedAgent, SessionDetail, TurnWaitingFor } from '../types';
import { ev, liveReplay, MachinesView, render, shownSession, unmountAll } from './helpers';

const blocker: TurnWaitingFor = { reason: 'copy_machine_offline', machine: 'con_a', runner: 'r_a', name: 'Machine A' };
const message = 'Waiting for Machine A — it holds the workspace copy. Bring it online.';
const agents: SavedAgent[] = [{ id: 'claude', name: 'Claude Code', harness: 'claude', access: 'subscription' }];
const session = { id: 'p', title: 'p', agent: 'claude', turns: 0, turnsList: [], usage: createEmptyUsage(), resumable: true } as unknown as SessionDetail;
const turn = (extra: Partial<ApiTurn> = {}): ApiTurn => ({ id: 'Tq', session: 'p', agent: 'claude', agent_id: 'claude', folder: '/w', state: 'queued', ...extra });
const column = (queued: QueuedRow[], pending: Pending[] = []) => (
  <ConvoColumn session={session} selectedTurn={null} onSelectTurn={() => {}} agents={agents} queuedTurns={queued} pending={pending} onPending={() => {}} />
);
const status = (c: HTMLElement) => c.querySelector('.tb.pending.queued .tb-state')?.textContent;

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error('queued copy-machine view did not update');
}

describe('the machine holding a queued copy', () => {
  it('does not invent a reason on an older service or for an unknown blocker', async () => {
    expect(waitingForText()).toBeUndefined();
    expect(waitingForText({ ...blocker, reason: 'future_reason' })).toBeUndefined();
    expect(waitingForText({ ...blocker, name: '' })).toContain('Waiting for con_a');
    const r = await render(column([{ id: 'Tq', prompt: 'continue', waiting_for: { ...blocker, reason: 'future_reason' } }]));
    expect(status(r.container)).toBe('queued · waiting for a runner');
  });

  it('shows persisted work after a reload, then clears the same turn when the list says running', async () => {
    const lr = liveReplay([
      ev({ session: 'p', kind: 'session.registered', agent: 'claude', folder: '/w' }),
      ev({ session: 'p', kind: 'turn.started', turn: 'T1', text: 'first', agent: 'claude', agent_id: 'claude', folder: '/w' }),
      ev({ session: 'p', kind: 'run.ended', turn: 'T1' }),
    ], { listAgents: async () => agents, getTurnText: async () => ({ prompt: 'continue the copy' }) });
    let rows = [turn({ waiting_for: blocker })];
    const queue: QueueSource = { address: 'http://cockpit.test', pollMs: 10, listTurns: async () => rows, stop: async () => {} };
    const r = await render(<App dataSource={lr.source} queue={queue} />);
    await waitFor(() => shownSession(r.container) === 'p' && status(r.container) === message);
    expect(r.container.querySelector('.tb.pending.queued .bubble')?.textContent).toBe('continue the copy');
    // It can clear while still queued, for example while a returned runner
    // is busy. The browser must not retain the earlier offline diagnosis.
    rows = [turn()];
    await waitFor(() => status(r.container) === 'queued · waiting for a runner');
    rows = [turn({ waiting_for: blocker })];
    await waitFor(() => status(r.container) === message);
    rows = [turn({ state: 'running', started_seq: 12 })];
    await act(async () => { lr.push(ev({ session: 'p', kind: 'turn.started', turn: 'Tq', text: 'continue the copy', agent: 'claude', agent_id: 'claude' })); });
    await waitFor(() => r.container.querySelector('.tb.pending.queued') === null);
    expect(r.container.textContent).not.toContain(message);
  });

  it('reconciles a local message and a lost POST response with the latest queue reason', async () => {
    const mine: Pending = { key: 'key', prompt: 'continue', turnsAtSend: 0, state: 'queued', turn: 'Tq', waiting_for: blocker };
    const r = await render(column([{ id: 'Tq', prompt: 'continue', waiting_for: blocker }], [mine]));
    expect(r.container.querySelectorAll('.tb.pending')).toHaveLength(1);
    expect(status(r.container)).toBe(message);
    await act(async () => { r.root.render(column([{ id: 'Tq', prompt: 'continue' }], [mine])); });
    expect(status(r.container)).toBe('queued · waiting for a runner');
    const lost: Pending = { key: 'key', prompt: 'continue', turnsAtSend: 0, state: 'failed', error: 'response lost' };
    await act(async () => { r.root.render(column([{ id: 'Tq', key: 'key', waiting_for: blocker }], [lost])); });
    expect(r.container.querySelectorAll('.tb.pending')).toHaveLength(1);
    expect(status(r.container)).toBe(message);
    expect(r.container.textContent).not.toContain('response lost');
  });

  it('keeps POST and detail diagnostics and drops the detail blocker when the same turn starts', async () => {
    let state = 'queued';
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => new Response(JSON.stringify(
      init?.method === 'POST'
        ? { session: 'p', turn: 'Tq', state, waiting_for: blocker }
        : { turn: turn({ state: state as ApiTurn['state'], waiting_for: blocker }) }
    ), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const source = new LiveDataSource({ baseUrl: 'http://cockpit.test' });
    expect((await source.sendMessage('p', { prompt: 'continue', agent: 'claude' })).waiting_for).toEqual(blocker);
    expect((await source.queuedTurn('p', 'Tq')).waiting_for).toEqual(blocker);
    state = 'running';
    expect((await source.queuedTurn('p', 'Tq')).waiting_for).toBeUndefined();
    state = 'finished';
    expect((await source.queuedTurn('p', 'Tq')).waiting_for).toBeUndefined();
  });

  it('shows a POST diagnostic immediately and clears it from detail polling without a queue list', async () => {
    vi.useFakeTimers();
    let waiting: TurnWaitingFor | undefined = blocker;
    const r = await render(
      <ConvoColumn session={session} selectedTurn={null} onSelectTurn={() => {}} agents={agents} resumable
        onSend={async () => ({ session: 'p', turn: 'Tq', state: 'queued', waiting_for: blocker })}
        queuedTurn={async () => ({ ended: false, failed: false, waiting_for: waiting })} />
    );
    const box = r.container.querySelector('#c-reply textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'continue');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { r.container.querySelector('#c-reply form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(status(r.container)).toBe(message);
    waiting = undefined;
    await act(async () => { await vi.advanceTimersByTimeAsync(QUEUED_POLL_MS); });
    expect(r.container.textContent).not.toContain(message);
  });

  it('shows the reason in Waiting on, including expanded queued turns, and clears it on running', async () => {
    let rows = [turn({ session: 'child', waiting_for: blocker }), turn({ id: 'Tq2', session: 'child', ahead: 1, waiting_for: blocker })];
    const ons = [{ id: 'on', event: 'turn.completed', session: 'p', filter: { session: 'child' } }];
    const work = () => askedWork([], 'p', (s) => rows.filter((t) => t.session === s), ons, (id) => rows.find((t) => t.id === id));
    expect(askedLine(work()[0], 'Claude', false, false, 0)).toBe(message);
    expect(askedDoing(work()[0], false, false, 0)).toBe(message);
    const view = () => <ConvoColumn session={session} selectedTurn={null} onSelectTurn={() => {}} asked={work()} />;
    const r = await render(view());
    expect(r.container.querySelector('.asked-line')?.textContent).toBe(message);
    await act(async () => { (r.container.querySelector('.m-asked') as HTMLElement).click(); });
    expect(r.container.querySelector('.wait-group')?.textContent?.split(message).length).toBeGreaterThan(2);
    // Even a stale extra field must not label a running turn as offline.
    rows = [turn({ session: 'child', state: 'running', waiting_for: blocker })];
    await act(async () => { r.root.render(view()); });
    expect(r.container.textContent).not.toContain(message);
    expect(r.container.querySelector('.asked-line')?.textContent).toBe('working');
  });

  it('shows the copy holder in the Machines queue and removes it when that same turn runs', async () => {
    const view = (t: ApiTurn) => <MachinesView runners={[]} error={null} queue={{ turns: [t], error: null }} />;
    const r = await render(view(turn({ waiting_for: blocker, prompt: 'PRIVATE PROMPT' })));
    expect(r.container.querySelector('[aria-label="Waiting"] [data-turn="Tq"]')?.textContent).toContain(message);
    expect(r.container.textContent).not.toContain('PRIVATE PROMPT');
    await act(async () => { r.root.render(view(turn({ state: 'running', waiting_for: blocker }))); });
    expect(r.container.querySelector('[aria-label="Running"] [data-turn="Tq"]')).not.toBeNull();
    expect(r.container.textContent).not.toContain(message);
  });
});
