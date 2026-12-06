// Work a session asked another agent for (ask_agent, review_turn), while it
// waits and while it runs. Read from what the cockpit already holds: the asked
// session's row (GET /api/v0/sessions: origin asked, open) and its turns on
// the turn list (GET /api/v0/turns, read every few seconds), which carries a
// queued turn before any event of it is recorded. Nothing new is asked of the
// service.
import { CockpitEvent, SessionSummary, TurnWaitingFor } from '../types';
import { ApiOn, ApiTurn, waitingForText } from './jobs';
import { pairToolCalls } from './turns';
import { formatElapsed, RUNNER_WAIT_MS, steadyNow } from './liveStatus';

export interface AskedWork {
  // The asked session.
  id: string;
  // The saved agent (or harness) doing the work.
  agent?: string;
  // The turn that asked for it.
  by?: string;
  // The watched turn, when the work is read from an on.
  turn?: string;
  // The watched turn is a review (review_turn), from the turn list.
  review?: boolean;
  state: 'queued' | 'running';
  // When the work started running (ms), when the turn list says.
  sinceMs?: number;
  // The asked session's title, from the sessions list.
  title?: string;
  // The harness of the asked turn's agent. shell is the no-model agent that
  // runs a command (run_command, once a command is an ordinary asked turn):
  // the work is then a command, and its session's title its command line.
  harness?: string;
  // Why queued work waits, from the turn's own fields: ahead is how many of
  // the asked session's turns are before it, and behind the one directly
  // before it (its number and state) when the turn list has it.
  ahead?: number;
  waiting_for?: TurnWaitingFor;
  behind?: { turn: string; number?: number; state: string };
  // The turn's place in its session's queue (the turn list's own order), its
  // number, and whether AgentBus delivered it (a result) rather than a person
  // or an agent asking. Read from the same list as the conversation's queue.
  place?: number;
  number?: number;
  delivered?: boolean;
}

// The turn directly before a queued turn in its own session: the latest asked
// of those still queued or running. Undefined when the list has none.
export function blockerOf(t: ApiTurn, turns: ApiTurn[]): AskedWork['behind'] {
  const when = (x: ApiTurn) => x.asked || x.started || '';
  const before = turns
    .filter((x) => x.id !== t.id && (x.state === 'running' || x.state === 'queued') && (!when(t) || when(x) <= when(t)))
    .sort((a, b) => when(a).localeCompare(when(b)));
  const last = before[before.length - 1];
  return last ? { turn: last.id, number: last.number, state: last.state } : undefined;
}

// Why a queued turn waits, from its fields and its session's turns.
function waitOf(t: ApiTurn | undefined, turns: ApiTurn[]): Pick<AskedWork, 'ahead' | 'behind' | 'waiting_for'> {
  if (!t || t.state !== 'queued') return {};
  const ahead = typeof t.ahead === 'number' && t.ahead > 0 ? t.ahead : undefined;
  return { waiting_for: t.waiting_for, ...(ahead ? { ahead, behind: blockerOf(t, turns) } : {}) };
}

// The work `session` waits on that is queued or running, oldest first.
//
// With the ons (GET /api/v0/ons), that is every turn an on delivers to this
// session, whoever registered it -- the turn an on names, or each queued or
// running turn of the session an on's filter names: several sessions may wait on one turn, and a
// coordinator that took over another's work shows it, while the one it replaced
// does not. One line per watched turn. A turn the list does not have, or one
// that ended (its result is on its way), is left out, and so is the session's
// own turn.
//
// Without them (an older service, or before the first read), it is the work
// the session started: the asked sessions whose origin names it. A session that
// ended (its turn finished, failed or stopped, or ran and closed) is left out:
// its result comes back as a turn of the asking session.
export function askedWork(
  sessions: SessionSummary[],
  session: string,
  turnsOf?: (session: string) => ApiTurn[],
  ons?: ApiOn[] | null,
  turnById?: (turn: string) => ApiTurn | undefined
): AskedWork[] {
  if (ons && turnById) return waitedOn(sessions, session, ons, turnById, turnsOf);
  const out: AskedWork[] = [];
  for (const s of sessions) {
    if (s.origin?.kind !== 'asked' || s.origin.session !== session) continue;
    const turns = turnsOf?.(s.id) ?? [];
    const running = turns.find((t) => t.state === 'running');
    const queued = turns.find((t) => t.state === 'queued');
    const base = {
      id: s.id,
      agent: s.first_agent_id ?? running?.agent_id ?? turns[0]?.agent_id ?? s.agent,
      by: s.origin.turn,
      title: s.title || undefined,
      turn: (running ?? queued)?.id,
      harness: (running ?? queued ?? turns[0])?.agent ?? s.agent,
    };
    if (running || s.open) {
      const at = running?.started ? Date.parse(running.started) : NaN;
      out.push({ ...base, state: 'running', sinceMs: isNaN(at) ? undefined : at });
    } else if (turns.some((t) => t.state === 'queued')) {
      out.push({ ...base, state: 'queued', ...waitOf(turns.find((t) => t.state === 'queued'), turns) });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// The turns the ons say `session` waits on: see askedWork.
function waitedOn(
  sessions: SessionSummary[],
  session: string,
  ons: ApiOn[],
  turnById: (turn: string) => ApiTurn | undefined,
  turnsOf?: (session: string) => ApiTurn[]
): AskedWork[] {
  const out: AskedWork[] = [];
  const seen = new Set<string>();
  const add = (on: ApiOn, t: ApiTurn | undefined) => {
    if (!t || seen.has(t.id) || t.session === session || (t.state !== 'queued' && t.state !== 'running')) return;
    seen.add(t.id);
    const row = sessions.find((s) => s.id === t.session);
    const at = t.state === 'running' && t.started ? Date.parse(t.started) : NaN;
    out.push({
      id: t.session,
      agent: t.agent_id ?? row?.first_agent_id ?? t.agent,
      by: on.by?.session === session ? on.by.turn : undefined,
      turn: t.id,
      review: t.kind === 'review' || undefined,
      state: t.state === 'running' ? 'running' : 'queued',
      sinceMs: isNaN(at) ? undefined : at,
      title: row?.title || undefined,
      harness: t.agent,
      place: turnsOf?.(t.session).findIndex((x) => x.id === t.id),
      number: t.number,
      delivered: t.origin?.kind === 'result' || undefined,
      ...waitOf(t, turnsOf?.(t.session) ?? []),
    });
  };
  for (const on of ons) {
    if (on.event !== 'turn.completed' || on.session !== session) continue;
    // An on over one turn: that turn.
    if (on.turn) add(on, turnById(on.turn));
    // An on over a whole session: each of its turns still queued or running.
    else if (on.filter?.session) for (const t of turnsOf?.(on.filter.session) ?? []) add(on, t);
  }
    // One session after another; within a session, the turn list's own order
  // (the one the conversation's queue follows), not a sort of ours.
  const at = (w: AskedWork) => (w.place !== undefined && w.place >= 0 ? w.place : 0);
  return out.sort((a, b) => a.id.localeCompare(b.id) || at(a) - at(b) || (a.turn ?? '').localeCompare(b.turn ?? ''));
}

// True when the asking turn's events show the ask as a review: the tool call
// whose result names the asked session is review_turn (the agentbus app; a
// harness may prefix it, as claude's mcp__agentbus__review_turn).
export function askedReview(events: CockpitEvent[] | undefined, asked: string): boolean {
  if (!events) return false;
  for (const p of pairToolCalls(events, events)) {
    const out = p.completed?.tool_output;
    const text = typeof out === 'string' ? out : out === undefined ? '' : JSON.stringify(out);
    if (text.includes(asked)) return /review_turn$/.test(p.requested.tool_name ?? '');
  }
  return false;
}

// When the cockpit first saw each piece of asked work queued, on the steady
// local clock. Kept for the page's life, so a switch away and back does not
// start the wait over.
const firstQueued = new Map<string, number>();

// Forgets every wait counted so far (tests).
export function resetQueuedWaits(): void {
  firstQueued.clear();
}

// How long the cockpit has seen asked work `id` queued (ms). The first call
// starts the count.
export function queuedWaitMs(id: string, at = steadyNow()): number {
  let since = firstQueued.get(id);
  if (since === undefined) {
    since = at;
    firstQueued.set(id, since);
  }
  return at - since;
}

// The status line for one piece of asked work, in plain words:
// "Codex review queued · starts when this turn ends",
// "Codex is reviewing · 2m 5s", "Codex is working on it · 40s".
// Queued behind nothing, it waits like a sent message: "Waiting for Codex"
// until it has been queued RUNNER_WAIT_MS (waitedMs), then "Codex queued ·
// waiting for a runner". With no waitedMs it names the runner at once.
export function askedLine(w: AskedWork, name: string, review: boolean, askerRunning: boolean, now: number, waitedMs?: number): string {
  if (w.state === 'queued') {
    const waiting = waitingForText(w.waiting_for);
    if (waiting) return waiting;
    if (askerRunning) return `${name}${review ? ' review' : ''} queued · starts when this turn ends`;
    // Behind its own session's earlier turns: says which, from the turn list.
    if (w.ahead) {
      const b = w.behind;
      const which = b ? `behind ${b.number ? `turn ${b.number}` : 'its earlier turn'}${b.state === 'running' ? ', running' : ', queued'}` : `behind ${w.ahead === 1 ? '1 earlier turn' : `${w.ahead} earlier turns`}`;
      return `${name}${review ? ' review' : ''} queued · ${which}`;
    }
    if (waitedMs !== undefined && waitedMs < RUNNER_WAIT_MS) return review ? `Waiting for the ${name} review` : `Waiting for ${name}`;
    return `${name}${review ? ' review' : ''} queued · waiting for a runner`;
  }
  const what = `${name} ${review ? 'is reviewing' : 'is working on it'}`;
  return w.sinceMs !== undefined ? `${what} · ${formatElapsed(now - w.sinceMs)}` : what;
}

// The harness of the no-model agent that runs a command.
export const SHELL_HARNESS = 'shell';

// Whether asked work is a command (its agent's harness is shell) or an agent's turn.
export function askedType(w: Pick<AskedWork, 'harness'>): 'command' | 'agent' {
  return w.harness === SHELL_HARNESS ? 'command' : 'agent';
}

// One session's turns the asking session waits on, in queue order: the head is
// the running turn, else the first queued one.
export interface WaitingSession {
  id: string;
  head: AskedWork;
  turns: AskedWork[];
  // How many turns wait behind the head.
  waiting: number;
}

// One row per session, whoever asked for its turns. Keeps the input's order:
// sessions by first appearance, turns as given (the queue's order).
export function waitingSessions(asked: AskedWork[]): WaitingSession[] {
  const by = new Map<string, AskedWork[]>();
  for (const w of asked) by.set(w.id, [...(by.get(w.id) ?? []), w]);
  return [...by].map(([id, turns]) => {
    const head = turns.find((t) => t.state === 'running') ?? turns[0];
    return { id, head, turns, waiting: turns.length - 1 };
  });
}

// What a waited-on session is doing, without naming the agent (the row names
// it): "working 18m 3s", "reviewing 2m", "queued · behind turn 2, running".
export function askedDoing(w: AskedWork, review: boolean, askerRunning: boolean, now: number, waitedMs?: number): string {
  if (w.state === 'running') {
    const what = review ? 'reviewing' : 'working';
    return w.sinceMs !== undefined ? `${what} ${formatElapsed(now - w.sinceMs)}` : what;
  }
  const q = review ? 'review queued' : 'queued';
  const waiting = waitingForText(w.waiting_for);
  if (waiting) return waiting;
  if (askerRunning) return `${q} · starts when this turn ends`;
  if (w.ahead) {
    const b = w.behind;
    return `${q} · ${b ? `behind ${b.number ? `turn ${b.number}` : 'its earlier turn'}${b.state === 'running' ? ', running' : ', queued'}` : `behind ${w.ahead === 1 ? '1 earlier turn' : `${w.ahead} earlier turns`}`}`;
  }
  if (waitedMs !== undefined && waitedMs < RUNNER_WAIT_MS) return review ? 'waiting to start the review' : 'waiting to start';
  return `${q} · waiting for a runner`;
}
