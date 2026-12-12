import type { Box } from './util';

export interface P2 {
  x: number;
  z: number;
}

export interface WP {
  x: number;
  z: number;
  layer: number;
  /** index into NavGrid.stairs when this node is the foot/head of a switchback core */
  stair?: number;
}

/**
 * One leg of a switchback stair. Height is linear along the run axis.
 * Legs are listed bottom-to-top and reused by the walk-surface query so the
 * player can physically walk the flights while the AI uses the scripted climb.
 */
export interface StairLeg {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  axis: 'x' | 'z';
  /** coordinate along the axis where y0 sits */
  a: number;
  /** coordinate along the axis where y1 sits */
  b: number;
  y0: number;
  y1: number;
}

/**
 * A full switchback core connecting layer `from` to layer `to`.
 * entry lives on layer `from`, exit on layer `to`; both sit on the landing
 * strip next to the corridor so every floor has the same landing side.
 */
export interface ElevPortal {
  x: number;
  z: number;
  layerFrom: number;
  layerTo: number;
  /** clear rectangle of the car on the floor it is parked at */
  car: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** door cell of the landing */
  door: { x: number; z: number };
  /** true while the car is level and the doors are wide enough */
  open: boolean;
  /** per-floor landing rects, so the link is only usable where it touches */
  landings: { minX: number; maxX: number; minZ: number; maxZ: number; layer: number }[];
}

export interface StairCore {
  from: number;
  to: number;
  legs: StairLeg[];
  /** the hole cut through the slab of layer `to` (flights + half landing) */
  hole: { minX: number; maxX: number; minZ: number; maxZ: number };
  entry: P2;
  exit: P2;
  /** polyline length of the climb, used as the edge cost */
  len: number;
}

class Heap {
  items: number[] = [];
  constructor(private f: Float32Array) {}
  clear() {
    this.items.length = 0;
  }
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

/**
 * Layered grid navmesh. One 2D A* layer per floor, joined by stair portals
 * that only exist at the landing cells, so NPCs never "walk through" a hole
 * and never drift across floors. Search buffers are preallocated and the
 * touched cells are reset by hand, which keeps repathing allocation-free.
 */
export class NavGrid {
  w: number;
  h: number;
  /** blocked[layer * w * h + z * w + x] */
  blocked: Uint8Array;
  layers: number;
  floorH: number;
  stairs: StairCore[] = [];
  /**
   * Dynamic elevator portals.
   *
   * An elevator is not a stair: the car is only enterable while it is parked and
   * its doors are open, so the link between floors exists and disappears at
   * runtime. Each portal lists the cells of the car floor and the doorway on
   * every floor it serves; A* may only take the link when `open` is true.
   */
  elevators: ElevPortal[] = [];
  private g: Float32Array;
  private f: Float32Array;
  private from: Int32Array;
  private closed: Uint8Array;
  private touched: number[] = [];
  private heap: Heap;
  private visit: Int32Array;
  private stamp = 0;
  private queue: number[] = [];

  constructor(public minX: number, public minZ: number, public maxX: number, public maxZ: number, public cs = 0.5, layers = 1, floorH = 3.3) {
    this.w = Math.ceil((maxX - minX) / cs);
    this.h = Math.ceil((maxZ - minZ) / cs);
    this.layers = Math.max(1, layers);
    this.floorH = floorH;
    const N = this.w * this.h * this.layers;
    this.blocked = new Uint8Array(N);
    this.g = new Float32Array(N).fill(1e9);
    this.f = new Float32Array(N).fill(1e9);
    this.from = new Int32Array(N);
    this.closed = new Uint8Array(N);
    this.visit = new Int32Array(N);
    this.heap = new Heap(this.f);
  }
  private cx(x: number) {
    return Math.floor((x - this.minX) / this.cs);
  }
  private cz(z: number) {
    return Math.floor((z - this.minZ) / this.cs);
  }
  private idx(x: number, z: number, layer: number) {
    return layer * this.w * this.h + z * this.w + x;
  }
  cellX(x: number) {
    return this.minX + (x + 0.5) * this.cs;
  }
  cellZ(z: number) {
    return this.minZ + (z + 0.5) * this.cs;
  }
  /** block a box on every layer whose walk band it intrudes into */
  blockBox(b: Box, infl: number) {
    for (let layer = 0; layer < this.layers; layer++) {
      const y0 = layer * this.floorH;
      if (b.maxY <= y0 + 0.06 || b.minY >= y0 + 1.68) continue;
      this.blockBoxLayer(b, infl, layer);
    }
  }
  blockBoxLayer(b: Box, infl: number, layer: number) {
    this.blockRectLayer(b.minX, b.maxX, b.minZ, b.maxZ, infl, layer);
  }
  blockRectLayer(x0: number, x1: number, z0: number, z1: number, infl: number, layer: number) {
    if (layer < 0 || layer >= this.layers) return;
    const ix0 = Math.max(0, this.cx(x0 - infl) - 1);
    const ix1 = Math.min(this.w - 1, this.cx(x1 + infl) + 1);
    const iz0 = Math.max(0, this.cz(z0 - infl) - 1);
    const iz1 = Math.min(this.h - 1, this.cz(z1 + infl) + 1);
    for (let z = iz0; z <= iz1; z++) {
      const pz = this.minZ + (z + 0.5) * this.cs;
      if (pz < z0 - infl || pz > z1 + infl) continue;
      for (let x = ix0; x <= ix1; x++) {
        const px = this.minX + (x + 0.5) * this.cs;
        if (px < x0 - infl || px > x1 + infl) continue;
        this.blocked[this.idx(x, z, layer)] = 1;
      }
    }
  }
  freeRectLayer(x0: number, x1: number, z0: number, z1: number, layer: number) {
    if (layer < 0 || layer >= this.layers) return;
    const ix0 = Math.max(0, this.cx(x0));
    const ix1 = Math.min(this.w - 1, this.cx(x1));
    const iz0 = Math.max(0, this.cz(z0));
    const iz1 = Math.min(this.h - 1, this.cz(z1));
    for (let z = iz0; z <= iz1; z++) for (let x = ix0; x <= ix1; x++) this.blocked[this.idx(x, z, layer)] = 0;
  }
  /** block everything with a cell centre outside the rect (upper floors / roof) */
  blockOutsideRect(x0: number, x1: number, z0: number, z1: number, layer: number) {
    for (let z = 0; z < this.h; z++) {
      const pz = this.minZ + (z + 0.5) * this.cs;
      for (let x = 0; x < this.w; x++) {
        const px = this.minX + (x + 0.5) * this.cs;
        if (px < x0 || px > x1 || pz < z0 || pz > z1) this.blocked[this.idx(x, z, layer)] = 1;
      }
    }
  }
  /** block every cell centre outside the union of several rects (irregular floors) */
  blockOutsideRects(rects: { minX: number; maxX: number; minZ: number; maxZ: number }[], layer: number, tol = 0) {
    for (let z = 0; z < this.h; z++) {
      const pz = this.minZ + (z + 0.5) * this.cs;
      for (let x = 0; x < this.w; x++) {
        const px = this.minX + (x + 0.5) * this.cs;
        let inside = false;
        for (const r of rects) {
          if (px >= r.minX - tol && px <= r.maxX + tol && pz >= r.minZ - tol && pz <= r.maxZ + tol) {
            inside = true;
            break;
          }
        }
        if (!inside) this.blocked[this.idx(x, z, layer)] = 1;
      }
    }
  }
  /** block a rect and hand back an undo closure (used by prop placement) */
  tryBlock(x0: number, x1: number, z0: number, z1: number, infl: number, layer: number): () => void {
    const changed: number[] = [];
    const ix0 = Math.max(0, this.cx(x0 - infl) - 1);
    const ix1 = Math.min(this.w - 1, this.cx(x1 + infl) + 1);
    const iz0 = Math.max(0, this.cz(z0 - infl) - 1);
    const iz1 = Math.min(this.h - 1, this.cz(z1 + infl) + 1);
    for (let z = iz0; z <= iz1; z++) {
      const pz = this.minZ + (z + 0.5) * this.cs;
      if (pz < z0 - infl || pz > z1 + infl) continue;
      for (let x = ix0; x <= ix1; x++) {
        const px = this.minX + (x + 0.5) * this.cs;
        if (px < x0 - infl || px > x1 + infl) continue;
        const i = this.idx(x, z, layer);
        if (!this.blocked[i]) {
          this.blocked[i] = 1;
          changed.push(i);
        }
      }
    }
    return () => {
      for (const i of changed) this.blocked[i] = 0;
    };
  }
  isBlocked(x: number, z: number, layer = 0) {
    const cx = this.cx(x);
    const cz = this.cz(z);
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return true;
    if (layer < 0 || layer >= this.layers) return true;
    return this.blocked[this.idx(cx, cz, layer)] === 1;
  }
  isBlockedCell(cx: number, cz: number, layer: number) {
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return true;
    return this.blocked[this.idx(cx, cz, layer)] === 1;
  }
  lineClear(ax: number, az: number, bx: number, bz: number, layer = 0) {
    const d = Math.hypot(bx - ax, bz - az);
    const n = Math.ceil(d / 0.2);
    for (let i = 0; i <= n; i++) {
      const t = n === 0 ? 0 : i / n;
      if (this.isBlocked(ax + (bx - ax) * t, az + (bz - az) * t, layer)) return false;
    }
    return true;
  }
  nearestFree(x: number, z: number, layer = 0): P2 | null {
    if (!this.isBlocked(x, z, layer)) return { x, z };
    for (let r = 1; r < 16; r++) {
      let best: P2 | null = null;
      let bd = 1e9;
      for (let dz = -r; dz <= r; dz++)
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const px = x + dx * this.cs;
          const pz = z + dz * this.cs;
          if (!this.isBlocked(px, pz, layer)) {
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
  /**
   * Bounded reachability test used while scattering props. Uses a
   * preallocated visit-stamp buffer instead of Set allocations and can be
   * clamped to a rectangle (a single room), which keeps prop validation cheap
   * even with a few hundred candidates per mission.
   */
  reach(sx: number, sz: number, ex: number, ez: number, layer: number, budget = 7000, clip?: { minX: number; maxX: number; minZ: number; maxZ: number }): boolean {
    const scx = this.cx(sx);
    const scz = this.cz(sz);
    const ecx = this.cx(ex);
    const ecz = this.cz(ez);
    if (this.isBlockedCell(scx, scz, layer) || this.isBlockedCell(ecx, ecz, layer)) return false;
    const k0x = clip ? Math.max(0, this.cx(clip.minX)) : 0;
    const k1x = clip ? Math.min(this.w - 1, this.cx(clip.maxX)) : this.w - 1;
    const k0z = clip ? Math.max(0, this.cz(clip.minZ)) : 0;
    const k1z = clip ? Math.min(this.h - 1, this.cz(clip.maxZ)) : this.h - 1;
    if (scx < k0x || scx > k1x || scz < k0z || scz > k1z) return false;
    this.stamp++;
    const st = this.stamp;
    const q = this.queue.length ? this.queue : (this.queue = []);
    q.length = 0;
    const start = scz * this.w + scx;
    this.visit[start] = st;
    q.push(start);
    let head = 0;
    let n = 0;
    while (head < q.length && n++ < budget) {
      const cur = q[head++];
      const cx = cur % this.w;
      const cz = (cur / this.w) | 0;
      if (cx === ecx && cz === ecz) return true;
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const nx = cx + dx;
          const nz = cz + dz;
          if (nx < k0x || nx > k1x || nz < k0z || nz > k1z) continue;
          const key = nz * this.w + nx;
          if (this.visit[key] === st) continue;
          if (this.blocked[this.idx(nx, nz, layer)]) continue;
          if (dx && dz && (this.blocked[this.idx(cx, nz, layer)] || this.blocked[this.idx(nx, cz, layer)])) continue;
          this.visit[key] = st;
          q.push(key);
        }
    }
    return false;
  }
  /** stair core that binds two adjacent layers (either direction) */
  coreBetween(a: number, b: number): StairCore[] {
    return this.stairs.filter((s) => (s.from === a && s.to === b) || (s.from === b && s.to === a));
  }
  /**
   * Height of the walkable ramp at (x,z) on layer `layer`, or null when the
   * point is not on a flight. Used only by the player's ground query.
   */
  rampHeight(x: number, z: number, layer: number): number | null {
    for (const s of this.stairs) {
      for (const l of s.legs) {
        if (x < l.minX || x > l.maxX || z < l.minZ || z > l.maxZ) continue;
        const along = l.axis === 'x' ? x : z;
        const span = l.b - l.a;
        if (Math.abs(span) < 1e-6) continue;
        let t = (along - l.a) / span;
        if (t < -0.02 || t > 1.02) continue;
        t = Math.min(1, Math.max(0, t));
        return l.y0 + t * (l.y1 - l.y0);
      }
    }
    void layer;
    return null;
  }
  findPath(sx: number, sz: number, ex: number, ez: number, sl = 0, el = 0): P2[] | null {
    const wps = this.findPathLayered(sx, sz, sl, ex, ez, el);
    if (!wps) return null;
    return wps.map((p) => ({ x: p.x, z: p.z }));
  }
  /**
   * Layer-aware A*. Returns waypoints tagged with their layer; a pair of
   * consecutive nodes with different layers is always a stair hop whose foot
   * node carries `stair`.
   */
  findPathLayered(sx: number, sz: number, sl: number, ex: number, ez: number, el: number): WP[] | null {
    sl = Math.max(0, Math.min(this.layers - 1, sl));
    el = Math.max(0, Math.min(this.layers - 1, el));
    const s = this.nearestFree(sx, sz, sl);
    const e = this.nearestFree(ex, ez, el);
    if (!s || !e) return null;
    if (sl === el && this.lineClear(s.x, s.z, e.x, e.z, sl)) return [{ x: e.x, z: e.z, layer: sl }];
    const w = this.w;
    const h = this.h;
    const si = this.idx(this.cx(s.x), this.cz(s.z), sl);
    const ei = this.idx(this.cx(e.x), this.cz(e.z), el);
    const ecx = this.cx(e.x);
    const ecz = this.cz(e.z);
    this.reset();
    const hh = (i: number) => {
      const layer = (i / (w * h)) | 0;
      const rem = i - layer * w * h;
      const dx = Math.abs((rem % w) - ecx);
      const dz = Math.abs(((rem / w) | 0) - ecz);
      return (Math.max(dx, dz) + 0.41 * Math.min(dx, dz)) * this.cs + Math.abs(layer - el) * this.floorH;
    };
    this.touched.push(si);
    this.g[si] = 0;
    this.f[si] = hh(si);
    this.from[si] = -1;
    this.heap.push(si);
    let found = false;
    let iter = 0;
    const stairCells = this.stairs;
    while (this.heap.size && iter++ < 160000) {
      const cur = this.heap.pop();
      if (this.closed[cur]) continue;
      this.closed[cur] = 1;
      if (cur === ei) {
        found = true;
        break;
      }
      const layer = (cur / (w * h)) | 0;
      const rem = cur - layer * w * h;
      const cx = rem % w;
      const cz = (rem / w) | 0;
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const nx = cx + dx;
          const nz = cz + dz;
          if (nx < 0 || nz < 0 || nx >= w || nz >= h) continue;
          const ni = this.idx(nx, nz, layer);
          if (this.blocked[ni] || this.closed[ni]) continue;
          if (dx && dz && (this.blocked[this.idx(cx, nz, layer)] || this.blocked[this.idx(nx, cz, layer)])) continue;
          const ng = this.g[cur] + (dx && dz ? 1.414 : 1) * this.cs;
          const fresh = this.g[ni] === 1e9;
          if (fresh || ng < this.g[ni]) {
            if (fresh) this.touched.push(ni);
            this.g[ni] = ng;
            this.f[ni] = ng + hh(ni);
            this.from[ni] = cur;
            this.heap.push(ni);
          }
        }
      /*
       * Elevator link. Both the car cell on this floor and the car cell on the
       * target floor have to be free (the world frees / blocks them as the car
       * moves), and the portal has to be open. The ride costs a fixed two
       * seconds plus one storey of travel, so a soldier prefers stairs over a
       * short hop but takes the car for a three-floor climb.
       */
      for (const ev of this.elevators) {
        if (!ev.open) continue;
        if (ev.layerFrom !== layer && ev.layerTo !== layer) continue;
        const wx = this.cellX(cx);
        const wz = this.cellZ(cz);
        const inCar = wx > ev.car.minX && wx < ev.car.maxX && wz > ev.car.minZ && wz < ev.car.maxZ;
        if (!inCar) continue;
        const other = ev.layerFrom === layer ? ev.layerTo : ev.layerFrom;
        const ni = this.idx(this.cx(ev.door.x), this.cz(ev.door.z), other);
        if (this.blocked[ni] || this.closed[ni]) continue;
        const ng = this.g[cur] + 2.0 + Math.abs(other - layer) * 1.6;
        const fresh = this.g[ni] === 1e9;
        if (fresh || ng < this.g[ni]) {
          if (fresh) this.touched.push(ni);
          this.g[ni] = ng;
          this.f[ni] = ng + hh(ni);
          this.from[ni] = cur;
          this.heap.push(ni);
        }
      }
      // stair portals: only from the exact landing cells
      const wx = this.cellX(cx);
      const wz = this.cellZ(cz);
      for (let si2 = 0; si2 < stairCells.length; si2++) {
        const st = stairCells[si2];
        if (st.from !== layer && st.to !== layer) continue;
        const p = st.from === layer ? st.entry : st.exit;
        if (Math.abs(wx - p.x) > this.cs * 0.75 || Math.abs(wz - p.z) > this.cs * 0.75) continue;
        const other = st.from === layer ? st.to : st.from;
        const q = st.from === layer ? st.exit : st.entry;
        const ni = this.idx(this.cx(q.x), this.cz(q.z), other);
        if (this.blocked[ni] || this.closed[ni]) continue;
        const ng = this.g[cur] + st.len * 0.55 + 1.4;
        const fresh = this.g[ni] === 1e9;
        if (fresh || ng < this.g[ni]) {
          if (fresh) this.touched.push(ni);
          this.g[ni] = ng;
          this.f[ni] = ng + hh(ni);
          this.from[ni] = cur;
          this.heap.push(ni);
        }
      }
    }
    if (!found) {
      this.release();
      return null;
    }
    const raw: WP[] = [];
    let c = ei;
    while (c !== -1) {
      const layer = (c / (w * h)) | 0;
      const rem = c - layer * w * h;
      raw.push({ x: this.cellX(rem % w), z: this.cellZ((rem / w) | 0), layer });
      c = this.from[c];
    }
    raw.reverse();
    raw[0] = { x: s.x, z: s.z, layer: sl };
    raw[raw.length - 1] = { x: e.x, z: e.z, layer: el };
    // insert exact portal points so the AI can start the scripted climb
    const out: WP[] = [];
    for (let i = 0; i < raw.length; i++) {
      out.push(raw[i]);
      const nx = raw[i + 1];
      if (!nx || nx.layer === raw[i].layer) continue;
      const cores = this.coreBetween(raw[i].layer, nx.layer);
      let best: StairCore | null = null;
      let bd = 1e9;
      for (const st of cores) {
        const d = Math.min(Math.hypot(st.entry.x - raw[i].x, st.entry.z - raw[i].z) + Math.hypot(st.exit.x - nx.x, st.exit.z - nx.z), Math.hypot(st.exit.x - raw[i].x, st.exit.z - raw[i].z) + Math.hypot(st.entry.x - nx.x, st.entry.z - nx.z));
        if (d < bd) {
          bd = d;
          best = st;
        }
      }
      if (best) {
        const down = best.from === nx.layer;
        const foot = down ? best.exit : best.entry;
        const head = down ? best.entry : best.exit;
        out[out.length - 1] = { x: foot.x, z: foot.z, layer: raw[i].layer, stair: this.stairs.indexOf(best) };
        out.push({ x: head.x, z: head.z, layer: nx.layer });
      }
    }
    this.release();
    /*
     * String pulling must never cut across a stair hop: the path is split into
     * same-layer runs, each run is pulled towards its own end, and the stair
     * foot / head nodes are preserved so the actor knows exactly where to
     * start and stop climbing.
     */
    const pulled: WP[] = [];
    let a = 0;
    while (a < out.length - 1) {
      let b = a;
      while (b + 1 < out.length && out[b + 1].layer === out[a].layer) b++;
      if (b > a) {
        let i = a;
        while (i < b) {
          let j = b;
          while (j > i + 1 && !this.lineClear(out[i].x, out[i].z, out[j].x, out[j].z, out[a].layer)) j--;
          pulled.push(out[j]);
          i = j;
        }
        a = b + 1;
      } else {
        pulled.push(out[b]);
        a = b + 1;
      }
    }
    if (!pulled.length) pulled.push(out[out.length - 1]);
    return pulled;
  }
  private reset() {
    for (const i of this.touched) {
      this.g[i] = 1e9;
      this.f[i] = 1e9;
      this.closed[i] = 0;
      this.from[i] = -1;
    }
    this.touched.length = 0;
    this.heap.clear();
  }
  private release() {
    for (const i of this.touched) {
      this.g[i] = 1e9;
      this.f[i] = 1e9;
      this.closed[i] = 0;
      this.from[i] = -1;
    }
    this.touched.length = 0;
    this.heap.clear();
  }
}
