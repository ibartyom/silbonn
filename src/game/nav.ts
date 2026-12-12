import type { Box } from './util';

export interface P2 {
  x: number;
  z: number;
}

class Heap {
  items: number[] = [];
  constructor(private f: Float32Array) {}
  push(n: number) {
    const a = this.items;
    a.push(n);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.f[a[p]] <= this.f[a[i]]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): number {
    const a = this.items;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.f[a[l]] < this.f[a[m]]) m = l;
        if (r < a.length && this.f[a[r]] < this.f[a[m]]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  get size() {
    return this.items.length;
  }
}

/** Grid navmesh with A* and string-pulling */
export class NavGrid {
  w: number;
  h: number;
  blocked: Uint8Array;
  constructor(public minX: number, public minZ: number, public maxX: number, public maxZ: number, public cs = 0.5) {
    this.w = Math.ceil((maxX - minX) / cs);
    this.h = Math.ceil((maxZ - minZ) / cs);
    this.blocked = new Uint8Array(this.w * this.h);
  }
  private cx(x: number) {
    return Math.floor((x - this.minX) / this.cs);
  }
  private cz(z: number) {
    return Math.floor((z - this.minZ) / this.cs);
  }
  blockBox(b: Box, infl: number) {
    const x0 = Math.max(0, this.cx(b.minX - infl) - 1);
    const x1 = Math.min(this.w - 1, this.cx(b.maxX + infl) + 1);
    const z0 = Math.max(0, this.cz(b.minZ - infl) - 1);
    const z1 = Math.min(this.h - 1, this.cz(b.maxZ + infl) + 1);
    for (let z = z0; z <= z1; z++) {
      const pz = this.minZ + (z + 0.5) * this.cs;
      if (pz < b.minZ - infl || pz > b.maxZ + infl) continue;
      for (let x = x0; x <= x1; x++) {
        const px = this.minX + (x + 0.5) * this.cs;
        if (px < b.minX - infl || px > b.maxX + infl) continue;
        this.blocked[z * this.w + x] = 1;
      }
    }
  }
  isBlocked(x: number, z: number) {
    const cx = this.cx(x);
    const cz = this.cz(z);
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return true;
    return this.blocked[cz * this.w + cx] === 1;
  }
  lineClear(ax: number, az: number, bx: number, bz: number) {
    const d = Math.hypot(bx - ax, bz - az);
    const n = Math.ceil(d / 0.2);
    for (let i = 0; i <= n; i++) {
      const t = n === 0 ? 0 : i / n;
      if (this.isBlocked(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  }
  nearestFree(x: number, z: number): P2 | null {
    if (!this.isBlocked(x, z)) return { x, z };
    for (let r = 1; r < 14; r++) {
      let best: P2 | null = null;
      let bd = 1e9;
      for (let dz = -r; dz <= r; dz++)
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const px = x + dx * this.cs;
          const pz = z + dz * this.cs;
          if (!this.isBlocked(px, pz)) {
            const d = dx * dx + dz * dz;
            if (d < bd) {
              bd = d;
              best = { x: px, z: pz };
            }
          }
        }
      if (best) return best;
    }
    return null;
  }
  findPath(sx: number, sz: number, ex: number, ez: number): P2[] | null {
    const s = this.nearestFree(sx, sz);
    const e = this.nearestFree(ex, ez);
    if (!s || !e) return null;
    if (this.lineClear(s.x, s.z, e.x, e.z)) return [{ x: e.x, z: e.z }];
    const w = this.w;
    const N = this.w * this.h;
    const g = new Float32Array(N).fill(1e9);
    const f = new Float32Array(N).fill(1e9);
    const from = new Int32Array(N).fill(-1);
    const closed = new Uint8Array(N);
    const si = this.cz(s.z) * w + this.cx(s.x);
    const ei = this.cz(e.z) * w + this.cx(e.x);
    const ex2 = this.cx(e.x);
    const ez2 = this.cz(e.z);
    const hh = (i: number) => {
      const dx = Math.abs((i % w) - ex2);
      const dz = Math.abs(Math.floor(i / w) - ez2);
      return (Math.max(dx, dz) + 0.41 * Math.min(dx, dz)) * this.cs;
    };
    g[si] = 0;
    f[si] = hh(si);
    const heap = new Heap(f);
    heap.push(si);
    let found = false;
    let iter = 0;
    while (heap.size && iter++ < 60000) {
      const cur = heap.pop();
      if (closed[cur]) continue;
      closed[cur] = 1;
      if (cur === ei) {
        found = true;
        break;
      }
      const cx = cur % w;
      const cz = (cur / w) | 0;
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const nx = cx + dx;
          const nz = cz + dz;
          if (nx < 0 || nz < 0 || nx >= w || nz >= this.h) continue;
          const ni = nz * w + nx;
          if (this.blocked[ni] || closed[ni]) continue;
          if (dx && dz && (this.blocked[cz * w + nx] || this.blocked[nz * w + cx])) continue;
          const ng = g[cur] + (dx && dz ? 1.414 : 1) * this.cs;
          if (ng < g[ni]) {
            g[ni] = ng;
            f[ni] = ng + hh(ni);
            from[ni] = cur;
            heap.push(ni);
          }
        }
    }
    if (!found) return null;
    const raw: P2[] = [];
    let c = ei;
    while (c !== -1) {
      raw.push({ x: this.minX + ((c % w) + 0.5) * this.cs, z: this.minZ + (((c / w) | 0) + 0.5) * this.cs });
      c = from[c];
    }
    raw.reverse();
    raw[0] = { x: s.x, z: s.z };
    raw[raw.length - 1] = { x: e.x, z: e.z };
    // string pulling
    const out: P2[] = [];
    let a = 0;
    while (a < raw.length - 1) {
      let b = raw.length - 1;
      while (b > a + 1 && !this.lineClear(raw[a].x, raw[a].z, raw[b].x, raw[b].z)) b--;
      out.push(raw[b]);
      a = b;
    }
    return out;
  }
}
