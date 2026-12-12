/*
 * Field-agent escort audit (Patch 2.0 item 2).
 *
 * A KBR field agent must (a) walk to a kneeling hostage, (b) wave him toward the
 * exit, (c) hand him over to his own evacuation logic and (d) never walk a
 * civilian out while an armed criminal is visible.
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
const w = new World({ size: 1, difficulty: 1, agents: 5, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 4242);

const mk = (faction: string, role: string, pos: THREE.Vector3, extra: any = {}): any => ({
  id: ++n, name: faction + n, faction, role, alive: true, active: true, ragdoll: null, downed: false,
  surrendered: false, cuffed: false, safe: false, escorted: false, pos, vel: new THREE.Vector3(), yaw: 0, yawGoal: 0,
  layer: 0, yOff: 0, groundY: 0, crouch: 0, crouchGoal: 0, winT: 0, winId: -1, stamina: 1, plate: 100, limp: 0,
  intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
  weapon: null, sidearm: null, morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
  alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0,
  goalX: 1e9, goalZ: 1e9, goalLayer: 0, repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0,
  flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false, falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0,
  nodT: 0, panic: 0, limpSide: 0, speedMul: 1, stepT: 0, idleT: 0, order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
  stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 1, reloadWait: 0,
  lastShotT: -99, deathT: 0, ward: null, escorted: false, escortT: 0, escortSaid: false, wedge: -1, chasing: false,
  rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  ...extra,
});
let n = 0;
const spawn = w.spawn;
const agent = mk('kbr', 'agent', new THREE.Vector3(spawn.x + 1.5, 0, spawn.z + 1.5));
const player = mk('player', 'player', new THREE.Vector3(spawn.x, 0, spawn.z + 1.0), { order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 } });
// a kneeling hostage ten metres away on open street, and the evac point behind the squads
const host = mk('hostage', 'civ', new THREE.Vector3(spawn.x + 8, 0, spawn.z + 4), { name: 'Заложник' });
host.intent.pose = 'kneel';
const actors = [agent, player, host];
let watched: any = null;
const api: any = {
  world: w, actors, player, time: 0, rng: new Rng(7), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: () => true, fire: () => false, say: (nm: string, txt: string) => { if (nm === agent.name) watched = txt; },
  surrender: () => {}, cuff: (t: any) => { t.cuffed = true; },
  moveActor: (ac: any, wish: any, dt: number) => { ac.vel.set(wish.x, 0, wish.z); ac.pos.x += wish.x * dt; ac.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);
let t = 0;
let pointed = false;
let escortedT = -1;
let closest = 1e9;
for (let i = 0; i < 900; i++) {
  t += 1 / 60;
  api.time = t;
  ai.update(agent, 1 / 60);
  if (agent.intent.hands === 'point') pointed = true;
  const d = Math.hypot(host.pos.x - agent.pos.x, host.pos.z - agent.pos.z);
  closest = Math.min(closest, d);
  if (host.escorted && escortedT < 0) escortedT = t;
  agent.intent.time = t;
}
console.log('closest approach', closest.toFixed(2), 'm; pointed', pointed, '; escorted at', escortedT.toFixed(2), 's; phrase:', watched);
if (closest > 2.3) bad(`agent never got within talking distance (${closest.toFixed(2)} m)`);
if (!pointed) bad('agent never used the "this way" gesture');
if (escortedT < 0) bad('hostage was never waved out');
if (!watched || !/Выход/.test(watched)) bad('agent never told the hostage where the exit is');
// hostage now walks himself out
let arrived = false;
let tt = 0;
for (let i = 0; i < 2400; i++) {
  tt += 1 / 60;
  api.time = t + tt;
  ai.update(host, 1 / 60);
  const d = Math.hypot(w.evac.x - host.pos.x, w.evac.z - host.pos.z);
  if (d < 6.5) { arrived = true; break; }
}
// one more tick so the rescue counter flips, exactly as the frame loop would
api.time += 1 / 60;
ai.update(host, 1 / 60);
console.log('hostage reached the evac point', arrived, 'after', tt.toFixed(1), 's; safe', host.safe);
if (!arrived) bad('hostage never walked to the exit');
if (!host.safe) bad('hostage never counted as rescued');

// ---- threat veto: a visible armed criminal must cancel the escort
const agent2 = mk('kbr', 'agent', new THREE.Vector3(spawn.x + 1.5, 0, spawn.z + 1.5));
const host2 = mk('hostage', 'civ', new THREE.Vector3(spawn.x + 9, 0, spawn.z + 5));
const crim = mk('crim', 'gunman', new THREE.Vector3(spawn.x + 16, 0, spawn.z + 1), { weapon: { def: { mag: 12 }, ammo: 12, cd: 0, reload: -1 } });
actors.push(agent2, host2, crim);
let pointWithThreat = false;
for (let i = 0; i < 240; i++) {
  t += 1 / 60;
  api.time = t;
  ai.update(agent2, 1 / 60);
  if (agent2.intent.hands === 'point') pointWithThreat = true;
}
console.log('gesture while a gunman is visible:', pointWithThreat);
if (pointWithThreat) bad('agent walked a hostage out in front of an armed criminal');
if (host2.escorted) bad('hostage was waved out under threat');

console.log(fail === 0 ? 'PASS escort' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
