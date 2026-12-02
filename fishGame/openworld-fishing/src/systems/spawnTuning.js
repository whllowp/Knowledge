/**
 * Contextual bandit over spawn choices.
 *
 * The decision model (cloud or local) speaks in probabilities; the game then
 * has to *pick* an option. A designer prior is a decent first guess, but it
 * never learns: if early-morning youths keep standing alone on an empty dock
 * while traders are the ones the player actually walks up to, the prior keeps
 * asking for youths. This module is the loop that fixes that.
 *
 * Every arm is keyed by `slot | context | arm`, where context is the daypart
 * and weather group at spawn time. Pulls accumulate with Laplace smoothing
 * (mean 0.5) so an unseen arm is treated as average rather than as garbage,
 * and a per-arm decay keeps old evidence from fossilising the policy.
 *
 * The bias it returns is a *multiplier* around the mean of the available
 * arms: a proven arm gets up to 4x, a dud down to 0.25x. Epsilon exploration
 * always falls back to the untouched designer prior, so the policy can never
 * starve an arm that once looked bad under a different context.
 */

const PRIOR = 0.5; // Laplace mean: "no evidence" reads as a coin flip
const BIAS_MIN = 0.25;
const BIAS_MAX = 4;
const DECAY = 0.999; // applied per pull, so ~700 pulls halves the old weight

/** Coarse time-of-day bucket used as the context key. */
export function daypartOf(hour) {
  const h = ((hour % 24) + 24) % 24;
  if (h < 5) return 'night';
  if (h < 8) return 'dawn';
  if (h < 12) return 'morning';
  if (h < 17) return 'afternoon';
  if (h < 20) return 'dusk';
  return 'night';
}

/** Weather bucketed into the three moods that actually change who shows up. */
export function weatherGroupOf(weather) {
  if (weather === 'storm') return 'storm';
  if (weather === 'rain' || weather === 'drizzle') return 'rain';
  return 'clear';
}

/** Context key for a state snapshot. */
export function contextOf(st) {
  return `${daypartOf(st?.hour ?? 12)}:${weatherGroupOf(st?.weather ?? 'clear')}`;
}

export class SpawnTuning {
  constructor(opts = {}) {
    this.epsilon = opts.epsilon ?? 0.15;
    this.stats = new Map();
    this.pulls = 0;
    this.wins = 0;
  }

  _rec(slot, ctx, arm) {
    const key = `${slot}|${ctx}|${arm}`;
    let r = this.stats.get(key);
    if (!r) {
      r = { slot, ctx, arm, n: 0, w: 0 };
      this.stats.set(key, r);
    }
    return r;
  }

  /** Laplace-smoothed success rate for one arm in one context. */
  value(slot, ctx, arm) {
    const r = this._rec(slot, ctx, arm);
    return (r.w + PRIOR) / (r.n + 1);
  }

  /** Multipliers around the mean, for the arms that are legal right now. */
  bias(slot, ctx, arms) {
    const out = {};
    if (!arms || !arms.length) return out;
    const vals = arms.map((a) => this.value(slot, ctx, a));
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    arms.forEach((a, i) => {
      out[a] = mean > 0 ? Math.min(BIAS_MAX, Math.max(BIAS_MIN, vals[i] / mean)) : 1;
    });
    return out;
  }

  /**
   * Pick one arm. With probability `epsilon` explore straight off the prior,
   * otherwise exploit prior x learned bias.
   */
  pick(slot, ctx, weights, rng = Math.random) {
    const ids = Object.keys(weights || {}).filter((k) => (weights[k] || 0) > 0);
    if (!ids.length) return null;
    if (rng() < this.epsilon) return this._sample(ids, weights, rng);
    const b = this.bias(slot, ctx, ids);
    const blend = {};
    for (const id of ids) blend[id] = (weights[id] || 0) * (b[id] ?? 1);
    return this._sample(ids, blend, rng);
  }

  _sample(ids, weights, rng) {
    let total = 0;
    for (const id of ids) total += Math.max(0, weights[id] || 0);
    if (total <= 0) return ids[0];
    let r = rng() * total;
    for (const id of ids) {
      r -= Math.max(0, weights[id] || 0);
      if (r <= 0) return id;
    }
    return ids[ids.length - 1];
  }

  /** Count a pull that earned a reward (an engagement). */
  reward(slot, ctx, arm, amount = 1) {
    if (!arm) return;
    const r = this._rec(slot, ctx, arm);
    r.n = r.n * DECAY + 1;
    r.w = r.w * DECAY + amount;
    this.pulls++;
    if (amount >= 0.5) this.wins++;
  }

  /** Count a pull that ended without engagement. */
  miss(slot, ctx, arm) {
    if (!arm) return;
    const r = this._rec(slot, ctx, arm);
    r.n = r.n * DECAY + 1;
    r.w = r.w * DECAY;
    this.pulls++;
  }

  /** How often a spawn was actually engaged with (the thing we optimise). */
  get hitRate() {
    return this.pulls ? this.wins / this.pulls : 0;
  }

  snapshot() {
    const rows = [...this.stats.values()]
      .filter((r) => r.n >= 1)
      .map((r) => ({
        slot: r.slot,
        ctx: r.ctx,
        arm: r.arm,
        pulls: Math.round(r.n * 10) / 10,
        value: Math.round(this.value(r.slot, r.ctx, r.arm) * 100) / 100,
      }))
      .sort((a, b) => b.pulls - a.pulls);
    const best = {};
    for (const slot of ['kind', 'beastKind']) {
      const byCtx = {};
      for (const r of rows) {
        if (r.slot !== slot) continue;
        const cur = byCtx[r.ctx];
        if (!cur || r.value > cur.value) byCtx[r.ctx] = r;
      }
      best[slot] = Object.fromEntries(Object.entries(byCtx).map(([k, v]) => [k, v.arm]));
    }
    return {
      epsilon: this.epsilon,
      pulls: this.pulls,
      wins: this.wins,
      hitRate: Math.round(this.hitRate * 1000) / 1000,
      contexts: new Set(rows.map((r) => r.ctx)).size,
      best,
      rows: rows.slice(0, 24),
    };
  }

  /** Plain data for the save file. */
  export() {
    return {
      epsilon: this.epsilon,
      pulls: this.pulls,
      wins: this.wins,
      stats: [...this.stats.values()].map((r) => [r.slot, r.ctx, r.arm, Math.round(r.n * 100) / 100, Math.round(r.w * 100) / 100]),
    };
  }

  load(data) {
    if (!data || !Array.isArray(data.stats)) return false;
    this.epsilon = data.epsilon ?? this.epsilon;
    this.pulls = data.pulls ?? 0;
    this.wins = data.wins ?? 0;
    this.stats.clear();
    for (const row of data.stats) {
      const [slot, ctx, arm, n, w] = row;
      if (!slot || !ctx || !arm) continue;
      this.stats.set(`${slot}|${ctx}|${arm}`, { slot, ctx, arm, n: n || 0, w: w || 0 });
    }
    return true;
  }
}
