/**
 * leviathan.js — the deep-water "monster" spawn (v6.5.0).
 *
 * One class, two silhouettes:
 *   leviathan — a whale-like hull with a fluke, slow and enormous
 *   serpent   — a segmented chain that undulates just under the surface
 *
 * Behaviour is deliberately simple and readable from the player's side: the
 * creature cruises a home patch of deep water, and every so often rises along a
 * sine so the back/serpent breaks the surface. Surfacing close to the player
 * emits `surface` (the game turns that into a rumble, a sanity hit and a toast);
 * the director evicts it when its lifetime ends.
 *
 * It never deals damage — it is dread, not a combatant — so it can spawn during
 * ordinary fishing without breaking the loop.
 */
import * as THREE from 'three';
import { clamp, clamp01, damp, lerp, rand, TAU, wrapAngle } from '../core/util.js';

const KINDS = {
  leviathan: {
    label: '渊鲸',
    scale: 1,
    speed: 2.4,
    body: 0x2c424b,
    belly: 0x51696e,
    rise: 34,
    length: 13,
    segments: 3,
  },
  serpent: {
    label: '渊蛇',
    scale: 0.85,
    speed: 3.1,
    body: 0x27393a,
    belly: 0x4c6455,
    rise: 22,
    length: 11,
    segments: 9,
  },
};

export const MONSTER_KINDS = Object.keys(KINDS);
export const monsterLabel = (kind) => (KINDS[kind] || KINDS.leviathan).label;

export class Leviathan {
  /**
   * @param {object} opts
   * @param {string} [opts.kind] 'leviathan' | 'serpent'
   * @param {number} opts.x
   * @param {number} opts.z
   * @param {number} [opts.size] threat multiplier from the decision model (0..1)
   * @param {number} [opts.lifetime]
   */
  constructor(opts = {}) {
    this.kind = KINDS[opts.kind] ? opts.kind : 'leviathan';
    const def = KINDS[this.kind];
    this.label = def.label;
    this.size = clamp(opts.size ?? 0.5, 0, 1);

    const scale = def.scale * (0.75 + this.size * 0.75);
    this.group = new THREE.Group();
    this.group.name = `leviathan:${this.kind}`;

    const mat = (color) =>
      new THREE.MeshLambertMaterial({ color, flatShading: true, transparent: true, opacity: 1 });
    this._mats = [mat(def.body), mat(def.belly)];
    const [bodyMat, bellyMat] = this._mats;

    this.parts = [];
    if (this.kind === 'serpent') {
      const segs = def.segments;
      for (let i = 0; i < segs; i++) {
        const t = i / (segs - 1);
        const r = (0.55 - t * 0.3) * scale;
        const m = new THREE.Mesh(new THREE.SphereGeometry(r, 8, 6), i % 2 ? bellyMat : bodyMat);
        m.scale.set(1, 0.82, 1.25);
        m.castShadow = true;
        this.parts.push({ mesh: m, t, r });
        this.group.add(m);
      }
      // head: a wedge
      const head = new THREE.Mesh(new THREE.ConeGeometry(0.5 * scale, 1.5 * scale, 6), bodyMat);
      head.rotation.x = Math.PI / 2;
      head.castShadow = true;
      this.head = head;
      this.group.add(head);
    } else {
      const L = def.length * scale;
      const body = new THREE.Mesh(new THREE.SphereGeometry(L * 0.34, 12, 9), bodyMat);
      body.scale.set(1, 0.72, 2.05);
      body.castShadow = true;
      this.group.add(body);
      const belly = new THREE.Mesh(new THREE.SphereGeometry(L * 0.26, 10, 8), bellyMat);
      belly.scale.set(1, 0.5, 1.9);
      belly.position.y = -L * 0.13;
      this.group.add(belly);
      // dorsal ridge: small swept fins rather than spikes
      for (let i = 0; i < 4; i++) {
        const fin = new THREE.Mesh(new THREE.ConeGeometry(L * 0.035, L * 0.09, 4), bodyMat);
        fin.position.set(0, L * 0.19, L * (0.08 - i * 0.12));
        fin.rotation.set(-0.55, Math.PI / 4, 0);
        this.group.add(fin);
      }
      // fluke
      this.fluke = new THREE.Mesh(new THREE.ConeGeometry(L * 0.2, L * 0.36, 3), bodyMat);
      this.fluke.rotation.x = -Math.PI / 2;
      this.fluke.position.z = -L * 0.62;
      this.fluke.scale.set(1, 1, 0.22);
      this.group.add(this.fluke);
      // pectoral fin
      for (const s of [-1, 1]) {
        const fin = new THREE.Mesh(new THREE.ConeGeometry(L * 0.1, L * 0.3, 4), bodyMat);
        fin.rotation.z = s * 1.1;
        fin.position.set(s * L * 0.22, -L * 0.05, L * 0.1);
        this.group.add(fin);
      }
      this.head = body;
    }

    this.homeX = opts.x || 0;
    this.homeZ = opts.z || 0;
    this.x = this.homeX;
    this.z = this.homeZ;
    this.heading = opts.heading ?? rand(0, TAU);
    this.speed = def.speed * (0.85 + this.size * 0.4);
    this.def = def;
    this.scaleFactor = scale;

    this.age = 0;
    this.lifetime = opts.lifetime || rand(150, 240);
    this.surfaced = 0; // 0 = deep, 1 = fully out
    this._riseTimer = rand(2.5, 6.5);
    this._rising = false;
    this._phase = rand(0, TAU);
    this._bubbleT = 0;
    this._stir = 0;
    this.facing = this.heading;
    this.position = new THREE.Vector3(this.x, 0, this.z);
    this.group.position.set(this.x, 0, this.z);
    this.group.rotation.y = this.heading;
    this._y = 0;
  }

  /** Distance from a world x/z. */
  distanceTo(x, z) {
    return Math.hypot(this.x - x, this.z - z);
  }

  /**
   * @param {number} dt
   * @param {object} ctx { water: { y, depthAt, heightAt }, player, emit }
   */
  update(dt, ctx = {}) {
    this.age += dt;
    const water = ctx.water;
    const player = ctx.player;

    // ---- steer: wander, but lean back toward home when far away
    const homeD = Math.hypot(this.x - this.homeX, this.z - this.homeZ);
    if (homeD > this.def.rise * 1.6) {
      const homeYaw = Math.atan2(this.homeX - this.x, this.homeZ - this.z);
      this.heading += wrapAngle(homeYaw - this.heading) * clamp01(dt * 0.5);
    } else {
      this.heading += Math.sin(this.age * 0.23 + this._phase) * dt * 0.22;
    }

    // keep out of the shallows: turn away from < 6 m depth
    if (water?.depthAt) {
      const ahead = water.depthAt(this.x + Math.sin(this.heading) * 14, this.z + Math.cos(this.heading) * 14);
      if (ahead < 6) this.heading += dt * 1.6;
    }

    this.x += Math.sin(this.heading) * this.speed * dt;
    this.z += Math.cos(this.heading) * this.speed * dt;
    this.facing = damp(this.facing, this.heading, 3, dt);

    // ---- rise cycle: cruise deep, then break the surface once in a while
    this._riseTimer -= dt;
    if (!this._rising && this._riseTimer <= 0) {
      this._rising = true;
      this._riseTimer = rand(9, 16);
    }
    const target = this._rising ? 1 : 0;
    this.surfaced = damp(this.surfaced, target, this._rising ? 1.15 : 0.9, dt);
    if (this._rising && this.surfaced > 0.92) {
      this._rising = false;
      this._riseTimer = rand(14, 26);
    }

    const depthHere = water?.depthAt ? Math.max(3, water.depthAt(this.x, this.z)) : 20;
    const surfaceY = water?.heightAt ? water.heightAt(this.x, this.z) : 0;
    const deepY = surfaceY - Math.min(depthHere * 0.55, 9 + this.scaleFactor * 4);
    // a whale rides half-submerged; a serpent's coils sit on top of the water
    const rideY = this.kind === 'serpent' ? surfaceY + 0.08 * this.scaleFactor : surfaceY - 0.4 * this.scaleFactor;
    this._y = lerp(deepY, rideY, this.surfaced);
    this.group.position.set(this.x, this._y, this.z);
    this.group.rotation.y = this.facing;
    this.position.set(this.x, this._y, this.z);

    // ---- silhouette animation
    this._phase += dt;
    if (this.kind === 'serpent') {
      for (const p of this.parts) {
        const off = p.t * 2.4;
        const swayX = Math.sin(this._phase * 1.7 - off) * 0.55 * this.scaleFactor * (0.4 + p.t);
        const swayY = Math.sin(this._phase * 1.1 - off * 1.3) * 0.12;
        p.mesh.position.set(swayX, swayY, -p.t * this.def.length * this.scaleFactor * 0.9);
      }
      if (this.head) {
        this.head.position.set(
          Math.sin(this._phase * 1.7 + 0.5) * 0.5 * this.scaleFactor,
          Math.sin(this._phase * 1.1 + 0.7) * 0.12,
          this.def.length * this.scaleFactor * 0.16
        );
        this.head.rotation.x = Math.PI / 2 + Math.sin(this._phase * 0.9) * 0.08;
      }
    } else {
      if (this.fluke) this.fluke.rotation.z = Math.sin(this._phase * 1.2) * 0.35;
      this.group.rotation.z = Math.sin(this._phase * 0.8) * 0.04;
    }

    // ---- opacity: fade out with depth so it reads as "a shape in the water"
    const vis = clamp01(this.surfaced * 0.55 + 0.45);
    const op = lerp(0.35, 1, this.surfaced);
    for (const m of this._mats) m.opacity = op;
    this.group.visible = vis > 0.2;

    // ---- events
    this._stir -= dt;
    if (this.surfaced > 0.55 && this._stir <= 0) {
      this._stir = rand(2.2, 4.5);
      const d = player ? this.distanceTo(player.position.x, player.position.z) : 999;
      if (d < 90) {
        ctx.emit?.('surface', { kind: this.kind, label: this.label, distance: d, size: this.size });
      }
    }
  }

  get expired() {
    return this.age >= this.lifetime;
  }

  snapshot() {
    return {
      kind: this.kind,
      label: this.label,
      x: Math.round(this.x * 10) / 10,
      z: Math.round(this.z * 10) / 10,
      size: Math.round(this.size * 100) / 100,
      surfaced: Math.round(this.surfaced * 100) / 100,
      age: Math.round(this.age),
    };
  }

  dispose() {
    this.group.parent?.remove(this.group);
    this.group.traverse((o) => {
      if (o.isMesh) o.geometry?.dispose?.();
    });
    for (const m of this._mats) m.dispose?.();
    this._mats.length = 0;
  }
}
