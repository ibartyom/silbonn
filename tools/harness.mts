import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window;
g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement;
g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(performance.now()), 8);
g.cancelAnimationFrame = (id: number) => clearTimeout(id);
const ctxStub: any = {
  createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  putImageData: () => {}, getImageData: (x: number, y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {},
  createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }),
  drawImage: () => {}, save: () => {}, restore: () => {}, translate: () => {}, rotate: () => {}, scale: () => {},
};
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const { World } = await import('../src/game/world.ts');
const { Rng } = await import('../src/game/util.ts');

const out: any[] = [];
for (const size of [0, 1, 2] as const) {
  for (let seed = 1; seed <= 5; seed++) {
    const t0 = performance.now();
    const w = new World({ size, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, seed * 7919 + size);
    const ms = Math.round(performance.now() - t0);
    const rng = new Rng(seed * 31 + 7);
    const spawn = { x: 0, z: w.hz + 30 };
    let roomFails = 0;
    const failedRooms: string[] = [];
    for (const r of w.rooms) {
      if (r.type === 'corridor' || r.type === 'stair') continue;
      let p: any = null;
      for (let k = 0; k < 6 && !p; k++) p = w.freePoint(r, new Rng(seed * 100 + r.index * 7 + k), 0.7);
      if (!p) { roomFails++; failedRooms.push(`${r.type}@L${r.layer}:nopoint`); continue; }
      const path = w.nav.findPathLayered(spawn.x, spawn.z, 0, p.x, p.z, r.layer);
      if (!path) {
        roomFails++;
        console.log('DBG unreach', size, seed, r.type, r.layer, p.x.toFixed(2), p.z.toFixed(2), JSON.stringify(r.doors.map((d) => ({ x: +d.x.toFixed(2), z: +d.z.toFixed(2), nx: d.nx, nz: d.nz }))), JSON.stringify({ minX: +r.minX.toFixed(2), maxX: +r.maxX.toFixed(2), minZ: +r.minZ.toFixed(2), maxZ: +r.maxZ.toFixed(2), cx: +r.center.x.toFixed(2), cz: +r.center.z.toFixed(2) }));
        const doorOk = w.nav.findPathLayered(spawn.x, spawn.z, 0, r.door!.x, r.door!.z, r.layer) !== null;
        const corr = w.corridorOn(r.layer)!;
        failedRooms.push(`${r.type}@L${r.layer}:door=${doorOk},corr=${!!w.nav.findPathLayered(spawn.x, spawn.z, 0, corr.center.x, corr.center.z, r.layer)},pt=${w.nav.findPathLayered(corr.center.x, corr.center.z, r.layer, p.x, p.z, r.layer) ? 'ok' : 'no'}`);
      }
    }
    // every entrance reachable and maps to the room it claims
    let entFails = 0;
    for (const e of w.entrances) {
      const p = w.nav.findPathLayered(spawn.x, spawn.z, 0, e.inn.x, e.inn.z, e.layer);
      if (!p) entFails++;
      const rm = w.roomAt(e.inn.x, e.inn.z, 0);
      if (!rm) entFails++;
    }
    // stairs both ways
    let stairFails = 0;
    for (const c of w.nav.stairs) {
      // route from the corridor of the lower floor to the corridor of the upper one
      const cl = w.corridorOn(c.from);
      const cu = w.corridorOn(c.to);
      const up = cl && cu ? w.nav.findPathLayered(cl.center.x, cl.center.z, c.from, cu.center.x, cu.center.z, c.to) : null;
      const down = cl && cu ? w.nav.findPathLayered(cu.center.x, cu.center.z, c.to, cl.center.x, cl.center.z, c.from) : null;
      const crosses = (p: any) => p && p.some((q: any, i: number) => i > 0 && q.layer !== p[i - 1].layer);
      if (!crosses(up)) stairFails++;
      if (!crosses(down)) stairFails++;
    }
    // ramp surface
    const legs = w.nav.stairs[0]?.legs?.[0];
    const mid = legs ? (legs.a + legs.b) / 2 : 0;
    const surf = legs ? w.surfaceAt(legs.axis === 'x' ? mid : (legs.minX + legs.maxX) / 2, legs.axis === 'z' ? mid : (legs.minZ + legs.maxZ) / 2, legs.y1 + 0.6) : { y: -1, layer: -1 };
    let meshes = 0;
    w.group.traverse((o: any) => { if (o.isMesh || o.isPoints) meshes++; });
    out.push({ size, seed, ms, floors: w.floors, rooms: w.rooms.length, colliders: w.colliders.length, meshes, roomFails, entFails, stairFails, ramp: Math.round(surf.y * 100) / 100, holes: w.holes.length, failed: failedRooms.slice(0, 4) });
    w.dispose();
  }
}
console.log(JSON.stringify(out, null, 0));
