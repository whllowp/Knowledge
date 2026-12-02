/**
 * dm-learn.mjs — does the spawn bandit actually learn? (v6.6.0)
 *
 * Runs a simulated year of spawns in the open page and measures how often the
 * chosen archetype is the one the player would actually walk up to.
 *
 * Two arms are compared against the same ground truth:
 *   prior    — the designer hint only, bias frozen at 1 (v6.5 behaviour)
 *   learned  — the same hint plus the contextual bandit in spawnTuning.js
 *
 * Ground truth is a table, not the game: for each daypart/weather context one
 * archetype is clearly the interesting one (a youth at dawn, a boatman in
 * rain, a trader mid-morning...). Engagement is a Bernoulli draw from that
 * table, so a policy that learns should converge on the argmax of every row.
 *
 *   node scripts/dm-learn.mjs                 # 480 rounds per arm
 *   node scripts/dm-learn.mjs --rounds 900    # longer run
 *   node scripts/dm-learn.mjs --json out.json
 *
 * Requires a Chrome with --remote-debugging-port (default 9333) and the game
 * page already open with ?autostart=1&diag=1.
 */
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const port = process.env.CDP_PORT || '9333';
const rounds = Number(getArg('--rounds', '480'));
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

const experiment = `(() => {
  const d = __GAME.spawnDirector;
  const ROUNDS = ${rounds};

  // ---- ground truth: engagement probability per context and archetype ------
  const TRUTH = {
    'dawn:clear':      { youth: 0.86, veteran: 0.44, trader: 0.30, boatman: 0.18 },
    'morning:clear':   { youth: 0.52, veteran: 0.40, trader: 0.84, boatman: 0.26 },
    'afternoon:clear': { youth: 0.36, veteran: 0.38, trader: 0.50, boatman: 0.82 },
    'dusk:clear':      { youth: 0.24, veteran: 0.86, trader: 0.46, boatman: 0.30 },
    'night:clear':     { youth: 0.14, veteran: 0.74, trader: 0.34, boatman: 0.28 },
    'dawn:rain':       { youth: 0.40, veteran: 0.48, trader: 0.30, boatman: 0.70 },
    'morning:rain':    { youth: 0.36, veteran: 0.42, trader: 0.52, boatman: 0.78 },
    'afternoon:rain':  { youth: 0.26, veteran: 0.40, trader: 0.44, boatman: 0.80 },
    'dusk:rain':       { youth: 0.18, veteran: 0.60, trader: 0.36, boatman: 0.68 },
    'night:rain':      { youth: 0.12, veteran: 0.66, trader: 0.28, boatman: 0.56 },
    'dawn:storm':      { youth: 0.22, veteran: 0.52, trader: 0.20, boatman: 0.64 },
    'morning:storm':   { youth: 0.20, veteran: 0.50, trader: 0.34, boatman: 0.62 },
    'afternoon:storm': { youth: 0.16, veteran: 0.46, trader: 0.30, boatman: 0.58 },
    'dusk:storm':      { youth: 0.12, veteran: 0.56, trader: 0.24, boatman: 0.50 },
    'night:storm':     { youth: 0.08, veteran: 0.60, trader: 0.18, boatman: 0.44 },
  };
  const CTX = Object.keys(TRUTH);

  const HOUR_OF = { dawn: 6.5, morning: 9.5, afternoon: 14, dusk: 18.5, night: 22.5 };
  const WEATHER_OF = { clear: 'clear', rain: 'rain', storm: 'storm' };
  // Each region only offers certain archetypes (REGION_KINDS in the director),
  // so the simulated state has to offer a region where the truth-best is legal.
  const REGION_FOR = { youth: 'lake', veteran: 'lake', trader: 'lake', boatman: 'shore' };

  function bestOf(ctx) {
    const truth = TRUTH[ctx];
    return Object.keys(truth).reduce((a, b) => (truth[a] >= truth[b] ? a : b));
  }

  function stateFor(ctx) {
    const [daypart, weather] = ctx.split(':');
    return {
      hour: HOUR_OF[daypart], weather: WEATHER_OF[weather],
      night: daypart === 'night' ? 1 : daypart === 'dusk' ? 0.5 : 0,
      phase: daypart, season: 'summer', temp: 22, sea: weather === 'storm' ? 0.7 : 0.2,
      wind: weather === 'storm' ? 9 : 3, region: REGION_FOR[bestOf(ctx)] || 'lake', depth: 6, deepNear: true,
      spot: 'lake_dock', water: false, boat: false, level: 8, coins: 50,
      sanity: 0.9, health: 1, hunger: 0.8, npcs: 0, monsters: 0,
      nearestNpc: null, nearestBeast: null, sinceNpc: 999, sinceBeast: 999,
      discovered: 6, caught: 12,
    };
  }

  function probsOf(w) {
    const keys = Object.keys(w).filter((k) => w[k] > 0);
    const total = keys.reduce((s, k) => s + w[k], 0) || 1;
    return { keys, probs: keys.map((k) => w[k] / total) };
  }

  function runArm(epsilon, learn) {
    d.tuning.stats.clear();
    d.tuning.pulls = 0;
    d.tuning.wins = 0;
    d.tuning.epsilon = epsilon;
    const hits = [];
    const pickCount = {};
    for (let i = 0; i < ROUNDS; i++) {
      const ctx = CTX[i % CTX.length];
      const st = stateFor(ctx);
      const qs = d.questions(st, d.candidates());
      const w = qs.kind.local();
      const { keys, probs } = probsOf(w);
      const idx = d._sampler(keys, probs);
      const arm = keys[idx];
      pickCount[arm] = (pickCount[arm] || 0) + 1;
      const p = TRUTH[ctx][arm] ?? 0.2;
      const engaged = Math.random() < p;
      hits.push(engaged ? 1 : 0);
      if (learn) {
        if (engaged) d.tuning.reward('kind', ctx, arm, 1);
        else d.tuning.miss('kind', ctx, arm);
      }
    }
    const rate = hits.reduce((a, b) => a + b, 0) / hits.length;
    // hit rate in quarters of the run: the learning curve
    const curve = [];
    const q = Math.max(1, Math.floor(hits.length / 4));
    for (let s = 0; s < hits.length; s += q) {
      const slice = hits.slice(s, s + q);
      if (!slice.length) continue;
      curve.push(Math.round((slice.reduce((a, b) => a + b, 0) / slice.length) * 1000) / 1000);
    }
    return { rate: Math.round(rate * 1000) / 1000, curve, picks: pickCount };
  }

  const prior = runArm(0, false);
  const learned = runArm(0.15, true);

  // did it learn the right arm per context?
  const snap = d.tuning.snapshot();
  let correct = 0;
  const perCtx = [];
  for (const ctx of CTX) {
    const truth = TRUTH[ctx];
    const bestArm = bestOf(ctx);
    const got = snap.best.kind?.[ctx] || null;
    const ok = got === bestArm;
    if (ok) correct++;
    perCtx.push({ ctx, best: bestArm, learned: got, ok });
  }

  // restore the live policy to the learned state
  d.tuning.epsilon = 0.15;

  return {
    rounds: ROUNDS,
    contexts: CTX.length,
    prior,
    learned,
    accuracy: Math.round((correct / CTX.length) * 1000) / 1000,
    perCtx,
    biasSample: d.tuning.bias('kind', 'dawn:clear', ['youth', 'veteran', 'trader', 'boatman']),
  };
})()`;

const res = await evaluate(experiment);
if (!res.ok) {
  console.error(res.error);
  process.exit(1);
}
const out = res.value;
const pct = (n) => `${(n * 100).toFixed(1)}%`;

console.log('');
console.log(`rounds per arm   ${out.rounds}   contexts ${out.contexts}`);
console.log(`prior policy     hit ${pct(out.prior.rate)}   curve ${out.prior.curve.map(pct).join(' → ')}`);
console.log(`learned policy   hit ${pct(out.learned.rate)}   curve ${out.learned.curve.map(pct).join(' → ')}`);
console.log(`uplift           ${pct(out.learned.rate - out.prior.rate)} relative ${(
  ((out.learned.rate - out.prior.rate) / Math.max(0.0001, out.prior.rate)) * 100
).toFixed(1)}%`);
console.log(`contexts right   ${out.accuracy * 100}%  (${out.perCtx.filter((r) => r.ok).length}/${out.perCtx.length})`);
console.log('');
console.log('ctx                 truth-best   learned      ok');
for (const r of out.perCtx) {
  console.log(`${r.ctx.padEnd(19)} ${r.best.padEnd(12)} ${String(r.learned).padEnd(12)} ${r.ok ? '✓' : '✗'}`);
}
console.log('');
console.log('bias @ dawn:clear ', JSON.stringify(out.biasSample));

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${jsonOut}`);
}

ws.close();
await sleep(50);
process.exit(0);
