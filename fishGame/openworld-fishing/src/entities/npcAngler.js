/**
 * npcAngler.js — a fellow angler on the shoreline (v6.5.0).
 *
 * These are the "NPC spawns" the spawn director places and evicts. Each one is
 * a procedurally animated `Angler` rig with its own palette and a small
 * behaviour state machine: cast → wait → reel → rest, repeating. When the player
 * walks up they turn to face them and drop a line of dialogue (rate-limited),
 * which is also how the game announces that a decision-model spawn happened.
 *
 * No navigation or physics: the director only spawns them on spots the terrain
 * already resolved as standing ground, so they never need to walk anywhere.
 */
import * as THREE from 'three';
import { Angler } from './character.js';
import { clamp01, damp, rand, wrapAngle } from '../core/util.js';

/** Archetypes: palette + voice + casting rhythm. */
export const NPC_ARCHETYPES = {
  veteran: {
    label: '老钓客',
    palette: { jacket: 0x8a7449, jacketDark: 0x62543a, hat: 0xa9814a, pants: 0x515561 },
    lines: ['这条水我钓了三十年。', '水色发青，底下有货。', '别急，鱼比你有耐心。'],
    castEvery: [14, 26],
  },
  youth: {
    label: '年轻钓手',
    palette: { jacket: 0x3f7bb0, jacketDark: 0x2c5c85, hat: 0xd06a5e, pants: 0x3b4a5e },
    lines: ['听说这水里有大家伙！', '我刚钓上来一条，手还在抖。', '你用的什么饵？'],
    castEvery: [9, 18],
  },
  trader: {
    label: '行脚商',
    palette: { jacket: 0x9a5f3c, jacketDark: 0x70452c, hat: 0x534c44, pants: 0x5d5448 },
    lines: ['线组要备双份，断一次就够心疼。', '雨要来了，收摊前再钓两竿。', '好东西不便宜，便宜的不好东西。'],
    castEvery: [18, 32],
  },
  boatman: {
    label: '船工',
    palette: { jacket: 0x486676, jacketDark: 0x334c57, hat: 0xc09a52, pants: 0x3d434a },
    lines: ['压浪要斜着切，别正着撞。', '船底那道痕是去年冬天留的。', '出海口今天涌不小。'],
    castEvery: [16, 28],
  },
};

export const NPC_ARCHETYPE_IDS = Object.keys(NPC_ARCHETYPES);

export class NpcAngler {
  /**
   * @param {object} opts
   * @param {string} [opts.archetype] key of NPC_ARCHETYPES
   * @param {number} opts.x
   * @param {number} opts.z
   * @param {number} opts.y ground height
   * @param {number} [opts.yaw] facing (radians, game convention)
   * @param {string} [opts.spotId]
   * @param {string} [opts.spotName]
   * @param {(npc:object, text:string) => void} [opts.onLine]
   */
  constructor(opts = {}) {
    const def = NPC_ARCHETYPES[opts.archetype] || NPC_ARCHETYPES.veteran;
    this.archetype = opts.archetype && NPC_ARCHETYPES[opts.archetype] ? opts.archetype : 'veteran';
    this.label = def.label;
    this.spotId = opts.spotId || null;
    this.spotName = opts.spotName || '';
    this.onLine = opts.onLine || null;

    this.angler = new Angler({ palette: def.palette });
    this.root = new THREE.Group();
    this.root.name = `npc:${this.archetype}`;
    this.root.add(this.angler.root);
    this.root.position.set(opts.x || 0, opts.y || 0, opts.z || 0);
    this.yaw = opts.yaw || 0;
    this.root.rotation.y = this.yaw;
    this._waterYaw = opts.waterYaw ?? this.yaw;

    this.age = 0;
    this.lifetime = opts.lifetime || rand(150, 260);
    this._state = 'rest';
    this._timer = rand(2, 7);
    this._castHold = rand(9, 18);
    this._lineCool = 0;
    this._greeted = false;
    this._lookAt = null;
    this._talked = 0;
    this._lines = def.lines;
    this._castEvery = def.castEvery;
    this._sway = rand(0, 10);
  }

  /** Distance from a world position (for director eviction + greetings). */
  distanceTo(x, z) {
    return Math.hypot(this.root.position.x - x, this.root.position.z - z);
  }

  update(dt, ctx = {}) {
    this.age += dt;
    const player = ctx.player;
    const px = player?.position?.x ?? 0;
    const pz = player?.position?.z ?? 0;
    const dist = this.distanceTo(px, pz);

    // ---- face the player when close, otherwise look at the water
    let targetYaw = this._waterYaw ?? this.yaw;
    if (dist < 9) {
      targetYaw = Math.atan2(px - this.root.position.x, pz - this.root.position.z);
    }
    this.yaw += wrapAngle(targetYaw - this.yaw) * clamp01(dt * 3.2);
    this.root.rotation.y = this.yaw;

    // ---- behaviour: rest → cast → hold → reel → rest
    this._timer -= dt;
    if (this._state === 'rest' && this._timer <= 0) {
      this._state = 'cast';
      this._timer = 0.9;
      this.angler.playCast(rand(0.55, 1));
    } else if (this._state === 'cast' && this._timer <= 0) {
      this._state = 'hold';
      this._timer = this._castHold;
    } else if (this._state === 'hold' && this._timer <= 0) {
      this._state = 'reel';
      this._timer = rand(3.5, 7);
      this.angler.setReeling(true, rand(0.7, 1.2));
    } else if (this._state === 'reel' && this._timer <= 0) {
      this._state = 'rest';
      this.angler.setReeling(false);
      this._timer = rand(this._castEvery[0], this._castEvery[1]);
    }

    // ---- voice
    this._lineCool = Math.max(0, this._lineCool - dt);
    if (dist < 7.5) {
      if (!this._greeted) {
        this._greeted = true;
        this._say(this._lines[0]);
      } else if (this._lineCool <= 0) {
        this._say(this._lines[(this._talked + 1) % this._lines.length]);
      }
    } else if (dist > 14) {
      this._greeted = false;
    }

    // ---- animate: standing still, tiny weight shift
    this._sway += dt;
    const speed = 0;
    this.angler.update(dt, {
      speed,
      moving: false,
      swimming: false,
      grounded: true,
      yaw: this.yaw,
    });
    this.angler.root.position.y = Math.sin(this._sway * 0.7) * 0.008;
  }

  _say(text) {
    this._talked++;
    this._lineCool = rand(26, 48);
    if (this.onLine) this.onLine(this, text);
  }

  /** True when this NPC has outlived its welcome. */
  get expired() {
    return this.age >= this.lifetime;
  }

  snapshot() {
    const p = this.root.position;
    return {
      id: `${this.archetype}@${this.spotId || 'shore'}`,
      archetype: this.archetype,
      label: this.label,
      spot: this.spotName,
      x: Math.round(p.x * 10) / 10,
      z: Math.round(p.z * 10) / 10,
      age: Math.round(this.age),
      state: this._state,
    };
  }

  dispose() {
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.angler.dispose();
  }
}
