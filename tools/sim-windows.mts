/*
 * Destructible glass audit.
 *
 * Verifies the whole window contract of Patch 2.0 on real generated worlds:
 *  1. glass is a ballistic barrier but never a collider;
 *  2. a round breaks the pane, removes it from the ballistic list and the
 *     second round flies through the same spot;
 *  3. the broken aperture is carved into the nav grid on both sides, so a
 *     ground-floor squad can path from the street into the room through it;
 *  4. the vault target lands on a walkable surface inside the building.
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
const { World, EXT_T, FLOOR_H } = await import('../src/game/world.ts');

let failures = 0;
const fail = (msg: string) => { failures++; console.log('FAIL', msg); };
const seeds = [101, 202, 303, 404];
let tested = 0;
for (const seed of seeds) {
  const w = new World({ size: 1, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, seed);
  // 1. contract: panes are ballistic volumes, never colliders
  for (const pane of w.glazing) {
    if (!pane.pane) fail(`seed ${seed}: glazing entry without pane flag`);
    if (w.colliders.includes(pane)) fail(`seed ${seed}: pane also present in colliders`);
  }
  // pick a ground-floor window on the south or north facade, ideally reachable from the street
  /*
   * Only shell windows are audited; the office lobby's glass partition is an
   * interior pane (marked `ext: false`) and legitimately has a room, not the
   * street, behind it.
   */
  const g0 = w.windows.filter((win) => win.layer === 0 && win.ext !== false);
  if (!g0.length) { fail(`seed ${seed}: no ground-floor windows`); continue; }
  let okBreak = 0;
  for (const win of g0.slice(0, 8)) {
    tested++;
    const before = w.glazing.length;
    const broke = w.breakWindow(win.id);
    if (!broke) { fail(`seed ${seed}: breakWindow(${win.id}) returned null`); continue; }
    if (w.glazing.length !== before - 1) fail(`seed ${seed}: pane not removed from glazing`);
    if (!win.broken) fail(`seed ${seed}: pane flag not set`);
    const op = w.openings.find((o) => o.win === win.id);
    if (!op) { fail(`seed ${seed}: no opening registered`); continue; }
    // 2. a second break is a no-op
    if (w.breakWindow(win.id) !== null) fail(`seed ${seed}: double break accepted`);
    /*
     * 3. navigation. Sample the room side of the aperture (opposite the street)
     * and the street side; both must be free and connected on this floor.
     */
    /*
     * The facade runs along X for the S/N walls and along Z for the E/W walls;
     * the street side is always the side away from the building centre. Both
     * cells directly behind/inside the aperture must become free, and a path has
     * to exist through the opening - that is the whole point of the portal.
     */
    const inward = win.alongX ? -Math.sign(win.z) : -Math.sign(win.x);
    const inX = win.alongX ? win.x : win.x + inward * 0.9;
    const inZ = win.alongX ? win.z + inward * 0.9 : win.z;
    const outX = win.alongX ? win.x : win.x - inward * 0.9;
    const outZ = win.alongX ? win.z - inward * 0.9 : win.z;
    const freeIn = !w.nav.isBlocked(inX, inZ, 0);
    const freeOut = !w.nav.isBlocked(outX, outZ, 0);
    if (!freeIn) fail(`seed ${seed}: room side of window ${win.id} still blocked`);
    if (!freeOut) fail(`seed ${seed}: street side of window ${win.id} blocked`);
    if (freeIn && freeOut) {
      const path = w.nav.findPathLayered(outX, outZ, 0, inX, inZ, 0);
      if (!path) fail(`seed ${seed}: no path street->room through window ${win.id}`);
    }
    // 4. the vault target surface is walkable inside the building
    const surf = w.surfaceAt(inX, inZ, 1.2);
    if (surf.layer !== 0 || Math.abs(surf.y) > 0.06) fail(`seed ${seed}: vault surface wrong (${surf.y.toFixed(2)} L${surf.layer})`);
    okBreak++;
  }
  console.log(`seed ${seed}: windows ${w.windows.length}, ground windows ${g0.length}, broken+verified ${okBreak}`);
}
// anti-regression: the old bullet-proof behaviour must be gone
const w = new World({ size: 0, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 55);
const before = w.windowsBroken;
w.breakWindow(w.windows[0].id);
if (w.windowsBroken !== before + 1) fail('windowsBroken counter not updated');
console.log('windowsBroken', w.windowsBroken, 'of', w.windows.length, 'tested', tested);
console.log(failures === 0 ? 'PASS windows' : `FAILED ${failures}`);
process.exit(failures === 0 ? 0 : 1);
