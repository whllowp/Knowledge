/**
 * decisionModel.js — typed-question decision client (v6.5.0).
 *
 * Mirrors Alibaba Cloud Model Studio's "System One" decision model
 * (`POST /compatible-mode/v1/systemone`): one request ships a compact `state`
 * plus a handful of *typed* questions and gets probability distributions back
 * instead of free text.
 *
 *   choice — "which of these?"   criteria: { optionKey: "描述", ... }
 *   noul   — "should this happen?" criteria: { yes: "...", no: "..." }
 *   score  — "how strong, on a graded scale?" criteria: ["低", ..., "高"]
 *
 * Wire format is intentionally identical to the cloud API so the same
 * question set can run either side:
 *
 *   { model, state, questions: { [id]: { type, instructions, criteria? } } }
 *
 * Two providers:
 *   cloud — POSTs to a same-origin proxy (`/decision`) that holds the API key
 *           server-side; selected with ?dm=cloud or DASHSCOPE at build time.
 *   local — deterministic scorer. Every question may carry a `local(state)`
 *           hint returning un-normalised weights: that is the designer's intent
 *           encoded explicitly, so the game stays playable offline and the
 *           spawn director's logic is testable without a network.
 *
 * The client never throws: on cloud failure it falls back to local and records
 * the reason, so callers can rely on always getting answers.
 */

const ANSWER_TYPES = new Set(['choice', 'noul', 'score']);

/** Options a question exposes, as an ordered key list. */
function optionKeys(q) {
  if (q.type === 'score') return q.criteria.map((_, i) => String(i));
  if (q.type === 'noul') return ['yes', 'no'];
  return Object.keys(q.criteria || {});
}

function normalise(weights, keys) {
  let total = 0;
  const raw = keys.map((k) => {
    const w = Math.max(0, Number(weights?.[k]) || 0);
    total += w;
    return w;
  });
  if (total <= 0) return keys.map(() => 1 / keys.length);
  return raw.map((w) => w / total);
}

function argmax(keys, probs) {
  let best = 0;
  let bestP = -1;
  for (let i = 0; i < keys.length; i++) {
    if (probs[i] > bestP) {
      bestP = probs[i];
      best = i;
    }
  }
  return best;
}

/** Keep a custom sampler's answer inside the option range. */
function clampIndex(i, n) {
  const v = Math.round(Number(i));
  if (!Number.isFinite(v)) return 0;
  return Math.min(n - 1, Math.max(0, v));
}

/**
 * Deterministic local answer for one question.
 * @param {object} q  question (with optional `local(state)` hint)
 * @param {object} state
 */
export function localAnswer(q, state) {
  const keys = optionKeys(q);
  let weights;
  try {
    weights = typeof q.local === 'function' ? q.local(state) : null;
  } catch (err) {
    weights = null;
  }
  if (!weights) {
    // No hint: uniform. Still a legal answer — the caller's thresholds decide.
    weights = Object.fromEntries(keys.map((k) => [k, 1]));
  }
  const probs = normalise(weights, keys);
  // A question may bring its own sampler (bandit exploration); otherwise the
  // local answer is deterministic: the most probable option wins.
  const i = typeof q.sample === 'function' ? clampIndex(q.sample(keys, probs), keys.length) : argmax(keys, probs);
  const confidence = Math.round(probs[i] * 100) / 100;
  const probabilities = Object.fromEntries(keys.map((k, n) => [k, Math.round(probs[n] * 1000) / 1000]));

  if (q.type === 'noul') {
    return { type: 'noul', noul: probs[0], confidence, probabilities };
  }
  if (q.type === 'score') {
    let sum = 0;
    for (let n = 0; n < probs.length; n++) sum += n * probs[n];
    const score = Math.round(sum * 100) / 100;
    return {
      type: 'score',
      score,
      confidence,
      probabilities,
      legend: (q.criteria || []).map((label, n) => ({ value: n, label })),
    };
  }
  return { type: 'choice', choice: keys[i], confidence, probabilities };
}

/** All local answers for a question set. */
export function localAnswers(state, questions) {
  const out = {};
  for (const [id, q] of Object.entries(questions)) {
    out[id] = localAnswer(q, state);
  }
  return out;
}

/** Strip the client-only `local` hint before the payload goes over the wire. */
function wireQuestion(q) {
  const wire = { type: q.type, instructions: q.instructions };
  if (q.criteria !== undefined) wire.criteria = q.criteria;
  return wire;
}

/**
 * Keep cloud answers inside the question's own option space.
 *
 * A model can answer `"choice": "old fisherman"` when the criteria keys are
 * `veteran|youth|trader|boatman`, or return a `noul` without a number. Anything
 * that does not fit is replaced by the local answer for that one question — the
 * rest of the batch is kept, so one bad field cannot throw away a whole decision.
 *
 * @returns {number} how many questions had to be replaced
 */
function sanitise(answers, state, questions) {
  let repaired = 0;
  for (const [id, q] of Object.entries(questions)) {
    const a = answers[id];
    const keys = optionKeys(q);
    let bad = !a || typeof a !== 'object';
    if (!bad) {
      if (q.type === 'choice') bad = !keys.includes(a.choice);
      else if (q.type === 'noul') bad = !Number.isFinite(Number(a.noul));
      else if (q.type === 'score') bad = !Number.isFinite(Number(a.score));
    }
    if (bad) {
      answers[id] = localAnswer(q, state);
      repaired++;
    }
  }
  return repaired;
}

export class DecisionClient {
  /**
   * @param {object} opts
   * @param {'auto'|'cloud'|'local'} [opts.provider] `auto` uses cloud when configured
   * @param {string} [opts.endpoint] proxy path
   * @param {string} [opts.model]
   * @param {number} [opts.timeoutMs]
   */
  constructor(opts = {}) {
    this.provider = opts.provider || 'auto';
    this.endpoint = opts.endpoint || '/decision';
    this.model = opts.model || 'decision-model';
    this.timeoutMs = opts.timeoutMs ?? 2600;
    this.cloudReady = false;
    this.lastError = null;
    this.stats = {
      asks: 0,
      cloud: 0,
      local: 0,
      fallbacks: 0,
      repaired: 0,
      lastLatencyMs: 0,
      tokens: 0,
      lastSource: 'local',
      lastAt: 0,
    };
  }

  get usingCloud() {
    return this.provider === 'cloud' || (this.provider === 'auto' && this.cloudReady);
  }

  /** Probe the proxy once; harmless when nothing is configured. */
  async detect() {
    if (this.provider === 'local') return false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1200);
      const res = await fetch(`${this.endpoint}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const json = await res.json();
      this.cloudReady = !!(json && json.ok);
      this.model = (json && json.model) || this.model;
      return this.cloudReady;
    } catch (err) {
      this.lastError = String((err && err.message) || err);
      this.cloudReady = false;
      return false;
    }
  }

  /**
   * Ask a typed question set.
   * @param {{state:object, questions:object}} req
   * @returns {Promise<{answers:object, source:'cloud'|'local', error?:string}>}
   */
  async ask({ state, questions }) {
    this.stats.asks++;
    this.stats.lastAt = Date.now();
    for (const [id, q] of Object.entries(questions)) {
      if (!ANSWER_TYPES.has(q.type)) throw new Error(`decision: bad type for ${id}`);
    }

    if (this.usingCloud) {
      try {
        const answers = await this._post(state, questions);
        const repaired = sanitise(answers, state, questions);
        this.stats.repaired += repaired;
        this.stats.cloud++;
        this.stats.lastSource = 'cloud';
        return { answers, source: 'cloud', repaired };
      } catch (err) {
        this.lastError = String((err && err.message) || err);
        this.stats.fallbacks++;
      }
    }

    this.stats.local++;
    this.stats.lastSource = 'local';
    return {
      answers: localAnswers(state, questions),
      source: 'local',
      error: this.lastError || undefined,
    };
  }

  async _post(state, questions) {
    const wire = {};
    for (const [id, q] of Object.entries(questions)) wire[id] = wireQuestion(q);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, state, questions: wire }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`decision http ${res.status}`);
      const json = await res.json();
      if (!json || !json.answers) throw new Error('decision: empty answers');
      this.stats.lastLatencyMs = Number(json.latency_ms) || 0;
      this.stats.tokens += Number(json.usage?.input_tokens) || 0;
      return json.answers;
    } finally {
      clearTimeout(timer);
    }
  }

  snapshot() {
    return {
      provider: this.provider,
      using: this.usingCloud ? 'cloud' : 'local',
      cloudReady: this.cloudReady,
      model: this.model,
      error: this.lastError,
      ...this.stats,
    };
  }
}
