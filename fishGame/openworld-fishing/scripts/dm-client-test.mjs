#!/usr/bin/env node
/**
 * dm-client-test.mjs — node-only regression for the decision client (v6.7.0).
 *
 * No browser, no Chrome, no API key: it starts an in-process HTTP server that
 * speaks the System One wire format and drives `DecisionClient` through every
 * path — happy cloud answer, HTTP error, timeout, empty body, and a model that
 * invents labels outside the criteria — asserting the fallbacks and the
 * per-question repair.
 *
 *   node scripts/dm-client-test.mjs
 */
import { createServer } from 'node:http';
import { DecisionClient, localAnswers } from '../src/systems/decisionModel.js';

const QUESTIONS = {
  pop: { type: 'noul', instructions: '要不要有人', local: () => ({ yes: 1, no: 1 }) },
  kind: { type: 'choice', instructions: '刷谁', criteria: { veteran: '老钓客', youth: '年轻钓手', boatman: '船工' }, local: () => ({ veteran: 9, youth: 1, boatman: 1 }) },
  threat: { type: 'score', instructions: '多凶', criteria: ['低', '中', '高'], local: () => ({ 0: 5, 1: 3, 2: 1 }) },
};

let mode = 'ok';
const server = createServer(async (req, res) => {
  if (req.url === '/control') {
    let body = '';
    for await (const c of req) body += c;
    mode = JSON.parse(body || '{}').mode || 'ok';
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ mode }));
  }
  if (mode === 'fail') {
    res.statusCode = 500;
    return res.end('{"error":"boom"}');
  }
  if (mode === 'slow') {
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (mode === 'garbage') {
    res.setHeader('content-type', 'application/json');
    return res.end('{}');
  }
  if (mode === 'drift') {
    res.setHeader('content-type', 'application/json');
    return res.end(
      JSON.stringify({
        answers: {
          pop: { type: 'noul', noul: 0.88 },
          kind: { type: 'choice', choice: 'old fisherman' },
          threat: { type: 'score', score: 'very' },
        },
        usage: { input_tokens: 64 },
        latency_ms: 12,
      }),
    );
  }
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      answers: {
        pop: { type: 'noul', noul: 0.8 },
        kind: { type: 'choice', choice: 'boatman' },
        threat: { type: 'score', score: 2 },
      },
      usage: { input_tokens: 64 },
      latency_ms: 12,
    }),
  );
});

const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const endpoint = `http://127.0.0.1:${port}`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const client = new DecisionClient({ provider: 'cloud', endpoint, timeoutMs: 1200 });
const ask = () => client.ask({ state: { hour: 9 }, questions: QUESTIONS });

// 1 — a well-formed cloud answer is used as-is
let r = await ask();
check('cloud answers used', r.source === 'cloud' && r.answers.kind.choice === 'boatman' && r.repaired === 0, `kind=${r.answers.kind.choice}`);
check('tokens counted', client.stats.tokens === 64, `tokens=${client.stats.tokens}`);
check('latency recorded', client.stats.lastLatencyMs === 12, `ms=${client.stats.lastLatencyMs}`);

// 2 — HTTP 500 falls back to local, keeps the reason
await fetch(`${endpoint}/control`, { method: 'POST', body: JSON.stringify({ mode: 'fail' }) });
r = await ask();
check('http 500 falls back', r.source === 'local' && /500/.test(client.lastError || ''), client.lastError);
check('fallback counter', client.stats.fallbacks === 1, `fallbacks=${client.stats.fallbacks}`);

// 3 — a hanging upstream is cut off by the timeout
await fetch(`${endpoint}/control`, { method: 'POST', body: JSON.stringify({ mode: 'slow' }) });
const t0 = Date.now();
r = await ask();
const ms = Date.now() - t0;
check('timeout falls back', r.source === 'local' && ms < 2000, `${ms}ms`);
check('timeout counted', client.stats.fallbacks === 2, `fallbacks=${client.stats.fallbacks}`);

// 4 — a 200 with no answers is still an error
await fetch(`${endpoint}/control`, { method: 'POST', body: JSON.stringify({ mode: 'garbage' }) });
r = await ask();
check('empty body falls back', r.source === 'local' && /empty answers/.test(client.lastError || ''), client.lastError);

// 5 — invented labels are repaired per question, valid fields survive
await fetch(`${endpoint}/control`, { method: 'POST', body: JSON.stringify({ mode: 'drift' }) });
r = await ask();
const local = localAnswers({ hour: 9 }, QUESTIONS);
check('drift repaired per question', r.repaired === 2, `repaired=${r.repaired}`);
check('valid field kept from cloud', r.answers.pop.noul === 0.88, `pop=${r.answers.pop.noul}`);
check('bad choice replaced locally', r.answers.kind.choice === local.kind.choice, `kind=${r.answers.kind.choice}`);
check('bad score replaced locally', r.answers.threat.score === local.threat.score, `score=${r.answers.threat.score}`);
check('repair counter', client.stats.repaired === 2, `repaired=${client.stats.repaired}`);

// 6 — a local-only client never touches the network
const offline = new DecisionClient({ provider: 'local', endpoint, timeoutMs: 1200 });
r = await offline.ask({ state: { hour: 9 }, questions: QUESTIONS });
check('local provider skips cloud', r.source === 'local' && offline.stats.cloud === 0, `cloud=${offline.stats.cloud}`);

server.close();
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
