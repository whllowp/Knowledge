/**
 * dm-calibrate.mjs — offline calibration sweep for the decision-model spawn
 * director (v6.5.0).
 *
 * Runs the *local* provider over a grid of world states (hour / weather / sea /
 * sanity / depth / region) and reports how often each spawn would fire and what
 * it would pick. Use it to tune the `local()` weight hints in
 * `src/systems/spawnDirector.js` without burning model tokens.
 *
 *   node scripts/dm-calibrate.mjs                     # default grid
 *   node scripts/dm-calibrate.mjs --url <page url>    # custom page
 *   node scripts/dm-calibrate.mjs --json out.json     # dump raw rows
 *
 * Requires a Chrome with --remote-debugging-port (default 9333) and the game
 * page already open (the script does not navigate).
 */
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const port = process.env.CDP_PORT || '9333';
const jsonOut = getArg('--json', null);

const httpJson = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await httpJson('/json/list');
const page = targets.find((t) => t.type === 'page');
if (!page) {
  console.error('no page target on', port);
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve } = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg);
  }
});

const send = (method, params = {}) =>
  new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, { resolve });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) {
    return { ok: false, error: r.result.exceptionDetails.exception?.description || 'eval error' };
  }
  return { ok: true, value: r.result?.result?.value };
};

const ready = await evaluate('!!(window.__GAME && __DEBUG && __DEBUG.spawn)');
if (!ready.ok || !ready.value) {
  console.error('game not ready (open the page with ?autostart=1&diag=1 first)');
  process.exit(1);
}

// ---- the grid: 24 hours x 3 sea states x 3 sanity levels, one region sweep
const rows = [];
const sweep = `(() => {
  const hours = [6, 12, 19, 23];
  const weathers = ['clear', 'rain', 'storm'];
  const seas = [0.1, 0.55];
  const sanities = [1, 0.3];
  const out = [];
  const g = __GAME;
  const savedSanity = g.survival.state.sanity;
  for (const h of hours) {
    for (const weather of weathers) {
      for (const sea of seas) {
        for (const san of sanities) {
          g.world.setTimeOfDay(h);
          g.world.weather.set(weather, true);
          g.survival.sanity = san;
          g.spawnDirector.clear();
          // steady state: pretend nothing has spawned for a while, otherwise the
          // "just spawned" cooldowns (sinceNpc/sinceBeast) dominate every row
          g.spawnDirector.sinceNpc = 999;
          g.spawnDirector.sinceBeast = 999;
          const e = __DEBUG.spawn.decideLocal('calibrate');
          const a = e.answers || {};
          out.push({
            hour: h, weather, sea, sanity: san,
            pop: +(a.pop?.noul ?? 0).toFixed(3),
            kind: a.kind?.choice || null,
            spot: a.spot?.choice || null,
            beast: +(a.beast?.noul ?? 0).toFixed(3),
            beastKind: a.beastKind?.choice || null,
            threat: a.threat?.score ?? null,
            npcs: g.spawnDirector.npcs.length,
            monsters: g.spawnDirector.monsters.length,
          });
        }
      }
    }
  }
  g.spawnDirector.clear();
  g.world.weather.set('clear', true);
  g.survival.sanity = savedSanity;
  return out;
})()`;

const res = await evaluate(sweep);
if (!res.ok) {
  console.error(res.error);
  process.exit(1);
}

const data = res.value || [];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const fmt = (n, d = 2) => Number(n).toFixed(d);

const npcRate = data.filter((r) => r.npcs > 0).length / data.length;
const beastRate = data.filter((r) => r.monsters > 0).length / data.length;
const byKind = {};
for (const r of data) {
  if (r.kind) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
}
const byBeast = {};
for (const r of data) {
  if (r.beastKind && r.monsters > 0) byBeast[r.beastKind] = (byBeast[r.beastKind] || 0) + 1;
}

const table = data.map(
  (r) =>
    `${String(r.hour).padStart(2)}h ${r.weather.padEnd(5)} sea ${fmt(r.sea)}  san ${fmt(r.sanity)}  ` +
    `pop ${fmt(r.pop)}  beast ${fmt(r.beast)}  ` +
    `${r.npcs ? 'NPC:' + r.kind : '—'.padEnd(4)}  ${r.monsters ? 'MON:' + r.beastKind : '—'}`
);

console.log(table.join('\n'));
console.log('');
console.log(`rows            ${data.length}`);
console.log(`NPC spawn rate  ${fmt(npcRate * 100, 1)}%   kinds ${JSON.stringify(byKind)}`);
console.log(`beast rate      ${fmt(beastRate * 100, 1)}%   kinds ${JSON.stringify(byBeast)}`);
console.log(`mean pop        ${fmt(mean(data.map((r) => r.pop)), 3)}`);
console.log(`mean beast      ${fmt(mean(data.map((r) => r.beast)), 3)}`);

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify(data, null, 2));
  console.log(`\nwrote ${jsonOut}`);
}

ws.close();
await sleep(50);
process.exit(0);
