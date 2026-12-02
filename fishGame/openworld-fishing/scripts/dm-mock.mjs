#!/usr/bin/env node
/**
 * dm-mock.mjs — a stand-in for Alibaba Cloud Model Studio's System One endpoint.
 *
 * The cloud decision path (`/decision` proxy → `…/v1/systemone`) cannot be
 * exercised without a real API key, so this server speaks the same wire format
 * and can be told to misbehave on demand. Point the dev server at it and the
 * whole cloud branch — proxy, auth header, parsing, timeout, fallback — runs for
 * real:
 *
 *   node scripts/dm-mock.mjs --port 5199
 *   DECISION_MODEL_URL=http://127.0.0.1:5199/v1/systemone \
 *   DASHSCOPE_API_KEY=mock-key npx vite --port 5179
 *
 * Control plane (used by scripts/dm-cloud-check.mjs):
 *   GET  /state   → { mode, posts, lastRequest, lastAuth }
 *   POST /control { mode } → 'ok' | 'fail' | 'slow' | 'garbage' | 'drift'
 */
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const PORT = portArg >= 0 ? Number(args[portArg + 1]) : 5199;

let mode = 'ok';
let posts = 0;
let lastRequest = null;
let lastAuth = null;

/** Deterministic answers so the test can assert the game consumed them. */
function answersFor(questions) {
  const out = {};
  for (const [id, q] of Object.entries(questions || {})) {
    if (q.type === 'choice') {
      const keys = Object.keys(q.criteria || {});
      // Always favour the LAST option: the local scorer favours the first, so a
      // passing assertion proves the cloud answer (not the fallback) won.
      const pick = keys[keys.length - 1] || 'none';
      out[id] = {
        type: 'choice',
        choice: pick,
        confidence: 0.9,
        probabilities: Object.fromEntries(keys.map((k) => [k, k === pick ? 0.9 : Math.round((0.1 / Math.max(1, keys.length - 1)) * 1000) / 1000])),
      };
    } else if (q.type === 'noul') {
      out[id] = { type: 'noul', noul: 0.93, confidence: 0.93, probabilities: { yes: 0.93, no: 0.07 } };
    } else {
      const n = (q.criteria || []).length || 2;
      const probs = {};
      for (let i = 0; i < n; i++) probs[String(i)] = i === n - 1 ? 0.8 : Math.round((0.2 / Math.max(1, n - 1)) * 1000) / 1000;
      out[id] = {
        type: 'score',
        score: n - 1,
        confidence: 0.8,
        probabilities: probs,
        legend: (q.criteria || []).map((label, i) => ({ value: i, label })),
      };
    }
  }
  return out;
}

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  // The page flips the mode from inside the game during tests, so allow it.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.end(JSON.stringify(obj));
}

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'POST, GET, OPTIONS');
    return res.end();
  }
  if (req.url === '/state') {
    return send(res, 200, { mode, posts, lastRequest, lastAuth, model: lastRequest?.model || null });
  }
  if (req.url === '/control' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const next = JSON.parse(body || '{}').mode;
      if (['ok', 'fail', 'slow', 'garbage', 'drift'].includes(next)) mode = next;
      return send(res, 200, { mode });
    } catch (err) {
      return send(res, 400, { error: String(err.message || err) });
    }
  }
  if (req.url !== '/v1/systemone' || req.method !== 'POST') {
    return send(res, 404, { error: 'not found' });
  }

  posts++;
  lastAuth = req.headers.authorization || null;
  let body = '';
  for await (const chunk of req) body += chunk;
  let parsed = null;
  try {
    parsed = JSON.parse(body || '{}');
  } catch {
    parsed = { raw: body };
  }
  lastRequest = parsed;

  if (mode === 'fail') return send(res, 500, { error: 'mock upstream failure' });
  if (mode === 'slow') {
    await new Promise((r) => setTimeout(r, 4000));
    return send(res, 200, { answers: answersFor(parsed?.questions) });
  }
  if (mode === 'garbage') return send(res, 200, {});
  if (mode === 'drift') {
    // A model that invents labels outside the criteria keys: the client must
    // notice and repair per question instead of feeding garbage to the game.
    return send(res, 200, {
      answers: {
        pop: { type: 'noul', noul: 0.91, confidence: 0.91, probabilities: { yes: 0.91, no: 0.09 } },
        kind: { type: 'choice', choice: 'old fisherman', confidence: 0.8, probabilities: {} },
        spot: { type: 'choice', confidence: 0.5, probabilities: {} },
        beast: { type: 'noul', confidence: 0.5, probabilities: {} },
        beastKind: { type: 'choice', choice: 'kraken', confidence: 0.7, probabilities: {} },
        threat: { type: 'score', score: 'very', confidence: 0.4, probabilities: {} },
      },
      usage: { input_tokens: 99 },
      latency_ms: 33,
    });
  }

  return send(res, 200, {
    answers: answersFor(parsed?.questions),
    usage: { input_tokens: 128 },
    latency_ms: 41,
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dm-mock] listening on http://127.0.0.1:${PORT} (mode=ok)`);
});
