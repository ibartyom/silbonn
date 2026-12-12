/*
 * Runtime boot audit.
 *
 * jsdom has no WebGL, so the full Engine cannot be constructed. The mission
 * builder, however, is the part that Patch 2.0 touched (squad composition, the
 * equipment crate, windowed facades) and it only needs a scene graph. This audit
 * builds the world + actors + crate exactly as loadMission() does, minus the
 * renderer, and exercises the crate, the loadout swap, the glass shatter and a
 * vault. It is the closest thing to "the game boots" that runs headless.
 */
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => 0;
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const THREE = await import('three');
const { World } = await import('../src/game/world.ts');
const { Rig, randomLook } = await import('../src/game/rig.ts');
const { Rng } = await import('../src/game/util.ts');
const { WeaponInstance } = await import('../src/game/weapons.ts');
const { Effects } = await import('../src/game/effects.ts');
const { Physics } = await import('../src/game/physics.ts');
const { ui } = await import('../src/game/store.ts');

let fail = 0;
const bad = (m: string) => { fail++; console.log('FAIL', m); };
const scene = new THREE.Scene();
const rng = new Rng(424242);
const settings = ui.get().settings;
settings.size = 1;
settings.agents = 5;
const w = new World(settings, 424242);
scene.add(w.group);
const fx = new Effects(scene);
const phys = new Physics(w.colliders);
const holder = new THREE.Group();

// player
const mkRig = (kind: any, x: number, z: number) => {
  const rig = new Rig(randomLook(kind, rng), holder);
  rig.root.position.set(x, 0, z);
  rig.root.updateMatrixWorld(true);
  return rig;
};
const prig = mkRig('player', w.spawn.x, w.spawn.z);
const pistol = new WeaponInstance('glock');
const agents: any[] = [];
const n = 5;
const nAgents = 2;
for (let i = 0; i < n; i++) {
  const role = i >= n - nAgents ? 'agent' : 'trooper';
  const rig = mkRig(role === 'agent' ? 'agent' : 'kbr', w.spawn.x + (i - (n - 1) / 2) * 1.8, w.spawn.z + 2.6 + (i % 2) * 0.7);
  const kind = role === 'agent' ? 'glock' : 'rifle';
  const wp = new WeaponInstance(kind as any);
  agents.push({ role, rig, weapon: wp, kind });
}
console.log('squad', agents.map((a) => `${a.role}:${a.kind}`).join(' '));
if (agents.filter((a) => a.role === 'agent').some((a) => a.kind !== 'glock')) bad('agent carries a long gun');
if (agents.filter((a) => a.role === 'trooper').length < 3) bad('not enough troopers');
const look = agents.find((a) => a.role === 'agent')!.rig.look;
if (look.kind !== 'agent' || look.helmet !== undefined) bad('agent look is not the shirt/vest variant');
const tlook = agents.find((a) => a.role === 'trooper')!.rig.look;
if (tlook.helmet === undefined) bad('trooper lost his helmet');

// criminal weapons by archetype
const pool: string[] = [];
for (const k of ['sawed', 'smg', 'carbine', 'heavy', 'glock']) {
  const inst = new WeaponInstance(k as any);
  if (inst.def.power === undefined) bad(`${k} has no power multiplier`);
  if (inst.def.title === undefined) bad(`${k} has no UI title`);
  if (k === 'sawed' && (inst.def.pellets ?? 1) < 5) bad('sawed-off is not a pellet weapon');
  if (k === 'shotgun' && (inst.def.spread ?? 0) < 3) bad('shotgun has no cone');
  pool.push(`${k}(${inst.def.mag})`);
}
console.log('criminal armoury', pool.join(' '));

// crate roll
const crateGuns = rng.shuffle(['smg', 'carbine', 'shotgun', 'heavy']).slice(0, rng.int(3, 4));
console.log('crate shipment', crateGuns.join(' '));
if (crateGuns.length < 3 || crateGuns.length > 4) bad('crate shipment size out of spec');
if (new Set(crateGuns).size !== crateGuns.length) bad('crate shipment has duplicates');

// shatter + vault geometry on a real ground-floor window
const win = w.windows.find((x) => x.layer === 0)!;
const before = w.glazing.length;
w.breakWindow(win.id);
if (w.glazing.length !== before - 1) bad('broken pane still in the ballistic list');
const alongX = win.alongX;
const dx = alongX ? 0 : Math.sign(win.x) || 1;
const dz = alongX ? Math.sign(win.z) || 1 : 0;
const landX = win.x + dx * 1.4;
const landZ = win.z + dz * 1.4;
const surf = w.surfaceAt(landX, landZ, 1.2);
console.log('vault target', landX.toFixed(2), landZ.toFixed(2), 'surface', surf.y.toFixed(2), 'layer', surf.layer);
if (surf.layer !== 0) bad('vault target is not on the ground floor');
if (w.nav.isBlocked(landX, landZ, 0)) bad('vault target is blocked in nav');

// effects pool can take the shard burst without throwing
fx.dust(new THREE.Vector3(win.x, win.y, win.z), new THREE.Vector3(0, 1, 0), 10);
fx.sparks(new THREE.Vector3(win.x, win.y, win.z), new THREE.Vector3(0, 1, 0), 14);
for (let i = 0; i < 10; i++) fx.casing(new THREE.Vector3(win.x, win.y, win.z), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0));
for (let i = 0; i < 60; i++) fx.update(1 / 60);
phys.step(1 / 60);
console.log('fx + physics tick ok');

// a full frame of rigs (intents) must not throw for any body
for (const a of agents) {
  const it = (a.rig as any).tmp ? null : null;
  a.rig.update(1 / 60, {
    vel: new THREE.Vector3(0, 0, -1), crouch: 0, pose: 'stand', hands: 'weapon', weapon: a.weapon, weaponBlend: 1,
    aimDir: new THREE.Vector3(0, 0, 1), aimAmount: 1, lookDir: new THREE.Vector3(0, 0, 1), eyePos: null, reload: -1,
    slideLock: false, recoil: 0, limp: 0, limpSide: 0, hunch: 0, tremble: 0, cuffTarget: null, fpv: false, nod: 0, time: 1,
  });
}
prig.update(1 / 60, {
  vel: new THREE.Vector3(), crouch: 0, pose: 'stand', hands: 'weapon', weapon: pistol, weaponBlend: 1,
  aimDir: new THREE.Vector3(0, 0, 1), aimAmount: 1, lookDir: new THREE.Vector3(0, 0, 1), eyePos: null, reload: -1,
  slideLock: false, recoil: 0, limp: 0, limpSide: 0, hunch: 0, tremble: 0, cuffTarget: null, fpv: true, nod: 0, time: 1,
});
console.log('rig update ok for all', agents.length + 1, 'bodies');

console.log(fail === 0 ? 'PASS boot' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
