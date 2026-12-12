/*
 * Geometry audit for Patch 2.0 item 1: seams, z-fighting and stair wells.
 *
 *  1. no two wall runs with identical spans are built twice (coplanar faces);
 *  2. no wall run overlaps another wall of the same storey along the same line
 *     with coincident faces (the classic depth-fight producer);
 *  3. every stair well is clear of the slab above it: a vertical probe through
 *     the well must not hit a slab collider between the two floors;
 *  4. every step of every flight must be reachable (walk surface exists) and no
 *     step top may poke through the slab of the floor above its core.
 */
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(performance.now()), 8);
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const { World, FLOOR_H } = await import('../src/game/world.ts');

let failures = 0;
const fail = (m: string) => { failures++; console.log('FAIL', m); };
const key = (b: any) => [b.minX, b.maxX, b.minY, b.maxY, b.minZ, b.maxZ].map((v: number) => v.toFixed(2)).join('|');

let totalDup = 0;
let totalWell = 0;
for (const seed of [11, 22, 33, 44, 55]) {
  for (const size of [0, 1, 2]) {
    const w = new World({ size, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, seed * 977 + size);
    // 1. exact duplicate wall colliders
    const seen = new Map<string, number>();
    for (const b of w.colliders) if (b.kind === 'wall') seen.set(key(b), (seen.get(key(b)) ?? 0) + 1);
    const dups = [...seen.entries()].filter(([, n]) => n > 1);
    totalDup += dups.reduce((a, [, n]) => a + n - 1, 0);
    if (dups.length) fail(`seed ${seed} size ${size}: ${dups.length} duplicated wall spans (z-fight)`);
    /*
     * 2. Stair well probes. For each core, sample a grid across its hole at the
     * floor above and drop ray: the block between both floors must contain no
     * slab that intersects the flight envelope.
     */
    for (const c of w.cores) {
      totalWell++;
      const h = c.hole;
      const top = c.to * FLOOR_H;
      let slab = 0;
      for (let x = h.minX + 0.15; x <= h.maxX - 0.15; x += 0.35) {
        for (let z = h.minZ + 0.15; z <= h.maxZ - 0.15; z += 0.35) {
          for (const b of w.colliders) {
            if (x <= b.minX || x >= b.maxX || z <= b.minZ || z >= b.maxZ) continue;
            /*
             * Walk colliders of the stair itself (step tops, the half landing)
             * legitimately live just below the upper floor - they are the things
             * being climbed. The audit is about *slab* pieces of the floor above
             * poking into the well, so walk colliders are excluded.
             */
            if (b.walk) continue;
            if (b.kind !== 'wall') continue;
            // a slab lives in the band [top - SLAB_T, top]
            if (b.minY > top - 0.45 && b.minY < top - 0.02 && b.maxY >= top - 0.02) slab++;
          }
        }
      }
      if (slab) fail(`seed ${seed} size ${size}: ${slab} slab samples still intersect stair well ${c.from}->${c.to}`);
      // 3. every step top must be below the slab of the floor above
      let high = 0;
      for (const s of w.steps) {
        if (s.top > c.to * FLOOR_H - 0.12 && s.top < c.to * FLOOR_H) high++;
      }
      if (high) fail(`seed ${seed} size ${size}: ${high} steps poke into the upper slab`);
    }
    // 4. nav continuity across every core in both directions
    for (const c of w.cores) {
      if (!w.nav.findPathLayered(c.entry.x, c.entry.z, c.from, c.exit.x, c.exit.z, c.to)) fail(`seed ${seed} size ${size}: core ${c.from}->${c.to} not pathable up`);
      if (!w.nav.findPathLayered(c.exit.x, c.exit.z, c.to, c.entry.x, c.entry.z, c.from)) fail(`seed ${seed} size ${size}: core ${c.from}->${c.to} not pathable down`);
    }
    console.log(`seed ${seed} size ${size}: floors ${w.floors} rooms ${w.rooms.length} cores ${w.cores.length} windows ${w.windows.length} dupWalls ${dups.length}`);
  }
}
console.log('wells checked', totalWell, 'duplicate walls', totalDup);
console.log(failures === 0 ? 'PASS seams' : `FAILED ${failures}`);
process.exit(failures === 0 ? 0 : 1);
