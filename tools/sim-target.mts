/*
 * Stale-target audit (Patch 2.0 item 5/6 regression).
 *
 * `surrender()` runs from inside a bullet hit, i.e. while `updatePlayer` is
 * still executing and before the actor loop. It sets `target = null` and flips
 * the criminal to 'falseSurrender'/'surrender'. The next AI tick for that body
 * then entered `engage(null)` and threw on `null.active` - a hard crash of the
 * whole frame, which the loop's try/catch turns into a "recover" instead of a
 * playable mission. This test reproduces the exact sequence: an armed criminal
 * in 'fight' with a live target, then the target is nulled the way surrender()
 * does it, then one more AI tick.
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
const w = new World({ size: 1, difficulty: 1, agents: 5, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 9911);
let n = 0;
const mk = (faction: string, state: string, pos: THREE.Vector3, extra: any = {}): any => ({
  id: ++n, name: faction + n, faction, role: 'gunman', alive: true, active: true, ragdoll: null, downed: false,
  surrendered: false, cuffed: false, safe: false, escorted: false, pos, vel: new THREE.Vector3(), yaw: 0, yawGoal: 0,
  layer: 0, yOff: 0, groundY: 0, crouch: 0, crouchGoal: 0, winT: 0, winId: -1, stamina: 1, plate: 100, limp: 0,
  intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
  weapon: { def: { mag: 12, rate: 0.2, id: 'glock', power: 0.85 }, ammo: 9, cd: 0, recoil: 0, reload: -1, flashT: 0 },
  sidearm: null, morale: 60, archetype: 'fighter', state, stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
  alertT: 4, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0,
  goalX: 1e9, goalZ: 1e9, goalLayer: 0, repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0,
  flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false, falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0,
  nodT: 0, panic: 0, limpSide: 0, speedMul: 1, stepT: 0, idleT: 0, order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
  stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 1, reloadWait: 0,
  lastShotT: -99, deathT: 0, ward: null, escorted: false, escortT: 0, escortSaid: false, wedge: -1, chasing: false,
  legHit: 0, armHit: 0, torsoHit: 0, plate: 100, vitality: 80,
  rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  ...extra,
});
const player = mk('player', 'patrol', new THREE.Vector3(0, 0, 0), { faction: 'player' });
player.order = { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 };
const actors: any[] = [player];
const api: any = {
  world: w, actors, player, time: 5, rng: new Rng(5), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: () => true, fire: () => true, say: () => {}, surrender: () => {}, cuff: () => {},
  moveActor: (ac: any, wish: any, dt: number) => { ac.pos.x += wish.x * dt; ac.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);

/*
 * One criminal per state, each aimed at a different already-nulled target so
 * every branch that used to receive a bad `t` is hit.
 */
const states = ['fight', 'alert', 'patrol', 'reposition', 'flee', 'stunned', 'falseSurrender', 'surrender'];
let ok = 0;
for (let i = 0; i < states.length; i++) {
  const victim = mk('kbr', 'patrol', new THREE.Vector3(2 + i, 0, -8 + i * 0.5));
  victim.faction = 'player';
  const crim = mk('crim', states[i], new THREE.Vector3(4 + i, 0, 2));
  // exactly what surrender() leaves behind: no target, state flipped
  crim.target = null;
  crim.lastSeenPos.copy(victim.pos);
  actors.length = 0;
  actors.push(player, victim, crim);
  api.time += 1 / 60;
  try {
    for (let f = 0; f < 90; f++) {
      api.time += 1 / 60;
      ai.update(crim, 1 / 60);
      crim.intent.time = api.time;
      if (!Number.isFinite(crim.pos.x) || !Number.isFinite(crim.pos.z)) throw new Error('position NaN');
    }
    ok++;
  } catch (e: any) {
    bad(`state '${states[i]}' threw: ${e.message}`);
  }
}
console.log(`states ticked without a throw: ${ok}/${states.length}`);
if (ok !== states.length) bad('a null target still crashes the AI');
// the dead target variant: engage must not fire on a corpse either
const corpse = mk('player', 'patrol', new THREE.Vector3(1, 0, 1));
corpse.alive = false;
corpse.active = true;
const hunter = mk('crim', 'fight', new THREE.Vector3(5, 0, 1));
hunter.target = corpse;
actors.length = 0;
actors.push(player, corpse, hunter);
try {
  api.time += 1 / 60;
  ai.update(hunter, 1 / 60);
  console.log('dead-target tick ok, target cleared:', hunter.target === null);
  if (hunter.target !== null) bad('a corpse stays as a live target');
} catch (e: any) {
  bad(`dead target threw: ${e.message}`);
}

console.log(fail === 0 ? 'PASS target' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
