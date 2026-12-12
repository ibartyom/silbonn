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
const w = new World({ size: 1, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 777);
const make = (faction: string, pos: any, layer: number) => {
  const a: any = {
    faction, alive: true, active: true, ragdoll: null, downed: false, surrendered: false, cuffed: false,
    pos: new THREE.Vector3(pos.x, 0, pos.z), vel: new THREE.Vector3(), yaw: 0, yawGoal: 0, layer, yOff: 0, groundY: layer * 3.3,
    intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
    weapon: { def: { mag: 30, rate: 0.1 }, ammo: 30, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false, removeFromParent: () => {} }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
    sidearm: { def: { mag: 17, rate: 0.12 }, ammo: 17, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false, removeFromParent: () => {} }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
    morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
    alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0, goalX: 1e9, goalZ: 1e9, goalLayer: 0,
    repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0, flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false,
    falseSurrenderRoll: 1, surrenderNow: false, cuffTarget: null, cuffT: 0, nodT: 0, panic: 0, limp: 0, limpSide: 0, crouch: 0, crouchGoal: 0,
    speedMul: 1, stepT: 0, idleT: 0, name: faction, id: Math.random(), order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
    stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 0, reloadWait: 0, lastShotT: -99, deathT: 0,
    pos3: (o: any) => o.set(a.pos.x, a.groundY, a.pos.z),
    rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  };
  return a;
};
const player = make('player', { x: 0, z: 20 }, 0);
const crim = make('crim', { x: 0, z: 22 }, 0);
const shots: number[] = [];
const api: any = {
  world: w, actors: [crim, player], player, time: 0, rng: new Rng(2), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: () => true, fire: (a: any) => { shots.push(api.time); return true; }, say: (n: string, t: string) => console.log('say', t), surrender: () => {}, cuff: () => {},
  moveActor: (a: any, wish: any, dt: number) => { a.pos.x += wish.x * dt; a.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => true, betray: () => {},
};
const ai = new AI(api);
crim.state = 'falseSurrender'; crim.stateT = 0; crim.surrendered = true; crim.sidearm = crim.sidearm;
crim.morale = 20;
let t = 0;
for (let i = 0; i < 240; i++) {
  api.time = t; t += 1 / 60;
  ai.update(crim, 1 / 60);
  crim.stateT += 1 / 60;
  if (i % 30 === 0) console.log('t', t.toFixed(2), 'state', crim.state, 'pose', crim.intent.pose, 'hands', crim.intent.hands, 'armed', crim.falseArmed, 'weapon?', !!crim.weapon, 'shots', shots.length);
}
