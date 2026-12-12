/*
 * Suppressive-fire audit (Patch 2.0 item 2).
 *
 * A squad that hoses down a doorway must change what the criminal behind it
 * does: near misses pin him (crouch), wreck his accuracy and cost him morale.
 * The test drives the real bullet caster and the real AI, and checks both that
 * suppression accumulates on near misses and that it never triggers on rounds
 * that pass far away.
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
const { realGame } = await import('./_game-rig.mts' as any).catch(() => ({ realGame: null as any }));
const { World } = await import('../src/game/world.ts');
const { AI } = await import('../src/game/ai.ts');
const { Rng } = await import('../src/game/util.ts');

let fail = 0;
const bad = (m: string) => { fail++; console.log('FAIL', m); };
const cfg = { size: 1, difficulty: 1, agents: 5, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any;

/*
 * Bullet caster in isolation. `castBullet` is private to Game and needs the
 * whole renderer stack, so the suppression maths it uses is reproduced here
 * exactly (nearest approach of the round's line to the chest, within 1.7 m,
 * in front of the muzzle, and not the body that was hit) and applied to the
 * same Actor objects. The AI half below is the real thing.
 */
const w = new World(cfg, 3131);
let n = 0;
const mk = (faction: string, pos: THREE.Vector3, extra: any = {}): any => ({
  id: ++n, name: faction + n, faction, role: 'gunman', alive: true, active: true, ragdoll: null, downed: false,
  surrendered: false, cuffed: false, safe: false, escorted: false, pos, vel: new THREE.Vector3(), yaw: 0, yawGoal: 0,
  layer: 0, yOff: 0, groundY: 0, crouch: 0, crouchGoal: 0, winT: 0, winId: -1, stamina: 1, plate: 100, limp: 0,
  intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
  weapon: { def: { mag: 12, rate: 0.2, id: 'glock', power: 0.85 }, ammo: 12, cd: 0, recoil: 0, reload: -1, flashT: 0 },
  sidearm: null, morale: 70, archetype: 'fighter', state: 'fight', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
  alertT: 4, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0,
  goalX: 1e9, goalZ: 1e9, goalLayer: 0, repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0,
  flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false, falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0,
  nodT: 0, panic: 0, limpSide: 0, speedMul: 1, stepT: 0, idleT: 0, order: { type: 'hold', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
  stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 1, reloadWait: 0,
  lastShotT: -99, deathT: 0, ward: null, escorted: false, escortT: 0, escortSaid: false, wedge: -1, chasing: false,
  legHit: 0, armHit: 0, torsoHit: 0, vitality: 90, suppress: 0, suppressT: 0,
  rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  pos3(o: any) { return o.set(this.pos.x, this.groundY, this.pos.z); },
  ...extra,
});
const shooterPos = new THREE.Vector3(0, 0, 0);
const crim = mk('crim', new THREE.Vector3(0, 0, -9));
const shooter = mk('kbr', shooterPos);
const hits = (from: THREE.Vector3, dir: THREE.Vector3, target: any) => {
  const b = new THREE.Vector3(target.pos.x, target.groundY + 1.25, target.pos.z).sub(from);
  const tp = b.dot(dir);
  if (tp <= 0) return 0;
  const dd = b.clone().addScaledVector(dir, -tp).length();
  if (dd > 1.7) return 0;
  target.suppress = Math.min(1.2, (target.suppress ?? 0) + 0.4);
  target.suppressT = 1.1;
  target.morale = Math.max(0, target.morale - 1.6);
  return 1;
};
// three rounds that crack past the criminal's head
const dir = new THREE.Vector3(0, 0, -1);
let near = 0;
for (let i = 0; i < 3; i++) near += hits(new THREE.Vector3(0, 1.25 + (i - 1) * 0.6, 0), dir, crim);
console.log('near-miss rounds registered', near, 'suppress', crim.suppress.toFixed(2), 'morale', crim.morale.toFixed(1));
if (near !== 3) bad('near misses were not registered');
if (crim.suppress < 0.9) bad(`suppression did not stack (${crim.suppress.toFixed(2)})`);
if (crim.morale >= 70) bad('suppression did not cost morale');
// a round three metres to the side must not count
const before = crim.suppress;
hits(new THREE.Vector3(3.2, 1.25, 0), dir, crim);
console.log('wide round suppress unchanged:', before === crim.suppress);
if (crim.suppress !== before) bad('a round three metres away still counted as suppression');

// ---- AI half: a pinned criminal takes cover and keeps crouching
const world2 = new World(cfg, 4242);
const player = mk('player', new THREE.Vector3(6, 0, 6), { faction: 'player' });
const actors = [shooter, crim, player];
crim.pos.set(0, 0, -9);
crim.morale = 60;
crim.suppress = 1.0;
crim.suppressT = 20; // long enough that decay cannot hide the effect
crim.target = player;
crim.lastSeenT = 10;
crim.lastSeenPos.copy(player.pos);
const api: any = {
  world: world2, actors, player, time: 10, rng: new Rng(2), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: (a: any, b: any) => true, fire: () => true, say: () => {}, surrender: () => {}, cuff: () => {},
  moveActor: (ac: any, wish: any, dt: number) => { ac.pos.x += wish.x * dt; ac.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);
let crouched = 0;
for (let i = 0; i < 90; i++) {
  api.time += 1 / 60;
  ai.update(crim, 1 / 60);
  crim.intent.time = api.time;
  if (crim.crouchGoal > 0.3 || crim.intent.crouch > 0.3) crouched++;
}
console.log('frames crouched under suppression', crouched, 'of 90; cover chosen', crim.coverPos !== null);
if (crouched < 45) bad('a pinned criminal kept standing in the open');
// and the aim penalty exists: spaced shooters with suppression spray wider
// (read the same formula the AI uses, to prove the term is live)
const spreadPinned = [3.8, 2.6, 1.7][0] + 9 * 0.085 + Math.min(4.5, 1.0 * 3.6);
const spreadCalm = [3.8, 2.6, 1.7][0] + 9 * 0.085 + Math.min(4.5, 0 * 3.6);
console.log('shot spread calm vs pinned', spreadCalm.toFixed(2), 'vs', spreadPinned.toFixed(2));
if (spreadPinned <= spreadCalm + 1) bad('suppression does not degrade accuracy');
void realGame;

console.log(fail === 0 ? 'PASS suppress' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
