import * as THREE from 'three';
import type { Settings } from './store';
import { Rng, clamp, type Box } from './util';
import { NavGrid, type StairCore, type StairLeg } from './nav';
import { mat, getEnv, withEnv } from './materials';
import { makeAsphalt, makePavement, makeGrain, makeBrick, makeFacade, makeWood, makeTile, textTexture, glowTexture } from './textures';
import { SUN_DIR } from './engine';

type V3 = THREE.Vector3;

export type RoomType = 'office' | 'storage' | 'living' | 'corridor' | 'lobby' | 'stair' | 'berth';

export interface Room {
  index: number;
  type: RoomType;
  layer: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  center: V3;
  door: V3 | null;
  doorOut: V3;
  doorIn: V3;
  doors: { x: number; z: number; nx: number; nz: number; layer: number }[];
  sweep: V3[];
  cleared: boolean;
  area: number;
  /** criminals and hostages can spawn here */
  spawnable: boolean;
  /** extra doorways cut into a side wall, linking two neighbouring rooms */
  internal?: { x: number; z: number; side: number; room: number }[];
}
export interface Entrance {
  id: string;
  door: V3;
  out: V3;
  inn: V3;
  dir: V3;
  room: number;
  layer: number;
}

export interface Step {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  top: number;
}

interface Prop {
  g: THREE.Group;
  w: number;
  d: number;
  h: number;
}

/**
 * A destructible facade window.
 *
 * Glass is no longer bullet-proof scenery: one or two rounds, a rifle butt or a
 * shoulder check shatter the pane, remove it from the ballistic list and open a
 * real passage for bodies. The frame stays, the sill stays, the hole itself is
 * registered in the nav grid as a portal so squads can path through it.
 */
export interface WindowPane {
  id: number;
  /** ballistic volume in world space */
  box: Box;
  /** opening in the facade, used for vaulting and for the nav portal */
  x: number;
  z: number;
  y: number;
  w: number;
  h: number;
  /** true when the wall runs along X (pane faces +/-Z) */
  alongX: boolean;
  layer: number;
  /** sills sit above the floor: an agent has to climb over them */
  sill: number;
  broken: boolean;
  glass: { mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial }[];
  /** nav cells carved out of the wall once the pane is gone */
  cells: { x: number; z: number; l: number }[];
}

export const FLOOR_H = 3.3;
const WALL_H = 2.92;
const SLAB_T = 0.38;
export const EXT_T = 0.35;
const INT_T = 0.2;
const DOOR_W = 1.5;
const DOOR_H = 2.15;
/** z half-width of the corridor band */
const CH = 1.4;
const CORE_W = 4.8;
const STEP_UP = 0.42;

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

function rectHit(a: { minX: number; maxX: number; minZ: number; maxZ: number }, b: { minX: number; maxX: number; minZ: number; maxZ: number }, pad: number) {
  return a.minX < b.maxX + pad && a.maxX > b.minX - pad && a.minZ < b.maxZ + pad && a.maxZ > b.minZ - pad;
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
  floors = 2;
  spawn = new THREE.Vector3();
  coordPos = new THREE.Vector3();
  evac = new THREE.Vector3();
  menuFocus = new THREE.Vector3();
  intLights: THREE.PointLight[] = [];
  lamps: { pos: V3; color: number }[] = [];
  /** stair footsteps taken by the player, used by the walk surface query */
  steps: Step[] = [];
  /** walkable slabs above ground: [layer, x0,x1,z0,z1] rects with holes already removed */
  decks: { layer: number; minX: number; maxX: number; minZ: number; maxZ: number; y: number }[] = [];
  holes: { layer: number; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
  terrace: { layer: number; minX: number; maxX: number; minZ: number; maxZ: number } | null = null;
  balconies: { layer: number; minX: number; maxX: number; minZ: number; maxZ: number; z: number }[] = [];
  private coverByLayer: Box[][] = [];
  private cores: StairCore[] = [];
  private police: { bars: THREE.MeshBasicMaterial[]; light: THREE.PointLight; phase: number }[] = [];
  private dust!: THREE.Points;
  private dustBase!: Float32Array;
  private dustLayer = 0;
  private rng: Rng;
  private tex: Record<string, THREE.Texture> = {};
  private wallMats = new Map<string, THREE.MeshStandardMaterial>();
  private propBoxes: Box[] = [];
  /** wall runs already built, keyed by axis/line/span/storey (anti z-fighting) */
  private wallKeys = new Set<string>();
  /** live glass panes; a broken pane leaves this list on the same frame */
  readonly glazing: Box[] = [];
  /** every window of the building, broken or not (index = id) */
  readonly windows: WindowPane[] = [];
  /** counters used by the HUD and the headless audit */
  windowsBroken = 0;
  private zc = 0;
  private floorMats: Record<string, THREE.Material> = {};
  private coreOf: { west: StairCore | null; east: StairCore | null }[] = [];
  private edgeColliders: Box[] = [];
  private occupied: { minX: number; maxX: number; minZ: number; maxZ: number }[] = [];

  constructor(
    private settings: Settings,
    seed: number,
  ) {
    this.rng = new Rng(seed);
    this.tex.grain = makeGrain(0xffffff, 128, 0.18);
    this.tex.brick = makeBrick(128);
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
    this.floors = settings.size === 0 ? 2 : settings.size === 1 ? this.rng.int(2, 3) : 3;
    this.zc = Math.round(this.rng.range(-1, 1) * 2) / 2;
    this.buildStreet();
    this.buildBuilding();
    this.buildDecor();
    this.buildNav();
    this.buildLights();
  }

  floorY(layer: number) {
    return layer * FLOOR_H;
  }

  // ---------- helpers ----------
  private addCollider(minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number, kind: Box['kind'], cover: boolean, walk = false) {
    const b: Box = { minX, maxX, minY, maxY, minZ, maxZ, kind, cover, walk };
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
    // the grain map is half resolution; double the tile so the wall grain scale is unchanged
    const mu = m as unknown as THREE.MeshStandardMaterial;
    if (mu.isMeshStandardMaterial && (mu.map === this.tex.grain || mu.map === this.tex.brick)) tile *= 2;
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
    const asph = makeAsphalt(256, 0.6);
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

    const pav = makePavement(256);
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
    slab(-70, 70, hz, hz + 9.5);
    slab(-hx - 5, hx + 5, -hz - 5, hz, 0.012);
    slab(-70, 70, hz + 21.5, hz + 26);
    slab(-70, 70, -hz - 12, -hz - 5);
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
    for (let i = -4; i <= 4; i++) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 8.6), lineM);
      l.rotation.x = -Math.PI / 2;
      l.position.set(hx + 8 + i * 0.9, 0.014, hz + 16.1);
      this.group.add(l);
    }
    const glowTex = glowTexture();
    for (let x = -49; x <= 49; x += 14) this.addLamp(x, hz + 23.5, glowTex);
    for (let x = -49; x <= 49; x += 14) this.addLamp(x, hz + 9, glowTex, Math.PI);
    const truck = this.makeTruck();
    truck.position.set(-10.5, 0, hz + 28.5);
    truck.rotation.y = Math.PI / 2;
    this.group.add(truck);
    this.addCollider(-10.5 - 3.1, -10.5 + 3.1, 0, 3, hz + 28.5 - 1.35, hz + 28.5 + 1.35, 'vehicle', true);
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
      const m = this.box(x, 0.5, z, 1, 1, 1, mat(0x8a6c46, 0.85, 0, 0.1));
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
        l.rotation.y = (sx * Math.PI) / 2;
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
      l.rotation.y = (sx * Math.PI) / 2;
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

  // ---------- walls ----------
  /**
   * A straight wall run with door / window openings. Openings are given as
   * [centre, width, y0, y1] in world coordinates along the run. Everything is
   * built from boxes so ballistics, nav and the player all see the same shape.
   */
  private wallRun(alongX: boolean, fixed: number, a: number, b: number, y0: number, y1: number, t: number, openings: { at: number; w: number; o0: number; o1: number }[], m: THREE.Material, kind: 'ext' | 'int', cover = false) {
    /*
     * Grid snapping. Every wall line is rounded to the 1 cm grid the layout is
     * generated on, so two walls that are supposed to share a corner land on
     * exactly the same coordinate instead of overlapping by a millimetre and
     * fighting for the depth buffer.
     */
    fixed = Math.round(fixed * 100) / 100;
    a = Math.round(a * 100) / 100;
    b = Math.round(b * 100) / 100;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    // opening heights arrive relative to the storey floor and are lifted into
    // world space here; without this the lintel of an upper-floor door would
    // span the whole opening and seal every doorway above the ground floor
    /*
     * Openings are sorted and merged before the run is sliced. A door and a
     * window that overlap (a facade window placed next to an entrance, a
     * corridor glass band crossing a door) used to produce a negative-width
     * wall fragment that rendered as a shimmering sliver. Overlapping openings
     * are now collapsed into one aperture with the union of their heights.
     */
    const raw = openings
      .filter((o) => o.at - o.w / 2 > lo - 0.01 && o.at + o.w / 2 < hi + 0.01)
      .map((o) => ({ at: o.at, w: o.w, o0: y0 + o.o0, o1: y0 + o.o1 }))
      .sort((p, q) => p.at - q.at);
    const ops: typeof raw = [];
    for (const o of raw) {
      const prev = ops[ops.length - 1];
      if (prev && o.at - o.w / 2 < prev.at + prev.w / 2 + 0.02) {
        const a0 = Math.min(prev.at - prev.w / 2, o.at - o.w / 2);
        const a1 = Math.max(prev.at + prev.w / 2, o.at + o.w / 2);
        prev.at = (a0 + a1) / 2;
        prev.w = a1 - a0;
        prev.o0 = Math.min(prev.o0, o.o0);
        prev.o1 = Math.max(prev.o1, o.o1);
      } else ops.push({ ...o });
    }
    /*
     * Corner overlap. A run that meets a perpendicular wall on one of its
     * faces is extended by half that wall's thickness and sunk by a third of
     * it: the two boxes then interpenetrate, so no hairline seam can ever show
     * a sliver of the sky through a corner. The collider keeps the exact face
     * position, collision is never moved by the cosmetic overlap.
     */
    const overlap = kind === 'ext' ? EXT_T / 2 : INT_T / 2;
    const sink = Math.min(overlap, t * 0.32);
    const put = (s0: number, s1: number, yy0: number, yy1: number) => {
      if (s1 - s0 < 0.03 || yy1 - yy0 < 0.03) return;
      const capA = lo <= s0 + 0.05 ? overlap : 0;
      const capB = hi >= s1 - 0.05 ? overlap : 0;
      const sA = s0 - capA;
      const sB = s1 + capB;
      const mid = (sA + sB) / 2;
      const l2 = sB - sA;
      const h = yy1 - yy0;
      const cy = (yy0 + yy1) / 2;
      // the cosmetic box is a hair thicker than the collider face it represents
      const tw = t + sink * 0.5;
      if (alongX) {
        this.box(mid, cy, fixed, l2, h, tw, m, kind === 'ext' ? 2 : 2.5);
        this.addCollider(s0, s1, yy0, yy1, fixed - t / 2, fixed + t / 2, 'wall', cover);
      } else {
        this.box(fixed, cy, mid, tw, h, l2, m, kind === 'ext' ? 2 : 2.5);
        this.addCollider(fixed - t / 2, fixed + t / 2, yy0, yy1, s0, s1, 'wall', cover);
      }
    };
    /*
     * Dedupe: consecutive layouts can ask for a wall exactly where one already
     * exists (the inner and outer skin of a facade, a partition shared by two
     * rooms on the same line). Building such a run twice produced coplanar
     * geometry - the source of the flickering "see-through" joints.
     */
    const key = `${alongX ? 'x' : 'z'}|${fixed.toFixed(2)}|${lo.toFixed(2)}|${hi.toFixed(2)}|${y0.toFixed(2)}|${y1.toFixed(2)}|${ops.map((o) => `${o.at.toFixed(2)}:${o.o0.toFixed(2)}-${o.o1.toFixed(2)}`).join(',')}`;
    if (this.wallKeys.has(key)) return;
    this.wallKeys.add(key);
    let cur = lo;
    for (const o of ops) {
      put(cur, o.at - o.w / 2, y0, y1);
      // lintel above the opening
      put(o.at - o.w / 2, o.at + o.w / 2, Math.max(y0, o.o1), y1);
      // sill below the opening
      if (o.o0 > y0) put(o.at - o.w / 2, o.at + o.w / 2, y0, o.o0);
      cur = o.at + o.w / 2;
    }
    put(cur, hi, y0, y1);
  }

  private doorLeaf(x: number, z: number, alongX: boolean, inward: number, base = 0) {
    const leaf = new THREE.Mesh(new THREE.BoxGeometry(0.05, 2.08, 0.72), mat(0x5a4632, 0.7, 0, 0.2));
    leaf.castShadow = true;
    const piv = new THREE.Group();
    leaf.position.set(0, 1.04, 0.36);
    piv.add(leaf);
    if (alongX) {
      piv.position.set(x - DOOR_W / 2 + 0.05, base, z);
      piv.rotation.y = inward > 0 ? 0.3 : Math.PI - 0.3;
    } else {
      piv.position.set(x, base, z - DOOR_W / 2 + 0.05);
      piv.rotation.y = inward > 0 ? Math.PI / 2 - 0.3 : -Math.PI / 2 + 0.3;
    }
    this.group.add(piv);
  }

  // ---------- slabs & stairs ----------
  /** slab piece with a top surface at `top`, no nav blocking (walk surface) */
  private slabPiece(x0: number, x1: number, z0: number, z1: number, top: number, m: THREE.Material, thick = SLAB_T) {
    if (x1 - x0 < 0.02 || z1 - z0 < 0.02) return;
    const mesh = this.box((x0 + x1) / 2, top - thick / 2, (z0 + z1) / 2, x1 - x0, thick, z1 - z0, m, 2.4);
    mesh.receiveShadow = true;
    this.addCollider(x0, x1, top - thick, top, z0, z1, 'wall', false);
  }

  /** a thin walkable lip that bridges a door sill between two deck surfaces */
  private threshold(x0: number, x1: number, z0: number, z1: number, y: number) {
    this.decks.push({ layer: Math.round(y / FLOOR_H), minX: x0, maxX: x1, minZ: Math.min(z0, z1), maxZ: Math.max(z0, z1), y });
  }

  /**
   * Builds a switchback stair core. Flight 1 climbs +x in the north lane,
   * the half landing sits at the east end, flight 2 climbs -x in the south
   * lane. The slab hole above flight 2 is the only opening, so the north lane
   * of the upper floor stays walkable and the well is open to the floor below.
   */
  private buildCore(layer: number, side: 'W' | 'E'): StairCore {
    const { zc } = this;
    const xs = side === 'W' ? -this.hx + EXT_T / 2 + 0.06 : this.hx - EXT_T / 2 - 0.06 - CORE_W;
    const xe = xs + CORE_W;
    const zN = zc - CH;
    const zS = zc + CH;
    const zMid = zc;
    const y0 = layer * FLOOR_H;
    const y1 = (layer + 1) * FLOOR_H;
    const yMid = (y0 + y1) / 2;
    const runA = { a: xs + 0.25, b: xe - 1.0 };
    const runB = { a: xe - 1.0, b: xs + 1.25 };
    // flights -----------------------------------------------------------------
    const mk = (lane: 'N' | 'S', r: { a: number; b: number }, ya: number, yb: number) => {
      const za = lane === 'N' ? zN + 0.08 : zMid + 0.06;
      const zb = lane === 'N' ? zMid - 0.06 : zS - 0.08;
      const len = Math.abs(r.b - r.a);
      const dy = yb - ya;
      const n = Math.max(4, Math.ceil(Math.abs(dy) / 0.17));
      const runStep = len / n;
      const riseStep = dy / n;
      const dir = Math.sign(r.b - r.a);
      for (let i = 0; i < n; i++) {
        const s0 = r.a + dir * runStep * i;
        const s1 = s0 + dir * runStep;
        const top = ya + riseStep * (i + 1);
        const bx0 = Math.min(s0, s1);
        const bx1 = Math.max(s0, s1);
        this.box((bx0 + bx1) / 2, top - 0.12, (za + zb) / 2, bx1 - bx0, 0.24, zb - za, mat(0x8f8b84, 0.92, 0, 0.1));
        // invisible-ish walk collider (visible geometry carries the look)
        this.addCollider(bx0, bx1, top - 0.24, top, za, zb, 'barrier', false, true);
        this.steps.push({ minX: bx0, maxX: bx1, minZ: za, maxZ: zb, top });
      }
      // stringer + handrail (decorative, never blocks movement)
      const ang = Math.atan2(dy, r.b - r.a);
      const span = Math.hypot(len, Math.abs(dy));
      const cx = (r.a + r.b) / 2;
      const cy = (ya + yb) / 2;
      for (const off of lane === 'N' ? [za + 0.02, zb - 0.02] : [za + 0.02, zb - 0.02]) {
        const beam = new THREE.Mesh(new THREE.BoxGeometry(span, 0.16, 0.06), mat(0x2e3238, 0.6, 0.5, 0.4));
        beam.position.set(cx, cy - 0.16, off);
        beam.rotation.z = ang;
        beam.castShadow = true;
        this.group.add(beam);
      }
      const railZ = lane === 'N' ? zb - 0.02 : za + 0.02;
      const rail = new THREE.Mesh(new THREE.BoxGeometry(span, 0.07, 0.05), mat(0x1e2126, 0.45, 0.7, 0.5));
      rail.position.set(cx, cy + 0.92, railZ);
      rail.rotation.z = ang;
      rail.castShadow = true;
      this.group.add(rail);
      for (let i = 0; i <= n; i += 2) {
        const t = i / n;
        const px = r.a + (r.b - r.a) * t;
        const py = ya + dy * t;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.95, 0.035), mat(0x1e2126, 0.45, 0.7, 0.5));
        post.position.set(px, py + 0.48, railZ);
        post.castShadow = true;
        this.group.add(post);
      }
    };
    mk('N', runA, y0, yMid);
    mk('S', runB, yMid, y1);
    // half landing at the east end, spans both lanes
    this.slabPiece(xe - 1.0, xe - 0.1, zN + 0.05, zS - 0.05, yMid, mat(0x8b8880, 0.94, 0, 0.08), 0.26);
    this.addCollider(xe - 1.0, xe - 0.1, yMid - 0.26, yMid, zN + 0.05, zS - 0.05, 'barrier', false, true);
    this.steps.push({ minX: xe - 1.0, maxX: xe - 0.1, minZ: zN + 0.05, maxZ: zS - 0.05, top: yMid });
    // top landing edge strip (drawn only, the slab of the upper floor carries it)
    /*
     * Slab opening. The well has to clear the whole flight, not just the part
     * above it: the plates used to be cut only over the south lane, so the
     * upper slab could graze the nose of the last step and the half landing.
     * The hole now starts a 13 cm margin west of the first step of the top
     * flight and spans both lanes up to the inner face of the east wall, plus
     * the full depth of the core, so no slab edge can ever intersect a step,
     * a stringer or a landing.
     */
    const hole = {
      minX: runB.b - 0.13,
      maxX: xe + 0.02,
      minZ: zMid + 0.02,
      maxZ: zS + 0.02,
    };
    this.holes.push({ layer: layer + 1, ...hole });
    // guard rails around the hole on the upper floor
    const railM = mat(0x23262b, 0.45, 0.65, 0.45);
    const guard = (x0: number, x1: number, z0: number, z1: number) => {
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      /*
       * The visual rails hug a 12 cm band, while the blocking collider is the
       * thin lip itself. A full-width sleeping of the collider (the previous
       * version) ate the 60 cm walkway between the well and the corridor wall
       * and made every upper-floor room unreachable.
       */
      const w = Math.max(0.06, x1 - x0);
      const d = Math.max(0.06, z1 - z0);
      const vx = w > d ? w : 0.12;
      const vz = w > d ? 0.12 : d;
      this.box(cx, y1 + 0.5, cz, vx, 0.06, vz, railM);
      this.box(cx, y1 + 1.0, cz, vx, 0.07, vz, railM);
      const c = this.addCollider(x0, x1, y1, y1 + 1.02, z0, z1, 'barrier', true);
      this.edgeColliders.push(c);
      const n = Math.max(2, Math.round(Math.max(w, d) / 0.65));
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const px = w > d ? x0 + (x1 - x0) * t : cx;
        const pz = w > d ? cz : z0 + (z1 - z0) * t;
        this.box(px, y1 + 0.5, pz, 0.04, 1.0, 0.04, railM);
      }
    };
    /*
     * Guards follow the enlarged well: the north lip separates the upper
     * walkway from the drop along the whole opening, the west lip closes the
     * gap the wider cut left near the top of flight 2, and the east lip stays
     * flush with the facade. The exit portal itself is kept clear.
     */
    /*
     * North lip of the well: it separates the upper walkway (which runs along
     * the north lane over flight 1) from the drop. It starts at the top of
     * flight 2 so the landing itself stays open.
     */
    guard(hole.minX, hole.maxX, zMid - 0.055, zMid + 0.005);
    // east lip, flush with the facade wall
    guard(hole.maxX - 0.06, hole.maxX, hole.minZ, hole.maxZ);
    const legA: StairLeg = { minX: Math.min(runA.a, runA.b), maxX: Math.max(runA.a, runA.b), minZ: zN + 0.08, maxZ: zMid - 0.06, axis: 'x', a: runA.a, b: runA.b, y0, y1: yMid };
    const legB: StairLeg = { minX: Math.min(runB.a, runB.b), maxX: Math.max(runB.a, runB.b), minZ: zMid + 0.06, maxZ: zS - 0.08, axis: 'x', a: runB.a, b: runB.b, y0: yMid, y1 };
    const entry = { x: xs + 0.55, z: zc - 0.72 };
    const exit = { x: xs + 0.55, z: zc + 0.72 };
    const len = Math.abs(runA.b - runA.a) + Math.abs(runB.b - runB.a) + 1.4;
    const core: StairCore = { from: layer, to: layer + 1, legs: [legA, legB], hole, entry, exit, len };
    void legA;
    void legB;
    return core;
  }

  private buildFloorSlab(layer: number, x0: number, x1: number, z0: number, z1: number, hole: { minX: number; maxX: number; minZ: number; maxZ: number } | null) {
    const top = layer * FLOOR_H;
    const m = mat(0x9b968c, 0.95, 0, 0.08);
    if (!hole) {
      this.slabPiece(x0, x1, z0, z1, top, m);
      this.decks.push({ layer, minX: x0, maxX: x1, minZ: z0, maxZ: z1, y: top });
      return;
    }
    // split on x: everything west of the hole, the south strip beside it, and everything east
    const hx0 = clamp(hole.minX, x0, x1);
    const hx1 = clamp(hole.maxX, x0, x1);
    const hz0 = clamp(hole.minZ, z0, z1);
    const hz1 = clamp(hole.maxZ, z0, z1);
    if (hx0 > x0) {
      this.slabPiece(x0, hx0, z0, z1, top, m);
      this.decks.push({ layer, minX: x0, maxX: hx0, minZ: z0, maxZ: z1, y: top });
    }
    if (hx1 < x1) {
      this.slabPiece(hx1, x1, z0, z1, top, m);
      this.decks.push({ layer, minX: hx1, maxX: x1, minZ: z0, maxZ: z1, y: top });
    }
    if (hz0 > z0) {
      this.slabPiece(hx0, hx1, z0, hz0, top, m);
      this.decks.push({ layer, minX: hx0, maxX: hx1, minZ: z0, maxZ: hz0, y: top });
    }
    if (hz1 < z1) {
      this.slabPiece(hx0, hx1, hz1, z1, top, m);
      this.decks.push({ layer, minX: hx0, maxX: hx1, minZ: hz1, maxZ: z1, y: top });
    }
  }

  // ---------- building ----------
  private buildBuilding() {
    const rng = this.rng;
    const { hx, hz, W, D } = this;
    const nF = this.floors;
    const zc = this.zc;
    const zN = zc - CH;
    const zS = zc + CH;
    const xIn0 = -hx + EXT_T / 2;
    const xIn1 = hx - EXT_T / 2;

    // stair cores: west for floor 0->1, east for 1->2 (mirrored when only one)
    this.coreOf = [];
    for (let l = 0; l < nF; l++) this.coreOf.push({ west: null, east: null });
    const cores: StairCore[] = [];
    if (nF >= 2) {
      const westFirst = nF === 2 ? rng.chance(0.6) : true;
      const c0 = this.buildCore(0, westFirst ? 'W' : 'E');
      cores.push(c0);
      if (westFirst) this.coreOf[0].west = c0;
      else this.coreOf[0].east = c0;
      if (westFirst) this.coreOf[1].west = c0;
      else this.coreOf[1].east = c0;
      if (nF >= 3) {
        const side: 'W' | 'E' = westFirst ? 'E' : 'W';
        const c1 = this.buildCore(1, side);
        cores.push(c1);
        if (side === 'W') this.coreOf[1].west = c1;
        else this.coreOf[1].east = c1;
        if (side === 'W') this.coreOf[2].west = c1;
        else this.coreOf[2].east = c1;
      }
    }
    this.cores = cores;

    // floors: slabs above ground level, with the stair wells cut out
    for (let l = 1; l < nF; l++) {
      const hole = this.holes.find((h) => h.layer === l) ?? null;
      this.buildFloorSlab(l, xIn0 - EXT_T / 2, xIn1 + EXT_T / 2, -hz - EXT_T / 2, hz + EXT_T / 2, hole);
    }
    // roof
    const roofTop = nF * FLOOR_H;
    const roof = this.box(0, roofTop + 0.16, 0, W + 0.8, 0.32, D + 0.8, mat(0x2d2f33, 0.9, 0, 0.1));
    roof.receiveShadow = true;
    this.addCollider(-hx - 0.4, hx + 0.4, roofTop, roofTop + 0.32, -hz - 0.4, hz + 0.4, 'wall', false);
    for (let i = 0; i < 5; i++) {
      const ac = this.box(rng.range(-hx + 3, hx - 3), roofTop + 0.7, rng.range(-hz + 2, hz - 2), 1.6, 0.6, 1.1, mat(0x7a7d80, 0.6, 0.6, 0.5));
      ac.castShadow = true;
    }
    // roof parapet
    const parM = mat(0x7d756a, 0.92, 0, 0.1);
    const parH = 0.9;
    this.box(0, roofTop + parH / 2, hz + 0.25, W + 0.6, parH, 0.28, parM);
    this.box(0, roofTop + parH / 2, -hz - 0.25, W + 0.6, parH, 0.28, parM);
    this.box(hx + 0.25, roofTop + parH / 2, 0, 0.28, parH, D + 0.6, parM);
    this.box(-hx - 0.25, roofTop + parH / 2, 0, 0.28, parH, D + 0.6, parM);
    this.addCollider(-hx - 0.4, hx + 0.4, roofTop, roofTop + parH, hz + 0.1, hz + 0.4, 'wall', true);
    this.addCollider(-hx - 0.4, hx + 0.4, roofTop, roofTop + parH, -hz - 0.4, -hz - 0.1, 'wall', true);
    this.addCollider(hx + 0.1, hx + 0.4, roofTop, roofTop + parH, -hz - 0.4, hz + 0.4, 'wall', true);
    this.addCollider(-hx - 0.4, -hx - 0.1, roofTop, roofTop + parH, -hz - 0.4, hz + 0.4, 'wall', true);

    // ---- room layout per floor
    const ext = this.wallMat(0x9a6a52, true);
    const intM = [this.wallMat(0xcfc7b8), this.wallMat(0xb9c0c4), this.wallMat(0xd2c4a4), this.wallMat(0xaab4a6)];
    const intCorr = this.wallMat(0xc4c8c8);
    const woodMap = makeWood(256);
    const tileMap = makeTile(256, 0.9);
    this.floorMats = {
      office: withEnv(new THREE.MeshStandardMaterial({ color: 0x8d9095, roughness: 0.68, map: this.tex.grain }), 0.22),
      storage: withEnv(new THREE.MeshStandardMaterial({ color: 0x77746f, roughness: 0.88, map: this.tex.grain }), 0.15),
      living: withEnv(new THREE.MeshPhysicalMaterial({ color: 0xb08c62, roughness: 0.55, map: woodMap.map, roughnessMap: woodMap.rough, clearcoat: 0.15, clearcoatRoughness: 0.4, envMap: getEnv(), envMapIntensity: 0.3 }), 0.3),
      corridor: withEnv(new THREE.MeshPhysicalMaterial({ color: 0x9a9ea3, roughness: 0.3, metalness: 0.05, map: tileMap, clearcoat: 0.3, clearcoatRoughness: 0.25, envMap: getEnv(), envMapIntensity: 0.55 }), 0.5),
      lobby: withEnv(new THREE.MeshPhysicalMaterial({ color: 0x9d9182, roughness: 0.28, metalness: 0.04, map: tileMap, clearcoat: 0.35, clearcoatRoughness: 0.22, envMap: getEnv(), envMapIntensity: 0.6 }), 0.55),
      stair: withEnv(new THREE.MeshStandardMaterial({ color: 0x8a8a86, roughness: 0.8, map: this.tex.grain }), 0.2),
      berth: withEnv(new THREE.MeshStandardMaterial({ color: 0x8a7a68, roughness: 0.7, map: this.tex.grain }), 0.2),
    };

    const types: RoomType[] = ['office', 'storage', 'living'];
    const entrancesRaw: { side: 'N' | 'S' | 'W' | 'E'; x: number }[] = [];
    const nEnt = [2, 3, 3][this.settings.size];
    // entrance plan: A always front (lobby), B on the side of the stair core, C rear, D side
    entrancesRaw.push({ side: 'S', x: 0 });
    entrancesRaw.push({ side: 'W', x: 0 });
    entrancesRaw.push({ side: 'N', x: 0 });
    if (nEnt > 3) entrancesRaw.push({ side: 'E', x: 0 });
    if (this.settings.size === 0 && rng.chance(0.5)) {
      // small buildings keep two entrances: drop the rear one
      entrancesRaw.splice(2, 1);
    }

    for (let l = 0; l < nF; l++) {
      const base = l * FLOOR_H;
      /*
       * Room bands stop at the stair shafts. A core is a full-height chute: if
       * a room started above its well, its floor plane would sit inside the
       * flight and the landing strip would read as solid floor, so the bands
       * are inset by the core footprint plus the wall thickness on every floor,
       * not only on the floor where the core begins.
       */
      // coreOf[l] is filled for every floor a core passes through (from and to),
      // so this is exactly the set of shafts that cut through this storey
      const anyWest = this.coreOf[l].west;
      const anyEast = this.coreOf[l].east;
      const roomX0 = anyWest ? xIn0 + CORE_W + 0.3 : xIn0 + 0.1;
      const roomX1 = anyEast ? xIn1 - CORE_W - 0.3 : xIn1 - 0.1;
      // cut points for the front and back wings
      const cut = () => {
        const cuts = [roomX0];
        let x = roomX0;
        let guard = 0;
        while (x < roomX1 - 0.1 && guard++ < 20) {
          const rem = roomX1 - x;
          let w = rng.range(5.0, 8.2);
          if (rem - w < 5.0) w = rem;
          x += w;
          cuts.push(Math.min(x, roomX1));
        }
        if (cuts[cuts.length - 1] < roomX1 - 0.5) cuts[cuts.length - 1] = roomX1;
        return cuts;
      };
      const fCuts = cut();
      const bCuts = cut();
      const mkRoom = (type: RoomType, x0: number, x1: number, z0: number, z1: number): Room => {
        const room: Room = {
          index: this.rooms.length,
          type,
          layer: l,
          minX: x0 + 0.12,
          maxX: x1 - 0.12,
          minZ: z0 + 0.12,
          maxZ: z1 - 0.12,
          center: new THREE.Vector3((x0 + x1) / 2, base, (z0 + z1) / 2),
          door: null,
          doorOut: new THREE.Vector3(),
          doorIn: new THREE.Vector3(),
          doors: [],
          sweep: [],
          cleared: false,
          area: (x1 - x0) * (z1 - z0),
          spawnable: type !== 'corridor' && type !== 'stair',
        };
        this.rooms.push(room);
        return room;
      };
      const corridor = mkRoom('corridor', -hx + EXT_T / 2, hx - EXT_T / 2, zN, zS);
      corridor.minZ = zN + 0.1;
      corridor.maxZ = zS - 0.1;
      corridor.center.set(0, base, zc);
      const frontRooms: Room[] = [];
      const backRooms: Room[] = [];
      const usedThisFloor = new Set<number>();
      /*
       * Story-aware layout. A floor never cuts its room bands at the same x as
       * the storey below, so load-bearing walls land on top of each other only
       * on purpose; this is what gives the building its non-linear vertical
       * structure. The layout also remembers which room types are already on
       * this storey and avoids two identical neighbours when it has a choice.
       */
      /*
       * Both wings share the same partition rhythm. Enumerating the union of
       * cut points guarantees that at every x where a wall exists on either
       * side of the corridor, there is a matching room boundary on the other
       * side too. That keeps the load-bearing grid plumb and, more importantly,
       * lets the corridor windows between paired rooms actually open into a
       * room.
       */
      const mergeCuts = (a: number[], b: number[]) => {
        const all = [...a, ...b].sort((p, q) => p - q);
        const out: number[] = [];
        for (const x of all) if (!out.length || x - out[out.length - 1] > 3.2) out.push(x);
        out[out.length - 1] = Math.max(a[a.length - 1], b[b.length - 1]);
        return out;
      };
      const bandCuts = mergeCuts(fCuts, bCuts);
      const f2 = bandCuts.filter((x) => x >= fCuts[0] - 0.01 && x <= fCuts[fCuts.length - 1] + 0.01);
      const b2 = bandCuts.filter((x) => x >= bCuts[0] - 0.01 && x <= bCuts[bCuts.length - 1] + 0.01);
      f2[0] = fCuts[0];
      f2[f2.length - 1] = fCuts[fCuts.length - 1];
      b2[0] = bCuts[0];
      b2[b2.length - 1] = bCuts[bCuts.length - 1];
      fCuts.length = 0;
      fCuts.push(...f2);
      bCuts.length = 0;
      bCuts.push(...b2);
      const seq = fCuts.length - 1;
      for (let i = 0; i < seq; i++) {
        let type: RoomType = rng.pick(types);
        if (i === 0 && rng.chance(0.4)) type = 'office';
        if (usedThisFloor.has(types.indexOf(type)) && usedThisFloor.size < types.length && rng.chance(0.55)) {
          const other = types.find((t) => !usedThisFloor.has(types.indexOf(t)));
          if (other) type = other;
        }
        usedThisFloor.add(types.indexOf(type));
        frontRooms.push(mkRoom(type, fCuts[i], fCuts[i + 1], zS, hz - EXT_T / 2));
      }
      for (let i = 0; i < bCuts.length - 1; i++) {
        let type: RoomType = rng.pick(types);
        if (usedThisFloor.has(types.indexOf(type)) && usedThisFloor.size < types.length && rng.chance(0.55)) {
          const other = types.find((t) => !usedThisFloor.has(types.indexOf(t)));
          if (other) type = other;
        }
        usedThisFloor.add(types.indexOf(type));
        backRooms.push(mkRoom(type, bCuts[i], bCuts[i + 1], -hz + EXT_T / 2, zN));
      }
      // ground floor lobby sits exactly behind the main street door at x = 0
      if (l === 0) {
        const mid = frontRooms.find((r) => r.minX - 0.4 <= 0 && r.maxX + 0.4 >= 0) ?? frontRooms.reduce((best, r) => (Math.abs(r.center.x) < Math.abs(best.center.x) ? r : best), frontRooms[0]);
        mid.type = 'lobby';
        mid.spawnable = false;
        // widen the entrance opening to the lobby centre is NOT needed: it is already at x = 0
      }
      if (l === nF - 1 && nF >= 2) {
        const mid = backRooms.reduce((best, r) => (Math.abs(r.center.x) < Math.abs(best.center.x) ? r : best), backRooms[0]);
        mid.type = 'berth';
      }

      // ---- doors between rooms and corridor
      const fDoors: { at: number; w: number; o0: number; o1: number }[] = [];
      const bDoors: { at: number; w: number; o0: number; o1: number }[] = [];
      for (const r of [...frontRooms, ...backRooms]) {
        const front = r.center.z > zc;
        const wallZ = front ? zS : zN;
        const lo = front ? zS : -hz + EXT_T / 2;
        const hi = front ? hz - EXT_T / 2 : zN;
        const dz = front ? 1 : -1;
        const dx = clamp(r.center.x + rng.range(-1.4, 1.4), r.minX + 1.1, r.maxX - 1.1);
        r.door = new THREE.Vector3(dx, base, wallZ);
        r.doorOut = new THREE.Vector3(dx, base, wallZ - dz * 1.15);
        r.doorIn = new THREE.Vector3(dx, base, wallZ + dz * 1.25);
        r.doors.push({ x: dx, z: wallZ, nx: 0, nz: dz, layer: l });
        if (front) fDoors.push({ at: dx, w: DOOR_W, o0: 0, o1: DOOR_H });
        else bDoors.push({ at: dx, w: DOOR_W, o0: 0, o1: DOOR_H });
        // 25% of rooms get a second door into the neighbouring room (flanking route)
        if (rng.chance(0.3)) {
          const neighbors = (front ? frontRooms : backRooms).filter((o) => o !== r && Math.abs(o.center.x - r.center.x) < 12);
          if (neighbors.length) {
            const nb = rng.pick(neighbors);
            const side = nb.center.x > r.center.x ? 1 : -1;
            const wallX = side > 0 ? r.maxX + 0.12 : r.minX - 0.12;
            if (Math.abs(wallX - (side > 0 ? nb.minX - 0.12 : nb.maxX + 0.12)) < 0.3) {
              const dz2 = clamp(r.center.z + rng.range(-1.2, 1.2), Math.min(lo, hi) + 1.2, Math.max(lo, hi) - 1.2);
              r.doors.push({ x: wallX, z: dz2, nx: side, nz: 0, layer: l });
              r.internal = r.internal ?? [];
              r.internal.push({ x: wallX, z: dz2, side, room: nb.index });
              nb.internal = nb.internal ?? [];
              nb.internal.push({ x: wallX, z: dz2, side: -side, room: r.index });
            }
          }
        }
        r.sweep = [
          new THREE.Vector3(r.center.x, base, r.center.z),
          new THREE.Vector3(r.minX + 1.0, base, r.center.z + dz * 1.3),
          new THREE.Vector3(r.maxX - 1.0, base, r.center.z + dz * 1.3),
          new THREE.Vector3(r.maxX - 1.0, base, r.minZ + 1.0),
          new THREE.Vector3(r.minX + 1.0, base, r.maxZ - 1.0),
        ];
      }
      // floor cover for rooms
      for (const r of [...frontRooms, ...backRooms, corridor]) {
        const g = new THREE.PlaneGeometry(Math.max(0.2, r.maxX - r.minX + 0.24), Math.max(0.2, r.maxZ - r.minZ + 0.24));
        const m = new THREE.Mesh(g, this.floorMats[r.type] ?? this.floorMats.office);
        m.rotation.x = -Math.PI / 2;
        m.position.set((r.minX + r.maxX) / 2, base + (l === 0 ? 0.022 : 0.028), (r.minZ + r.maxZ) / 2);
        m.receiveShadow = true;
        this.group.add(m);
      }

      // ---- interior walls
      this.wallRun(true, zS, -hx + EXT_T / 2, hx - EXT_T / 2, base, base + WALL_H, INT_T, fDoors, intCorr, 'int');
      this.wallRun(true, zN, -hx + EXT_T / 2, hx - EXT_T / 2, base, base + WALL_H, INT_T, bDoors, intCorr, 'int');
      const xWalls = new Set<number>();
      for (let i = 1; i < fCuts.length - 1; i++) xWalls.add(Math.round(fCuts[i] * 100));
      for (let i = 1; i < bCuts.length - 1; i++) xWalls.add(Math.round(bCuts[i] * 100));
      const usedX = new Set<number>();
      for (const r of [...frontRooms, ...backRooms]) {
        for (const d of r.doors) {
          if (Math.abs(d.nx) > 0.5) usedX.add(Math.round(d.x * 100));
        }
      }
      for (const key of xWalls) {
        const x = key / 100;
        /*
         * One run per shared edge: `front` only tells which band the cut lives
         * in, then every room boundary at this x gets its own wall, with the
         * interior doors collected as real openings. Building one wall across
         * the whole band (the previous behaviour) cut every room in two.
         */
        /*
         * One partition per shared edge. Two rooms on the same line produce the
         * same run from both sides, which used to draw two coplanar walls
         * (flickering seams). The run is therefore built once, from the room
         * with the lower index, and the second room only contributes its
         * doorways.
         */
        const ledges = new Set<string>();
        for (const rooms of [frontRooms, backRooms]) {
          for (let i = 0; i < rooms.length - 1; i++) {
            const a = rooms[i];
            const b = rooms[i + 1];
            const shared = Math.abs(b.minX - a.maxX) < 0.3 || Math.abs(a.minX - b.maxX) < 0.3;
            if (!shared) continue;
            const z0 = Math.max(a.minZ, b.minZ);
            const z1 = Math.min(a.maxZ, b.maxZ);
            if (z1 - z0 < 1.4) continue;
            const edge = `${x.toFixed(2)}|${z0.toFixed(2)}|${z1.toFixed(2)}|${l}`;
            if (ledges.has(edge)) continue;
            ledges.add(edge);
            const ops: { at: number; w: number; o0: number; o1: number }[] = [];
            for (const r of [a, b]) {
              for (const d of r.internal ?? []) {
                if (Math.abs(d.x - x) < 0.2 && d.z > z0 + 0.8 && d.z < z1 - 0.8) ops.push({ at: d.z, w: DOOR_W, o0: 0, o1: DOOR_H });
              }
            }
            this.wallRun(false, x, z0, z1, base, base + WALL_H, INT_T, ops, intM[a.index % intM.length], 'int');
          }
        }
      }
      // corridor windows into offices: glass bands that let bullets and eyes through
      for (const r of [...frontRooms, ...backRooms]) {
        if (r.type !== 'office' && r.type !== 'lobby') continue;
        if (!rng.chance(0.55)) continue;
        const wallZ = r.center.z > zc ? zS : zN;
        const wx = clamp(r.center.x + rng.range(-2.2, 2.2), r.minX + 1.4, r.maxX - 1.4);
        if (Math.abs(wx - (r.door?.x ?? 1e9)) < 2.2) continue;
        this.windowPane(wx, base + 1.55, wallZ, true, 1.6, 0.95, base, false);
      }
      void usedX;

      // ---- exterior walls with entrance doors, balcony doors, windows
      const extOps: Record<'N' | 'S' | 'W' | 'E', { at: number; w: number; o0: number; o1: number }[]> = { N: [], S: [], W: [], E: [] };
      const entThisFloor = entrancesRaw.filter((e, i) => l === 0 && (i < nEnt || e.side === 'W'));
      for (const e of entThisFloor) {
        const at = e.side === 'N' || e.side === 'S' ? 0 : zc;
        extOps[e.side].push({ at, w: DOOR_W + 0.3, o0: 0, o1: DOOR_H + 0.2 });
      }
      // rear terrace doorway on the top floor (cut into the facade itself)
      if (l === nF - 1 && nF >= 2) {
        const tw = Math.min(this.W * 0.52, 12);
        if (tw / 2 > DOOR_W) extOps.N.push({ at: 0, w: DOOR_W, o0: 0, o1: DOOR_H });
      }
      // balcony doors on upper floors
      const balconyRooms: Room[] = [];
      if (l >= 1) {
        const cands = frontRooms.filter((r) => Math.abs(r.center.x) < hx - 4);
        const pick = rng.shuffle([...cands]).slice(0, Math.min(2, Math.max(1, Math.floor(cands.length / 2))));
        for (const r of pick) balconyRooms.push(r);
        for (const r of balconyRooms) {
          extOps.S.push({ at: r.center.x, w: DOOR_W, o0: 0, o1: DOOR_H });
        }
      }
      // windows rows on every floor
      const winXs: number[] = [];
      for (let x = -hx + 3; x < hx - 2.5; x += rng.range(3.0, 4.2)) winXs.push(x);
      for (const x of winXs) {
        if (!extOps.S.some((o) => Math.abs(o.at - x) < 2.6)) extOps.S.push({ at: x, w: 1.4, o0: 1.45, o1: 2.55 });
      }
      const backWin: number[] = [];
      for (let x = -hx + 4; x < hx - 3; x += rng.range(3.4, 5.0)) backWin.push(x);
      for (const x of backWin) {
        if (!extOps.N.some((o) => Math.abs(o.at - x) < 2.6)) extOps.N.push({ at: x, w: 1.3, o0: 1.45, o1: 2.5 });
      }
      for (const z of [zc - CH - 2.2, zc + CH + 2.2]) {
        extOps.W.push({ at: z, w: 1.1, o0: 1.5, o1: 2.5 });
        extOps.E.push({ at: z, w: 1.1, o0: 1.5, o1: 2.5 });
      }
      this.wallRun(true, hz, -hx, hx, base, base + WALL_H, EXT_T, extOps.S, ext, 'ext');
      this.wallRun(true, -hz, -hx, hx, base, base + WALL_H, EXT_T, extOps.N, ext, 'ext');
      this.wallRun(false, -hx, -hz, hz, base, base + WALL_H, EXT_T, extOps.W, ext, 'ext');
      this.wallRun(false, hx, -hz, hz, base, base + WALL_H, EXT_T, extOps.E, ext, 'ext');

      // glass panes + sun shafts
      for (const o of extOps.S) if (o.o0 > 0) this.windowPane(o.at, base + o.o1 - 0.55, hz, true, o.w, o.o1 - o.o0, base, l === 0 && rng.chance(0.7));
      for (const o of extOps.N) if (o.o0 > 0) this.windowPane(o.at, base + o.o1 - 0.55, -hz, true, o.w, o.o1 - o.o0, base, false);
      for (const o of extOps.W) if (o.o0 > 0) this.windowPane(-hx, base + o.o1 - 0.55, o.at, false, o.w, o.o1 - o.o0, base, false);
      for (const o of extOps.E) if (o.o0 > 0) this.windowPane(hx, base + o.o1 - 0.55, o.at, false, o.w, o.o1 - o.o0, base, false);

      // door leaves
      for (const r of [...frontRooms, ...backRooms]) {
        if (r.door) this.doorLeaf(r.door.x, r.door.z, true, r.center.z > zc ? 1 : -1, base);
      }

      // wall-mounted corridor lamps
      for (let x = -hx + 3; x < hx - 1; x += 6.5) this.lampFixture(x, base, zc, this.roomColor(corridor));

      // balconies
      for (const r of balconyRooms) {
        const bx0 = clamp(r.center.x - 1.7, -hx + 0.6, hx - 0.6);
        const bx1 = clamp(r.center.x + 1.7, -hx + 0.6, hx - 0.6);
        this.buildBalcony(l, bx0, bx1, hz);
        this.balconies.push({ layer: l, minX: bx0, maxX: bx1, minZ: hz + 0.15, maxZ: hz + 1.55, z: hz });
      }

      // ground-floor street entrance markers are created after the loop
      // spawn rooms bookkeeping
      for (const r of [...frontRooms, ...backRooms]) {
        r.area = Math.max(4, (r.maxX - r.minX) * (r.maxZ - r.minZ));
      }
      this.occupied.push({ minX: -hx, maxX: hx, minZ: -hz, maxZ: hz });
    }

    // rear terrace on the top floor (set-back deck over a single-storey annex)
    const topL = nF - 1;
    if (topL >= 1) this.buildTerrace(topL);

    // ---- entrance markers
    const entranceRooms: number[] = [];
    for (const e of entrancesRaw) {
      let room: Room | null = null;
      if (e.side === 'W' || e.side === 'E') room = this.rooms.find((r) => r.layer === 0 && r.type === 'corridor') ?? null;
      else if (e.side === 'S') room = this.rooms.find((r) => r.layer === 0 && r.type === 'lobby') ?? null;
      else room = this.rooms.find((r) => r.layer === 0 && r.type === 'storage' && r.center.z < 0) ?? this.rooms.find((r) => r.layer === 0 && r.spawnable && r.center.z < 0) ?? null;
      entranceRooms.push(room ? room.index : 0);
      const dir = e.side === 'S' ? new THREE.Vector3(0, 0, 1) : e.side === 'N' ? new THREE.Vector3(0, 0, -1) : e.side === 'W' ? new THREE.Vector3(-1, 0, 0) : new THREE.Vector3(1, 0, 0);
      const door = e.side === 'S' ? new THREE.Vector3(0, 0, hz) : e.side === 'N' ? new THREE.Vector3(room ? clamp(room.center.x, -hx + 2, hx - 2) : 0, 0, -hz) : e.side === 'W' ? new THREE.Vector3(-hx, 0, zc) : new THREE.Vector3(hx, 0, zc);
      this.entrances.push({ id: '', door, out: door.clone().addScaledVector(dir, 3), inn: door.clone().addScaledVector(dir, -1.8), dir, room: room ? room.index : 0, layer: 0 });
    }
    this.entrances.forEach((e, i) => {
      e.id = String.fromCharCode(65 + i);
      const room = this.rooms[e.room];
      if (room) room.doors.push({ x: e.door.x, z: e.door.z, nx: -e.dir.x, nz: -e.dir.z, layer: 0 });
    });
    // navy markers
    const tgl = glowTexture();
    for (const e of this.entrances) {
      const alongX = Math.abs(e.dir.z) > 0.5;
      this.doorLeaf(e.door.x, e.door.z + (alongX ? 0 : 0), alongX, -(alongX ? e.dir.z : e.dir.x), 0);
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
      const g = new THREE.Group();
      g.add(pole, ring, lab, halo);
      this.group.add(g);
    }

    // building sign
    const names = ['БАНК', 'ЮВЕЛИР', 'ЛОМБАРД', 'ОФИСЫ', 'МАГАЗИН'];
    this.buildingName = rng.pick(names);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.5),
      new THREE.MeshBasicMaterial({ map: textTexture(this.buildingName, '#ffffff', 512, 128, '800 84px Arial'), color: new THREE.Color(0xffd9a0).multiplyScalar(1.8), transparent: true }),
    );
    sign.position.set(rng.range(-hx / 2, hx / 2), FLOOR_H + 1.4, hz + 0.45);
    this.group.add(sign);

    // scattered corridor clutter (never blocks doors: placed against the walls)
    for (let l = 0; l < nF; l++) {
      const base = l * FLOOR_H;
      const inCore = (x: number) =>
        this.cores.some((c) => {
          if (c.from !== l && c.to !== l) return false;
          const lo = Math.min(c.entry.x, c.exit.x) - 0.9;
          const hi = Math.max(c.hole.minX, c.hole.maxX) + 0.6;
          return x > lo && x < hi;
        });
      // every doorway that opens into the corridor on this floor, with its side
      const doorXs = this.rooms
        .filter((r) => r.layer === l && r.door)
        .map((r) => ({ x: r.door!.x, side: Math.sign(r.door!.z - zc) }));
      for (let i = 0; i < 2 + this.settings.size; i++) {
        const p = this.makeProp('plant');
        const x = rng.range(-hx + 2.2, hx - 2.2);
        // hug the corridor wall and stay clear of every stair landing
        const side = rng.chance(0.5) ? 1 : -1;
        const pz = zc + side * (CH - 0.3);
        if (inCore(x)) continue;
        // never park a pot in a doorway: 1.7 m of clearance on that side
        if (doorXs.some((d) => d.side === side && Math.abs(d.x - x) < 1.7)) continue;
        if (this.holes.some((h) => h.layer === l && x > h.minX - 0.9 && x < h.maxX + 0.9)) continue;
        p.g.position.set(x, base + 0.02, pz);
        this.group.add(p.g);
        this.addCollider(x - 0.23, x + 0.23, base, base + 1.3, pz - 0.23, pz + 0.23, 'prop', false);
      }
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
    this.dust = new THREE.Points(dg, new THREE.PointsMaterial({ color: 0xffe2b0, size: 0.035, transparent: true, opacity: 0.4, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.dust.frustumCulled = false;
    this.group.add(this.dust);

    this.roomCount = this.rooms.filter((r) => r.type !== 'corridor').length;
    this.dustLayer = 0;
  }

  private roomColor(r: Room) {
    return r.type === 'living' ? 0xffd9a0 : r.type === 'storage' ? 0xd4e6d4 : r.type === 'lobby' ? 0xffe6c0 : 0xe0ecff;
  }

  private buildBalcony(layer: number, x0: number, x1: number, wallZ: number) {
    const y = layer * FLOOR_H;
    const depth = 1.5;
    const z0 = wallZ;
    const z1 = wallZ + depth;
    this.slabPiece(x0, x1, z0, z1, y, mat(0x8d8a84, 0.92, 0, 0.1), 0.24);
    this.decks.push({ layer, minX: x0, maxX: x1, minZ: z0, maxZ: z1, y });
    const railM = mat(0x2a2d31, 0.5, 0.6, 0.45);
    const glassM = new THREE.MeshPhysicalMaterial({ color: 0x9fb6c4, roughness: 0.05, metalness: 0.1, transmission: 0.55, transparent: true, opacity: 0.4, envMap: getEnv(), envMapIntensity: 1.2 });
    // parapet: solid low wall + glass above
    const put = (cx: number, cz: number, w: number, d: number) => {
      this.box(cx, y + 0.5, cz, w, 1.0, d, railM);
      this.box(cx, y + 0.95, cz, Math.max(w, 0.04), 0.42, Math.max(d, 0.04), glassM);
      const c = this.addCollider(cx - w / 2, cx + w / 2, y, y + 1.16, cz - d / 2, cz + d / 2, 'barrier', true);
      this.edgeColliders.push(c);
    };
    put((x0 + x1) / 2, z1 - 0.06, x1 - x0, 0.12);
    put(x0 + 0.06, (z0 + z1) / 2, 0.12, depth);
    put(x1 - 0.06, (z0 + z1) / 2, 0.12, depth);
  }

  private buildTerrace(layer: number) {
    const { hz } = this;
    const base = layer * FLOOR_H;
    const w = Math.min(this.W * 0.52, 12);
    const x0 = -w / 2;
    const x1 = w / 2;
    const z0 = -hz - 4.4;
    const z1 = -hz;
    // annex volume under the deck
    const annexM = this.wallMat(0x8a7462, true);
    const h = Math.max(0.2, base - 0.3);
    this.box((x0 + x1) / 2, h / 2, (z0 + z1) / 2, x1 - x0, h, z1 - z0, annexM, 2.2);
    this.addCollider(x0, x1, 0, base - 0.3, z0, z1, 'wall', false);
    this.slabPiece(x0 - 0.2, x1 + 0.2, z0 - 0.2, z1, base, mat(0x8f8b83, 0.92, 0, 0.1), 0.3);
    this.decks.push({ layer, minX: x0 - 0.2, maxX: x1 + 0.2, minZ: z0 - 0.2, maxZ: z1, y: base });
    this.terrace = { layer, minX: x0, maxX: x1, minZ: z0, maxZ: z1 };
    const railM = mat(0x2b2e33, 0.5, 0.6, 0.45);
    const put = (cx: number, cz: number, ww: number, dd: number) => {
      this.box(cx, base + 0.55, cz, ww, 1.1, dd, railM);
      const c = this.addCollider(cx - ww / 2, cx + ww / 2, base, base + 1.12, cz - dd / 2, cz + dd / 2, 'barrier', true);
      this.edgeColliders.push(c);
    };
    put((x0 + x1) / 2, z0 - 0.12, x1 - x0 + 0.3, 0.14);
    put(x0 - 0.12, (z0 + z1) / 2, 0.14, z1 - z0);
    put(x1 + 0.12, (z0 + z1) / 2, 0.14, z1 - z0);
    // the doorway itself is cut into the rear facade by buildBuilding; here the
    // leaf and the threshold that links the deck with the interior are added
    const doorX = 0;
    this.doorLeaf(doorX, -hz, true, -1, base);
    this.threshold(doorX - DOOR_W / 2, doorX + DOOR_W / 2, -hz + EXT_T / 2, -hz + EXT_T / 2 + 0.4, base);
    // connecting point through the doorway for nav
    this.decks.push({ layer, minX: doorX - 0.9, maxX: doorX + 0.9, minZ: -hz - 0.9, maxZ: -hz + 0.9, y: base });
    // terrace furniture: a couple of crates give cover up high
    const cr = this.makeProp('crate');
    cr.g.position.set(x0 + 1.2, base + 0.02, z0 + 1.2);
    this.group.add(cr.g);
    this.addCollider(x0 + 0.8, x0 + 1.6, base, base + 1.0, z0 + 0.8, z0 + 1.6, 'prop', true);
    const cr2 = this.makeProp('barrel');
    cr2.g.position.set(x1 - 1.1, base + 0.02, z0 + 1.0);
    this.group.add(cr2.g);
    this.addCollider(x1 - 1.42, x1 - 0.78, base, base + 0.95, z0 + 0.68, z0 + 1.32, 'prop', true);
  }

  private windowPane(x: number, y: number, z: number, alongX: boolean, w: number, h: number, base: number, beam = false) {
    /*
     * A pane is a real object now: a thin ballistic volume, one glass plane per
     * face and a metal frame that survives the break. It is still absent from
     * the body collider list (agents walk up to the sill, sight lines stay
     * open), but a round or a shoulder shatters it and the opening becomes a
     * navigable passage.
     */
    const half = alongX ? { x: w / 2, z: 0.05 } : { x: 0.05, z: w / 2 };
    const box: Box = {
      minX: x - half.x,
      maxX: x + half.x,
      minY: y - h / 2,
      maxY: y + h / 2,
      minZ: z - half.z,
      maxZ: z + half.z,
      kind: 'wall',
      cover: false,
      pane: true,
      paneId: this.windows.length,
    };
    const layer = Math.max(0, Math.round((base - 0.001) / FLOOR_H));
    const win: WindowPane = {
      id: this.windows.length,
      box,
      x,
      z,
      y,
      w,
      h,
      alongX,
      layer,
      sill: Math.max(0.3, y - h / 2 - base),
      broken: false,
      glass: [],
      cells: [],
    };
    this.glazing.push(box);
    this.windows.push(win);
    const g = new THREE.PlaneGeometry(w, h);
    for (const side of [1, -1]) {
      const gm = withEnv(new THREE.MeshStandardMaterial({ color: 0x1b2733, roughness: 0.08, metalness: 0.75, transparent: true, opacity: 0.62 }), 1.5);
      const m = new THREE.Mesh(g, gm);
      if (alongX) {
        m.position.set(x, y, z + side * (EXT_T / 2 + 0.02));
        m.rotation.y = side > 0 ? 0 : Math.PI;
      } else {
        m.position.set(x + side * (EXT_T / 2 + 0.02), y, z);
        m.rotation.y = (side * Math.PI) / 2;
      }
      m.castShadow = false;
      this.group.add(m);
      win.glass.push({ mesh: m, mat: gm });
    }
    this.buildWindowFrame(win);
    if (!beam) return;
    // fake sun shaft through the window
    const dir = SUN_DIR.clone().negate();
    const verts: number[] = [];
    const cols: number[] = [];
    const c = new THREE.Color(0xffcf87).multiplyScalar(0.1);
    const y1 = y + h / 2;
    const y0 = Math.max(base + 0.02, y - h / 2 - 1.0);
    const len1 = (y1 - base) / -dir.y;
    const len0 = (y0 - base) / -dir.y;
    const hw = w / 2;
    const corners: V3[] = [new THREE.Vector3(x - hw, y1, z - 0.2), new THREE.Vector3(x + hw, y1, z - 0.2), new THREE.Vector3(x + hw, y0, z - 0.2), new THREE.Vector3(x - hw, y0, z - 0.2)];
    const start = corners;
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
    const bm = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    bm.renderOrder = 3;
    this.group.add(bm);
    const patch = new THREE.Mesh(new THREE.PlaneGeometry(w * 1.1, w * 1.7), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffcf87).multiplyScalar(0.13), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    patch.rotation.x = -Math.PI / 2;
    patch.rotation.z = Math.atan2(dir.x, dir.z);
    patch.position.set(x + dir.x * len0 * 0.5, base + 0.03, z - 0.2 + dir.z * len0 * 0.5);
    this.group.add(patch);
  }

  /** sill, head and jambs of a window; they stay after the glass is gone */
  private buildWindowFrame(win: WindowPane) {
    const metal = mat(0x2b2f33, 0.55, 0.6, 0.3);
    const hw = win.w / 2;
    const hh = win.h / 2;
    const t = 0.07;
    const put = (u: number, v: number, du: number, dv: number) => {
      if (win.alongX) this.box(win.x + u, win.y + v, win.z, du, dv, EXT_T + 0.06, metal, 2);
      else this.box(win.x, win.y + v, win.z + u, EXT_T + 0.06, dv, du, metal, 2);
    };
    // head and sill are thicker, jambs are thin posts
    put(0, hh + t / 2, win.w + t * 2, t);
    put(0, -hh - t / 2, win.w + t * 2, t);
    put(-hw - t / 2, 0, t, win.h);
    put(hw + t / 2, 0, t, win.h);
    // the sill lip the player vaults over
    put(0, -hh - t, win.w + 0.24, 0.1);
    // a mullion in the middle of wide panes
    if (win.w > 1.5) put(0, 0, 0.05, win.h);
  }

  /**
   * Break a pane.
   *
   * Returns true the first time this pane is destroyed. Physics consequences:
   *  - the ballistic volume leaves `glazing`, rounds now fly straight through;
   *  - the glass mesh is hidden (the frame stays in place);
   *  - the wall cells behind the opening are carved out of the nav grid on the
   *    window's layer, so squads can path from the street into the room;
   *  - a vault portal is stored with its sill height.
   * The caller is responsible for the visual effects (shards, dust, sound).
   */
  breakWindow(id: number): WindowPane | null {
    const win = this.windows[id];
    if (!win || win.broken) return null;
    win.broken = true;
    this.windowsBroken++;
    for (const g of win.glass) {
      g.mesh.visible = false;
      g.mat.dispose();
    }
    win.glass.length = 0;
    const gi = this.glazing.indexOf(win.box);
    if (gi >= 0) this.glazing.splice(gi, 1);
    /*
     * Carve the wall cells. The wall itself is a collider; the opening is only
     * 1.1-1.6 m wide, which the nav grid samples at 0.5 m, so the frozen cells
     * have to be removed explicitly. Both sides of the wall are opened so the
     * portal connects the pavement with the room.
     */
    const x0 = win.alongX ? win.x - win.w / 2 + 0.06 : win.z - 0.25;
    const x1 = win.alongX ? win.x + win.w / 2 - 0.06 : win.z + 0.25;
    if (win.alongX) {
      const z0 = win.z - EXT_T / 2 - 0.45;
      const z1 = win.z + EXT_T / 2 + 0.45;
      this.nav.freeRectLayer(x0, x1, z0, z1, win.layer);
      for (let x = Math.floor(x0 / this.nav.cs) * this.nav.cs; x <= x1; x += this.nav.cs * 0.5) win.cells.push({ x, z: win.z, l: win.layer });
    } else {
      const z0 = win.z - win.w / 2 + 0.06;
      const z1 = win.z + win.w / 2 - 0.06;
      this.nav.freeRectLayer(win.x - EXT_T / 2 - 0.45, win.x + EXT_T / 2 + 0.45, z0, z1, win.layer);
      for (let z = z0; z <= z1; z += this.nav.cs * 0.5) win.cells.push({ x: win.x, z, l: win.layer });
    }
    // the body collider of the wall still blocks the aperture: the opening is
    // a separate vault volume, so bullets and bodies treat it as free space
    this.openings.push({ win: win.id, x: win.x, z: win.z, y: win.y, w: win.w, h: win.h, alongX: win.alongX, sill: win.sill, layer: win.layer });
    return win;
  }

  /** broken apertures, used for player vaulting and NPC window assaults */
  readonly openings: { win: number; x: number; z: number; y: number; w: number; h: number; alongX: boolean; sill: number; layer: number }[] = [];

  private lampFixture(x: number, base: number, z: number, color: number) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.05, 0.28), new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(1.15) }));
    m.position.set(x, base + WALL_H - 0.04, z);
    this.group.add(m);
    this.lamps.push({ pos: new THREE.Vector3(x, base + WALL_H - 0.5, z), color });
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
      case 'tallShelf': {
        add(0.08, 2.6, 0.6, metal, -1.0, 0, 0);
        add(0.08, 2.6, 0.6, metal, 1.0, 0, 0);
        for (let i = 0; i < 5; i++) {
          add(2.05, 0.05, 0.6, metal, 0, 0.15 + i * 0.55, 0);
          if (rng.chance(0.7)) add(rng.range(0.35, 0.8), 0.36, 0.4, mat(rng.pick([0x8a6c46, 0x4a5a6a, 0x6a4a4a, 0x7a7258]), 0.85, 0, 0.08), rng.range(-0.7, 0.7), 0.2 + i * 0.55, 0);
        }
        return { g, w: 2.1, d: 0.62, h: 2.6 };
      }
      case 'crate': {
        const s = rng.range(0.8, 1.2);
        add(s, s, s, mat(0x8a6c46, 0.85, 0, 0.1), 0, 0, 0);
        if (rng.chance(0.5)) add(s * 0.7, s * 0.7, s * 0.7, mat(0x7c6040, 0.85, 0, 0.1), 0.05, s, 0);
        return { g, w: s, d: s, h: s };
      }
      case 'pallet': {
        const s = 1.05;
        add(1.2, 0.14, 1.0, mat(0x9a7c52, 0.9, 0, 0.1), 0, 0, 0);
        add(0.9, 0.55, 0.85, mat(0x8a6c46, 0.88, 0, 0.08), 0, 0.14, 0);
        add(0.8, 0.5, 0.7, mat(0x7a6244, 0.88, 0, 0.08), 0.06, 0.69, 0.02);
        add(0.6, 0.45, 0.55, mat(0x8a7050, 0.88, 0, 0.08), -0.05, 1.19, -0.02);
        void s;
        return { g, w: 1.2, d: 1.0, h: 1.65 };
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
      case 'partition': {
        add(1.7, 0.06, 0.06, metal, 0, 1.28, 0);
        add(0.06, 1.34, 0.06, metal, -0.82, 0, 0);
        add(0.06, 1.34, 0.06, metal, 0.82, 0, 0);
        const gl = new THREE.Mesh(new THREE.BoxGeometry(1.62, 1.0, 0.02), new THREE.MeshPhysicalMaterial({ color: 0x9fb6c4, roughness: 0.06, metalness: 0.15, transmission: 0.5, transparent: true, opacity: 0.42, envMap: getEnv(), envMapIntensity: 1.1 }));
        gl.position.set(0, 0.76, 0);
        g.add(gl);
        add(1.7, 0.24, 0.05, mat(0x5a6068, 0.7, 0.2, 0.2), 0, 0.02, 0);
        return { g, w: 1.7, d: 0.12, h: 1.34 };
      }
      case 'kitchen': {
        add(2.1, 0.9, 0.85, mat(0x9a948a, 0.55, 0.1, 0.3), 0, 0, 0);
        add(2.14, 0.06, 0.9, mat(0x2c2f33, 0.4, 0.2, 0.5), 0, 0.9, 0);
        add(0.5, 0.02, 0.42, mat(0x7e848a, 0.25, 0.8, 0.8), -0.4, 0.93, 0);
        add(0.6, 0.6, 0.4, mat(0x3a3d42, 0.5, 0.3, 0.4), 0.55, 0.96, 0);
        return { g, w: 2.1, d: 0.9, h: 1.56 };
      }
      case 'fridge':
        add(0.72, 1.92, 0.7, mat(0xc8cac6, 0.35, 0.35, 0.6), 0, 0, 0);
        add(0.02, 0.5, 0.03, dark, 0.32, 1.2, 0.36);
        return { g, w: 0.72, d: 0.7, h: 1.92 };
      case 'sandbag': {
        const bag = mat(0x7d7460, 0.95, 0, 0.05);
        for (let r = 0; r < 3; r++)
          for (let c = -1; c <= 1; c++) {
            const off = r % 2 ? 0.16 : 0;
            const me = add(0.52, 0.24, 0.42, bag, c * 0.5 + off, r * 0.24, 0);
            me.rotation.y = rng.range(-0.12, 0.12);
          }
        return { g, w: 1.7, d: 0.5, h: 0.72 };
      }
      case 'overturned': {
        add(0.8, 0.05, 1.6, wood, 0, 0.72, 0);
        for (const sz of [-1, 1]) for (const sx of [-1, 1]) add(0.06, 0.72, 0.06, wood, sx * 0.35, 0, sz * 0.6);
        g.rotation.z = Math.PI / 2;
        g.rotation.y = rng.chance(0.5) ? 0 : Math.PI;
        const gh = new THREE.Group();
        const desk = g.children.slice();
        for (const d of desk) gh.add(d);
        gh.rotation.set(0, 0, Math.PI / 2 - 0.08);
        gh.position.y = 0.8;
        return { g: gh, w: 1.6, d: 0.85, h: 0.82 };
      }
      case 'locker': {
        for (let i = 0; i < 3; i++) add(0.42, 1.85, 0.45, mat(0x4a5e6a, 0.6, 0.4, 0.3), (i - 1) * 0.44, 0, 0);
        for (let i = 0; i < 3; i++) add(0.03, 0.2, 0.02, dark, (i - 1) * 0.44 + 0.14, 1.0, 0.23);
        return { g, w: 1.34, d: 0.45, h: 1.85 };
      }
      default: {
        add(2.4, 0.8, 0.5, mat(0x8c8a84, 0.92, 0, 0.15), 0, 0, 0);
        return { g, w: 2.4, d: 0.5, h: 0.8 };
      }
    }
  }

  /** builds props for a room, refusing anything that would seal a route */
  private furnish(r: Room, avoid: { minX: number; maxX: number; minZ: number; maxZ: number }[] = []) {
    const rng = this.rng;
    const base = r.layer * FLOOR_H;
    const lists: Record<string, string[]> = {
      office: ['desk', 'cabinet', 'partition', 'shelf', 'desk', 'plant', 'cabinet'],
      storage: ['crate', 'tallShelf', 'pallet', 'barrel', 'shelf', 'crate', 'locker'],
      living: ['sofa', 'table', 'bed', 'wardrobe', 'kitchen', 'fridge', 'sofa'],
      lobby: ['plant', 'cabinet', 'sofa', 'desk'],
      berth: ['overturned', 'sandbag', 'crate', 'cabinet'],
    };
    const list = lists[r.type] ?? lists.office;
    const n = clamp(Math.floor(r.area / 9), 2, r.type === 'storage' ? 8 : 6);
    const placed: Box[] = [];
    const doors = r.doors.map((d) => ({ x: d.x, z: d.z, nx: d.nx, nz: d.nz }));
    const doorZones = doors.map((d) => {
      const cx = d.x + d.nx * 1.35;
      const cz = d.z + d.nz * 1.35;
      return { minX: cx - 1.45, maxX: cx + 1.45, minZ: cz - 1.45, maxZ: cz + 1.45 };
    });
    /*
     * The furnisher never works against the stair shafts. Every core is a
     * full-height chute, so anything parked inside its footprint (or in the
     * landing strip beside the well) would end up floating a storey up when
     * the room below shares the wall.
     */
    const shaftZones: { minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
    for (const c of this.cores) {
      const x0 = Math.min(c.hole.minX, c.hole.maxX) - CORE_W;
      const x1 = Math.max(c.hole.minX, c.hole.maxX) + CORE_W;
      shaftZones.push({ minX: x0, maxX: x1, minZ: this.zc - CH - 0.4, maxZ: this.zc + CH + 0.4 });
    }
    for (const z of avoid) shaftZones.push(z);
    for (let i = 0; i < n; i++) {
      const type = list[Math.min(list.length - 1, i % list.length)];
      for (let attempt = 0; attempt < 22; attempt++) {
        const p = this.makeProp(type);
        const rot90 = p.w !== p.d && rng.chance(0.5);
        const w = rot90 ? p.d : p.w;
        const d = rot90 ? p.w : p.d;
        if (r.maxX - r.minX < w + 1.6 || r.maxZ - r.minZ < d + 1.6) continue;
        let x = rng.range(r.minX + w / 2 + 0.3, r.maxX - w / 2 - 0.3);
        let z = rng.range(r.minZ + d / 2 + 0.3, r.maxZ - d / 2 - 0.3);
        if (rng.chance(0.62)) {
          const dl = x - r.minX;
          const dr = r.maxX - x;
          const df = z - r.minZ;
          const db = r.maxZ - z;
          const m = Math.min(dl, dr, df, db);
          if (m === dl) x = r.minX + w / 2 + 0.06;
          else if (m === dr) x = r.maxX - w / 2 - 0.06;
          else if (m === df) z = r.minZ + d / 2 + 0.06;
          else z = r.maxZ - d / 2 - 0.06;
        }
        const bb = { minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 };
        if (doorZones.some((zn) => rectHit(bb, zn, 0))) continue;
        if (shaftZones.some((zn) => rectHit(bb, zn, 0))) continue;
        if (placed.some((o) => rectHit(bb, o, 0.9))) continue;
        /*
         * Never seal the room: the prop has to keep every doorway linked to the
         * room centre, and the centre linked to a *spotty* area large enough for
         * an agent to stand in. The previous check only looked at the centre,
         * so a bed wedged across the middle left corners that npcs considered
         * "free" while no body could actually walk out of them.
         */
        const undo = this.nav.tryBlock(bb.minX, bb.maxX, bb.minZ, bb.maxZ, 0.16, r.layer);
        const clip = { minX: r.minX - 0.4, maxX: r.maxX + 0.4, minZ: r.minZ - 0.4, maxZ: r.maxZ + 0.4 };
        let ok = true;
        for (const dr2 of doors) {
          const from = this.nav.nearestFree(dr2.x + dr2.nx * 1.35, dr2.z + dr2.nz * 1.35, r.layer) ?? { x: dr2.x + dr2.nx * 1.35, z: dr2.z + dr2.nz * 1.35 };
          if (!this.nav.reach(from.x, from.z, r.center.x, r.center.z, r.layer, 3200, clip)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          for (let a = 0; a < doors.length && ok; a++)
            for (let b = a + 1; b < doors.length && ok; b++) {
              if (!this.nav.reach(doors[a].x + doors[a].nx * 1.35, doors[a].z + doors[a].nz * 1.35, doors[b].x + doors[b].nx * 1.35, doors[b].z + doors[b].nz * 1.35, r.layer, 3200, clip)) ok = false;
            }
        }
        if (ok && !this.centerHasRoom(r, clip)) ok = false;
        if (!ok) {
          undo();
          continue;
        }
        p.g.position.set(x, base + 0.02, z);
        p.g.rotation.y = rot90 ? Math.PI / 2 : 0;
        this.group.add(p.g);
        const box = this.addCollider(bb.minX, bb.maxX, base, base + p.h, bb.minZ, bb.maxZ, 'prop', p.h >= 0.7);
        placed.push(box);
        this.propBoxes.push(box);
        break;
      }
    }
  }

  /**
   * True when the room centre still has a 4-cell disc of walkable cells around
   * it. Cheap stand-in for "a person fits here", used by the furnisher.
   */
  private centerHasRoom(r: Room, clip: { minX: number; maxX: number; minZ: number; maxZ: number }): boolean {
    if (this.nav.isBlocked(r.center.x, r.center.z, r.layer)) return false;
    let free = 0;
    for (let dx = -1; dx <= 1; dx++)
      for (let dz = -1; dz <= 1; dz++) {
        const x = r.center.x + dx * 0.5;
        const z = r.center.z + dz * 0.5;
        if (x < clip.minX || x > clip.maxX || z < clip.minZ || z > clip.maxZ) continue;
        if (!this.nav.isBlocked(x, z, r.layer)) free++;
      }
    return free >= 6;
  }

  // ---------- nav + lights ----------
  private buildNav() {
    const { hz, hx } = this;
    this.nav = new NavGrid(-70, -hz - 14, 70, hz + 48, 0.5, this.floors, FLOOR_H);
    this.nav.stairs = this.cores;
    for (const b of this.colliders) {
      if (b.walk) continue;
      this.nav.blockBox(b, 0.3);
    }
    for (let l = 1; l < this.floors; l++) this.nav.blockOutsideRect(-hx + EXT_T / 2 - 0.1, hx - EXT_T / 2 + 0.1, -hz + EXT_T / 2 - 0.1, hz - EXT_T / 2 + 0.1, l);
    // open stair wells are holes, not floor
    for (const h of this.holes) this.nav.blockRectLayer(h.minX, h.maxX, h.minZ, h.maxZ, 0, h.layer);
    /*
     * Under the flights the headroom collapses: block the cells that a
     * standing body cannot occupy, but keep the west landing strip where both
     * the entry and the exit portals live open on the floor they belong to.
     */
    for (const c of this.cores) {
      const lo = Math.min(c.entry.x, c.exit.x) - 0.2;
      const hiX = Math.max(c.hole.minX, c.hole.maxX);
      const zc = this.zc;
      // flight 1 climbs over the north lane, flight 2 over the south lane
      this.nav.blockRectLayer(lo + 2.96, hiX, zc - CH, zc, 0.0, c.from);
      this.nav.blockRectLayer(lo + 2.96, hiX, zc, zc + CH, 0.0, c.from);
      /*
       * No extra zone is blocked on the upper floor: its exit portal lives on
       * the west landing strip, and anything east of the well is already sealed
       * as an open hole. Flight 1 tops out 2.92 m above that floor, so it is
       * clear of every standing head.
       */
    }
    // balconies / terrace / their doorways
    for (const b of this.balconies) {
      this.nav.freeRectLayer(b.minX + 0.1, b.maxX - 0.1, b.z - 0.9, b.z + 1.5, b.layer);
    }
    if (this.terrace) {
      const t = this.terrace;
      this.nav.freeRectLayer(t.minX + 0.2, t.maxX - 0.2, t.minZ + 0.2, -this.hz + 0.9, t.layer);
    }
    // railings are thin: blocking them with the prop inflation would seal the
    // 0.6 m walkway next to the well, so they get a hair of padding only
    for (const c of this.edgeColliders) this.nav.blockBox(c, 0.03);
    // rooms get their floor cover placed before furnishing so the checks are honest
    for (const l of this.coverByLayer) l.length = 0;
    this.coverByLayer = [];
    for (let l = 0; l < this.floors; l++) this.coverByLayer.push(this.colliders.filter((b) => b.cover && b.maxY > l * FLOOR_H + 0.15 && b.minY < l * FLOOR_H + 1.7));
    for (const r of this.rooms) if (r.type !== 'corridor') this.furnish(r);
    // refresh cover lists after furnishing
    this.coverByLayer = [];
    for (let l = 0; l < this.floors; l++) this.coverByLayer.push(this.colliders.filter((b) => b.cover && b.maxY > l * FLOOR_H + 0.15 && b.minY < l * FLOOR_H + 1.7));
  }

  private buildLights() {
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xe0ecff, 0, 11, 2);
      this.group.add(l);
      this.intLights.push(l);
    }
    for (const x of [-14, 14]) {
      const l = new THREE.PointLight(0xffb868, 55, 28, 2);
      l.position.set(x, 7, this.hz + 23);
      this.group.add(l);
    }
  }

  // ---------- queries ----------
  /** room on a given floor containing (x,z) */
  roomAt(x: number, z: number, layer = 0): Room | null {
    for (let i = this.rooms.length - 1; i >= 0; i--) {
      const r = this.rooms[i];
      if (r.layer !== layer) continue;
      if (x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ) return r;
    }
    return null;
  }

  freePoint(room: Room, rng: Rng, margin = 0.8): V3 | null {
    /*
     * A standing point is only useful when the agent can walk out of the room
     * through one of its doors. `findPathLayered` is the authoritative test
     * (it knows about stair cores), so every candidate is verified against the
     * door landing on the corridor side. Three passes, each more forgiving,
     * guarantee that a furnished room still yields a spot.
     */
    const out = (x: number, z: number) => new THREE.Vector3(x, room.layer * FLOOR_H, z);
    const exits = room.doors.map((d) => ({ x: d.x + d.nx * 1.45, z: d.z + d.nz * 1.45 }));
    if (!exits.length) {
      if (!this.nav.isBlocked(room.center.x, room.center.z, room.layer)) return out(room.center.x, room.center.z);
      return null;
    }
    const canLeave = (x: number, z: number) => exits.some((e) => !this.nav.isBlocked(x, z, room.layer) && this.nav.findPathLayered(x, z, room.layer, e.x, e.z, room.layer) !== null);
    const attempts: { m: number; need: number }[] = [
      { m: Math.max(0.45, margin), need: 1.9 },
      { m: 0.44, need: 1.3 },
      { m: 0.42, need: 0 },
    ];
    for (const at of attempts) {
      for (let i = 0; i < 40; i++) {
        const x = rng.range(room.minX + at.m, room.maxX - at.m);
        const z = rng.range(room.minZ + at.m, room.maxZ - at.m);
        if (this.nav.isBlocked(x, z, room.layer)) continue;
        if (at.need > 0 && room.doors.some((d) => Math.hypot(d.x - x, d.z - z) < at.need)) continue;
        if (!canLeave(x, z)) continue;
        return out(x, z);
      }
    }
    // last resort: step straight back from the door landing into the room
    for (const d of room.doors) {
      for (let back = 1.0; back <= 3.6; back += 0.3) {
        const x = d.x - d.nx * back;
        const z = d.z - d.nz * back;
        if (canLeave(x, z)) return out(x, z);
      }
    }
    return null;
  }

  roomsOn(layer: number): Room[] {
    return this.rooms.filter((r) => r.layer === layer && r.type !== 'stair');
  }
  /** the corridor of one storey (there is exactly one per floor) */
  corridorOn(layer: number): Room | null {
    return this.rooms.find((r) => r.layer === layer && r.type === 'corridor') ?? null;
  }
  /** stair core that leads up from this layer */
  stairUp(layer: number): StairCore | null {
    return this.cores.find((c) => c.from === layer) ?? null;
  }
  /** cover colliders that matter on a floor */
  coversOn(layer: number): Box[] {
    return this.coverByLayer[layer] ?? [];
  }
  stairFoot(core: StairCore) {
    return new THREE.Vector3(core.entry.x, core.from * FLOOR_H, core.entry.z);
  }
  isHole(x: number, z: number, layer: number) {
    for (const h of this.holes) {
      if (h.layer !== layer) continue;
      if (x > h.minX && x < h.maxX && z > h.minZ && z < h.maxZ) return true;
    }
    return false;
  }
  /**
   * Highest walkable surface at (x,z) that the feet can reach from `feetY`.
   * Returns the support height and the floor it belongs to.
   */
  surfaceAt(x: number, z: number, feetY: number): { y: number; layer: number } {
    let best = -1e9;
    let layer = 0;
    const consider = (y: number, l: number) => {
      if (y <= feetY + STEP_UP && y > best) {
        best = y;
        layer = l;
      }
    };
    // street
    consider(0, 0);
    for (const d of this.decks) {
      if (x < d.minX || x > d.maxX || z < d.minZ || z > d.maxZ) continue;
      consider(d.y, d.layer);
    }
    for (const s of this.steps) {
      if (x < s.minX - 0.12 || x > s.maxX + 0.12 || z < s.minZ - 0.12 || z > s.maxZ + 0.12) continue;
      consider(s.top, Math.round(s.top / FLOOR_H));
    }
    return { y: best === -1e9 ? 0 : best, layer };
  }
  /** does the walking surface at (x,z) exist above the street on this floor (for cover checks) */
  hasDeck(x: number, z: number, layer: number) {
    if (layer === 0) return true;
    for (const d of this.decks) if (d.layer === layer && x >= d.minX && x <= d.maxX && z >= d.minZ && z <= d.maxZ) return true;
    return false;
  }

  private _tmp: { i: number; d: number }[] = [];
  update(t: number, focus: V3) {
    for (const p of this.police) {
      const on = Math.floor(t * 4 + p.phase) % 2 === 0;
      p.bars[0].color.setHex(0xff1a1a).multiplyScalar(on ? 3.2 : 0.15);
      p.bars[1].color.setHex(0x1a50ff).multiplyScalar(on ? 0.15 : 3.4);
      p.light.color.setHex(on ? 0xff2018 : 0x2050ff);
      const pulse = 0.5 + 0.5 * Math.abs(Math.sin(t * 12.5 + p.phase));
      p.light.intensity = 70 * pulse;
    }
    const arr = this._tmp;
    arr.length = 0;
    for (let i = 0; i < this.lamps.length; i++) {
      const l = this.lamps[i];
      if (l.pos.y > 8) continue;
      arr.push({ i, d: (l.pos.x - focus.x) ** 2 + (l.pos.z - focus.z) ** 2 + (l.pos.y - focus.y - 1.5) ** 2 * 1.8 });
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
    const pos = this.dust.geometry.attributes.position as THREE.BufferAttribute;
    const baseL = clamp(Math.round(focus.y / FLOOR_H), 0, this.floors - 1);
    if (baseL !== this.dustLayer) {
      this.dustLayer = baseL;
      const y0 = baseL * FLOOR_H;
      for (let i = 0; i < pos.count; i++) {
        const p = pos.setXYZ(i, this.dustBase[i * 3] + Math.sin(t * 0.2 + i) * 0.4, y0 + this.dustBase[i * 3 + 1] + Math.sin(t * 0.3 + i * 1.7) * 0.15, this.dustBase[i * 3 + 2] + Math.cos(t * 0.17 + i * 0.7) * 0.4);
        void p;
      }
      pos.needsUpdate = true;
    } else {
      const y0 = baseL * FLOOR_H;
      for (let i = 0; i < pos.count; i++) pos.setXYZ(i, this.dustBase[i * 3] + Math.sin(t * 0.2 + i) * 0.4, y0 + this.dustBase[i * 3 + 1] + Math.sin(t * 0.3 + i * 1.7) * 0.25, this.dustBase[i * 3 + 2] + Math.cos(t * 0.17 + i * 0.7) * 0.4);
      pos.needsUpdate = true;
    }
  }

  dispose() {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
    });
  }
}
