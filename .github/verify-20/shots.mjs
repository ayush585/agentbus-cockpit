// Fork-only verification for StaysUp/agentbus-cockpit#20. Not part of the PR.
// Drives a built cockpit (vite preview) against fixture-api.mjs in Chromium,
// light and dark, and checks what the conversation shows:
//   open   - s1 opened with delivery.refused already in its record
//   live   - the same event streamed again (overlap) plus a new one
//   switch - s2 opened: none of s1's
//   reload - the page loaded again on s1
// Usage: node shots.mjs <cockpit url> <name> <main|patch> <out dir>
import { chromium } from 'playwright';
import fs from 'node:fs';

const [url, name, tree, out] = process.argv.slice(2);
const API = 'http://127.0.0.1:8787';
const want = tree === 'patch' ? { open: 1, live: 2, switch: 0, reload: 2 } : { open: 0, live: 0, switch: 0, reload: 0 };
const CAP =
  'work started from one session may cost at most $0.25 in all, and it has cost $0.30 (Cost per request tree in Settings, Limits)';
const history = { id: 'dr_on_7f3a_t_9c1e', kind: 'delivery.refused', time: '2026-11-28T10:09:30Z', session: 's1', error: CAP, origin: { kind: 'result', session: 's9', turn: 't_9c1e' } };
const later = { ...history, id: 'dr_on_8b2c_t_a4d0', time: '2026-11-28T10:09:45Z', origin: { kind: 'result', session: 's9', turn: 't_a4d0' } };

const post = (path) => fetch(`${API}${path}`, { method: 'POST' });
const push = (e, record = true) => fetch(`${API}/fixture/push${record ? '' : '?record=0'}`, { method: 'POST', body: JSON.stringify(e) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function streamUp() {
  for (let i = 0; i < 100; i++) {
    if ((await (await fetch(`${API}/fixture/streams`)).json()).streams > 0) return;
    await sleep(100);
  }
  throw new Error('the cockpit never opened the event stream');
}

fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const results = [];
let ok = true;
for (const scheme of ['light', 'dark']) {
  await post('/fixture/reset');
  const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript((api) => {
    sessionStorage.setItem('agentbus.address', api);
    sessionStorage.setItem('agentbus.token', 'fixture');
  }, API);
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  const shot = (step) => page.screenshot({ path: `${out}/${name}-${step}-${scheme}.png` });
  const look = async () => ({
    shown: await page.locator('#convo').getAttribute('data-session'),
    notices: await page.locator('#convo .delivery-refused').allTextContents(),
    turns: await page.locator('#convo .tb .tb-h b').allTextContents(),
  });

  await page.goto(url);
  await page.waitForSelector('#convo .tb .tb-h', { timeout: 30000 });
  await streamUp();
  await sleep(1000);
  const r = { scheme };
  r.open = await look();
  await shot('open');

  await push(history, false);
  await push(later);
  await sleep(1500);
  r.live = await look();
  await shot('live');

  await page.click('#sessions button.sess[data-session="s2"]');
  await page.waitForFunction(() => document.querySelector('#convo')?.getAttribute('data-session') === 's2');
  await sleep(1000);
  r.switch = await look();
  await shot('switch');

  await page.reload();
  await page.waitForSelector('#convo[data-session="s1"] .tb .tb-h', { timeout: 30000 });
  await sleep(1500);
  r.reload = await look();
  await shot('reload');

  r.consoleErrors = consoleErrors;
  for (const step of ['open', 'live', 'switch', 'reload']) {
    const got = r[step].notices.length;
    const turnsOk = JSON.stringify(r[step].turns) === '["Turn 1"]';
    const pass = got === want[step] && turnsOk;
    if (!pass) ok = false;
    console.log(
      `${name} ${scheme} ${step}: session ${r[step].shown}, ${got} notice(s) (want ${want[step]}), turns ${JSON.stringify(r[step].turns)} ${pass ? 'ok' : 'MISMATCH'}`
    );
    for (const n of r[step].notices) console.log(`    notice: ${n}`);
  }
  console.log(`${name} ${scheme} console errors: ${consoleErrors.length}`);
  for (const c of consoleErrors) console.log(`    ${c}`);
  results.push(r);
  await ctx.close();
}
await browser.close();
fs.writeFileSync(`${out}/${name}.json`, JSON.stringify(results, null, 2));
if (!ok) {
  console.log(`::error::${name}: the conversation did not show what ${tree} should`);
  process.exit(1);
}
