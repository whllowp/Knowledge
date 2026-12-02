/**
 * spawnDirector.js — the decision-model spawn brain (v6.5.0).
 *
 * Rather than hard-coding timers, the director compresses the game state into a
 * compact snapshot and asks the decision model a handful of *typed* questions:
 *
 *   pop        noul   — should another angler show up right now?
 *   kind       choice — which archetype fits?
 *   spot       choice — which of the candidate shorelines?
 *   beast      noul   — should a deep-water creature rise?
 *   beastKind  choice — whale-like or serpent-like?
 *   threat     score  — how heavy should the dread be?
 *
 * The answers come back as probabilities. The director turns them into game
 * events (spawn / skip), records the decision, and evicts whatever has expired.
 *
 * Every question also carries a `local(state)` hint: that is the design intent
 * written down explicitly, so the same director works offline (and in tests)
 * through `DecisionClient`'s local provider, and the cloud model can override it
 * with something more context-aware.
 *
 * Hard caps keep it from ever running away: at most 2 NPCs and 1 creature alive,
 * at least `minGap` seconds between decisions, and spawns never land on top of
 * the player.
 */
import { clamp, clamp01, lerp, rand, pickWeighted } from '../core/util.js';
import { NPC_ARCHETYPE_IDS, NpcAngler } from '../entities/npcAngler.js';
import { Leviathan, MONSTER_KINDS, monsterLabel } from '../entities/leviathan.js';
import { DecisionClient, localAnswers } from './decisionModel.js';
import { SpawnTuning, contextOf } from './spawnTuning.js';

const MAX_NPCS = 2;
const MAX_MONSTERS = 1;
const ENGAGE_RADIUS = 9; // metres: walking this close counts as "engaged"
const MIN_GAP = 11; // seconds between two decisions
const IDLE_GAP = 24; // seconds of calm before asking again

/** Region → which archetypes plausibly hang out there. */
const REGION_KINDS = {
  lake: ['veteran', 'youth', 'trader'],
  river: ['veteran', 'youth'],
  shore: ['veteran', 'trader', 'boatman'],
  reef: ['youth', 'boatman'],
  ocean: ['boatman', 'trader'],
  deep: ['boatman'],
};

export class SpawnDirector {
  /**
   * @param {object} game the Game instance (world, player, hud, survival, audio)
   * @param {object} [opts]
   */
  constructor(game, opts = {}) {
    this.game = game;
    this.client = opts.client || new DecisionClient({ provider: opts.provider || 'auto' });
    this.enabled = opts.enabled !== false;
    /** Contextual bandit: learns which archetype actually gets walked up to. */
    this.tuning = new SpawnTuning({ epsilon: opts.epsilon ?? 0.15 });
    if (opts.tuning) this.tuning.load(opts.tuning);
    this._saveTimer = 0;

    /** @type {NpcAngler[]} */
    this.npcs = [];
    /** @type {Leviathan[]} */
    this.monsters = [];
    /** Recent decisions (newest first), for the debug panel + verify. */
    this.log = [];

    this.timer = IDLE_GAP * 0.5;
    this.sinceNpc = 999;
    this.sinceBeast = 999;
    this.sinceDecision = 999;
    this.decisions = 0;
    this.spawnedNpc = 0;
    this.spawnedBeast = 0;
    this.lastAnswer = null;
    this.busy = false;
    this._region = null;
    this._hourPhase = null;
  }

  /** Probe the /decision proxy once; local provider never needs it. */
  async init() {
    try {
      await this.client.detect();
    } catch (err) {
      /* local-only is a valid outcome */
    }
  }

  // ------------------------------------------------------------------ state

  /** Compact snapshot sent to the model (rounded so the payload stays small). */
  state() {
    const g = this.game;
    const world = g.world;
    const player = g.player;
    const env = world?.sky?.env || {};
    const weather = world?.weather?.kind || 'clear';
    const sea = world?.seaState ?? 0;
    const p = player?.position || { x: 0, z: 0 };
    const spot = world?.spotAt?.(p.x, p.z);
    const san = g.survival?.state;
    const nearestNpc = this.npcs.length
      ? Math.min(...this.npcs.map((n) => n.distanceTo(p.x, p.z)))
      : null;
    const nearestBeast = this.monsters.length
      ? Math.min(...this.monsters.map((m) => m.distanceTo(p.x, p.z)))
      : null;

    return {
      hour: Math.round((world?.sky?.time ?? 12) * 10) / 10,
      phase: env.phase?.id || 'day',
      night: Math.round(clamp01(env.night ?? 0) * 100) / 100,
      weather,
      sea: Math.round(sea * 10) / 10,
      wind: Math.round((world?.weather?.wind ?? 0) * 10) / 10,
      temp: Math.round(world?.sky?.temperature ?? 16),
      season: world?.sky?.season?.id || 'spring',
      region: world?.regionAt(p.x, p.z) || 'lake',
      depth: Math.round((world?.depthAt ? world.depthAt(p.x, p.z) : 0) * 10) / 10,
      // deepest water within reach — a leviathan needs depth, not the ground
      // you happen to be standing on
      deepNear: (world?.spots || []).some(
        (s) => (s.depth ?? 0) >= 8 && Math.hypot(s.x - p.x, s.z - p.z) < 200
      ) ? 1 : 0,
      spot: spot?.name || 'none',
      water: world?.isWater?.(p.x, p.z) ? 1 : 0,
      boat: player?.mounted ? 1 : 0,
      level: g.profile?.level ?? 1,
      coins: g.profile?.coins ?? 0,
      sanity: Math.round(clamp01(san?.sanity ?? 0.8) * 100),
      health: Math.round(clamp01(san?.health ?? 1) * 100),
      hunger: Math.round(clamp01(san?.hunger ?? 0.7) * 100),
      npcs: this.npcs.length,
      monsters: this.monsters.length,
      nearestNpc: nearestNpc === null ? null : Math.round(nearestNpc),
      nearestBeast: nearestBeast === null ? null : Math.round(nearestBeast),
      sinceNpc: Math.round(this.sinceNpc),
      sinceBeast: Math.round(this.sinceBeast),
      discovered: Object.keys(g.profile?.spots || {}).length,
      caught: g.profile?.stats?.catches ?? 0,
    };
  }

  /** Shoreline candidates (spots that have standing ground and are not too far). */
  candidates() {
    const g = this.game;
    const p = g.player?.position || { x: 0, z: 0 };
    const out = [];
    for (const s of g.world?.spots || []) {
      if (s.waterOnly) continue;
      const d = Math.hypot(s.x - p.x, s.z - p.z);
      if (d < 26 || d > 170) continue;
      out.push(s);
    }
    // nearest few only: keeps the choice question short
    out.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
    return out.slice(0, 5);
  }

  // ------------------------------------------------------------------ questions

  /**
   * Build the typed question set with local hints.
   * @param {object} st state snapshot
   * @param {object[]} spots candidate spots
   */
  questions(st, spots) {
    const spotOptions = {};
    for (const s of spots) {
      spotOptions[s.id] = `${s.name}（${s.region} · 深${s.depth}m）`;
    }
    if (!spots.length) spotOptions.none = '附近没有合适的岸点';

    const kinds = REGION_KINDS[st.region] || NPC_ARCHETYPE_IDS;
    const kindOptions = {};
    for (const k of kinds) kindOptions[k] = NPC_LABEL[k];

    // --- local hints: the designer's prior, in literal form --------------
    const npcRoom = MAX_NPCS - this.npcs.length;
    const crowded = st.nearestNpc !== null && st.nearestNpc < 45;
    const popYes = () => {
      if (npcRoom <= 0) return 0.02;
      let w = 1.0;
      w *= st.sinceNpc < 40 ? 0.25 : 1;
      w *= crowded ? 0.3 : 1;
      w *= st.night > 0.7 ? 0.45 : 1;
      w *= st.weather === 'storm' ? 0.4 : 1;
      w *= spots.length ? 1 : 0.05;
      return w;
    };

    // the learned bias for this exact context (daypart + weather mood)
    const ctx = contextOf(st);

    const kindLocal = () => {
      const w = {};
      for (const k of kinds) w[k] = 1;
      if (st.hour >= 5 && st.hour < 11) w.youth = (w.youth || 1) * 2.2;
      if (st.hour >= 17 || st.hour < 5) w.veteran = (w.veteran || 1) * 1.8;
      if (st.weather !== 'clear') w.boatman = (w.boatman || 1) * 1.6;
      if (st.level >= 5) w.trader = (w.trader || 1) * 1.8;
      const b = this.tuning.bias('kind', ctx, kinds);
      for (const k of kinds) w[k] = (w[k] || 1) * (b[k] ?? 1);
      return w;
    };

    const spotLocal = () => {
      const w = {};
      for (const s of spots) {
        const d = Math.hypot(s.x - (this.game.player?.position.x ?? 0), s.z - (this.game.player?.position.z ?? 0));
        // comfortable range: see them, but not in your face
        w[s.id] = clamp(1 - Math.abs(d - 55) / 90, 0.05, 1);
        if (s.id === st.spot) w[s.id] *= 0.15;
        const taken = this.npcs.some((n) => n.spotId === s.id);
        if (taken) w[s.id] *= 0.05;
      }
      if (!spots.length) w.none = 1;
      return w;
    };

    const beastYes = () => {
      if (this.monsters.length >= MAX_MONSTERS) return 0.02;
      let w = 0.34;
      w *= st.deepNear ? 1.6 : 0.3;
      w *= st.region === 'deep' || st.region === 'ocean' ? 1.7 : 1;
      w *= st.night > 0.5 ? 1.5 : 1;
      w *= st.weather === 'storm' ? 2.0 : st.weather === 'rain' ? 1.35 : 1;
      w *= st.sea > 0.45 ? 1.3 : 1;
      w *= st.sanity < 40 ? 1.5 : 1;
      w *= st.sinceBeast < 90 ? 0.25 : 1;
      w *= st.boat ? 1.3 : 0.8;
      return w;
    };

    const beastKindLocal = () => {
      const deep = st.region === 'deep' || st.region === 'ocean' || st.depth > 22;
      const w = {
        leviathan: deep ? 1.7 : 0.7,
        serpent: deep ? 1.0 : 1.7,
      };
      const b = this.tuning.bias('beastKind', ctx, ['leviathan', 'serpent']);
      for (const k of Object.keys(w)) w[k] *= b[k] ?? 1;
      return w;
    };

    const threatLocal = () => {
      const stormy = st.weather === 'storm' ? 1.6 : 1;
      return [
        0.4 * stormy,
        1.0,
        1.2 * (st.night > 0.5 ? 1.5 : 1),
        0.9 * (st.sanity < 45 ? 2.0 : 1),
        0.35 * (st.weather === 'storm' && st.night > 0.6 ? 2.2 : 1),
      ];
    };

    // Local `noul` weights are picked so P(yes) = 1.9w / (1.9w + 1):
    // a neutral moment lands at ~0.66 (spawn), a cooling-down one at ~0.32.
    return {
      pop: {
        type: 'noul',
        instructions: '此刻是否应该有一位新的钓客出现在附近岸边？考虑：玩家附近是否已经有人、距上次刷新多久、时间与天气是否适合出钓。',
        criteria: { yes: '应该出现新钓客', no: '保持现状，暂时不刷新' },
        local: () => ({ yes: popYes() * 1.9, no: 1 }),
      },
      kind: {
        type: 'choice',
        instructions: '如果刷新，哪一类钓客最贴合当前时间、天气与水域？',
        criteria: kindOptions,
        local: kindLocal,
        sample: this._sampler,
      },
      spot: {
        type: 'choice',
        instructions: '应该出现在哪个岸点？优先选择离玩家有一段距离但不远的可见位置。',
        criteria: spotOptions,
        local: spotLocal,
      },
      beast: {
        type: 'noul',
        instructions: '此刻是否应该有一头深水巨物浮出水面？考虑水深、夜色、风浪、玩家精神状态与距上次出现多久。',
        criteria: { yes: '巨物应当出现', no: '水下沉寂' },
        local: () => ({ yes: beastYes() * 1.9, no: 1 }),
      },
      beastKind: {
        type: 'choice',
        instructions: '巨物以哪种形态出现：庞大鲸形的渊鲸，还是分节游动的渊蛇？',
        criteria: {
          leviathan: '渊鲸：巨大、缓慢、深水',
          serpent: '渊蛇：分节、敏捷、近岸',
        },
        local: beastKindLocal,
        sample: this._sampler,
      },
      threat: {
        type: 'score',
        instructions: '这头巨物的压迫感应有多强？（从几乎无害到令人窒息）',
        criteria: ['几乎无害', '隐约不安', '明显威胁', '压迫感强', '令人窒息'],
        local: threatLocal,
      },
    };
  }

  // ------------------------------------------------------------------ loop

  update(dt) {
    if (!this.enabled) return;
    this.sinceNpc += dt;
    this.sinceBeast += dt;
    this.sinceDecision += dt;

    // ---- age out and follow
    const player = this.game.player;
    for (const n of this.npcs) {
      n.update(dt, { player, world: this.game.world });
      // engagement = the player actually walked up to this one
      if (!n.engaged && player?.position) {
        if (n.distanceTo(player.position.x, player.position.z) < ENGAGE_RADIUS) {
          n.engaged = true;
          this.tuning.reward('kind', n.spawnCtx || 'unknown', n.archetype, 1);
        }
      }
    }
    for (let i = this.npcs.length - 1; i >= 0; i--) {
      if (this.npcs[i].expired) this.despawnNpc(i, 'expired');
    }

    const water = this.game.world
      ? {
          depthAt: (x, z) => this.game.world.depthAt(x, z),
          // the *water surface* (wave height), not the terrain under it
          heightAt: (x, z) => this.game.world.surfaceHeight(x, z),
        }
      : null;
    for (const m of this.monsters) {
      m.update(dt, {
        water,
        player: this.game.player,
        emit: (type, payload) => this._onMonsterEvent(type, payload),
      });
      this._watchBeast(m, dt);
    }
    for (let i = this.monsters.length - 1; i >= 0; i--) {
      if (this.monsters[i].expired) this.despawnMonster(i, 'expired');
    }

    // ---- persist what we learned (cheap, once a minute)
    this._saveTimer += dt;
    if (this._saveTimer > 60) {
      this._saveTimer = 0;
      this.persist();
    }

    // ---- ask on a cadence (never while a request is in flight)
    if (this.busy) return;
    this.timer -= dt;
    const region = this.game.world?.regionAt?.(this.game.player?.position.x ?? 0, this.game.player?.position.z ?? 0);
    const phase = this.game.world?.sky?.env?.phase?.id;
    if (region !== this._region) {
      this._region = region;
      this.timer = Math.min(this.timer, 2.5);
    }
    if (phase !== this._hourPhase) {
      this._hourPhase = phase;
      if (this.timer > 6) this.timer = Math.min(this.timer, 6);
    }
    // a context change may pull the next decision forward, but never closer
    // together than the hard minimum gap
    if (this.sinceDecision < MIN_GAP) return;
    if (this.timer > 0) return;
    this.decide('cadence');
  }

  /** Ask the model and apply the answers. Safe to call manually (debug/verify). */
  async decide(reason = 'manual') {    if (this.busy) return this.lastAnswer;
    this.busy = true;
    this.timer = IDLE_GAP;
    this.sinceDecision = 0;
    const st = this.state();
    const spots = this.candidates();
    const qs = this.questions(st, spots);
    let result;
    try {
      result = await this.client.ask({ state: st, questions: qs });
    } catch (err) {
      result = { answers: {}, source: 'local', error: String(err?.message || err) };
    }
    this.decisions++;
    const entry = {
      at: Date.now(),
      reason,
      source: result.source,
      error: result.error || null,
      repaired: result.repaired || 0,
      state: { region: st.region, hour: st.hour, night: st.night, weather: st.weather, depth: st.depth, sanity: st.sanity },
      answers: summarise(result.answers),
      spawned: [],
      latency: this.client.stats.lastLatencyMs,
    };
    try {
      this.apply(result.answers, spots, st, entry);
    } catch (err) {
      entry.error = String(err?.message || err);
    }
    this.lastAnswer = entry;
    this.log.unshift(entry);
    if (this.log.length > 12) this.log.length = 12;
    this.busy = false;
    this.timer = MIN_GAP + rand(0, 6);
    return entry;
  }

  /**
   * Synchronous, offline decision. Uses the same question set and the same
   * answer shape as the cloud model, so verify/calibration never needs a key
   * or a network round-trip.
   */
  decideLocal(reason = 'local') {
    const st = this.state();
    const spots = this.candidates();
    const qs = this.questions(st, spots);
    const answers = localAnswers(st, qs);
    const entry = { at: Date.now(), reason, source: 'local', provider: 'local', state: st, answers, spawned: [], ms: 0 };
    try {
      this.apply(answers, spots, st, entry);
    } catch (err) {
      entry.error = String(err?.message || err);
    }
    this.decisions++;
    this.sinceDecision = 0;
    this.lastAnswer = entry;
    this.log.unshift(entry);
    if (this.log.length > 12) this.log.length = 12;
    return entry;
  }

  /** Turn probability answers into spawns. */
  apply(answers, spots, st, entry) {
    const ctx = contextOf(st);
    const pop = answers?.pop;
    if (pop && pop.noul >= 0.55 && this.npcs.length < MAX_NPCS) {
      const kind = answers.kind?.choice;
      const spotId = answers.spot?.choice;
      const spot = spots.find((s) => s.id === spotId) || spots[0];
      if (spot && NPC_LABEL[kind]) {
        const npc = this.spawnNpc(kind, spot, entry, ctx);
        if (npc) entry.spawned.push(`npc:${npc.archetype}@${spot.id}`);
      }
    }

    const beast = answers?.beast;
    if (beast && beast.noul >= 0.6 && this.monsters.length < MAX_MONSTERS) {
      const kind = MONSTER_KINDS.includes(answers.beastKind?.choice) ? answers.beastKind.choice : 'leviathan';
      const threat = clamp01((answers.threat?.score ?? 2) / 4);
      const m = this.spawnMonster(kind, threat, entry, ctx);
      if (m) entry.spawned.push(`beast:${m.kind}`);
    }
  }

  spawnNpc(archetype, spot, entry, ctx = contextOf(this.state())) {
    const g = this.game;
    const y = spot.y ?? g.world?.groundHeightAt?.(spot.x, spot.z) ?? 0;
    const npc = new NpcAngler({
      archetype,
      x: spot.x,
      z: spot.z,
      y,
      yaw: spot.angle ?? 0,
      waterYaw: spot.angle ?? 0,
      spotId: spot.id,
      spotName: spot.name,
      onLine: (n, text) => this._onNpcLine(n, text),
    });
    // remember the context it was chosen in, so the reward lands on the right arm
    npc.spawnCtx = ctx;
    npc.engaged = false;
    this.npcs.push(npc);
    this.spawnedNpc++;
    this.sinceNpc = 0;
    g.world?.engine?.dynamicGroup?.add(npc.root);
    return npc;
  }

  spawnMonster(kind, threat, entry, ctx = contextOf(this.state())) {
    const g = this.game;
    const p = g.player?.position || { x: 0, z: 0 };
    const spot = this._findDeepWater(p.x, p.z);
    if (!spot) return null;
    return this.spawnMonsterAt(kind, spot.x, spot.z, threat, ctx);
  }

  /** Spawn a creature at an exact spot (debug/verify, and spawnMonster's tail). */
  spawnMonsterAt(kind, x, z, size, ctx = contextOf(this.state())) {
    const g = this.game;
    const monster = new Leviathan({ kind, x, z, size, heading: rand(0, Math.PI * 2) });
    monster.spawnCtx = ctx;
    monster.seen = 0;
    monster.seenOnce = false;
    this.monsters.push(monster);
    this.spawnedBeast++;
    this.sinceBeast = 0;
    g.world?.engine?.dynamicGroup?.add(monster.group);
    return monster;
  }

  /** Ring search outward from the player for open water, relaxing the depth bar. */
  _findDeepWater(px, pz) {
    const world = this.game.world;
    if (!world?.depthAt) return { x: px + rand(-60, 60), z: pz + rand(-60, 60) };
    for (const minDepth of [14, 10, 6, 2.5]) {
      for (let r = 65; r <= 150; r += 15) {
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2 + rand(-0.2, 0.2);
          const x = px + Math.cos(a) * r;
          const z = pz + Math.sin(a) * r;
          if (Math.abs(x) > 520 || Math.abs(z) > 520) continue;
          const d = world.depthAt(x, z);
          if (d >= minDepth) return { x, z, depth: d };
        }
      }
    }
    return null;
  }

  despawnNpc(index, reason) {
    const [npc] = this.npcs.splice(index, 1);
    if (!npc) return;
    if (!npc.engaged) this.tuning.miss('kind', npc.spawnCtx || 'unknown', npc.archetype);
    npc.dispose();
    this.log.unshift({ at: Date.now(), reason: `despawn-npc:${reason}` });
    if (this.log.length > 12) this.log.length = 12;
  }

  despawnMonster(index, reason) {
    const [monster] = this.monsters.splice(index, 1);
    if (!monster) return;
    if (!monster.seenOnce) this.tuning.miss('beastKind', monster.spawnCtx || 'unknown', monster.kind);
    monster.dispose();
    this.log.unshift({ at: Date.now(), reason: `despawn-beast:${reason}` });
    if (this.log.length > 12) this.log.length = 12;
  }

  /** Remove everything (used by sleep / respawn / verify cleanup). */
  clear(reason = 'clear') {
    while (this.npcs.length) this.despawnNpc(0, reason);
    while (this.monsters.length) this.despawnMonster(0, reason);
  }

  // ------------------------------------------------------------------ events

  _onMonsterEvent(type, payload) {
    if (type !== 'surface') return;
    const g = this.game;
    g.hud?.notify?.(`水下有巨大的东西浮起：${payload.label}`, 'bad');
    g.audio?.play?.('rumble', { volume: clamp01(1 - payload.distance / 120) * 0.7 });
    g.player?.addShake?.(clamp01(1 - payload.distance / 100) * 0.5, 1.4);
    // dread: a creature breaking the surface nearby shakes the angler's nerve
    g.survival?.drainSanity?.(payload.distance < 45 ? 0.035 : 0.014);
  }

  _onNpcLine(npc, text) {
    const g = this.game;
    g.hud?.notify?.(`${npc.label}：${text}`, 'info');
  }

  /**
   * A beast earns its reward by being *watched*: it has to be up, close
   * enough to matter, and inside the player's view cone for ~0.4 s. That
   * keeps the feedback tied to something the player actually chose to do.
   */
  _watchBeast(m, dt) {
    if (m.seenOnce) return;
    const player = this.game.player;
    const cam = this.game.engine?.camera;
    if (!player?.position || !cam) return;
    if (m.surfaced < 0.35) {
      m.seen = 0;
      return;
    }
    const dx = m.x - player.position.x;
    const dz = m.z - player.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 150 || dist < 1) {
      m.seen = 0;
      return;
    }
    const e = cam.matrixWorld.elements;
    let fx = -e[8];
    let fz = -e[10];
    const fl = Math.hypot(fx, fz);
    if (fl > 1e-4) {
      fx /= fl;
      fz /= fl;
      const dot = (dx * fx + dz * fz) / dist;
      if (dot > 0.82) {
        m.seen += dt;
        if (m.seen > 0.4) {
          m.seenOnce = true;
          this.tuning.reward('beastKind', m.spawnCtx || 'unknown', m.kind, 1);
          this.log.unshift({ at: Date.now(), reason: `gaze:${m.kind}@${Math.round(dist)}m` });
          if (this.log.length > 12) this.log.length = 12;
          return;
        }
      } else {
        m.seen = Math.max(0, m.seen - dt * 0.5);
      }
    }
  }

  /**
   * Epsilon-greedy sampler for choice questions: exploit the highest weight
   * (prior x learned bias), but explore uniformly `epsilon` of the time so a
   * mis-judged arm can always win its way back.
   */
  _sampler = (keys, probs) => {
    if (Math.random() < this.tuning.epsilon) return Math.floor(Math.random() * keys.length);
    let best = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[best]) best = i;
    return best;
  };

  /** Debug: the current learned bias for the legal arms in this context. */
  biasNow(slot = 'kind') {
    const st = this.state();
    const ctx = contextOf(st);
    const arms = slot === 'kind' ? REGION_KINDS[st.region] || NPC_ARCHETYPE_IDS : ['leviathan', 'serpent'];
    return { ctx, slot, arms, bias: this.tuning.bias(slot, ctx, arms) };
  }

  /** Write what we learned into the save profile (no-op outside a game). */
  persist() {
    const g = this.game;
    if (!g?.profile) return false;
    g.profile.spawnTuning = this.tuning.export();
    return true;
  }

  snapshot() {
    return {
      enabled: this.enabled,
      npcs: this.npcs.map((n) => n.snapshot()),
      monsters: this.monsters.map((m) => m.snapshot()),
      decisions: this.decisions,
      spawnedNpc: this.spawnedNpc,
      spawnedBeast: this.spawnedBeast,
      sinceNpc: Math.round(this.sinceNpc),
      sinceBeast: Math.round(this.sinceBeast),
      client: this.client.snapshot(),
      tuning: this.tuning.snapshot(),
      last: this.lastAnswer,
      log: this.log.slice(0, 6),
    };
  }
}

/** Human labels for archetypes (kept here so questions stay short). */
const NPC_LABEL = {
  veteran: '老钓客：守着一片水，话不多',
  youth: '年轻钓手：爱问问题，出手快',
  trader: '行脚商：卖线组与饵，顺便钓鱼',
  boatman: '船工：懂船也懂水，常在出海口',
};

/** Compact one-line rendering of answers for the log. */
function summarise(answers) {
  const out = {};
  for (const [k, a] of Object.entries(answers || {})) {
    if (!a) continue;
    if (a.type === 'noul') out[k] = Math.round(a.noul * 100) / 100;
    else if (a.type === 'score') out[k] = `${a.score}/${a.legend ? a.legend.length - 1 : 4}`;
    else out[k] = `${a.choice}(${Math.round((a.confidence ?? 0) * 100)}%)`;
  }
  return out;
}
