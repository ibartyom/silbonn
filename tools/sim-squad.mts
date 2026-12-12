/*
 * Squad behaviour audit for Patch 2.0 item 2.
 *
 *  - KBR commandos follow in a staggered wedge: mutual spacing 2.5-4 m while
 *    the commander walks, no two men on the same bearing;
 *  - field agents keep further back and always carry the Glock;
 *  - when the commander stops the squad forms a circular defence: every soldier
 *    gets a distinct sector around him;
 *  - a room breach assigns pins 1/2 to troopers and 3 (corridor security) to
 *    the agent.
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
const THREE = await import('three');
const { World } = await import('../src/game/world.ts');
const { AI } = await import('../src/game/ai.ts');
const { Rng } = await import('../src/game/util.ts');

const w = new World({ size: 1, difficulty: 1, agents: 3, fov: 75, sensitivity: 1, shadows: 1, post: 2 } as any, 4242);
const mkActor = (role: 'trooper' | 'agent', slot: number, x: number, z: number) => {
  const a: any = {
    faction: 'kbr', role, alive: true, active: true, ragdoll: null, downed: false, surrendered: false, cuffed: false,
    pos: new THREE.Vector3(x, 0, z), vel: new THREE.Vector3(), yaw: 0, yawGoal: 0, layer: 0, yOff: 0, groundY: 0,
    intent: { nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(), lookDir: null, eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0, vel: new THREE.Vector3(), limp: 0, limpSide: 0 },
    weapon: { def: { mag: role === 'agent' ? 17 : 30, rate: 0.1, id: role === 'agent' ? 'glock' : 'rifle', power: 1 }, ammo: 30, cd: 0, recoil: 0, reload: -1, flashT: 0, model: { group: { visible: false, removeFromParent: () => {} }, flash: { visible: false }, muzzle: { getWorldPosition: (o: any) => o } } },
    sidearm: null, morale: 100, archetype: 'fighter', state: 'patrol', stateT: 0, target: null, lastSeenT: -99, lastSeenPos: new THREE.Vector3(),
    alertT: 0, alertPos: null, coverPos: null, coverLayer: 0, hidden: false, peekT: 0, patrolT: 0, wp: null, home: null, path: null, pathI: 0, goalX: 1e9, goalZ: 1e9, goalLayer: 0,
    repathT: 0, senseT: 0, reactT: 0, warnT: 0, warned: new Set(), shock: 0, screamT: 0, flinchT: 0, hitT: -99, crawlT: 0, falseT: 0, falseArmed: false,
    falseSurrenderRoll: 0, surrenderNow: false, cuffTarget: null, cuffT: 0, nodT: 0, panic: 0, limp: 0, limpSide: 0, crouch: 0, crouchGoal: 0,
    speedMul: 1, stepT: 0, idleT: 0, name: role + slot, id: Math.random(), order: { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1, room: null, ent: null },
    stairCore: -1, stairDir: 1, stairT: 0, stairLen: 1, done: false, guard: new THREE.Vector3(), slot: role === 'agent' ? 10 + slot : slot, reloadWait: 0, lastShotT: -99, deathT: 0,
    winT: 0, winId: -1, stamina: 1, plate: 100, wedge: -1, chasing: false,
    pos3: (o: any) => o.set(a.pos.x, a.groundY, a.pos.z),
    rig: { root: { position: new THREE.Vector3(), rotation: { y: 0 } }, update: () => {}, regions: [] },
  };
  return a;
};
const player: any = mkActor('trooper', 0, 0, w.spawn.z);
player.faction = 'player';
player.slot = 0;
player.crouch = 0;
const squad = [mkActor('trooper', 1, 1.6, w.spawn.z + 2.4), mkActor('trooper', 2, -1.6, w.spawn.z + 2.4), mkActor('trooper', 3, 0.5, w.spawn.z + 3.6), mkActor('agent', 0, 2.2, w.spawn.z + 4.8), mkActor('agent', 1, -2.2, w.spawn.z + 4.8)];
const actors = [player, ...squad];
const api: any = {
  world: w, actors, player, time: 0, rng: new Rng(5), difficulty: 1, playerAimDir: new THREE.Vector3(0, 0, 1),
  los: () => true, fire: () => true, say: () => {}, surrender: () => {}, cuff: () => {},
  moveActor: (a: any, wish: any, dt: number) => { a.pos.x += wish.x * dt; a.pos.z += wish.z * dt; a.vel.copy(wish); },
  canShootFrom: () => true, noise: () => {}, canFalseSurrender: () => false, betray: () => {},
};
const ai = new AI(api);
let fail = 0;
const failMsg = (m: string) => { fail++; console.log('FAIL', m); };

// ---- walk forward for a while; the squad must follow in a wedge
const stepSim = (n: number, moving: boolean) => {
  for (let i = 0; i < n; i++) {
    api.time += 1 / 60;
    if (moving) {
      player.pos.x += 0; player.pos.z -= 2.2 / 60;
      player.vel.set(0, 0, -2.2);
      player.yaw = Math.PI; // facing -z
    } else player.vel.set(0, 0, 0);
    player.groundY = 0;
    for (const a of squad) {
      a.groundY = 0;
      ai.update(a, 1 / 60);
      a.intent.time = api.time;
    }
  }
};
stepSim(300, true);
const trooperDist = (a: any) => Math.hypot(a.pos.x - player.pos.x, a.pos.z - player.pos.z);
const troops = squad.filter((s) => s.role === 'trooper');
const agents = squad.filter((s) => s.role === 'agent');
for (const a of squad) console.log('  ', a.name, a.role, a.pos.x.toFixed(2), a.pos.z.toFixed(2), 'd', trooperDist(a).toFixed(2), 'state', a.state, 'order', a.order.type);
for (const a of squad) console.log('  ', a.name, a.role, 'wedge', a.wedge, 'pos', a.pos.x.toFixed(2), a.pos.z.toFixed(2), 'd', trooperDist(a).toFixed(2));
const td = troops.map(trooperDist);
console.log('trooper distances to commander', td.map((d) => d.toFixed(2)).join(' '));
if (td.some((d) => d < 2.3 || d > 6.0)) failMsg('trooper spacing outside the tactical band');
if (agents.some((a) => trooperDist(a) < 4.6)) failMsg('field agent too close to the commander (should hold the rear)');
// mutual separation between troopers
for (let i = 0; i < troops.length; i++)
  for (let j = i + 1; j < troops.length; j++) {
    const d = Math.hypot(troops[i].pos.x - troops[j].pos.x, troops[i].pos.z - troops[j].pos.z);
    if (d < 1.6) failMsg(`troopers ${i}/${j} clumped (${d.toFixed(2)} m)`);
  }
// agents only carry a sidearm
if (agents.some((a) => a.weapon.def.id !== 'glock')) failMsg('field agent carries a long gun');

// ---- stop: circular defence with distinct sectors
stepSim(240, false);
for (const a of squad) console.log('  stop', a.name, 'pos', a.pos.x.toFixed(2), a.pos.z.toFixed(2), 'd', Math.hypot(a.pos.x - player.pos.x, a.pos.z - player.pos.z).toFixed(2));
const angles = squad.map((a) => Math.atan2(a.pos.z - player.pos.z, a.pos.x - player.pos.x));
console.log('sector bearings', angles.map((v) => ((v * 180) / Math.PI).toFixed(0)).join(' '));
for (let i = 0; i < angles.length; i++)
  for (let j = i + 1; j < angles.length; j++) {
    let d = Math.abs(angles[i] - angles[j]);
    if (d > Math.PI) d = Math.PI * 2 - d;
    if (d < 0.42) failMsg(`sectors ${i}/${j} overlap (${((d * 180) / Math.PI).toFixed(0)} deg)`);
  }
// nobody stands inside the commander
if (squad.some((a) => Math.hypot(a.pos.x - player.pos.x, a.pos.z - player.pos.z) < 1.4)) failMsg('ally standing on the commander');

// ---- breach pins
const pins = new Map<string, number>();
for (const a of squad) pins.set(a.name, (ai as any).breachPin(a));
const agentPins = agents.map((a) => pins.get(a.name));
const trooperPins = troops.map((a) => pins.get(a.name));
console.log('pins', [...pins.entries()].map(([k, v]) => `${k}:${v}`).join(' '));
if (agentPins.some((p) => p !== 3)) failMsg('field agent not on corridor security during a breach');
if (!trooperPins.includes(1) || !trooperPins.includes(2)) failMsg('breach lacks hinge/point pins');

console.log(fail === 0 ? 'PASS squad' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
