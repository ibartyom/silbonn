/*
 * Window assault audit (Patch 2.0 item 1, NPC half).
 *
 * Break a ground-floor pane, hand a KBR trooper the "enter through the window"
 * order and run the AI: the soldier must walk to the sill, cross the aperture
 * and end up inside the building on the ground floor - without ever being told
 * about a door.
 */
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(performance.now()), 4);
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const THREE = await import('three');
const { World } = await import('../src/game/world.ts');
const { AI } = await import('../src/game/ai.ts');
const { Rng } = await import('../src/game/util.ts');

let fail = 0;
const bad = (m: string) => { fail++; console.log('FAIL', m); };
const w = new World({ size: 1, difficulty: 1, agents: 5, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 8080);
// a south-facade ground-floor window: the easiest one to reach from the street
const win = w.windows.filter((x) => x.layer === 0 && x.alongX && x.z > 0).sort((a, b) => Math.abs(a.x) - Math.abs(b.x))[0] ?? w.windows.find((x) => x.layer === 0)!;
w.breakWindow(win.id);
const op = w.openings.find((o) => o.win === win.id)!;
console.log('window', win.id, 'at', win.x.toFixed(2), win.z.toFixed(2), 'sill', win.sill.toFixed(2), 'alongX', win.alongX);
if (!op) bad('no opening registered');
// stand the soldier on the street, two metres out from the sill
const side = Math.sign(op.z) || 1;
const startX = op.x;
const startZ = op.z + side * 3.0;
const a: any = {
  faction: 'kbr', role: 'trooper', wedge: -1, chasing: false, alive: true, active: true, ragdoll: null, downed: false,
  surrendered: false, cuffed: false, pos: new THREE.Vector3(startX, 0, startZ), vel: new THREE.Vector3(), yaw: 0, yawGoal: 0,
  layer: 0, yOff: 0, groundY: 0, winT: 0, winId: -1,
  intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
  weapon: { def: { mag: 30, rate: 0.1, id: 'rifle', power: 1 }, ammo: 30, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false, removeFromParent: () => {} }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
  sidearm: null, morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
  alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0, goalX: 1e9, goalZ: 1e9, goalLayer: 0,
  repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0, flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false,
  falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0, nodT: 0, panic: 0, limp: 0, limpSide: 0, crouch: 0, crouchGoal: 0,
  speedMul: 1, stepT: 0, idleT: 0, name: 'Альфа', id: 1, order: { type: 'move', win: win.id, wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
  stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 1, reloadWait: 0, lastShotT: -99, deathT: 0, stamina: 1, plate: 100,
  pos3: (o: any) => o.set(a.pos.x, a.groundY, a.pos.z),
  rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
};
const player: any = { ...a, faction: 'player', pos: new THREE.Vector3(startX + 1.2, 0, startZ + 1.2), weapon: null, slot: 0 };
player.order = { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 };
const actors = [a, player];
const api: any = {
  world: w, actors, player, time: 0, rng: new Rng(3), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: () => true, fire: () => true, say: (n: string, t: string) => console.log('  say', n, t), surrender: () => {}, cuff: () => {},
  moveActor: (ac: any, wish: any, dt: number) => {
    ac.vel.set(wish.x, 0, wish.z);
    ac.pos.x += wish.x * dt;
    ac.pos.z += wish.z * dt;
  },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);
const startD = Math.hypot(a.pos.x - win.x, a.pos.z - win.z);
let t = 0;
let crossed = false;
let tCross = -1;
for (let i = 0; i < 1200; i++) {
  t += 1 / 60;
  api.time = t;
  ai.update(a, 1 / 60);
  a.stateT += 0; // the AI owns stateT
  a.intent.time = t;
  a.groundY = a.pos.y;
  if (!crossed && Math.sign(a.pos.z - win.z) !== Math.sign(startZ - win.z) && Math.abs(a.pos.z - win.z) < 2.5) {
    crossed = true;
    tCross = t;
  }
  if (i % 120 === 0) console.log(`  t=${t.toFixed(1)} pos=(${a.pos.x.toFixed(2)},${a.pos.z.toFixed(2)}) winT=${a.winT.toFixed(2)} order=${a.order.type} state=${a.state}`);
}
// inside = on the building side of the facade, within a room's footprint
const insideX = a.pos.x > -w.hx && a.pos.x < w.hx && Math.abs(a.pos.z) < w.hz;
const room = w.roomsOn(0).find((r) => a.pos.x > r.minX && a.pos.x < r.maxX && a.pos.z > r.minZ && a.pos.z < r.maxZ);
console.log('start distance', startD.toFixed(2), 'crossed', crossed, 'at', tCross.toFixed(2), 'final', a.pos.x.toFixed(2), a.pos.z.toFixed(2), 'inside', insideX, 'room', room?.type ?? 'none', 'order', a.order.type);
if (!crossed) bad('soldier never crossed the pane');
if (!insideX) bad('soldier did not end up inside the building');
if (Math.sign(a.pos.z - win.z) === Math.sign(startZ - win.z)) bad('soldier is still on the street side');
if (!Number.isFinite(a.pos.x) || !Number.isFinite(a.pos.z)) bad('position went NaN');

console.log(fail === 0 ? 'PASS window-assault' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
