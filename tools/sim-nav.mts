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
const { AI } = await import('../src/game/ai.ts');
const { Rng } = await import('../src/game/util.ts');
const THREE = await import('three');
const w = new World({ size: 2, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 551);
const nav = w.nav;
function mk(pos: any, layer: number, faction = 'kbr') {
  const a: any = {
    faction, alive: true, active: true, ragdoll: null, downed: false, surrendered: false, cuffed: false,
    pos: new THREE.Vector3(pos.x, 0, pos.z), vel: new THREE.Vector3(), yaw: 0, yawGoal: 0, layer, yOff: 0, groundY: layer * 3.3,
    intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(0, 0, 1), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
    weapon: { def: { mag: 30, rate: 0.1 }, ammo: 30, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
    sidearm: null, morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
    alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0, goalX: 1e9, goalZ: 1e9, goalLayer: 0,
    repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0, flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false,
    falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0, nodT: 0, panic: 0, limp: 0, limpSide: 0, crouch: 0, crouchGoal: 0,
    speedMul: 1, stepT: 0, idleT: 0, name: faction, id: Math.random(), order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
    stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 0, reloadWait: 0, lastShotT: -99, deathT: 0,
    pos3: (o: any) => o.set(a.pos.x, a.groundY, a.pos.z),
    rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  };
  return a;
}
const player: any = mk(new THREE.Vector3(0, 0, w.hz + 26), 0, 'player');
player.intent.weapon = player.weapon;
const agent = mk(new THREE.Vector3(0, 0, w.hz + 26), 0);
const victim = mk(new THREE.Vector3(4, 0, w.hz + 24), 0, 'crim');
const api: any = {
  world: w, actors: [agent, player, victim], player, time: 0, rng: new Rng(3), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, -1),
  los: () => true, fire: () => true, say: (n: string, t: string) => console.log('  say:', t), surrender: () => {}, cuff: () => {},
  moveActor: (a: any, wish: any, dt: number) => { a.pos.x += wish.x * dt; a.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => true, betray: () => {},
};
const ai = new AI(api);
let worst = 0;
let total = 0;
const rooms = w.rooms.filter((r: any) => r.spawnable);
for (let i = 0; i < rooms.length; i++) {
  const room = rooms[i];
  const target = w.freePoint(room, new Rng(1000 + i), 0.8) ?? room.center.clone();
  const start = { x: 0, z: w.hz + 26 };
  const t0 = performance.now();
  let p1 = nav.findPathLayered(start.x, start.z, 0, target.x, target.z, room.layer);
  const ms1 = performance.now() - t0;
  const t1 = performance.now();
  let p2 = nav.findPathLayered(start.x, start.z, 0, target.x, target.z, room.layer);
  const ms2 = performance.now() - t1;
  total++;
  worst = Math.max(worst, ms1 + ms2);
  const nodes = p1 ? p1.length : 0;
  const hops = p1 ? p1.filter((q: any, k: number) => k > 0 && q.layer !== p1![k - 1].layer).length : 0;
  if (i < 6) console.log(room.type, 'L' + room.layer, 'nodes', nodes, 'hops', hops, 'ms', ms1.toFixed(2), ms2.toFixed(2));
  void p2;
}
console.log('worst path pair ms', worst.toFixed(2), 'targets', total);
// memory: repeated missions should not grow the nav arrays
const before = nav.blocked.length;
for (let k = 0; k < 3; k++) { const w2 = new World({ size: 2, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 100 + k); w2.dispose(); }
console.log('nav buffer stable', nav.blocked.length === before);
