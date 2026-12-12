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

const w = new World({ size: 2, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 424242);
const rng = new Rng(9);
function mk(pos: any, layer: number) {
  const a: any = {
    faction: 'kbr', alive: true, active: true, ragdoll: null, downed: false, surrendered: false, cuffed: false,
    pos: new THREE.Vector3(pos.x, 0, pos.z), vel: new THREE.Vector3(), yaw: 0, yawGoal: 0, layer, yOff: 0, groundY: layer * 3.3,
    intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(0, 0, 1), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
    weapon: { def: { mag: 30, rate: 0.1 }, ammo: 30, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
    sidearm: null, morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
    alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0, goalX: 1e9, goalZ: 1e9, goalLayer: 0,
    repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0, flinchT: 0, hitT: -99, crawlT: 0, falseT: 0,
    falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0, nodT: 0, panic: 0, limp: 0, limpSide: 0, crouch: 0, crouchGoal: 0,
    speedMul: 1, stepT: 0, idleT: 0, name: 'agent', id: Math.random(), order: { type: 'up', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 },
    stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: 0, reloadWait: 0, lastShotT: -99, deathT: 0,
    pos3: (o: any) => o.set(a.pos.x, a.groundY, a.pos.z),
    rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  };
  return a;
}
const player: any = { pos: new THREE.Vector3(0, 0, w.hz + 26), groundY: 0, layer: 0, yaw: Math.PI, faction: 'player', alive: true, active: true, intent: { weapon: null, aimAmount: 0, aimDir: new THREE.Vector3() }, ragdoll: null, stairCore: -1 };
const agent = mk({ x: 0, z: w.hz + 26 }, 0);
const actors = [agent, player];
const api: any = {
  world: w, actors, player, time: 0, rng, difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, -1),
  los: () => true, fire: () => true, say: (n: string, t: string) => console.log('  say', n, t), surrender: () => {}, cuff: () => {},
  moveActor: (a: any, wish: any, dt: number) => { a.pos.x += wish.x * dt; a.pos.z += wish.z * dt; },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);
const dt = 1 / 60;
const core = w.nav.stairs[0];
// order #2 on the wheel is "hold"; we want "up to floor 2" which is index 5 + nE with 3 entrances = 8
agent.order = { type: 'up', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 1, stair: w.nav.stairs.indexOf(core) };
let lastLog = '';
for (let step = 0; step < 60 * 40; step++) {
  api.time = step * dt;
  ai.update(agent, dt);
  agent.groundY = agent.layer * 3.3 + agent.yOff;
  const tag = `${agent.layer}:${agent.stairCore >= 0 ? 'STAIR ' + agent.stairT.toFixed(2) + ' y=' + agent.yOff.toFixed(2) : agent.order.type} @${agent.pos.x.toFixed(1)},${agent.pos.z.toFixed(1)}`;
  if (tag !== lastLog && step % 30 === 0) { console.log('t=' + (step / 60).toFixed(1), tag); lastLog = tag; }
}
console.log('final', agent.layer, agent.stairCore, agent.pos.x.toFixed(2), agent.pos.z.toFixed(2), agent.order.type);
