import * as THREE from 'three';
import type { Settings } from './store';
import { Rng, clamp, type Box } from './util';
import { NavGrid } from './nav';
import { mat, getEnv, withEnv } from './materials';
import { makeAsphalt, makePavement, makeGrain, makeBrick, makeFacade, textTexture, glowTexture } from './textures';
import { SUN_DIR } from './engine';

type V3 = THREE.Vector3;

export interface Room {
  index: number;
  type: 'office' | 'storage' | 'living' | 'corridor';
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  center: V3;
  door: V3 | null;
  doorOut: V3;
  doorIn: V3;
  doors: { x: number; z: number; nx: number; nz: number }[];
  sweep: V3[];
  cleared: boolean;
  area: number;
}
export interface Entrance {
  id: string;
  door: V3;
  out: V3;
  inn: V3;
  dir: V3;
  room: number;
}

const WALL_H = 3.0;
const EXT_T = 0.35;
const INT_T = 0.2;
const DOOR_W = 1.5;
const DOOR_H = 2.15;

function tiledBox(w: number, h: number, d: number, tile = 2) {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.attributes.uv as THREE.BufferAttribute;
  const dims = [
    [d, h],
    [d, h],
    [w, d],
    [w, d],
    [w, h],
    [w, h],
  ];
  for (let f = 0; f < 6; f++)
    for (let i = 0; i < 4; i++) {
      const idx = f * 4 + i;
      uv.setXY(idx, (uv.getX(idx) * dims[f][0]) / tile, (uv.getY(idx) * dims[f][1]) / tile);
    }
  return g;
}

interface Prop {
  g: THREE.Group;
  w: number;
  d: number;
  h: number;
}

export class World {
  group = new THREE.Group();
  colliders: Box[] = [];
  rooms: Room[] = [];
  entrances: Entrance[] = [];
  nav!: NavGrid;
  W = 0;
  D = 0;
  hx = 0;
  hz = 0;
  area = 0;
  roomCount = 0;
  buildingName = '';
  spawn = new THREE.Vector3();
  coordPos = new THREE.Vector3();
  evac = new THREE.Vector3();
  menuFocus = new THREE.Vector3();
  intLights: THREE.PointLight[] = [];
  lamps: { pos: V3; color: number }[] = [];
  private police: { bars: THREE.MeshBasicMaterial[]; light: THREE.PointLight; phase: number }[] = [];
  private dust!: THREE.Points;
  private dustBase!: Float32Array;
  private rng: Rng;
  private tex: Record<string, THREE.Texture> = {};
  private wallMats = new Map<string, THREE.MeshStandardMaterial>();
  private propBoxes: Box[] = [];

  constructor(private settings: Settings, seed: number) {
    this.rng = new Rng(seed);
    this.tex.grain = makeGrain(0xffffff, 256, 0.18);
    this.tex.brick = makeBrick();
    const [W, D] = [
      [26, 16],
      [34, 20],
      [44, 24],
    ][settings.size];
    this.W = W;
    this.D = D;
    this.hx = W / 2;
    this.hz = D / 2;
    this.area = W * D;
    this.buildStreet();
    this.buildBuilding();
    this.buildDecor();
    this.buildNav();
    this.buildLights();
  }

  // ---------- helpers ----------
  private addCollider(minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number, kind: Box['kind'], cover: boolean) {
    const b: Box = { minX, maxX, minY, maxY, minZ, maxZ, kind, cover };
    this.colliders.push(b);
    return b;
  }

  private wallMat(color: number, brick = false) {
    const key = `${color}|${brick}`;
    let m = this.wallMats.get(key);
    if (!m) {
      m = withEnv(new THREE.MeshStandardMaterial({ color, map: brick ? (this.tex.brick as THREE.Texture) : (this.tex.grain as THREE.Texture), roughness: brick ? 0.88 : 0.93 }), 0.12);
      this.wallMats.set(key, m);
    }
    return m;
  }

  private box(cx: number, cy: number, cz: number, w: number, h: number, d: number, m: THREE.Material, tile = 2) {
    const me = new THREE.Mesh(tiledBox(w, h, d, tile), m);
    me.position.set(cx, cy, cz);
    me.castShadow = true;
    me.receiveShadow = true;
    this.group.add(me);
    return me;
  }

  // ---------- street ----------
  private buildStreet() {
    const { hz, hx } = this;
    const env = getEnv();
    const asph = makeAsphalt(512, 0.6);
    asph.map.repeat.set(36, 36);
    asph.rough.repeat.set(36, 36);
    const gm = new THREE.MeshPhysicalMaterial({
      map: asph.map,
      roughnessMap: asph.rough,
      roughness: 1,
      metalness: 0,
      clearcoat: 0.3,
      clearcoatRoughness: 0.25,
      envMap: env,
      envMapIntensity: 1.25,
    });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), gm);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.group.add(ground);

    const pav = makePavement(512);
    const pm = (w: number, d: number) => {
      const map = pav.map.clone();
      const rough = pav.rough.clone();
      map.needsUpdate = rough.needsUpdate = true;
      map.repeat.set(w / 4, d / 4);
      rough.repeat.set(w / 4, d / 4);
      return new THREE.MeshPhysicalMaterial({ map, roughnessMap: rough, roughness: 1, clearcoat: 0.15, clearcoatRoughness: 0.3, envMap: env, envMapIntensity: 0.8 });
    };
    const slab = (x0: number, x1: number, z0: number, z1: number, y = 0.012) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, z1 - z0), pm(x1 - x0, z1 - z0));
      m.rotation.x = -Math.PI / 2;
      m.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
      m.receiveShadow = true;
      this.group.add(m);
    };
    slab(-70, 70, hz, hz + 9.5); // front plaza
    slab(-hx - 5, hx + 5, -hz - 5, hz, 0.012);
    slab(-70, 70, hz + 21.5, hz + 26); // far sidewalk
    slab(-70, 70, -hz - 12, -hz - 5);
    // lane markings
    const lineM = new THREE.MeshStandardMaterial({ color: 0xcfcab8, roughness: 0.6, envMap: env, envMapIntensity: 0.5 });
    for (let x = -68; x < 68; x += 6) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.16), lineM);
      l.rotation.x = -Math.PI / 2;
      l.position.set(x, 0.014, hz + 16);
      this.group.add(l);
    }
    for (const zz of [hz + 11.2, hz + 21]) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(140, 0.14), lineM);
      l.rotation.x = -Math.PI / 2;
      l.position.set(0, 0.014, zz);
      this.group.add(l);
    }
    // crosswalk
    for (let i = -4; i <= 4; i++) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 8.6), lineM);
      l.rotation.x = -Math.PI / 2;
      l.position.set(hx + 8 + i * 0.9, 0.014, hz + 16.1);
      this.group.add(l);
    }
    // street lamps
    const glowTex = glowTexture();
    for (let x = -49; x <= 49; x += 14) this.addLamp(x, hz + 23.5, glowTex);
    for (let x = -49; x <= 49; x += 14) this.addLamp(x, hz + 9, glowTex, Math.PI);
    // vehicles
    const truck = this.makeTruck();
    truck.position.set(-10.5, 0, hz + 28.5);
    truck.rotation.y = Math.PI / 2;
    this.group.add(truck);
    this.addCollider(-13.4, -7.6, 0, 3, hz + 28.5 - 3.0, hz + 28.5 + 3.0, 'vehicle', true);
    // truck footprint rotated: length along x
    this.colliders[this.colliders.length - 1].minX = -10.5 - 3.1;
    this.colliders[this.colliders.length - 1].maxX = -10.5 + 3.1;
    this.colliders[this.colliders.length - 1].minZ = hz + 28.5 - 1.35;
    this.colliders[this.colliders.length - 1].maxZ = hz + 28.5 + 1.35;
    const car1 = this.makeCar(0x0f1b2e, true);
    car1.position.set(8, 0, hz + 28);
    car1.rotation.y = Math.PI / 2;
    this.group.add(car1);
    this.addCollider(8 - 2.2, 8 + 2.2, 0, 1.6, hz + 28 - 1.0, hz + 28 + 1.0, 'vehicle', true);
    const car2 = this.makeCar(0x0f1b2e, true);
    car2.position.set(14, 0, hz + 31.5);
    car2.rotation.y = Math.PI / 2;
    this.group.add(car2);
    this.addCollider(14 - 2.2, 14 + 2.2, 0, 1.6, hz + 31.5 - 1.0, hz + 31.5 + 1.0, 'vehicle', true);
    const civ = [0x6e1c1c, 0x2d4a3a, 0x9a9a98, 0x33384a, 0x7a6a40];
    const spots: [number, number, number][] = [
      [-34, hz + 13.5, Math.PI / 2],
      [-22, hz + 18.5, -Math.PI / 2],
      [26, hz + 13.5, Math.PI / 2],
      [38, hz + 18.5, -Math.PI / 2],
      [-40, hz + 29, Math.PI / 2],
    ];
    spots.forEach(([x, z, r], i) => {
      const c = this.makeCar(civ[i % civ.length], false);
      c.position.set(x, 0, z);
      c.rotation.y = r;
      this.group.add(c);
      this.addCollider(x - 2.2, x + 2.2, 0, 1.6, z - 1.0, z + 1.0, 'vehicle', true);
    });
    // barriers & cover outside
    const barrier = (x: number, z: number, rot = 0) => {
      const w = rot ? 0.55 : 2.4;
      const d = rot ? 2.4 : 0.55;
      const g = new THREE.Group();
      const m = mat(0x8c8a84, 0.92, 0, 0.15);
      const b1 = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.5, 0.55), m);
      b1.position.y = 0.25;
      const b2 = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.4, 0.3), m);
      b2.position.y = 0.7;
      b1.castShadow = b2.castShadow = b1.receiveShadow = b2.receiveShadow = true;
      g.add(b1, b2);
      g.position.set(x, 0, z);
      g.rotation.y = rot ? Math.PI / 2 : 0;
      this.group.add(g);
      this.addCollider(x - w / 2, x + w / 2, 0, 0.9, z - d / 2, z + d / 2, 'barrier', true);
    };
    barrier(-9, hz + 5.5);
    barrier(-5.5, hz + 5.5);
    barrier(9, hz + 6.5);
    barrier(12.6, hz + 6.5);
    barrier(0, hz + 11.5);
    barrier(-18, hz + 3.5, 1);
    barrier(-3, hz + 33.5);
    for (const [x, z] of [
      [-2, hz + 7.5],
      [4, hz + 4.5],
      [-14, hz + 7],
    ]) {
      const s = 1;
      const m = this.box(x, 0.5 * s, z, 1, 1, 1, mat(0x8a6c46, 0.85, 0, 0.1));
      m.rotation.y = 0.3;
      this.addCollider(x - 0.55, x + 0.55, 0, 1, z - 0.55, z + 0.55, 'prop', true);
    }
    this.spawn.set(0, 0, hz + 30);
    this.coordPos.set(-4.6, 0, hz + 27.2);
    this.evac.set(1.5, 0, hz + 26);
    this.menuFocus.set(4, 0, hz + 28);
  }

  private addLamp(x: number, z: number, glowTex: THREE.Texture, rot = 0) {
    const g = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.1, 7.5, 8), mat(0x25282c, 0.5, 0.7, 0.4));
    pole.position.y = 3.75;
    pole.castShadow = true;
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 1.6), mat(0x25282c, 0.5, 0.7, 0.4));
    arm.position.set(0, 7.45, 0.7);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.1, 0.8), mat(0x1a1c1f, 0.5, 0.5, 0.3));
    head.position.set(0, 7.4, 1.3);
    const bulb = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.03, 0.65), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffc477).multiplyScalar(4) }));
    bulb.position.set(0, 7.34, 1.3);
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xffb860, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
    halo.scale.set(3.6, 3.6, 1);
    halo.position.set(0, 7.2, 1.3);
    g.add(pole, arm, head, bulb, halo);
    g.position.set(x, 0, z);
    g.rotation.y = rot;
    this.group.add(g);
    this.addCollider(x - 0.12, x + 0.12, 0, 7, z - 0.12, z + 0.12, 'prop', false);
    this.lamps.push({ pos: new THREE.Vector3(x + Math.sin(rot) * 1.3, 7.1, z + Math.cos(rot) * 1.3), color: 0xffb868 });
  }

  private makeCar(color: number, police: boolean) {
    const g = new THREE.Group();
    const body = mat(color, 0.35, 0.6, 0.9);
    const glass = mat(0x0b1118, 0.06, 0.8, 1.4);
    const tire = mat(0x0d0d0e, 0.9, 0, 0.1);
    const add = (geo: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number) => {
      const me = new THREE.Mesh(geo, m);
      me.position.set(x, y, z);
      me.castShadow = true;
      me.receiveShadow = true;
      g.add(me);
      return me;
    };
    add(new THREE.BoxGeometry(1.85, 0.62, 4.4), body, 0, 0.58, 0);
    add(new THREE.BoxGeometry(1.7, 0.5, 2.1), glass, 0, 1.12, -0.25);
    add(new THREE.BoxGeometry(1.74, 0.06, 1.9), body, 0, 1.4, -0.25);
    add(new THREE.BoxGeometry(1.8, 0.12, 0.8), body, 0, 0.92, 1.5);
    for (const sx of [-1, 1])
      for (const sz of [-1, 1]) {
        const w = add(new THREE.CylinderGeometry(0.34, 0.34, 0.24, 14), tire, sx * 0.93, 0.34, sz * 1.38);
        w.rotation.z = Math.PI / 2;
      }
    const hl = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff0d0).multiplyScalar(3) });
    const tl = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff2010).multiplyScalar(1.6) });
    for (const sx of [-1, 1]) {
      add(new THREE.BoxGeometry(0.4, 0.14, 0.05), hl, sx * 0.62, 0.7, 2.2);
      add(new THREE.BoxGeometry(0.4, 0.12, 0.05), tl, sx * 0.62, 0.74, -2.2);
    }
    if (police) {
      const white = mat(0xe9eaeb, 0.4, 0.3, 0.8);
      for (const sx of [-1, 1]) add(new THREE.BoxGeometry(0.02, 0.5, 1.9), white, sx * 0.93, 0.62, -0.1);
      const red = new THREE.MeshBasicMaterial({ color: 0xff1a1a });
      const blue = new THREE.MeshBasicMaterial({ color: 0x1a50ff });
      add(new THREE.BoxGeometry(0.6, 0.12, 0.22), red, 0.3, 1.5, -0.25);
      add(new THREE.BoxGeometry(0.6, 0.12, 0.22), blue, -0.3, 1.5, -0.25);
      const label = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 0.35), new THREE.MeshBasicMaterial({ map: textTexture('КБР', '#f2f2f2', 256, 64, '700 52px Arial'), transparent: true }));
      for (const sx of [-1, 1]) {
        const l = label.clone();
        l.position.set(sx * 0.945, 0.7, -0.1);
        l.rotation.y = sx * Math.PI / 2;
        g.add(l);
      }
      const light = new THREE.PointLight(0xff2020, 0, 22, 2);
      light.position.set(0, 2.1, -0.25);
      g.add(light);
      this.police.push({ bars: [red, blue], light, phase: Math.random() * 3 });
    }
    return g;
  }

  private makeTruck() {
    const g = new THREE.Group();
    const body = mat(0x2a322d, 0.55, 0.5, 0.7);
    const dark = mat(0x121416, 0.5, 0.5, 0.4);
    const glass = mat(0x0b1118, 0.06, 0.8, 1.4);
    const tire = mat(0x0d0d0e, 0.9, 0, 0.1);
    const add = (geo: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number) => {
      const me = new THREE.Mesh(geo, m);
      me.position.set(x, y, z);
      me.castShadow = true;
      me.receiveShadow = true;
      g.add(me);
      return me;
    };
    add(new THREE.BoxGeometry(2.5, 1.9, 4.0), body, 0, 1.6, -0.9);
    add(new THREE.BoxGeometry(2.4, 1.5, 1.7), body, 0, 1.4, 2.0);
    add(new THREE.BoxGeometry(2.0, 0.6, 0.06), glass, 0, 1.85, 2.88);
    add(new THREE.BoxGeometry(0.06, 0.55, 1.2), glass, 1.22, 1.85, 2.0);
    add(new THREE.BoxGeometry(0.06, 0.55, 1.2), glass, -1.22, 1.85, 2.0);
    add(new THREE.BoxGeometry(2.5, 0.5, 0.3), dark, 0, 0.75, 3.0);
    add(new THREE.BoxGeometry(2.55, 0.1, 4.1), dark, 0, 2.6, -0.9);
    add(new THREE.BoxGeometry(2.45, 0.35, 5.8), dark, 0, 0.7, 0.0);
    for (const sx of [-1, 1])
      for (const sz of [-1.9, 2.1]) {
        const w = add(new THREE.CylinderGeometry(0.52, 0.52, 0.36, 16), tire, sx * 1.15, 0.52, sz);
        w.rotation.z = Math.PI / 2;
      }
    const red = new THREE.MeshBasicMaterial({ color: 0xff1a1a });
    const blue = new THREE.MeshBasicMaterial({ color: 0x1a50ff });
    add(new THREE.BoxGeometry(0.9, 0.14, 0.22), red, 0.5, 2.7, 2.2);
    add(new THREE.BoxGeometry(0.9, 0.14, 0.22), blue, -0.5, 2.7, 2.2);
    const label = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.7), new THREE.MeshBasicMaterial({ map: textTexture('КБР', '#ededed', 256, 64, '700 52px Arial'), transparent: true }));
    for (const sx of [-1, 1]) {
      const l = label.clone();
      l.position.set(sx * 1.26, 1.7, -0.9);
      l.rotation.y = sx * Math.PI / 2;
      g.add(l);
    }
    const hl = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff0d0).multiplyScalar(3) });
    for (const sx of [-1, 1]) add(new THREE.BoxGeometry(0.4, 0.2, 0.05), hl, sx * 0.85, 0.95, 3.16);
    const light = new THREE.PointLight(0x2040ff, 0, 24, 2);
    light.position.set(0, 3.1, 2.0);
    g.add(light);
    this.police.push({ bars: [red, blue], light, phase: 0 });
    return g;
  }

  // ---------- decor ----------
  private decorBuilding(cx: number, cz: number, w: number, d: number, h: number, face: 'N' | 'S' | 'E' | 'W', sign?: { text: string; color: number }) {
    const m = mat(this.rng.pick([0x2a2d33, 0x34302f, 0x2b3038, 0x3a3532]), 0.9, 0, 0.1);
    const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    b.position.set(cx, h / 2, cz);
    b.castShadow = true;
    b.receiveShadow = true;
    this.group.add(b);
    const fw = face === 'N' || face === 'S' ? w : d;
    const tex = makeFacade(this.rng.int(1, 999), 6, 12).clone();
    tex.needsUpdate = true;
    tex.repeat.set(fw / 18, h / 38);
    const fm = new THREE.MeshBasicMaterial({ map: tex, color: new THREE.Color(0xd8d0c8) });
    const f = new THREE.Mesh(new THREE.PlaneGeometry(fw, h), fm);
    const off = 0.05;
    if (face === 'N') {
      f.position.set(cx, h / 2, cz - d / 2 - off);
      f.rotation.y = Math.PI;
    } else if (face === 'S') f.position.set(cx, h / 2, cz + d / 2 + off);
    else if (face === 'E') {
      f.position.set(cx + w / 2 + off, h / 2, cz);
      f.rotation.y = Math.PI / 2;
    } else {
      f.position.set(cx - w / 2 - off, h / 2, cz);
      f.rotation.y = -Math.PI / 2;
    }
    this.group.add(f);
    if (sign) {
      const t = textTexture(sign.text, '#ffffff', 512, 160, '800 110px Arial');
      const sm = new THREE.MeshBasicMaterial({ map: t, color: new THREE.Color(sign.color).multiplyScalar(2.2), transparent: true, depthWrite: false });
      const s = new THREE.Mesh(new THREE.PlaneGeometry(7, 2.2), sm);
      const y = 5.5;
      if (face === 'N') {
        s.position.set(cx, y, cz - d / 2 - 0.2);
        s.rotation.y = Math.PI;
      } else if (face === 'S') s.position.set(cx, y, cz + d / 2 + 0.2);
      else if (face === 'E') {
        s.position.set(cx + w / 2 + 0.2, y, cz);
        s.rotation.y = Math.PI / 2;
      } else {
        s.position.set(cx - w / 2 - 0.2, y, cz);
        s.rotation.y = -Math.PI / 2;
      }
      this.group.add(s);
      const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.tex.glow ?? (this.tex.glow = glowTexture()), color: sign.color, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false }));
      halo.scale.set(11, 5.5, 1);
      halo.position.copy(s.position);
      halo.position.y += 0.1;
      this.group.add(halo);
    }
  }

  private buildDecor() {
    const { hz } = this;
    const signs = [
      { text: 'БАР', color: 0xff3a8c },
      { text: 'ОТЕЛЬ', color: 0x3fd0ff },
      { text: '24/7', color: 0xffb040 },
      { text: 'АПТЕКА', color: 0x40ff90 },
      { text: 'КАФЕ', color: 0xff5040 },
      { text: 'ЛОМБАРД', color: 0xb060ff },
    ];
    let si = 0;
    for (let x = -110; x <= 110; x += 22) {
      const w = this.rng.range(16, 22);
      const h = this.rng.range(14, 40);
      const d = this.rng.range(16, 26);
      this.decorBuilding(x + this.rng.range(-2, 2), hz + 62 + d / 2, w, d, h, 'N', this.rng.chance(0.45) ? signs[si++ % signs.length] : undefined);
    }
    for (let z = -50; z <= hz + 60; z += 24) {
      const w = this.rng.range(16, 24);
      const h = this.rng.range(14, 36);
      this.decorBuilding(-(78 + w / 2), z, w, 20, h, 'E', this.rng.chance(0.4) ? signs[si++ % signs.length] : undefined);
      this.decorBuilding(78 + w / 2, z, w, 20, this.rng.range(14, 36), 'W', this.rng.chance(0.4) ? signs[si++ % signs.length] : undefined);
    }
    for (let x = -100; x <= 100; x += 24) {
      const d = this.rng.range(14, 20);
      this.decorBuilding(x, -hz - 36 - d / 2, this.rng.range(16, 22), d, this.rng.range(12, 32), 'S');
    }
  }

  // ---------- building ----------
  private wallSeg(x0: number, z0: number, x1: number, z1: number, t: number, doors: number[], m: THREE.Material, kind: 'ext' | 'int') {
    const alongX = Math.abs(z1 - z0) < 1e-6;
    const a = alongX ? Math.min(x0, x1) : Math.min(z0, z1);
    const b = alongX ? Math.max(x0, x1) : Math.max(z0, z1);
    const fixed = alongX ? z0 : x0;
    const ds = [...doors].sort((p, q) => p - q);
    const segs: [number, number][] = [];
    let cur = a;
    for (const d of ds) {
      segs.push([cur, d - DOOR_W / 2]);
      cur = d + DOOR_W / 2;
    }
    segs.push([cur, b]);
    const put = (s0: number, s1: number, y0: number, y1: number) => {
      if (s1 - s0 < 0.02) return;
      const len = s1 - s0;
      const mid = (s0 + s1) / 2;
      const h = y1 - y0;
      const cy = (y0 + y1) / 2;
      if (alongX) {
        this.box(mid, cy, fixed, len, h, t, m, kind === 'ext' ? 2 : 2.5);
        this.addCollider(s0, s1, y0, y1, fixed - t / 2, fixed + t / 2, 'wall', false);
      } else {
        this.box(fixed, cy, mid, t, h, len, m, kind === 'ext' ? 2 : 2.5);
        this.addCollider(fixed - t / 2, fixed + t / 2, y0, y1, s0, s1, 'wall', false);
      }
    };
    for (const [s0, s1] of segs) put(s0, s1, 0, WALL_H);
    for (const d of ds) put(d - DOOR_W / 2, d + DOOR_W / 2, DOOR_H, WALL_H);
  }

  private doorLeaf(x: number, z: number, alongX: boolean, inward: number) {
    const leaf = new THREE.Mesh(new THREE.BoxGeometry(0.05, 2.08, 0.72), mat(0x5a4632, 0.7, 0, 0.2));
    leaf.castShadow = true;
    const piv = new THREE.Group();
    leaf.position.set(0, 1.04, 0.36);
    piv.add(leaf);
    if (alongX) {
      piv.position.set(x - DOOR_W / 2 + 0.05, 0, z);
      piv.rotation.y = inward > 0 ? 0.3 : Math.PI - 0.3;
    } else {
      piv.position.set(x, 0, z - DOOR_W / 2 + 0.05);
      piv.rotation.y = inward > 0 ? Math.PI / 2 - 0.3 : -Math.PI / 2 + 0.3;
    }
    this.group.add(piv);
  }

  private buildBuilding() {
    const rng = this.rng;
    const { hx, hz, W, D } = this;
    const zc = Math.round(rng.range(-1, 1) * 2) / 2;
    const ch = 1.4;
    const zF = zc + ch;
    const zB = zc - ch;
    const split = () => {
      const cuts = [-hx];
      let x = -hx;
      while (x < hx - 0.1) {
        const rem = hx - x;
        let w = rng.range(5.2, 8.5);
        if (rem - w < 5.2) w = rem;
        x += w;
        cuts.push(x);
      }
      return cuts;
    };
    const fCuts = split();
    const bCuts = split();
    const types: Room['type'][] = ['office', 'storage', 'living'];

    const mkRoom = (type: Room['type'], x0: number, x1: number, z0: number, z1: number): Room => {
      const room: Room = {
        index: this.rooms.length,
        type,
        minX: x0 + 0.15,
        maxX: x1 - 0.15,
        minZ: z0 + 0.15,
        maxZ: z1 - 0.15,
        center: new THREE.Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2),
        door: null,
        doorOut: new THREE.Vector3(),
        doorIn: new THREE.Vector3(),
        doors: [],
        sweep: [],
        cleared: false,
        area: (x1 - x0) * (z1 - z0),
      };
      this.rooms.push(room);
      return room;
    };
    // corridor is room 0
    const corridor = mkRoom('corridor', -hx, hx, zB, zF);
    corridor.minZ = zB + 0.1;
    corridor.maxZ = zF - 0.1;
    const frontRooms: Room[] = [];
    const backRooms: Room[] = [];
    for (let i = 0; i < fCuts.length - 1; i++) frontRooms.push(mkRoom(rng.pick(types), fCuts[i], fCuts[i + 1], zF, hz));
    for (let i = 0; i < bCuts.length - 1; i++) backRooms.push(mkRoom(rng.pick(types), bCuts[i], bCuts[i + 1], -hz, zB));
    this.roomCount = this.rooms.length - 1;

    // entrances
    const candidates = ['W', 'E', 'F', 'B'];
    const nEnt = [2, 3, 4][this.settings.size];
    const chosen = rng.shuffle(candidates.filter((c) => c !== 'B' || nEnt === 4));
    const picked = chosen.slice(0, nEnt);
    if (!picked.includes('F') && nEnt === 2 && rng.chance(0.5)) picked[1] = 'F';
    interface RawEnt {
      kind: string;
      door: V3;
      dir: V3;
      room: number;
    }
    const raws: RawEnt[] = [];
    const extDoors = { N: [] as number[], S: [] as number[], W: [] as number[], E: [] as number[] };
    for (const c of picked) {
      if (c === 'W') {
        extDoors.W.push(zc);
        raws.push({ kind: c, door: new THREE.Vector3(-hx, 0, zc), dir: new THREE.Vector3(-1, 0, 0), room: 0 });
      } else if (c === 'E') {
        extDoors.E.push(zc);
        raws.push({ kind: c, door: new THREE.Vector3(hx, 0, zc), dir: new THREE.Vector3(1, 0, 0), room: 0 });
      } else if (c === 'F') {
        const r = rng.pick(frontRooms);
        extDoors.S.push(r.center.x);
        raws.push({ kind: c, door: new THREE.Vector3(r.center.x, 0, hz), dir: new THREE.Vector3(0, 0, 1), room: r.index });
        r.doors.push({ x: r.center.x, z: hz, nx: 0, nz: -1 });
      } else {
        const r = rng.pick(backRooms);
        extDoors.N.push(r.center.x);
        raws.push({ kind: c, door: new THREE.Vector3(r.center.x, 0, -hz), dir: new THREE.Vector3(0, 0, -1), room: r.index });
        r.doors.push({ x: r.center.x, z: -hz, nx: 0, nz: 1 });
      }
    }
    raws.sort((a, b) => a.door.x - b.door.x);
    raws.forEach((r, i) => {
      const id = String.fromCharCode(65 + i);
      this.entrances.push({
        id,
        door: r.door,
        out: r.door.clone().addScaledVector(r.dir, 3),
        inn: r.door.clone().addScaledVector(r.dir, -1.6),
        dir: r.dir,
        room: r.room,
      });
    });

    // corridor doors
    const fDoors: number[] = [];
    const bDoors: number[] = [];
    for (const r of frontRooms) {
      const dx = clamp(r.center.x + rng.range(-1, 1), r.minX + 1, r.maxX - 1);
      fDoors.push(dx);
      r.door = new THREE.Vector3(dx, 0, zF);
      r.doorOut = new THREE.Vector3(dx, 0, zF - 1.2);
      r.doorIn = new THREE.Vector3(dx, 0, zF + 1.3);
      r.doors.push({ x: dx, z: zF, nx: 0, nz: 1 });
    }
    for (const r of backRooms) {
      const dx = clamp(r.center.x + rng.range(-1, 1), r.minX + 1, r.maxX - 1);
      bDoors.push(dx);
      r.door = new THREE.Vector3(dx, 0, zB);
      r.doorOut = new THREE.Vector3(dx, 0, zB + 1.2);
      r.doorIn = new THREE.Vector3(dx, 0, zB - 1.3);
      r.doors.push({ x: dx, z: zB, nx: 0, nz: -1 });
    }
    for (const e of this.entrances) {
      const rm = this.rooms[e.room];
      if (rm.type !== 'corridor') {
        // entrance room reachable from outside as well: sweep entry from outside
        rm.doors.push({ x: e.door.x, z: e.door.z, nx: -e.dir.x, nz: -e.dir.z });
      }
    }
    for (const r of this.rooms) {
      if (r.type === 'corridor') continue;
      const dz = r.door!.z > zc ? 1 : -1; // direction away from the corridor
      r.sweep = [
        new THREE.Vector3(r.center.x, 0, r.center.z),
        new THREE.Vector3(r.minX + 0.9, 0, r.center.z + dz * 1.2),
        new THREE.Vector3(r.maxX - 0.9, 0, r.center.z + dz * 1.2),
      ];
    }
    corridor.center.set(0, 0, zc);

    // ---- floors
    const floorMats: Record<string, THREE.Material> = {
      office: withEnv(new THREE.MeshStandardMaterial({ color: 0x5b6068, roughness: 0.75, map: this.tex.grain }), 0.2),
      storage: withEnv(new THREE.MeshStandardMaterial({ color: 0x77746f, roughness: 0.88, map: this.tex.grain }), 0.15),
      living: withEnv(new THREE.MeshStandardMaterial({ color: 0x8a6a4a, roughness: 0.5, map: this.tex.grain }), 0.35),
      corridor: withEnv(new THREE.MeshStandardMaterial({ color: 0x8b8f94, roughness: 0.32, metalness: 0.05, map: this.tex.grain }), 0.5),
    };
    for (const r of this.rooms) {
      const g = new THREE.PlaneGeometry(r.maxX - r.minX + 0.3, r.maxZ - r.minZ + 0.3);
      const m = new THREE.Mesh(g, floorMats[r.type]);
      m.rotation.x = -Math.PI / 2;
      m.position.set((r.minX + r.maxX) / 2, r.type === 'corridor' ? 0.023 : 0.02, (r.minZ + r.maxZ) / 2);
      m.receiveShadow = true;
      this.group.add(m);
    }
    // ceiling + roof
    const ceil = new THREE.Mesh(new THREE.PlaneGeometry(W, D), mat(0xb9bbbd, 0.95, 0, 0.1));
    ceil.rotation.x = Math.PI / 2;
    ceil.position.set(0, WALL_H - 0.01, 0);
    this.group.add(ceil);
    const roof = this.box(0, WALL_H + 0.15, 0, W + 0.8, 0.3, D + 0.8, mat(0x2d2f33, 0.9, 0, 0.1));
    roof.receiveShadow = true;
    for (let i = 0; i < 4; i++) {
      const ac = this.box(rng.range(-hx + 3, hx - 3), WALL_H + 0.6, rng.range(-hz + 2, hz - 2), 1.6, 0.6, 1.1, mat(0x7a7d80, 0.6, 0.6, 0.5));
      ac.castShadow = true;
    }

    // ---- walls
    const ext = this.wallMat(0x9a6a52, true);
    const intM = [this.wallMat(0xcfc7b8), this.wallMat(0xb9c0c4), this.wallMat(0xd2c4a4), this.wallMat(0xaab4a6)];
    const intFor = (r: Room) => intM[r.index % intM.length];
    const intCorr = this.wallMat(0xc4c8c8);
    this.wallSeg(-hx, hz, hx, hz, EXT_T, extDoors.S, ext, 'ext');
    this.wallSeg(-hx, -hz, hx, -hz, EXT_T, extDoors.N, ext, 'ext');
    this.wallSeg(-hx, -hz, -hx, hz, EXT_T, extDoors.W, ext, 'ext');
    this.wallSeg(hx, -hz, hx, hz, EXT_T, extDoors.E, ext, 'ext');
    this.wallSeg(-hx, zF, hx, zF, INT_T, fDoors, intCorr, 'int');
    this.wallSeg(-hx, zB, hx, zB, INT_T, bDoors, intCorr, 'int');
    for (let i = 1; i < fCuts.length - 1; i++) this.wallSeg(fCuts[i], zF, fCuts[i], hz, INT_T, [], intFor(frontRooms[i]), 'int');
    for (let i = 1; i < bCuts.length - 1; i++) this.wallSeg(bCuts[i], -hz, bCuts[i], zB, INT_T, [], intFor(backRooms[i]), 'int');
    // door leaves
    for (const r of [...frontRooms, ...backRooms]) {
      if (r.door) this.doorLeaf(r.door.x, r.door.z, true, r.door.z > zc ? 1 : -1);
    }
    // windows (painted glass) on exterior walls
    const glass = withEnv(new THREE.MeshStandardMaterial({ color: 0x1b2733, roughness: 0.08, metalness: 0.75 }), 1.5);
    const winGeo = new THREE.PlaneGeometry(1.4, 1.1);
    const lit = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffc98a).multiplyScalar(0.9) });
    const beams: THREE.Mesh[] = [];
    const beamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const sunDirTravel = SUN_DIR.clone().negate(); // direction the light travels
    const addWin = (x: number, z: number, nz: number, withBeam: boolean) => {
      for (const side of [1, -1]) {
        const w = new THREE.Mesh(winGeo, glass);
        w.position.set(x, 1.55, z + nz * side * (EXT_T / 2 + 0.01));
        w.rotation.y = nz * side > 0 ? 0 : Math.PI;
        this.group.add(w);
      }
      if (withBeam) {
        // fake sun shaft entering through the window
        const y0 = 1.0;
        const y1 = 2.1;
        const dir = sunDirTravel.clone();
        const len0 = y0 / -dir.y;
        const len1 = y1 / -dir.y;
        const verts: number[] = [];
        const cols: number[] = [];
        const c = new THREE.Color(0xffcf87).multiplyScalar(0.11);
        const corners: [number, number][] = [
          [x - 0.7, y1],
          [x + 0.7, y1],
          [x + 0.7, y0],
          [x - 0.7, y0],
        ];
        const start = corners.map(([cx, cy]) => new THREE.Vector3(cx, cy, z - nz * 0.2));
        const end = start.map((s, i) => s.clone().addScaledVector(dir, i < 2 ? len1 : len0));
        const quad = (a: V3, b: V3, c2: V3, d: V3, ca: number, cb: number) => {
          for (const [p, k] of [
            [a, ca],
            [b, ca],
            [c2, cb],
            [a, ca],
            [c2, cb],
            [d, cb],
          ] as [V3, number][]) {
            verts.push(p.x, p.y, p.z);
            cols.push(c.r * k, c.g * k, c.b * k);
          }
        };
        quad(start[0], start[1], end[1], end[0], 1, 0.2);
        quad(start[1], start[2], end[2], end[1], 1, 0.2);
        quad(start[2], start[3], end[3], end[2], 1, 0.2);
        quad(start[3], start[0], end[0], end[3], 1, 0.2);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
        const bm = new THREE.Mesh(geo, beamMat);
        bm.renderOrder = 3;
        this.group.add(bm);
        beams.push(bm);
        // floor patch
        const patch = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 1.4 * 1.8), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffcf87).multiplyScalar(0.14), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
        patch.rotation.x = -Math.PI / 2;
        patch.rotation.z = Math.atan2(dir.x, dir.z);
        const cxp = x + dir.x * len0 * 0.5;
        const czp = z - nz * 0.2 + dir.z * len0 * 0.5 + dir.z * 0.6;
        patch.position.set(cxp + dir.x * 0.6, 0.03, czp);
        this.group.add(patch);
      }
    };
    void lit;
    for (const r of frontRooms) for (const o of [-1.9, 1.9]) addWin(r.center.x + o, hz, 1, true);
    for (const r of backRooms) for (const o of [-1.9, 1.9]) addWin(r.center.x + o, -hz, -1, false);

    // building sign
    const names = ['БАНК', 'ЮВЕЛИР', 'ЛОМБАРД', 'ОФИСЫ', 'МАГАЗИН'];
    this.buildingName = rng.pick(names);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.5),
      new THREE.MeshBasicMaterial({ map: textTexture(this.buildingName, '#ffffff', 512, 128, '800 84px Arial'), color: new THREE.Color(0xffd9a0).multiplyScalar(1.8), transparent: true }),
    );
    sign.position.set(rng.range(-hx / 2, hx / 2), WALL_H + 1.2, hz + 0.45);
    this.group.add(sign);

    // ---- props
    for (const r of this.rooms) if (r.type !== 'corridor') this.furnish(r);
    for (let i = 0; i < 2 + this.settings.size; i++) {
      // sparse corridor clutter
      const x = rng.range(-hx + 2, hx - 2);
      const p = this.makeProp('plant');
      const pz = zc + (rng.chance(0.5) ? 1 : -1) * (ch - 0.45);
      p.g.position.set(x, 0, pz);
      this.group.add(p.g);
      this.addCollider(x - 0.23, x + 0.23, 0, 1.3, pz - 0.23, pz + 0.23, 'prop', false);
    }

    // entrances: markers
    const tgl = glowTexture();
    for (const e of this.entrances) {
      const g = new THREE.Group();
      const doorway = e.door;
      const alongX = Math.abs(e.dir.z) > 0.5;
      this.doorLeaf(doorway.x, doorway.z, alongX, -(alongX ? e.dir.z : e.dir.x));
      const pole = new THREE.Mesh(new THREE.BoxGeometry(0.06, 3.1, 0.06), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xcfeedd).multiplyScalar(1.4), transparent: true, opacity: 0.8 }));
      const perp = new THREE.Vector3(-e.dir.z, 0, e.dir.x);
      pole.position.copy(e.door).addScaledVector(e.dir, 0.4).addScaledVector(perp, 1.0);
      pole.position.y = 1.55;
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.88, 32), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xcfeedd).multiplyScalar(1.2), transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.copy(e.out).setY(0.03);
      const lab = new THREE.Sprite(new THREE.SpriteMaterial({ map: textTexture(e.id, '#e8fff2', 128, 128, '700 96px Arial'), transparent: true, depthTest: false, depthWrite: false, fog: false }));
      lab.scale.set(1.1, 1.1, 1);
      lab.position.copy(e.door).addScaledVector(e.dir, 0.6);
      lab.position.y = 3.9;
      lab.renderOrder = 20;
      const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: tgl, color: 0x9fffd0, transparent: true, opacity: 0.25, blending: THREE.AdditiveBlending, depthWrite: false }));
      halo.scale.set(2.4, 2.4, 1);
      halo.position.copy(lab.position);
      g.add(pole, ring, lab, halo);
      this.group.add(g);
    }

    // dust
    const N = 260;
    const pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = rng.range(-hx + 0.5, hx - 0.5);
      pos[i * 3 + 1] = rng.range(0.3, 2.8);
      pos[i * 3 + 2] = rng.range(-hz + 0.5, hz - 0.5);
    }
    this.dustBase = pos.slice();
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.dust = new THREE.Points(dg, new THREE.PointsMaterial({ color: 0xffe2b0, size: 0.035, transparent: true, opacity: 0.45, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.dust.frustumCulled = false;
    this.group.add(this.dust);

    // lamps
    for (const r of this.rooms) {
      const color = r.type === 'living' ? 0xffd9a0 : r.type === 'storage' ? 0xd4e6d4 : 0xe0ecff;
      if (r.type === 'corridor') {
        for (let x = -hx + 3; x < hx - 1; x += 6) this.lampFixture(x, zc, color);
      } else this.lampFixture(r.center.x, r.center.z, color);
    }
  }

  private lampFixture(x: number, z: number, color: number) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.05, 0.28), new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(1.15) }));
    m.position.set(x, WALL_H - 0.04, z);
    this.group.add(m);
    this.lamps.push({ pos: new THREE.Vector3(x, WALL_H - 0.5, z), color });
  }

  // ---------- furniture ----------
  private makeProp(type: string): Prop {
    const g = new THREE.Group();
    const rng = this.rng;
    const add = (w: number, h: number, d: number, m: THREE.Material, x: number, y: number, z: number) => {
      const me = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
      me.position.set(x, y + h / 2, z);
      me.castShadow = true;
      me.receiveShadow = true;
      g.add(me);
      return me;
    };
    const wood = mat(0x6b4a32, 0.6, 0, 0.25);
    const dark = mat(0x23262a, 0.5, 0.4, 0.3);
    const metal = mat(0x6d747a, 0.45, 0.6, 0.5);
    switch (type) {
      case 'desk': {
        add(1.6, 0.05, 0.8, wood, 0, 0.72, 0);
        add(0.04, 0.72, 0.75, wood, 0.74, 0, 0);
        add(0.04, 0.72, 0.75, wood, -0.74, 0, 0);
        add(0.5, 0.34, 0.04, dark, 0.2, 0.77, -0.15);
        add(0.2, 0.03, 0.18, dark, 0.2, 0.77, -0.12);
        add(0.4, 0.04, 0.4, dark, 0, 0.45, 0.8);
        add(0.4, 0.45, 0.06, dark, 0, 0.45, 1.0);
        return { g, w: 1.6, d: 0.85, h: 1.1 };
      }
      case 'cabinet':
        add(0.9, 1.9, 0.5, metal, 0, 0, 0);
        add(0.03, 0.4, 0.02, dark, 0.2, 1.0, 0.26);
        return { g, w: 0.9, d: 0.5, h: 1.9 };
      case 'shelf': {
        add(0.05, 2.0, 0.5, metal, -0.9, 0, 0);
        add(0.05, 2.0, 0.5, metal, 0.9, 0, 0);
        for (let i = 0; i < 4; i++) {
          add(1.85, 0.04, 0.5, metal, 0, 0.1 + i * 0.55, 0);
          if (rng.chance(0.8)) add(rng.range(0.3, 0.7), 0.3, 0.35, mat(rng.pick([0x8a6c46, 0x4a5a6a, 0x6a4a4a]), 0.8, 0, 0.1), rng.range(-0.6, 0.6), 0.14 + i * 0.55, 0);
        }
        return { g, w: 1.9, d: 0.5, h: 2.0 };
      }
      case 'crate': {
        const s = rng.range(0.8, 1.2);
        add(s, s, s, mat(0x8a6c46, 0.85, 0, 0.1), 0, 0, 0);
        if (rng.chance(0.5)) add(s * 0.7, s * 0.7, s * 0.7, mat(0x7c6040, 0.85, 0, 0.1), 0.05, s, 0);
        return { g, w: s, d: s, h: s };
      }
      case 'barrel': {
        const b = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.95, 10), mat(0x2f5a8a, 0.5, 0.5, 0.4));
        b.position.y = 0.475;
        b.castShadow = true;
        g.add(b);
        return { g, w: 0.62, d: 0.62, h: 0.95 };
      }
      case 'sofa': {
        const m = mat(rng.pick([0x5a4a42, 0x3f4a52, 0x6a5a40]), 0.9, 0, 0.1);
        add(2.0, 0.42, 0.9, m, 0, 0, 0);
        add(2.0, 0.45, 0.2, m, 0, 0.42, -0.35);
        add(0.2, 0.25, 0.9, m, 0.9, 0.42, 0);
        add(0.2, 0.25, 0.9, m, -0.9, 0.42, 0);
        return { g, w: 2.0, d: 0.9, h: 0.9 };
      }
      case 'table':
        add(1.3, 0.05, 0.8, wood, 0, 0.72, 0);
        for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(0.06, 0.72, 0.06, wood, sx * 0.6, 0, sz * 0.35);
        return { g, w: 1.3, d: 0.8, h: 0.78 };
      case 'bed':
        add(2.0, 0.4, 1.4, wood, 0, 0, 0);
        add(1.9, 0.15, 1.3, mat(0xc9c4b8, 0.95, 0, 0.1), 0, 0.4, 0);
        add(0.4, 0.1, 0.9, mat(0xe0ddd5, 0.95, 0, 0.1), -0.7, 0.55, 0);
        add(0.1, 0.9, 1.4, wood, -1.0, 0, 0);
        return { g, w: 2.0, d: 1.4, h: 0.9 };
      case 'wardrobe':
        add(1.2, 2.0, 0.55, wood, 0, 0, 0);
        add(0.02, 1.8, 0.01, dark, 0, 0.1, 0.28);
        return { g, w: 1.2, d: 0.55, h: 2.0 };
      case 'plant': {
        add(0.4, 0.4, 0.4, mat(0x8a5a40, 0.8), 0, 0, 0);
        const s = new THREE.Mesh(new THREE.IcosahedronGeometry(0.4, 0), mat(0x2f5a34, 0.9));
        s.position.y = 0.95;
        s.castShadow = true;
        g.add(s);
        return { g, w: 0.45, d: 0.45, h: 1.3 };
      }
      default: {
        // concrete block
        add(2.4, 0.8, 0.5, mat(0x8c8a84, 0.92, 0, 0.15), 0, 0, 0);
        return { g, w: 2.4, d: 0.5, h: 0.8 };
      }
    }
  }

  private furnish(r: Room) {
    const rng = this.rng;
    const lists: Record<string, string[]> = {
      office: ['desk', 'cabinet', 'desk', 'cabinet', 'plant', 'desk'],
      storage: ['crate', 'shelf', 'crate', 'barrel', 'crate', 'block', 'shelf'],
      living: ['sofa', 'table', 'bed', 'wardrobe', 'table', 'sofa'],
    };
    const list = lists[r.type];
    const n = clamp(Math.floor(r.area / 8.5), 2, 7);
    const placed: Box[] = [];
    const zones = r.doors.map((d) => {
      const cx = d.x + d.nx * 1.2;
      const cz = d.z + d.nz * 1.2;
      const hx2 = Math.abs(d.nx) > 0.5 ? 1.5 : 1.05;
      const hz2 = Math.abs(d.nz) > 0.5 ? 1.5 : 1.05;
      return { minX: cx - hx2, maxX: cx + hx2, minZ: cz - hz2, maxZ: cz + hz2 };
    });
    const hit = (a: { minX: number; maxX: number; minZ: number; maxZ: number }, b: { minX: number; maxX: number; minZ: number; maxZ: number }, pad: number) =>
      a.minX < b.maxX + pad && a.maxX > b.minX - pad && a.minZ < b.maxZ + pad && a.maxZ > b.minZ - pad;
    for (let i = 0; i < n; i++) {
      const type = list[i % list.length];
      for (let attempt = 0; attempt < 18; attempt++) {
        const p = this.makeProp(type);
        const rot = rng.chance(0.5) ? 0 : Math.PI / 2;
        const w = rot ? p.d : p.w;
        const d = rot ? p.w : p.d;
        if (r.maxX - r.minX < w + 1.4 || r.maxZ - r.minZ < d + 1.4) continue;
        let x = rng.range(r.minX + w / 2 + 0.25, r.maxX - w / 2 - 0.25);
        let z = rng.range(r.minZ + d / 2 + 0.25, r.maxZ - d / 2 - 0.25);
        if (rng.chance(0.6)) {
          // snap to nearest wall
          const dl = x - r.minX;
          const dr = r.maxX - x;
          const df = z - r.minZ;
          const db = r.maxZ - z;
          const m = Math.min(dl, dr, df, db);
          if (m === dl) x = r.minX + w / 2 + 0.05;
          else if (m === dr) x = r.maxX - w / 2 - 0.05;
          else if (m === df) z = r.minZ + d / 2 + 0.05;
          else z = r.maxZ - d / 2 - 0.05;
        }
        const bb = { minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 };
        if (zones.some((zn) => hit(bb, zn, 0))) continue;
        if (placed.some((o) => hit(bb, o, 0.85))) continue;
        p.g.position.set(x, 0.02, z);
        p.g.rotation.y = rot;
        this.group.add(p.g);
        const box = this.addCollider(bb.minX, bb.maxX, 0, p.h, bb.minZ, bb.maxZ, 'prop', p.h >= 0.7);
        placed.push(box);
        this.propBoxes.push(box);
        break;
      }
    }
  }

  // ---------- nav + lights ----------
  private buildNav() {
    const { hz } = this;
    this.nav = new NavGrid(-70, -hz - 14, 70, hz + 48, 0.5);
    for (const b of this.colliders) if (b.minY < 1.0) this.nav.blockBox(b, 0.34);
  }

  private buildLights() {
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xe0ecff, 0, 11, 2);
      this.group.add(l);
      this.intLights.push(l);
    }
    // warm lights near the staging area lamps
    for (const x of [-14, 14]) {
      const l = new THREE.PointLight(0xffb868, 55, 28, 2);
      l.position.set(x, 7, this.hz + 23);
      this.group.add(l);
    }
  }

  roomAt(x: number, z: number): Room | null {
    for (let i = this.rooms.length - 1; i >= 0; i--) {
      const r = this.rooms[i];
      if (x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ) return r;
    }
    return null;
  }

  freePoint(room: Room, rng: Rng, margin = 0.8): V3 | null {
    for (let i = 0; i < 40; i++) {
      const x = rng.range(room.minX + margin, room.maxX - margin);
      const z = rng.range(room.minZ + margin, room.maxZ - margin);
      if (this.nav.isBlocked(x, z)) continue;
      if (room.doors.some((d) => Math.hypot(d.x - x, d.z - z) < 1.7)) continue;
      return new THREE.Vector3(x, 0, z);
    }
    return null;
  }

  private _tmp: { i: number; d: number }[] = [];
  update(dt: number, t: number, focus: V3) {
    // police light animation
    for (const p of this.police) {
      const on = Math.floor(t * 4 + p.phase) % 2 === 0;
      p.bars[0].color.setHex(0xff1a1a).multiplyScalar(on ? 3.2 : 0.15);
      p.bars[1].color.setHex(0x1a50ff).multiplyScalar(on ? 0.15 : 3.4);
      p.light.color.setHex(on ? 0xff2018 : 0x2050ff);
      const pulse = 0.5 + 0.5 * Math.abs(Math.sin(t * 12.5 + p.phase));
      p.light.intensity = 70 * pulse;
    }
    // assign interior lights to the nearest lamps
    const arr = this._tmp;
    arr.length = 0;
    for (let i = 0; i < this.lamps.length; i++) {
      const l = this.lamps[i];
      if (l.pos.y > 4) continue;
      arr.push({ i, d: (l.pos.x - focus.x) ** 2 + (l.pos.z - focus.z) ** 2 });
    }
    arr.sort((a, b) => a.d - b.d);
    for (let k = 0; k < this.intLights.length; k++) {
      const L = this.intLights[k];
      const e = arr[k];
      if (!e) {
        L.intensity = 0;
        continue;
      }
      const lamp = this.lamps[e.i];
      L.position.copy(lamp.pos);
      L.color.setHex(lamp.color);
      const flick = lamp.color === 0xd4e6d4 ? 0.85 + 0.15 * Math.sin(t * 31 + e.i * 7) * Math.sin(t * 7 + e.i) : 1;
      L.intensity = (e.d < 900 ? 7 : 0) * flick;
    }
    // dust
    const pos = this.dust.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      pos.setXYZ(i, this.dustBase[i * 3] + Math.sin(t * 0.2 + i) * 0.4, this.dustBase[i * 3 + 1] + Math.sin(t * 0.3 + i * 1.7) * 0.25, this.dustBase[i * 3 + 2] + Math.cos(t * 0.17 + i * 0.7) * 0.4);
    }
    pos.needsUpdate = true;
    void dt;
  }

  dispose() {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
    });
  }
}
