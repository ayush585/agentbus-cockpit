// Fork-only verification for StaysUp/agentbus-cockpit#20. Not part of the PR.
// A fixture AgentBus client API on 127.0.0.1:8787: two sessions, one finished
// turn each, and a session-level delivery.refused (no turn) in s1, shaped as
// jobs.go records it. POST /fixture/push streams an event (added to the record
// unless ?record=0); POST /fixture/reset puts the record back.
import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const CAP =
  'work started from one session may cost at most $0.25 in all, and it has cost $0.30 (Cost per request tree in Settings, Limits)';

const t = (s) => `2026-11-28T10:${s}Z`;
function base() {
  const ev = [
    { id: 'e1', kind: 'run.started', time: t('00:00'), session: 's2', turn: 'T2', hold: 'h2' },
    { id: 'e2', kind: 'turn.started', time: t('00:01'), session: 's2', turn: 'T2', text: 'Tidy the README headings.', agent: 'claude', folder: '/work/docs' },
    { id: 'e3', kind: 'model.requested', time: t('00:02'), session: 's2', turn: 'T2', exchange: 'x2' },
    { id: 'e4', kind: 'model.responded', time: t('00:09'), session: 's2', turn: 'T2', exchange: 'x2', status: 200, text: 'Done: three headings now use sentence case.', usage: { input_tokens: 1200, output_tokens: 80 } },
    { id: 'e5', kind: 'run.ended', time: t('00:10'), session: 's2', turn: 'T2', hold: 'h2', exit_code: 0 },
    { id: 'e6', kind: 'run.started', time: t('05:00'), session: 's1', turn: 'T1', hold: 'h1' },
    { id: 'e7', kind: 'turn.started', time: t('05:01'), session: 's1', turn: 'T1', text: 'Ask the reviewer to check the parser change and tell me what it finds.', agent: 'claude', folder: '/work/parser' },
    { id: 'e8', kind: 'model.requested', time: t('05:02'), session: 's1', turn: 'T1', exchange: 'x1' },
    { id: 'e9', kind: 'model.responded', time: t('05:20'), session: 's1', turn: 'T1', exchange: 'x1', status: 200, text: 'I asked the reviewer (turn t_9c1e). Its reply comes back here when it ends.', usage: { input_tokens: 4100, output_tokens: 160 } },
    { id: 'e10', kind: 'run.ended', time: t('05:21'), session: 's1', turn: 'T1', hold: 'h1', exit_code: 0 },
    { id: 'dr_on_7f3a_t_9c1e', kind: 'delivery.refused', time: t('09:30'), session: 's1', error: CAP, origin: { kind: 'result', session: 's9', turn: 't_9c1e' } },
  ];
  ev.forEach((e, i) => (e.seq = i + 1));
  return ev;
}

let events = base();
let seq = events.length;
const streams = new Set();

const turns = {
  T1: { id: 'T1', session: 's1', number: 1, agent: 'claude', folder: '/work/parser', started_seq: 7, started: t('05:01'), ended: t('05:21'), state: 'finished', model_calls: 1, usage: { input_tokens: 4100, output_tokens: 160 }, cost_usd: 0.03 },
  T2: { id: 'T2', session: 's2', number: 1, agent: 'claude', folder: '/work/docs', started_seq: 2, started: t('00:01'), ended: t('00:10'), state: 'finished', model_calls: 1, usage: { input_tokens: 1200, output_tokens: 80 }, cost_usd: 0.01 },
};
const text = {
  T1: { prompt: events[6].text, reply: events[8].text },
  T2: { prompt: events[1].text, reply: events[3].text },
};
const rows = [
  { id: 's1', title: 'Parser review', agent: 'claude', client: 'claude-cli', folder: '/work/parser', started: t('05:00'), last: t('09:30'), open: false, resumable: true, turns: 1, usage: turns.T1.usage, cost_usd: 0.03 },
  { id: 's2', title: 'Docs touch-up', agent: 'claude', client: 'claude-cli', folder: '/work/docs', started: t('00:00'), last: t('00:10'), open: false, resumable: true, turns: 1, usage: turns.T2.usage, cost_usd: 0.01 },
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  // A wildcard never covers Authorization, so it is named.
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match, If-None-Match, Last-Event-ID',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'ETag',
};
function send(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => resolve(b));
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;
    if (req.method === 'OPTIONS') return res.writeHead(204, CORS).end();

    if (p === '/fixture/reset' && req.method === 'POST') {
      events = base();
      seq = events.length;
      return send(res, 200, { ok: true });
    }
    if (p === '/fixture/push' && req.method === 'POST') {
      const e = JSON.parse(await readBody(req));
      if (url.searchParams.get('record') !== '0') {
        e.seq = ++seq;
        events.push(e);
      }
      for (const s of streams) s.write(`data: ${JSON.stringify(e)}\n\n`);
      return send(res, 200, { streams: streams.size });
    }
    if (p === '/fixture/streams') return send(res, 200, { streams: streams.size });

    if (p === '/api/v0/sessions' && req.method === 'GET') return send(res, 200, { store: 'st_1', seq, sessions: rows, next_before: null });
    if (p === '/api/v0/turns' && req.method === 'GET') {
      const s = url.searchParams.get('session');
      const list = Object.values(turns).filter((x) => x.session === s);
      return send(res, 200, { store: 'st_1', seq, turns: list, next_before: null });
    }
    const one = p.match(/^\/api\/v0\/turns\/([^/]+)$/);
    if (one && turns[one[1]]) return send(res, 200, { turn: { ...turns[one[1]], ...text[one[1]] } });
    const evs = p.match(/^\/api\/v0\/sessions\/([^/]+)\/events$/);
    if (evs) {
      const kinds = url.searchParams.get('kind')?.split(',');
      const turn = url.searchParams.get('turn');
      const list = events.filter((e) => e.session === evs[1] && (turn ? e.turn === turn : kinds ? kinds.includes(e.kind) : true));
      return send(res, 200, { store: 'st_1', events: list, next_after: null });
    }
    if (p === '/api/v0/events') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': ping\n\n');
      const ping = setInterval(() => res.write(': ping\n\n'), 5000);
      streams.add(res);
      req.on('close', () => {
        clearInterval(ping);
        streams.delete(res);
      });
      return;
    }
    return send(res, 404, { error: 'not found' });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`fixture API on 127.0.0.1:${PORT}`));
