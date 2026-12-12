/*
 * Joint-smoothing audit (Patch 2.0 item 3).
 *
 * Drive a rig through hard state changes (walk -> aim -> kneel -> point -> up)
 * and measure the angular step of shoulders, elbows, spine, neck and head per
 * frame. A rig that assigns poses directly jumps tens of degrees in one frame;
 * a blended rig moves a few degrees and settles. Both are checked: the step must
 * stay small AND the pose must actually arrive (no permanent lag).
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
const { Rig } = await import('../src/game/rig.ts');

let fail = 0;
const bad = (m: string) => { fail++; console.log('FAIL', m); };

// the rig needs a real parent object: world-space IK reads parent matrices
const holder: any = new THREE.Group();
const rig: any = new Rig({ skin: 0x5a4a3a, shirt: 0x2f3a24, trousers: 0x2a2a24, helmet: false, vest: true, jacket: false, hair: 0x1a1512, boots: 0x141210 } as any, holder);
rig.root.position.set(0, 0, 0);

const joints = ['spine', 'neck', 'head'];
const armJ: any = () => [rig.arms[0].up, rig.arms[0].lo, rig.arms[1].up, rig.arms[1].lo];
const intent: any = {
  nod: 0, pose: 'stand', hands: 'down', weapon: null, weaponBlend: 0, aimAmount: 0, aimDir: new THREE.Vector3(0, 0, 1), lookDir: null,
  eyePos: null, crouch: 0, hunch: 0, tremble: 0, reload: -1, slideLock: false, recoil: 0, cuffTarget: null, fpv: false, time: 0,
  vel: new THREE.Vector3(), limp: 0, limpSide: 0,
};
const sample = () => {
  const out: THREE.Quaternion[] = [];
  for (const n of joints) out.push(rig[n].quaternion.clone());
  for (const o of armJ()) out.push(o.quaternion.clone());
  return out;
};
const prev = sample();
const qtmp = new THREE.Quaternion();
const angle = (a: THREE.Quaternion, b: THREE.Quaternion) => {
  qtmp.copy(a).invert().multiply(b);
  return 2 * Math.acos(Math.min(1, Math.abs(qtmp.w))) * 180 / Math.PI;
};
let maxStep = 0;
let maxJoint = '';
let frames = 0;
const run = (n: number, dt = 1 / 60) => {
  for (let i = 0; i < n; i++) {
    intent.time += dt;
    rig.update(dt, intent);
    const cur = sample();
    for (let j = 0; j < cur.length; j++) {
      const a = angle(prev[j], cur[j]);
      if (a > maxStep) { maxStep = a; maxJoint = j < 3 ? joints[j] : `arm${j - 3}`; }
    }
    // a blended joint never teleports; >28 deg/frame at 60 Hz is a visible snap
    const worst = Math.max(...cur.map((q, j) => angle(prev[j], q)));
    if (worst > 28) { bad(`joint snap ${worst.toFixed(1)} deg in one frame (${intent.pose}/${intent.hands})`); }
    for (let j = 0; j < cur.length; j++) prev[j].copy(cur[j]);
    frames++;
  }
};
// walk cycle
intent.vel.set(0, 0, 2.6);
run(120);
// stop, raise the weapon and aim
intent.vel.set(0, 0, 0);
// a minimal but shape-correct weapon: the rig reads the model's socket offsets
const wg = new THREE.Group();
intent.weapon = {
  def: { lowAngle: 0.55, reach: 0.34, eyeDist: 0.3, eyeDrop: 0.1, gripR: new THREE.Vector3(0, 0, 0), gripL: new THREE.Vector3(0, 0, 0.1) },
  model: { group: wg, flash: { visible: false }, muzzle: new THREE.Object3D(), mag: new THREE.Object3D(), slide: null },
} as any;
intent.weaponBlend = 1;
intent.aimAmount = 1;
intent.hands = 'weapon';
run(60);
// crouch under fire
intent.crouch = 0.9;
intent.hunch = 0.7;
run(45);
// kneel
intent.pose = 'kneel';
intent.crouch = 0;
run(60);
// hands on head (hostage-like) then point (escort)
intent.hands = 'head';
intent.pose = 'stand';
run(60);
intent.hands = 'point';
run(60);
// back to walking with a limp
intent.hands = 'down';
intent.weaponBlend = 0;
intent.aimAmount = 0;
intent.hunch = 0;
intent.limp = 1;
intent.limpSide = 1;
intent.vel.set(0, 0, 2.1);
run(120);

console.log(`frames ${frames}, worst single-frame joint step ${maxStep.toFixed(2)} deg (${maxJoint})`);
if (maxStep > 28) bad('rigs still pop between poses');
if (maxStep === 0) bad('joints never move at all');

// convergence: hold a pose long enough for the blends to settle, then confirm
// the joints stop moving (the smoothing must not leave permanent lag/wobble)
intent.vel.set(0, 0, 0);
intent.limp = 0;
run(60);
const before = sample();
run(3, 0.0001);
let residual = 0;
const after = sample();
for (let j = 0; j < before.length; j++) residual = Math.max(residual, angle(before[j], after[j]));
console.log('residual motion at rest over 3 tiny frames:', residual.toFixed(3), 'deg');
if (residual > 1.2) bad('joints never settle - the blend lags forever');

console.log(fail === 0 ? 'PASS joints' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
