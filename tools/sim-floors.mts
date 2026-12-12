import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(performance.now()), 8);
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const { World } = await import('../src/game/world.ts');
const w = new World({ size: 2, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 31);
const { AI } = await import('../src/game/ai.ts');
const ai = (w as any).ai ? null : null;
void ai;
// inter-floor conflict probe: cast rays straight down from above each room's centre
let bad = 0;
for (const r of w.rooms) {
  if (r.type === 'corridor' || r.type === 'stair') continue;
  const x = r.center.x, z = r.center.z;
  const surf = w.surfaceAt(x, z, r.layer * 3.3 + 1.2);
  if (Math.abs(surf.y - r.layer * 3.3) > 0.05) { bad++; console.log('surface mismatch', r.type, 'L' + r.layer, 'got', surf.y.toFixed(2), 'want', (r.layer * 3.3).toFixed(2)); }
}
console.log('surface probes bad', bad, 'of', w.rooms.filter((r) => r.type !== 'corridor' && r.type !== 'stair').length);
// stair-foot probe: stand a body on the ramp and walk up
for (const c of w.cores) {
  const p = w.nav.findPathLayered(c.entry.x, c.entry.z, c.from, c.exit.x, c.exit.z, c.to);
  console.log('core', c.from, '->', c.to, 'path ok', !!p, 'legs', c.legs.length);
  const mid = { x: (c.legs[0].minX + c.legs[0].maxX) / 2, z: (c.legs[0].minZ + c.legs[0].maxZ) / 2 };
  const rr = w.nav.rampHeight(mid.x, mid.z, c.from);
  console.log('  ramp mid height', rr?.toFixed(2), 'nav blocked', w.nav.isBlocked(mid.x, mid.z, c.from));
}
// hole over-flight probe: can a body on floor L+1 stand over the well?
for (const h of w.holes) {
  const blocked = w.nav.isBlocked((h.minX + h.maxX) / 2, (h.minZ + h.maxZ) / 2, h.layer);
  console.log('hole', 'L' + h.layer, 'blocked in nav', blocked);
}
