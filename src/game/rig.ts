import * as THREE from 'three';
import { withEnv } from './materials';
import type { WeaponInstance } from './weapons';
import { clamp, damp, lerp, smooth, Rng } from './util';

type V3 = THREE.Vector3;
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);

export type Region = 'head' | 'torso' | 'armL' | 'armR' | 'legL' | 'legR';

export interface Look {
  kind: 'kbr' | 'agent' | 'crim' | 'civ' | 'coord' | 'player';
  skin: number;
  shirt: number;
  pants: number;
  sleeve?: number;
  vest?: number;
  helmet?: number;
  mask?: boolean;
  hair?: number;
  glove?: number;
  tie?: number;
  jacket?: number;
  shoe?: number;
}

const SKINS = [0xe0b49a, 0xc89474, 0xa8714f, 0x7d5238, 0xf0c8ae];

export function randomLook(kind: Look['kind'], rng: Rng): Look {
  const skin = rng.pick(SKINS);
  if (kind === 'kbr' || kind === 'player')
    return {
      kind,
      skin,
      shirt: kind === 'player' ? 0x3a454e : 0x2b3239,
      pants: 0x23282d,
      vest: kind === 'player' ? 0x2a3028 : 0x1a1e22,
      helmet: kind === 'player' ? 0x20262b : 0x252c32,
      glove: 0x121212,
      shoe: 0x0e0e0f,
    };
  /*
   * KBR field agent: no helmet, no plate carrier over the whole chest - a
   * shirt, trousers and a tactical vest thrown on top, sometimes an unbuttoned
   * jacket. Reads instantly as "different from the assault troops".
   */
  if (kind === 'agent')
    return {
      kind,
      skin,
      shirt: rng.pick([0xa9b4bc, 0xd6d2c6, 0x8d9aa6, 0xc0b8a4]),
      pants: rng.pick([0x2f3439, 0x3b3f44, 0x4a4640]),
      vest: rng.pick([0x23282c, 0x2c2f26, 0x1e2124]),
      jacket: rng.chance(0.55) ? rng.pick([0x33383c, 0x2a2e33, 0x3d3a33]) : undefined,
      hair: rng.pick([0x1a1512, 0x3a2a1c, 0x6a5a4a]),
      glove: 0x151515,
      shoe: 0x141414,
    };
  if (kind === 'crim')
    return {
      kind,
      skin,
      shirt: rng.pick([0x6b3a3a, 0x3d4a5c, 0x55584a, 0x2e2e30, 0x7a6a3a, 0x4a3f5a]),
      pants: rng.pick([0x3a4660, 0x2c2c2e, 0x4a4338, 0x30343a]),
      mask: rng.chance(0.75),
      hair: 0x1a1512,
      glove: rng.chance(0.4) ? 0x151515 : undefined,
      shoe: 0x1b1b1c,
    };
  if (kind === 'coord')
    return { kind, skin: 0xd9ae92, shirt: 0xe4e2dc, pants: 0x2b2c31, jacket: 0x5a4a3c, vest: 0x34343c, tie: 0x6a1e24, hair: 0x2a2018, shoe: 0x1a1412 };
  return {
    kind,
    skin,
    shirt: rng.pick([0xd8d8d2, 0x9fb4c9, 0xc9b79c, 0xb5a1a8, 0x8fa89a, 0xd1c4a0]),
    pants: rng.pick([0x3c3f45, 0x55504a, 0x2d3440, 0x6a6258]),
    hair: rng.pick([0x1a1512, 0x3a2a1c, 0x8a6a3a, 0x555050, 0xb0a090]),
    tie: rng.chance(0.3) ? 0x3a4a6a : undefined,
    shoe: 0x2a2420,
  };
}

export interface Intent {
  vel: V3;
  crouch: number;
  pose: 'stand' | 'kneel' | 'sit';
  hands: 'down' | 'up' | 'head' | 'behind' | 'tablet' | 'cuff' | 'weapon' | 'point';
  weapon: WeaponInstance | null;
  weaponBlend: number;
  aimDir: V3;
  aimAmount: number;
  lookDir: V3 | null;
  eyePos: V3 | null;
  reload: number;
  slideLock: boolean;
  recoil: number;
  limp: number;
  limpSide: number;
  hunch: number;
  tremble: number;
  cuffTarget: V3 | null;
  fpv: boolean;
  nod: number;
  time: number;
}
export function makeIntent(): Intent {
  return {
    vel: V(),
    crouch: 0,
    pose: 'stand',
    hands: 'down',
    weapon: null,
    weaponBlend: 0,
    aimDir: V(0, 0, 1),
    aimAmount: 0,
    lookDir: null,
    eyePos: null,
    reload: -1,
    slideLock: false,
    recoil: 0,
    limp: 0,
    limpSide: 0,
    hunch: 0,
    tremble: 0,
    cuffTarget: null,
    fpv: false,
    nod: 0,
    time: 0,
  };
}

export interface HitRegion {
  region: Region;
  part: string;
  bone: THREE.Object3D;
  a: V3;
  b: V3;
  r: number;
}

interface Arm {
  sh: THREE.Group;
  up: THREE.Group;
  lo: THREE.Group;
  hand: THREE.Group;
}
interface Leg {
  th: THREE.Group;
  sh: THREE.Group;
  ft: THREE.Group;
}

const fcache = new Map<string, THREE.MeshStandardMaterial>();
function fm(color: number, rough = 0.85, metal = 0, flat = true) {
  const key = `${color}|${rough}|${metal}|${flat}`;
  let m = fcache.get(key);
  if (!m) {
    m = withEnv(new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal, flatShading: flat }), 0.25);
    fcache.set(key, m);
  }
  return m;
}
const gcache = new Map<string, THREE.BufferGeometry>();
function cyl(rt: number, rb: number, h: number, seg = 6) {
  const k = `c${rt}|${rb}|${h}|${seg}`;
  let g = gcache.get(k);
  if (!g) {
    g = new THREE.CylinderGeometry(rt, rb, h, seg);
    g.translate(0, -h / 2, 0);
    gcache.set(k, g);
  }
  return g;
}
function bx(w: number, h: number, d: number) {
  const k = `b${w}|${h}|${d}`;
  let g = gcache.get(k);
  if (!g) {
    g = new THREE.BoxGeometry(w, h, d);
    gcache.set(k, g);
  }
  return g;
}
function sph(r: number, ws = 10, hs = 8) {
  const k = `s${r}|${ws}|${hs}`;
  let g = gcache.get(k);
  if (!g) {
    g = new THREE.SphereGeometry(r, ws, hs);
    gcache.set(k, g);
  }
  return g;
}
function mesh(g: THREE.BufferGeometry, m: THREE.Material, parent: THREE.Object3D, x = 0, y = 0, z = 0) {
  const me = new THREE.Mesh(g, m);
  me.position.set(x, y, z);
  me.castShadow = true;
  me.receiveShadow = true;
  parent.add(me);
  return me;
}

// ---------- IK ----------
const _S = V(),
  _D = V(),
  _B = V(),
  _E = V(),
  _H = V(),
  _N = V(),
  _End = V(),
  _X = V(),
  _Y = V(),
  _Z = V();
const _M = new THREE.Matrix4();
const _Q = new THREE.Quaternion();
const _PQ = new THREE.Quaternion();
/** hard ceiling on joint rotation, radians per second (see dampQ) */
const MAX_STEP = (900 * Math.PI) / 180;
/* joint-blend scratch: euler pair, two targets and the two socket copies */
const _E3 = new THREE.Euler();
const _QT = new THREE.Quaternion();
const _QT2 = new THREE.Quaternion();
const _QTU = new THREE.Quaternion();
const _QTL = new THREE.Quaternion();

function setAxes(obj: THREE.Object3D, down: V3, zHint: V3) {
  _Y.copy(down).negate();
  _Z.copy(zHint).addScaledVector(_Y, -zHint.dot(_Y));
  if (_Z.lengthSq() < 1e-8) _Z.set(0, 0, 1).addScaledVector(_Y, -_Y.z);
  _Z.normalize();
  _X.crossVectors(_Y, _Z);
  _M.makeBasis(_X, _Y, _Z);
  _Q.setFromRotationMatrix(_M);
  obj.parent!.getWorldQuaternion(_PQ);
  obj.quaternion.copy(_PQ.invert().multiply(_Q));
  obj.updateMatrixWorld(true);
}

/**
 * Smooth a joint toward its freshly computed pose.
 *
 * The procedural rig computes absolute local rotations every frame (torso lean,
 * look-at, IK sockets). Copying them straight in makes every state change - from
 * walk to aim, from standing to kneeling - snap in one frame, which is what
 * reads as "robotic". Rotating a small part of the way toward the target each
 * frame gives limbs that visibly blend instead, while keeping the pose exact
 * once the transition has finished (exp decay reaches the target in ~4/rate s).
 *
 * `rate` is per second; 20 is nearly instant, 8 is a soft limb settle.
 */
function dampQ(obj: THREE.Object3D, target: THREE.Quaternion, rate: number, dt: number) {
  const step = Math.max(0, Math.min(dt, 0.1));
  /*
   * Two limits act together: an exponential approach (fast at first, slow at
   * the end) and a hard angular speed cap. The cap is what stops a joint from
   * teleporting when the underlying pose changes by 90 deg in a single frame -
   * a strike, a snap aim, a pose switch. 900 deg/s keeps every realistic motion
   * (a punch swings a forearm at ~600-800 deg/s) inside the cap while a pose
   * switch spreads over two or three frames instead of one.
   */
  const ang = 2 * Math.acos(Math.min(1, Math.abs(obj.quaternion.dot(target))));
  if (ang < 1e-5) {
    obj.quaternion.copy(target);
    return;
  }
  const k = 1 - Math.exp(-rate * step);
  const a = Math.min(ang * k, MAX_STEP * step);
  obj.quaternion.slerp(target, a / ang);
}

function solve2(upper: THREE.Object3D, lower: THREE.Object3D, target: V3, pole: V3, l1: number, l2: number, flip: boolean) {
  upper.updateWorldMatrix(true, false);
  upper.getWorldPosition(_S);
  _D.subVectors(target, _S);
  const dist = clamp(_D.length(), 0.08, l1 + l2 - 0.002);
  _D.normalize();
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  _B.copy(pole).addScaledVector(_D, -pole.dot(_D));
  if (_B.lengthSq() < 1e-6) _B.set(0, 0, 1).addScaledVector(_D, -_D.z);
  _B.normalize();
  _E.copy(_S).addScaledVector(_D, a).addScaledVector(_B, h);
  _H.copy(_B);
  if (flip) _H.negate();
  _N.subVectors(_E, _S).normalize();
  setAxes(upper, _N, _H);
  _End.copy(_S).addScaledVector(_D, dist);
  _N.subVectors(_End, _E).normalize();
  setAxes(lower, _N, _H);
}

const kneelTh = [new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0, 0.07)), new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0, -0.07))];
const kneelSh = new THREE.Quaternion().setFromEuler(new THREE.Euler(1.45, 0, 0));
const kneelFt = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, 0, 0));
const sitTh = [new THREE.Quaternion().setFromEuler(new THREE.Euler(-1.45, 0, 0.14)), new THREE.Quaternion().setFromEuler(new THREE.Euler(-1.45, 0, -0.14))];
const sitSh = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.14, 0, 0));
const sitFt = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.15, 0, 0));

export class Rig {
  root = new THREE.Group();
  hips = new THREE.Group();
  spine = new THREE.Group();
  neck = new THREE.Group();
  head = new THREE.Group();
  arms: Arm[] = [];
  legs: Leg[] = [];
  regions: HitRegion[] = [];
  tablet: THREE.Group | null = null;
  spare: THREE.Mesh;
  phase = Math.random() * 6;
  private k = { kneel: 0, sit: 0, crouch: 0, hunch: 0, walk: 0, aim: 0 };

  constructor(public look: Look, holder: THREE.Object3D) {
    const L = look;
    const skin = fm(L.skin, 0.75);
    const shirt = fm(L.shirt, 0.9);
    const sleeve = fm(L.sleeve ?? L.jacket ?? L.shirt, 0.9);
    const pants = fm(L.pants, 0.9);
    const shoe = fm(L.shoe ?? 0x151515, 0.6);
    const kbr = L.kind === 'kbr' || L.kind === 'player';

    this.root.add(this.hips);
    this.hips.position.set(0, 0.97, 0);
    mesh(bx(0.34, 0.2, 0.2), pants, this.hips);
    if (kbr || L.kind === 'coord') {
      mesh(bx(0.355, 0.045, 0.215), fm(0x0c0c0d, 0.6), this.hips, 0, 0.075, 0);
      if (kbr) {
        mesh(bx(0.07, 0.11, 0.05), fm(0x16191c, 0.7), this.hips, 0.18, -0.02, 0.04); // holster/pouch
        mesh(bx(0.06, 0.09, 0.05), fm(0x16191c, 0.7), this.hips, -0.18, -0.02, 0.04);
      }
    }
    // spine / torso
    this.hips.add(this.spine);
    this.spine.position.set(0, 0.08, 0);
    mesh(bx(0.33, 0.15, 0.2), shirt, this.spine, 0, 0.04, 0);
    mesh(bx(0.4, 0.33, 0.23), L.jacket ? fm(L.jacket, 0.85) : shirt, this.spine, 0, 0.29, 0);
    if (L.vest) {
      const vm = fm(L.vest, 0.8);
      mesh(bx(0.44, 0.38, 0.27), vm, this.spine, 0, 0.27, 0);
      if (kbr) {
        mesh(bx(0.3, 0.22, 0.04), fm(0x0e1012, 0.5, 0.2), this.spine, 0, 0.3, 0.145);
        mesh(bx(0.3, 0.22, 0.04), fm(0x0e1012, 0.5, 0.2), this.spine, 0, 0.3, -0.145);
        for (let i = -1; i <= 1; i++) mesh(bx(0.08, 0.1, 0.05), fm(0x14171a, 0.7), this.spine, i * 0.1, 0.1, 0.15);
        mesh(bx(0.14, 0.035, 0.012), fm(0xe9e9e4, 0.5), this.spine, 0, 0.4, 0.148); // KBR tape
        mesh(bx(0.14, 0.035, 0.012), fm(0xe9e9e4, 0.5), this.spine, 0, 0.4, -0.148);
        mesh(bx(0.09, 0.07, 0.07), fm(0x1a1d20, 0.6), this.spine, 0.1, 0.46, -0.02); // collar
      }
    }
    if (L.tie) mesh(bx(0.035, 0.22, 0.012), fm(L.tie, 0.6), this.spine, 0, 0.3, 0.13);
    // neck + head
    this.spine.add(this.neck);
    this.neck.position.set(0, 0.45, 0);
    mesh(cyl(0.052, 0.058, 0.1), skin, this.neck, 0, 0.06, 0);
    this.neck.add(this.head);
    this.head.position.set(0, 0.07, 0);
    const hm = mesh(sph(0.1), L.mask ? fm(0x151515, 0.95) : skin, this.head, 0, 0.11, 0);
    hm.scale.set(0.95, 1.18, 1.05);
    if (L.mask) mesh(bx(0.13, 0.032, 0.02), skin, this.head, 0, 0.125, 0.098);
    if (!L.mask) {
      mesh(bx(0.03, 0.04, 0.03), skin, this.head, 0, 0.1, 0.11);
      mesh(bx(0.04, 0.01, 0.01), fm(0x222222), this.head, 0.04, 0.14, 0.1);
      mesh(bx(0.04, 0.01, 0.01), fm(0x222222), this.head, -0.04, 0.14, 0.1);
    }
    if (kbr) {
      const hel = mesh(new THREE.SphereGeometry(0.125, 10, 7, 0, Math.PI * 2, 0, Math.PI * 0.56), fm(L.helmet ?? 0x252c32, 0.5, 0.2), this.head, 0, 0.13, -0.005);
      hel.scale.set(1, 1.02, 1.1);
      mesh(bx(0.17, 0.045, 0.05), fm(0x0b0c0e, 0.2, 0.6), this.head, 0, 0.13, 0.115); // goggles
      mesh(bx(0.08, 0.06, 0.05), fm(0x111214, 0.6), this.head, 0, 0.09, 0.105);
      mesh(bx(0.05, 0.07, 0.09), fm(0x111214, 0.6), this.head, 0.115, 0.1, 0); // ear pro
      mesh(bx(0.05, 0.07, 0.09), fm(0x111214, 0.6), this.head, -0.115, 0.1, 0);
    } else if (L.hair && !L.mask) {
      const hr = mesh(new THREE.SphereGeometry(0.108, 9, 6, 0, Math.PI * 2, 0, Math.PI * 0.5), fm(L.hair, 0.9), this.head, 0, 0.125, -0.012);
      hr.scale.set(0.98, 1.1, 1.08);
    } else if (L.mask) {
      const cap = mesh(new THREE.SphereGeometry(0.112, 9, 6, 0, Math.PI * 2, 0, Math.PI * 0.45), fm(0x111111, 0.95), this.head, 0, 0.13, -0.006);
      cap.scale.set(0.98, 1.1, 1.08);
    }

    // arms
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1;
      const sh = new THREE.Group();
      sh.position.set(s * 0.245, 0.4, 0);
      this.spine.add(sh);
      mesh(sph(0.07, 8, 6), sleeve, sh);
      const up = new THREE.Group();
      sh.add(up);
      mesh(cyl(0.054, 0.047, 0.3), sleeve, up);
      const lo = new THREE.Group();
      lo.position.set(0, -0.3, 0);
      up.add(lo);
      const sk = L.kind === 'civ' || L.kind === 'coord';
      mesh(cyl(0.046, 0.038, 0.27), sk && L.kind === 'civ' ? skin : sleeve, lo);
      mesh(sph(0.046, 7, 5), sleeve, lo, 0, 0, 0);
      const hand = new THREE.Group();
      hand.position.set(0, -0.27, 0);
      lo.add(hand);
      mesh(bx(0.075, 0.095, 0.042), L.glove ? fm(L.glove, 0.6) : skin, hand, 0, -0.04, 0);
      this.arms.push({ sh, up, lo, hand });
    }
    // legs
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1;
      const th = new THREE.Group();
      th.position.set(s * 0.1, -0.07, 0);
      this.hips.add(th);
      mesh(cyl(0.088, 0.07, 0.45), pants, th);
      const sh = new THREE.Group();
      sh.position.set(0, -0.45, 0);
      th.add(sh);
      mesh(cyl(0.066, 0.053, 0.43), pants, sh);
      mesh(sph(0.066, 7, 5), pants, sh);
      if (kbr) mesh(bx(0.1, 0.11, 0.05), fm(0x0f1113, 0.7), sh, 0, -0.03, 0.06);
      const ft = new THREE.Group();
      ft.position.set(0, -0.43, 0);
      sh.add(ft);
      mesh(bx(0.095, 0.075, 0.25), shoe, ft, 0, -0.025, 0.06);
      this.legs.push({ th, sh, ft });
    }
    // tablet for coordinator
    if (L.kind === 'coord') {
      const t = new THREE.Group();
      mesh(bx(0.2, 0.28, 0.016), fm(0x15171a, 0.4, 0.4), t);
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.17, 0.24), new THREE.MeshBasicMaterial({ color: new THREE.Color(0x9fc4ff).multiplyScalar(1.1) }));
      scr.position.z = 0.0095;
      t.add(scr);
      t.position.set(0, -0.12, 0.05);
      this.arms[0].hand.add(t);
      this.tablet = t;
    }
    // spare magazine (reload anim)
    this.spare = new THREE.Mesh(bx(0.026, 0.1, 0.042), fm(0x0e0e0f, 0.5));
    this.spare.position.set(0, -0.05, 0.03);
    this.spare.visible = false;
    this.arms[0].hand.add(this.spare);

    // hit regions
    const R = (region: Region, part: string, bone: THREE.Object3D, a: V3, b: V3, r: number) => this.regions.push({ region, part, bone, a, b, r });
    R('head', 'head', this.head, V(0, 0.11, 0), V(0, 0.11, 0), 0.135);
    R('torso', 'chest', this.spine, V(0, 0.08, 0), V(0, 0.4, 0), 0.2);
    R('torso', 'pelvis', this.hips, V(0, -0.02, 0), V(0, 0.06, 0), 0.17);
    R('armL', 'uarmL', this.arms[0].up, V(), V(0, -0.3, 0), 0.07);
    R('armL', 'larmL', this.arms[0].lo, V(), V(0, -0.32, 0), 0.062);
    R('armR', 'uarmR', this.arms[1].up, V(), V(0, -0.3, 0), 0.07);
    R('armR', 'larmR', this.arms[1].lo, V(), V(0, -0.32, 0), 0.062);
    R('legL', 'thighL', this.legs[0].th, V(), V(0, -0.45, 0), 0.1);
    R('legL', 'shinL', this.legs[0].sh, V(), V(0, -0.45, 0), 0.078);
    R('legR', 'thighR', this.legs[1].th, V(), V(0, -0.45, 0), 0.1);
    R('legR', 'shinR', this.legs[1].sh, V(), V(0, -0.45, 0), 0.078);

    holder.add(this.root);
  }

  partBone(name: string): THREE.Object3D {
    switch (name) {
      case 'pelvis':
        return this.hips;
      case 'chest':
        return this.spine;
      case 'head':
        return this.head;
      case 'uarmL':
        return this.arms[0].up;
      case 'larmL':
        return this.arms[0].lo;
      case 'uarmR':
        return this.arms[1].up;
      case 'larmR':
        return this.arms[1].lo;
      case 'thighL':
        return this.legs[0].th;
      case 'shinL':
        return this.legs[0].sh;
      case 'thighR':
        return this.legs[1].th;
      default:
        return this.legs[1].sh;
    }
  }
  boneList(): THREE.Object3D[] {
    return ['pelvis', 'chest', 'head', 'uarmL', 'larmL', 'uarmR', 'larmR', 'thighL', 'shinL', 'thighR', 'shinR'].map((n) => this.partBone(n));
  }
  headWorld(out: V3) {
    return this.head.localToWorld(out.set(0, 0.11, 0));
  }

  private yv(x: number, y: number, z: number, out: V3): V3 {
    const yaw = this.root.rotation.y;
    const s = Math.sin(yaw);
    const c = Math.cos(yaw);
    return out.set(x * c + z * s, y, -x * s + z * c);
  }

  private tmp = [V(), V(), V(), V(), V(), V(), V(), V()];

  update(dt: number, it: Intent) {
    const root = this.root;
    const hips = this.hips;
    const spine = this.spine;
    const k = this.k;
    const yaw = root.rotation.y;
    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);
    const vx = it.vel.x;
    const vz = it.vel.z;
    const speed = Math.hypot(vx, vz);
    const lx = vx * cy - vz * sy;
    const lz = vx * sy + vz * cy;
    k.kneel = damp(k.kneel, it.pose === 'kneel' ? 1 : 0, 6, dt);
    k.sit = damp(k.sit, it.pose === 'sit' ? 1 : 0, 6, dt);
    k.crouch = damp(k.crouch, it.crouch, 10, dt);
    k.hunch = damp(k.hunch, it.hunch, 5, dt);
    k.walk = damp(k.walk, speed > 0.12 ? 1 : 0, 8, dt);
    k.aim = damp(k.aim, it.aimAmount, 16, dt);
    const stand = (1 - k.kneel) * (1 - k.sit);
    if (speed > 0.12) this.phase += (speed / 0.34) * dt;
    const t = it.time;
    const trem = it.tremble;

    // hips
    let hy = 0.97 - k.crouch * 0.4;
    hy = lerp(hy, 0.58, k.kneel);
    hy = lerp(hy, 0.14, k.sit);
    const bob = Math.cos(this.phase * 2) * 0.016 * k.walk * stand;
    const limpDip = it.limp * Math.max(0, -Math.sin(this.phase + (it.limpSide ? Math.PI : 0))) * 0.05 * k.walk;
    hips.position.set(Math.sin(this.phase) * 0.012 * k.walk, hy + bob - limpDip, 0);
    _E3.set(0, 0, Math.sin(this.phase) * 0.03 * k.walk * stand);
    _QT.setFromEuler(_E3);
    dampQ(hips, _QT, 14, dt);

    // aim vectors in local frame
    const aim = it.aimDir;
    const look = it.lookDir ?? (it.weapon && it.weaponBlend > 0.3 ? aim : null);
    let yawL = 0;
    let pitL = 0;
    if (look) {
      const ax = look.x * cy - look.z * sy;
      const az = look.x * sy + look.z * cy;
      yawL = Math.atan2(ax, az);
      pitL = Math.asin(clamp(look.y, -1, 1));
    }
    const armed = it.weapon && it.weaponBlend > 0.3 ? 1 : 0;
    const lean = k.crouch * 0.26 + k.hunch * 0.75 - k.sit * 0.28 + it.limp * 0.12;
    /*
     * Torso, neck and head are blended rather than assigned. The spine carries
     * most of the transitional weight (it is the joint between pelvis and
     * shoulders), the neck gets a softer, slightly delayed follow so a head turn
     * leads the shoulders instead of snapping with them - the usual cue that
     * separates a hand-animated look from a stiff one.
     */
    _E3.set(
      lean - pitL * (it.fpv ? 0.3 : 0.18) * armed + Math.sin(t * 1.4) * 0.006,
      clamp(yawL, -1.1, 1.1) * 0.45 * armed,
      it.limp * 0.08 * (it.limpSide ? 1 : -1) + Math.sin(t * 17) * 0.004 * trem,
    );
    _QT.setFromEuler(_E3);
    dampQ(spine, _QT, 16, dt);
    /*
     * The look rotation is split across neck and head the way a real neck
     * carries part of a turn: about 30 % at the neck, the rest at the head, so
     * the total gaze direction is unchanged while the two joints move together
     * instead of one rigid skull on a stick.
     */
    const headPitch = clamp(-pitL, -0.8, 0.9) - spine.rotation.x * 0.5 + Math.sin(it.nod * Math.PI) * 0.4 + k.hunch * 0.5 + Math.sin(t * 21) * 0.012 * trem;
    const headYaw = clamp(yawL, -1.2, 1.2) - spine.rotation.y;
    const headRoll = Math.sin(t * 19) * 0.01 * trem;
    _E3.set(headPitch * 0.3, headYaw * 0.3, headRoll * 0.4);
    _QT.setFromEuler(_E3);
    dampQ(this.neck, _QT, 10, dt);
    // the head takes the remainder, measured against the blended neck
    _E3.set(headPitch - this.neck.rotation.x, headYaw - this.neck.rotation.y, headRoll);
    _QT2.setFromEuler(_E3);
    dampQ(this.head, _QT2, 13, dt);
    this.head.visible = !it.fpv;
    this.neck.visible = !it.fpv;
    root.updateMatrixWorld(true);

    // ---- legs (IK walk + FK kneel/sit blend)
    const T = this.tmp;
    const dirx = speed > 0.05 ? lx / speed : 0;
    const dirz = speed > 0.05 ? lz / speed : 0;
    const fwdW = T[7].set(sy, 0, cy);
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1;
      const leg = this.legs[i];
      const ph = this.phase + (i ? Math.PI : 0);
      let amp = 0.34 * k.walk * (1 - k.crouch * 0.2);
      let lift = 0.13 * k.walk;
      if (it.limp > 0 && i === it.limpSide) {
        amp *= 1 - 0.55 * it.limp;
        lift *= 1 - 0.75 * it.limp;
      }
      const sw = Math.cos(ph);
      const fx = s * 0.105 + dirx * amp * sw;
      const fz = dirz * amp * sw;
      const fy = 0.06 + Math.max(0, -Math.sin(ph)) * lift;
      root.localToWorld(T[0].set(fx, fy, fz));
      T[1].copy(fwdW).addScaledVector(T[2].set(cy, 0, -sy), s * 0.12);
      solve2(leg.th, leg.sh, T[0], T[1], 0.45, 0.43, false);
      // foot orientation: flat to the ground
      leg.sh.updateWorldMatrix(true, false);
      leg.sh.getWorldQuaternion(_PQ);
      _Q.setFromAxisAngle(_X.set(0, 1, 0), yaw);
      _Q.multiply(new THREE.Quaternion().setFromAxisAngle(_Y.set(1, 0, 0), Math.max(0, -Math.sin(ph)) * 0.4 * k.walk));
      leg.ft.quaternion.copy(_PQ.invert().multiply(_Q));
      const wk = Math.max(k.kneel, k.sit);
      if (wk > 0.002) {
        const mix = k.sit / (k.kneel + k.sit + 1e-6);
        const qth = kneelTh[i].clone().slerp(sitTh[i], mix);
        const qsh = kneelSh.clone().slerp(sitSh, mix);
        const qft = kneelFt.clone().slerp(sitFt, mix);
        leg.th.quaternion.slerp(qth, wk);
        leg.sh.quaternion.slerp(qsh, wk);
        leg.ft.quaternion.slerp(qft, wk);
      }
    }
    root.updateMatrixWorld(true);

    // ---- weapon pose
    const w = it.weapon;
    const wb = w ? it.weaponBlend : 0;
    const shL = this.arms[0].sh.getWorldPosition(T[0]).clone();
    const shR = this.arms[1].sh.getWorldPosition(T[1]).clone();
    const hipsW = hips.getWorldPosition(T[2]).clone();
    const headW = this.head.getWorldPosition(T[3]).clone();
    let gripR: V3 | null = null;
    let gripL: V3 | null = null;
    let wdir = T[4].set(sy, 0, cy);
    if (w && wb > 0.02) {
      const def = w.def;
      const g = w.model.group;
      let a = clamp(k.aim, 0, 1);
      let roll = 0;
      const rl = it.reload;
      if (rl >= 0) {
        a = Math.min(a, 0.42);
        roll = -0.55 * Math.sin(clamp(rl / 0.85, 0, 1) * Math.PI);
      }
      const aimD = T[5].copy(aim).normalize();
      const low = new THREE.Vector3(sy * Math.cos(def.lowAngle), -Math.sin(def.lowAngle), cy * Math.cos(def.lowAngle));
      const dir = low.lerp(aimD, a).normalize();
      wdir = dir.clone();
      const shC = shL.clone().add(shR).multiplyScalar(0.5);
      const lowPos = shC.clone().addScaledVector(dir, def.reach).add(new THREE.Vector3(0, -0.13, 0));
      const eye = it.eyePos ?? headW.clone().add(new THREE.Vector3(0, 0.035, 0)).addScaledVector(fwdW, 0.08);
      const up = new THREE.Vector3(0, 1, 0).addScaledVector(aimD, -aimD.y).normalize();
      const aimPos = eye.clone().addScaledVector(aimD, def.eyeDist).addScaledVector(up, -def.eyeDrop);
      const pos = lowPos.lerp(aimPos, a);
      pos.addScaledVector(dir, -0.05 * it.recoil);
      const hipPos = hipsW.clone().add(this.yv(-0.17, -0.12, 0.08, new THREE.Vector3()));
      const bl = smooth(wb);
      pos.lerpVectors(hipPos, pos, bl);
      // basis
      const zA = dir.clone();
      const yA = new THREE.Vector3(0, 1, 0).addScaledVector(zA, -zA.y);
      if (yA.lengthSq() < 1e-6) yA.set(0, 0, -1);
      yA.normalize();
      const xA = new THREE.Vector3().crossVectors(yA, zA);
      const m4 = new THREE.Matrix4().makeBasis(xA, yA, zA);
      const q = new THREE.Quaternion().setFromRotationMatrix(m4);
      q.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.11 * it.recoil + (rl >= 0 ? 0.1 : 0), 0, roll)));
      g.position.copy(pos);
      g.quaternion.copy(q);
      g.visible = wb > 0.2;
      // slide + mag
      if (w.model.slide) w.model.slide.position.z = w.model.slideRest - Math.max(it.slideLock ? 0.034 : 0, 0.03 * it.recoil);
      w.model.mag.visible = rl < 0 || rl < 0.2 || rl > 0.78;
      this.spare.visible = rl > 0.42 && rl < 0.8;
      g.updateMatrixWorld(true);
      gripR = g.localToWorld(def.gripR.clone());
      gripL = g.localToWorld(def.gripL.clone());
      const fw = new THREE.Vector3(0, 0, 1).transformDirection(g.matrixWorld);
      gripR.addScaledVector(fw, -0.06);
      gripL.addScaledVector(fw, -0.06);
      if (rl >= 0) {
        const mw = g.localToWorld(new THREE.Vector3(0, -0.16, 0.0));
        const belt = hipsW.clone().add(this.yv(0.2, 0.04, 0.14, new THREE.Vector3()));
        const gl = gripL.clone();
        let tgt: V3;
        if (rl < 0.22) tgt = gl.lerp(mw, smooth(rl / 0.22));
        else if (rl < 0.5) tgt = mw.lerp(belt, smooth((rl - 0.22) / 0.28));
        else if (rl < 0.72) tgt = belt.lerp(mw, smooth((rl - 0.5) / 0.22));
        else if (rl < 0.85) tgt = mw;
        else tgt = mw.lerp(gl, smooth((rl - 0.85) / 0.15));
        gripL = tgt;
      }
    } else if (w) {
      w.model.group.visible = false;
      this.spare.visible = false;
    } else this.spare.visible = false;

    // ---- arms
    const mode = it.hands === 'weapon' ? 'down' : it.hands;
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1;
      const arm = this.arms[i];
      const sh = i === 0 ? shL : shR;
      const tgt = new THREE.Vector3();
      const pole = new THREE.Vector3();
      const sw = -Math.cos(this.phase + (i ? Math.PI : 0)) * 0.16 * k.walk * stand;
      switch (mode) {
        case 'up':
          tgt.copy(sh).add(this.yv(s * 0.11, 0.5, 0.1, T[6]));
          this.yv(s * 1, -0.5, 0, pole);
          break;
        case 'head':
          tgt.copy(headW).add(this.yv(s * 0.09, 0.06, 0.08, T[6]));
          this.yv(s * 1, 0.5, 0.1, pole);
          break;
        case 'behind':
          tgt.copy(hipsW).add(this.yv(s * 0.07, 0.1, -0.2, T[6]));
          this.yv(s * 1, 0, -0.3, pole);
          break;
        case 'tablet':
          tgt.copy(sh).add(this.yv(i === 0 ? 0.0 : -0.02, -0.33, 0.33, T[6]));
          this.yv(s * 0.8, -0.8, -0.2, pole);
          break;
        /*
         * Leading a civilian out: the right arm is thrown forward and slightly
         * across the body (the "this way" gesture), the left one stays low and
         * ready. It has to read at ten metres, so the arm is fully extended.
         */
        case 'point':
          if (i === 0) {
            tgt.copy(sh).add(this.yv(s * 0.1, 0.16, 0.52, T[6]));
            tgt.y += Math.sin(t * 3.2) * 0.05;
            this.yv(s * 0.6, -0.3, 0.4, pole);
          } else {
            tgt.copy(sh).add(this.yv(s * 0.05, -0.5, 0.06, T[6]));
            this.yv(s * 0.7, -0.5, -0.4, pole);
          }
          break;
        case 'cuff':
          tgt.copy(it.cuffTarget ?? sh).add(this.yv(s * 0.07, 0.0, 0, T[6]));
          tgt.y += Math.sin(t * 11 + i) * 0.015;
          this.yv(s * 0.8, -0.5, -0.5, pole);
          break;
        default:
          tgt.copy(sh).add(this.yv(s * 0.035, -0.55, sw, T[6]));
          this.yv(s * 0.7, -0.5, -0.6, pole);
      }
      if (wb > 0.02 && gripR && gripL) {
        const gtarget = i === 0 ? gripL : gripR;
        tgt.lerp(gtarget, smooth(wb));
        this.yv(s * 0.45, -1, -0.2, pole);
      }
      if (trem > 0) tgt.add(T[6].set(Math.sin(t * 23 + i * 2) * 0.012 * trem, Math.sin(t * 29 + i) * 0.012 * trem, Math.sin(t * 17) * 0.01 * trem));
      /*
       * Solve into scratch joints first, then slerp the real ones a fraction of
       * the way. The whole reach still lands exactly (the solved pose is the
       * target, and an exp decay converges on it), but the elbow and shoulder
       * now trail the hand for a few frames, which reads as muscle rather than
       * a two-bone robot arm. The lower bone follows harder than the upper so
       * the elbow bend leads slightly - anatomically the forearm snaps to the
       * new target first and the shoulder catches up.
       */
      _QTU.copy(arm.up.quaternion);
      _QTL.copy(arm.lo.quaternion);
      solve2(arm.up, arm.lo, tgt, pole, 0.3, 0.27, true);
      _QT.copy(arm.lo.quaternion);
      arm.lo.quaternion.copy(_QTL);
      dampQ(arm.lo, _QT, 40, dt);
      _QT2.copy(arm.up.quaternion);
      arm.up.quaternion.copy(_QTU);
      dampQ(arm.up, _QT2, 26, dt);
    }
    void wdir;
    root.updateMatrixWorld(true);
  }
}
