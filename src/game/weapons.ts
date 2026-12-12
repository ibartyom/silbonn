import * as THREE from 'three';
import { mat } from './materials';
import { flashTexture } from './textures';

export type WeaponKind = 'glock' | 'rifle' | 'smg' | 'carbine' | 'shotgun' | 'heavy' | 'sawed';

export interface WeaponDef {
  id: WeaponKind;
  mag: number;
  rate: number;
  eyeDist: number;
  eyeDrop: number;
  gripR: THREE.Vector3;
  gripL: THREE.Vector3;
  muzzle: THREE.Vector3;
  lowAngle: number;
  reach: number;
  twoHand: boolean;
  /** damage multiplier applied to every anatomical hit */
  power?: number;
  /** pellets per trigger pull (shotguns) */
  pellets?: number;
  /** extra spread in degrees added to the AI/player spread */
  spread?: number;
  /** short human name for the tactical UI */
  title?: string;
  /** true for full-auto weapons, used for audio / recoil cadence */
  auto?: boolean;
}

let flashTex: THREE.CanvasTexture | null = null;
let flashMat: THREE.MeshBasicMaterial | null = null;
function makeFlash() {
  if (!flashTex) {
    flashTex = flashTexture();
    flashMat = new THREE.MeshBasicMaterial({
      map: flashTex,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    flashMat.color.multiplyScalar(2.4);
  }
  const g = new THREE.Group();
  const geo = new THREE.PlaneGeometry(0.26, 0.12);
  geo.translate(0.1, 0, 0);
  const a = new THREE.Mesh(geo, flashMat!);
  a.rotation.y = -Math.PI / 2; // plane points along +z
  const b = a.clone();
  const bg = new THREE.Group();
  bg.rotation.z = Math.PI / 2;
  bg.add(b);
  g.add(a, bg);
  const c = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 0.14), flashMat!);
  g.add(c);
  g.visible = false;
  return g;
}

function box(w: number, h: number, d: number, m: THREE.Material, x: number, y: number, z: number, rx = 0) {
  const me = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
  me.position.set(x, y, z);
  me.rotation.x = rx;
  me.castShadow = true;
  return me;
}

export class WeaponModel {
  group = new THREE.Group();
  slide: THREE.Object3D | null = null;
  slideRest = 0;
  mag: THREE.Object3D = new THREE.Group();
  muzzle = new THREE.Object3D();
  flash: THREE.Object3D;
  constructor(public def: WeaponDef) {
    this.flash = makeFlash();
  }
}

export function buildGlock(tint = 0x1b1c1e): WeaponModel {
  const def: WeaponDef = {
    id: 'glock',
    mag: 17,
    rate: 0.13,
    eyeDist: 0.42,
    eyeDrop: 0.078,
    gripR: new THREE.Vector3(0, -0.045, -0.012),
    gripL: new THREE.Vector3(0.012, -0.078, 0.022),
    muzzle: new THREE.Vector3(0, 0.026, 0.18),
    lowAngle: 0.85,
    reach: 0.46,
    twoHand: true,
    power: 0.85,
    spread: 0.15,
    title: 'Glock-17',
  };
  const m = new WeaponModel(def);
  const metal = mat(tint, 0.34, 0.75, 0.5);
  const poly = mat(0x131415, 0.62, 0.05, 0.3);
  const slide = new THREE.Group();
  slide.add(box(0.03, 0.034, 0.19, metal, 0, 0.026, 0.075));
  slide.add(box(0.012, 0.012, 0.016, metal, 0, 0.024, 0.172));
  slide.add(box(0.005, 0.008, 0.008, mat(0xe8e8e8, 0.5), 0, 0.047, 0.16));
  slide.add(box(0.016, 0.008, 0.01, metal, 0, 0.047, 0.0));
  // serrations
  for (let i = 0; i < 4; i++) slide.add(box(0.032, 0.03, 0.003, poly, 0, 0.026, -0.005 + i * 0.008));
  m.slide = slide;
  m.slideRest = 0;
  m.group.add(slide);
  m.group.add(box(0.028, 0.02, 0.17, poly, 0, 0.0, 0.06));
  m.group.add(box(0.03, 0.098, 0.05, poly, 0, -0.054, -0.006, 0.2));
  m.group.add(box(0.02, 0.006, 0.05, poly, 0, -0.022, 0.05));
  m.group.add(box(0.02, 0.026, 0.005, poly, 0, -0.012, 0.074));
  const mag = new THREE.Group();
  mag.add(box(0.026, 0.1, 0.042, mat(0x0e0e0f, 0.5, 0.2), 0, -0.1, -0.026, 0.2));
  mag.add(box(0.03, 0.01, 0.048, poly, 0, -0.152, -0.036, 0.2));
  m.mag = mag;
  m.group.add(mag);
  m.muzzle.position.copy(def.muzzle);
  m.group.add(m.muzzle);
  m.flash.position.copy(def.muzzle);
  m.group.add(m.flash);
  return m;
}

export function buildRifle(kind: 'rifle' | 'smg' = 'rifle'): WeaponModel {
  const smg = kind === 'smg';
  const def: WeaponDef = {
    id: kind,
    mag: smg ? 25 : 30,
    rate: smg ? 0.1 : 0.12,
    eyeDist: 0.26,
    eyeDrop: smg ? 0.07 : 0.095,
    gripR: new THREE.Vector3(0, -0.055, -0.02),
    gripL: new THREE.Vector3(0, -0.035, smg ? 0.24 : 0.34),
    muzzle: new THREE.Vector3(0, 0.044, smg ? 0.5 : 0.68),
    lowAngle: 0.95,
    reach: 0.34,
    twoHand: true,
    power: smg ? 0.78 : 1,
    spread: smg ? 0.7 : 0,
    title: smg ? 'ПП «Вихрь»' : 'Винтовка КБР',
    auto: true,
  };
  const m = new WeaponModel(def);
  const metal = mat(0x1d1f22, 0.4, 0.7, 0.45);
  const poly = mat(smg ? 0x3a2c22 : 0x16181a, 0.6, 0.1, 0.3);
  m.group.add(box(0.05, 0.075, smg ? 0.34 : 0.42, metal, 0, 0.04, smg ? 0.1 : 0.12));
  m.group.add(box(0.056, 0.062, smg ? 0.18 : 0.26, poly, 0, 0.035, smg ? 0.32 : 0.36));
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, smg ? 0.2 : 0.3, 8), metal);
  bar.rotation.x = Math.PI / 2;
  bar.position.set(0, 0.046, smg ? 0.44 : 0.6);
  bar.castShadow = true;
  m.group.add(bar);
  m.group.add(box(0.04, 0.085, 0.24, poly, 0, 0.0, -0.2));
  m.group.add(box(0.034, 0.09, 0.042, poly, 0, -0.06, -0.025, 0.25));
  if (!smg) m.group.add(box(0.04, 0.05, 0.11, mat(0x0c0c0d, 0.4, 0.5), 0, 0.103, 0.1));
  else m.group.add(box(0.012, 0.016, 0.01, metal, 0, 0.088, 0.4));
  const mag = new THREE.Group();
  mag.add(box(0.034, 0.15, 0.05, mat(0x0e0f10, 0.5, 0.2), 0, -0.1, 0.13, 0.12));
  m.mag = mag;
  m.group.add(mag);
  m.muzzle.position.copy(def.muzzle);
  m.group.add(m.muzzle);
  m.flash.position.copy(def.muzzle);
  m.group.add(m.flash);
  return m;
}

export function buildCarbine(): WeaponModel {
  const def: WeaponDef = {
    id: 'carbine',
    mag: 20,
    rate: 0.115,
    eyeDist: 0.25,
    eyeDrop: 0.095,
    gripR: new THREE.Vector3(0, -0.055, -0.02),
    gripL: new THREE.Vector3(0, -0.035, 0.3),
    muzzle: new THREE.Vector3(0, 0.048, 0.6),
    lowAngle: 0.95,
    reach: 0.32,
    twoHand: true,
    power: 1.25,
    spread: -0.4,
    title: 'Карабин 5.56',
    auto: true,
  };
  const m = new WeaponModel(def);
  const metal = mat(0x22252a, 0.38, 0.72, 0.45);
  const poly = mat(0x2d3226, 0.62, 0.08, 0.3);
  m.group.add(box(0.048, 0.072, 0.38, metal, 0, 0.042, 0.1));
  m.group.add(box(0.052, 0.058, 0.22, poly, 0, 0.038, 0.33));
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.0095, 0.0095, 0.26, 8), metal);
  bar.rotation.x = Math.PI / 2;
  bar.position.set(0, 0.048, 0.53);
  bar.castShadow = true;
  m.group.add(bar);
  m.group.add(box(0.038, 0.082, 0.22, poly, 0, 0.004, -0.19));
  m.group.add(box(0.032, 0.088, 0.04, poly, 0, -0.058, -0.025, 0.25));
  m.group.add(box(0.034, 0.046, 0.12, mat(0x0c0c0d, 0.4, 0.5), 0, 0.1, 0.07));
  m.group.add(box(0.024, 0.024, 0.1, metal, 0.0, 0.042, -0.31));
  const mag = new THREE.Group();
  mag.add(box(0.03, 0.14, 0.048, mat(0x0e0f10, 0.5, 0.2), 0, -0.09, 0.09, 0.16));
  m.mag = mag;
  m.group.add(mag);
  m.muzzle.position.copy(def.muzzle);
  m.group.add(m.muzzle);
  m.flash.position.copy(def.muzzle);
  m.group.add(m.flash);
  return m;
}

export function buildShotgun(sawed = false): WeaponModel {
  const def: WeaponDef = {
    id: sawed ? 'sawed' : 'shotgun',
    mag: sawed ? 2 : 6,
    rate: sawed ? 0.85 : 0.78,
    eyeDist: 0.3,
    eyeDrop: 0.085,
    gripR: new THREE.Vector3(0, -0.05, -0.02),
    gripL: new THREE.Vector3(0, -0.03, sawed ? 0.18 : 0.34),
    muzzle: new THREE.Vector3(0, 0.05, sawed ? 0.44 : 0.82),
    lowAngle: 0.95,
    reach: 0.3,
    twoHand: true,
    power: sawed ? 1.15 : 1.05,
    pellets: sawed ? 7 : 9,
    spread: 5.2,
    title: sawed ? 'Обрез 12к' : 'Дробовик 12к',
    auto: false,
  };
  const m = new WeaponModel(def);
  const wood = mat(0x5a3d24, 0.78, 0.02, 0.35);
  const metal = mat(0x1e2024, 0.42, 0.7, 0.45);
  m.group.add(box(0.05, 0.062, sawed ? 0.5 : 1.04, metal, 0, 0.045, sawed ? 0.14 : 0.3));
  const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.017, sawed ? 0.42 : 0.84, 8), metal);
  tube.rotation.x = Math.PI / 2;
  tube.position.set(0, 0.02, sawed ? 0.16 : 0.26);
  tube.castShadow = true;
  m.group.add(tube);
  m.group.add(box(0.056, 0.09, sawed ? 0.2 : 0.32, wood, 0, -0.012, sawed ? -0.15 : -0.26));
  m.group.add(box(0.034, 0.09, 0.042, wood, 0, -0.055, -0.06, 0.25));
  m.group.add(box(0.04, 0.05, 0.1, wood, 0, 0.05, sawed ? 0.06 : 0.12));
  m.muzzle.position.copy(def.muzzle);
  m.group.add(m.muzzle);
  m.flash.position.copy(def.muzzle);
  m.group.add(m.flash);
  return m;
}

export function buildHeavy(tint = 0x232528): WeaponModel {
  const def: WeaponDef = {
    id: 'heavy',
    mag: 12,
    rate: 0.19,
    eyeDist: 0.4,
    eyeDrop: 0.08,
    gripR: new THREE.Vector3(0, -0.05, -0.012),
    gripL: new THREE.Vector3(0.012, -0.085, 0.02),
    muzzle: new THREE.Vector3(0, 0.034, 0.2),
    lowAngle: 0.85,
    reach: 0.44,
    twoHand: true,
    power: 1.7,
    spread: 0.6,
    title: 'Тяжёлый пистолет .45',
    auto: false,
  };
  const m = new WeaponModel(def);
  const metal = mat(tint, 0.3, 0.8, 0.5);
  const poly = mat(0x151618, 0.6, 0.05, 0.3);
  const slide = new THREE.Group();
  slide.add(box(0.034, 0.04, 0.21, metal, 0, 0.03, 0.08));
  slide.add(box(0.013, 0.013, 0.02, metal, 0, 0.028, 0.19));
  slide.add(box(0.005, 0.009, 0.009, mat(0xe8e8e8, 0.5), 0, 0.053, 0.178));
  m.slide = slide;
  m.slideRest = 0;
  m.group.add(slide);
  m.group.add(box(0.032, 0.024, 0.19, poly, 0, 0.0, 0.07));
  m.group.add(box(0.034, 0.11, 0.056, poly, 0, -0.062, -0.008, 0.2));
  m.group.add(box(0.03, 0.02, 0.06, poly, 0, -0.03, 0.06));
  const mag = new THREE.Group();
  mag.add(box(0.028, 0.11, 0.046, mat(0x0e0e0f, 0.5, 0.2), 0, -0.11, -0.028, 0.2));
  m.mag = mag;
  m.group.add(mag);
  m.muzzle.position.copy(def.muzzle);
  m.group.add(m.muzzle);
  m.flash.position.copy(def.muzzle);
  m.group.add(m.flash);
  return m;
}

/** human-readable label of a weapon kind, used by the loadout UI and HUD */
export const WEAPON_NAMES: Record<WeaponKind, string> = {
  glock: 'Glock-17',
  rifle: 'Винтовка КБР',
  smg: 'ПП «Вихрь»',
  carbine: 'Карабин 5.56',
  shotgun: 'Дробовик 12к',
  heavy: 'Тяжёлый пистолет .45',
  sawed: 'Обрез 12к',
};

export function buildWeapon(kind: WeaponKind, tint?: number): WeaponModel {
  switch (kind) {
    case 'glock':
      return buildGlock(tint);
    case 'rifle':
      return buildRifle('rifle');
    case 'smg':
      return buildRifle('smg');
    case 'carbine':
      return buildCarbine();
    case 'shotgun':
      return buildShotgun(false);
    case 'sawed':
      return buildShotgun(true);
    default:
      return buildHeavy(tint);
  }
}

export class WeaponInstance {
  model: WeaponModel;
  ammo: number;
  cd = 0;
  recoil = 0;
  /** sustained-fire bloom, decays while the trigger is released */
  recoilAcc = 0;
  reload = -1;
  flashT = 0;
  constructor(public kind: WeaponKind, tint?: number) {
    this.model = buildWeapon(kind, tint);
    this.ammo = this.model.def.mag;
  }
  get def() {
    return this.model.def;
  }
}
