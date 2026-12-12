import * as THREE from 'three';

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const damp = (a: number, b: number, l: number, dt: number) => a + (b - a) * (1 - Math.exp(-l * dt));
export const smooth = (t: number) => {
  t = clamp(t, 0, 1);
  return t * t * (3 - 2 * t);
};
export function angDiff(a: number, b: number) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}
export const dampAngle = (a: number, b: number, l: number, dt: number) => a + angDiff(a, b) * (1 - Math.exp(-l * dt));

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next() {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number) {
    return a + (b - a) * this.next();
  }
  int(a: number, b: number) {
    return Math.floor(this.range(a, b + 1));
  }
  chance(p: number) {
    return this.next() < p;
  }
  pick<T>(arr: T[]): T {
    return arr[Math.floor(this.next() * arr.length) % arr.length];
  }
  shuffle<T>(arr: T[]): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}
export const rnd = new Rng((Math.random() * 1e9) | 0);

export interface Box {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  kind: 'wall' | 'prop' | 'vehicle' | 'barrier' | 'elevator';
  cover: boolean;
  /** walk colliders approximate stair ramps: they stop bullets but never block feet */
  walk?: boolean;
  /** glass: blocks bullets only, never sight lines, nav or bodies */
  pane?: boolean;
  /** index into World.windows for a pane volume */
  paneId?: number;
}

export function rayBox(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, b: Box, maxT: number): number {
  let t0 = 0;
  let t1 = maxT;
  const o = [ox, oy, oz];
  const d = [dx, dy, dz];
  const mn = [b.minX, b.minY, b.minZ];
  const mx = [b.maxX, b.maxY, b.maxZ];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < mn[i] || o[i] > mx[i]) return Infinity;
    } else {
      let a = (mn[i] - o[i]) / d[i];
      let c = (mx[i] - o[i]) / d[i];
      if (a > c) [a, c] = [c, a];
      if (a > t0) t0 = a;
      if (c < t1) t1 = c;
      if (t0 > t1) return Infinity;
    }
  }
  return t0;
}

const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Vector3();
/** closest approach of a ray (o,d normalized) and a segment a-b */
export function raySeg(o: THREE.Vector3, d: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, out: { t: number; dist: number }) {
  _u.copy(d);
  _v.subVectors(b, a);
  _w.subVectors(o, a);
  const B = _u.dot(_v);
  const C = _v.dot(_v);
  const D = _u.dot(_w);
  const E = _v.dot(_w);
  const den = C - B * B;
  let s = 0;
  if (den > 1e-9) s = clamp((E - B * D) / den, 0, 1);
  else s = 0;
  _q.copy(a).addScaledVector(_v, s);
  let t = _w.subVectors(_q, o).dot(_u);
  if (t < 0) t = 0;
  _w.copy(o).addScaledVector(_u, t);
  if (C > 1e-9) {
    s = clamp(_q.subVectors(_w, a).dot(_v) / C, 0, 1);
    _q.copy(a).addScaledVector(_v, s);
  }
  out.t = t;
  out.dist = _w.distanceTo(_q);
}

/** push a circle out of a box in XZ; returns true if moved */
export function pushCircle(pos: THREE.Vector3, r: number, b: Box): boolean {
  const cx = clamp(pos.x, b.minX, b.maxX);
  const cz = clamp(pos.z, b.minZ, b.maxZ);
  let dx = pos.x - cx;
  let dz = pos.z - cz;
  const d2 = dx * dx + dz * dz;
  if (d2 >= r * r) return false;
  if (d2 > 1e-8) {
    const d = Math.sqrt(d2);
    pos.x += (dx / d) * (r - d);
    pos.z += (dz / d) * (r - d);
  } else {
    // inside the box: push along the shortest axis
    const l = pos.x - b.minX;
    const rr = b.maxX - pos.x;
    const f = pos.z - b.minZ;
    const bk = b.maxZ - pos.z;
    const m = Math.min(l, rr, f, bk);
    if (m === l) pos.x = b.minX - r;
    else if (m === rr) pos.x = b.maxX + r;
    else if (m === f) pos.z = b.minZ - r;
    else pos.z = b.maxZ + r;
    dx = 0;
    dz = 0;
  }
  return true;
}

// value noise for procedural textures
function hash(x: number, y: number, s: number) {
  let h = (x * 374761393 + y * 668265263 + s * 982451653) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
export function vnoise(x: number, y: number, s = 0) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi, s);
  const b = hash(xi + 1, yi, s);
  const c = hash(xi, yi + 1, s);
  const d = hash(xi + 1, yi + 1, s);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}
export function fbm(x: number, y: number, oct = 4, s = 0) {
  let a = 0.5;
  let f = 1;
  let r = 0;
  for (let i = 0; i < oct; i++) {
    r += a * vnoise(x * f, y * f, s + i * 17);
    f *= 2;
    a *= 0.5;
  }
  return r;
}
