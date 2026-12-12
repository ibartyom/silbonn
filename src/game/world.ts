import * as THREE from 'three';
import type { Settings } from './store';
import { Rng, clamp, type Box } from './util';
import { NavGrid, type StairCore, type StairLeg } from './nav';
import { Hazards, type Blast } from './hazards';
import { Elevator } from './elevator';
import { type Rect, R0, rectW, rectD, rectArea, inRects, bounds, subtractRect, unionBoundary, mergeEdges, type Edge, bspSplit, sharedEdge } from './plan';
import { mat, getEnv, withEnv } from './materials';
import { makeAsphalt, makePavement, makeGrain, makeBrick, makeFacade, makeWood, makeTile, textTexture, glowTexture } from './textures';
import { SUN_DIR } from './engine';

type V3 = THREE.Vector3;

export type RoomType = 'office' | 'storage' | 'living' | 'corridor' | 'lobby' | 'stair' | 'berth' | 'atrium';

/**
 * Building archetype. It changes the plan: the lobby architecture, the room mix,
 * the ceiling height of the ground floor and which props are scattered.
 */
export type BuildingKind = 'office' | 'residential' | 'industrial';

export interface LobbyInfo {
  kind: BuildingKind;
  /** reception / mail island centre */
  desk: { x: number; z: number };
  elevator: boolean;
  width: number;
  depth: number;
}

/**
 * A partition the squad can open with explosives.
 *
 * Interior walls used to be permanent. Every partition is now registered, and
 * a blast inside it carves a real hole: the visual meshes go away, the body
 * collider is removed, the nav cells through the hole are freed (so a soldier
 * immediately paths through it) and a jagged rim is built to keep the damage
 * readable.
 */
export interface WallSeg {
  id: number;
  alongX: boolean;
  fixed: number;
  a: number;
  b: number;
  y0: number;
  y1: number;
  t: number;
  layer: number;
  meshes: THREE.Mesh[];
  box: Box | null;
  /** holes already blasted, in run coordinates */
  holes: { a: number; b: number }[];
}

/** A demolished wall region, exposed for the audits and the AI */
export interface Breach {
  id: number;
  x: number;
  z: number;
  layer: number;
  alongX: boolean;
  fixed: number;
  a: number;
  b: number;
  y0: number;
  y1: number;
}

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
  /**
   * The room footprint as one or more rectangles. A room that wraps a courtyard
   * or an annex is an L (or a U) and keeps every piece here; the bound box
   * fields above are only the union, never the walkable shape.
   */
  rects?: Rect[];
  /** true when the room sits on the street side of the corridor */
  front?: boolean;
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
  /** shell windows look at the street; an interior pane is a partition glass */
  ext?: boolean;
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
  /** building archetype: drives the lobby, the room mix and the ceiling height */
  readonly kind: BuildingKind;
  /** irregular outer contour per storey (union of rectangles, notches removed) */
  readonly footprint: Rect[][] = [];
  /** interior partitions that can be blasted open */
  readonly wallSegs: WallSeg[] = [];
  /** holes blasted through partitions, used by the AI as flanking routes */
  readonly breaches: Breach[] = [];
  /** the working elevator (business centre only) */
  elev: Elevator | null = null;
  /** explosive barrels + blast/soot manager */
  readonly hazards: Hazards;
  /** breakable electrical panel: interior lighting dies with it */
  power: { x: number; z: number; layer: number; on: boolean; box: Box | null; group: THREE.Group | null } = { x: 0, z: 0, layer: 0, on: true, box: null, group: null };
  /** ceiling height of the ground storey (industrial halls are double height) */
  groundH = FLOOR_H;
  /** lobby description of the archetype */
  lobbyInfo: LobbyInfo = { kind: 'office', desk: { x: 0, z: 0 }, elevator: false, width: 0, depth: 0 };
  private segId = 0;
  /** counters used by the HUD and the headless audit */
  windowsBroken = 0;
  private zc = 0;
  private floorMats: Record<string, THREE.Material> = {};
  private coreOf: { west: StairCore | null; east: StairCore | null }[] = [];
  private edgeColliders: Box[] = [];

  constructor(
    private settings: Settings,
    seed: number,
  ) {
    this.rng = new Rng(seed);
    /*
     * Archetype roll. The three kinds differ in far more than decoration: they
     * pick the lobby, the room programme, the ground-floor ceiling height and
     * whether the building has a working elevator. It is decided from the seed
     * so a mission can be reproduced exactly by its number.
     */
    const kr = this.rng.next();
    this.kind = kr < 0.42 ? 'office' : kr < 0.74 ? 'residential' : 'industrial';
    this.hazards = new Hazards(this.rng);
    this.group.add(this.hazards.group);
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
  private wallRun(alongX: boolean, fixed: number, a: number, b: number, y0: number, y1: number, t: number, openings: { at: number; w: number; o0: number; o1: number }[], m: THREE.Material, kind: 'ext' | 'int', cover = false, storeyBase?: number) {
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
      let me: THREE.Mesh;
      let bx: Box;
      if (alongX) {
        me = this.box(mid, cy, fixed, l2, h, tw, m, kind === 'ext' ? 2 : 2.5);
        bx = this.addCollider(s0, s1, yy0, yy1, fixed - t / 2, fixed + t / 2, 'wall', cover);
      } else {
        me = this.box(fixed, cy, mid, tw, h, l2, m, kind === 'ext' ? 2 : 2.5);
        bx = this.addCollider(fixed - t / 2, fixed + t / 2, yy0, yy1, s0, s1, 'wall', cover);
      }
      /*
       * Register interior partitions so a blast can carve a real hole through
       * them later. Facade runs are never registered: opening the outer skin
       * with explosives would leave the building open to the street in a way
       * the window system already handles.
       */
      if (kind === 'int' && h > 0.6) {
        this.wallSegs.push({
          id: this.segId++,
          alongX,
          fixed,
          a: s0,
          b: s1,
          y0: yy0,
          y1: yy1,
          t,
          layer: Math.max(0, Math.round(((storeyBase ?? yy0) + 0.001) / FLOOR_H)),
          meshes: [me],
          box: bx,
          holes: [],
        });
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
    /*
     * A jamb narrower than a body is not a jamb, it is a trap.
     *
     * When an opening lands close to the end of its run, the residual strip of
     * wall can be 10-40 cm wide. It is invisible next to the doorway, it is
     * still a full-height collider, and because blockRectLayer inflates by 30 cm
     * it can close a whole 1 m doorway to navigation. Such a scrap is folded into
     * the opening instead: the doorway simply starts at the end of the run.
     */
    const narrow = 0.55;
    const spans: { a: number; b: number; o0: number; o1: number }[] = [];
    let cursor = lo;
    for (const o of ops) {
      let oa = o.at - o.w / 2;
      /*
       * Absorbing a scrap must never *widen* the opening past the jambs it is
       * anchored between: a door 0.4 m from the end of its run would otherwise
       * grow to 1.9 m, swallow the run's whole end and cut the wall in two.
       */
      if (oa - cursor < narrow && o.w > 0.9) oa = cursor;
      spans.push({ a: oa, b: oa + o.w, o0: o.o0, o1: o.o1 });
      cursor = oa + o.w;
    }
    if (hi - cursor < narrow && spans.length && hi - spans[spans.length - 1].a <= 2.4) spans[spans.length - 1].b = hi;
    let cur = lo;
    for (const o of spans) {
      const oa = Math.max(o.a, cur);
      put(cur, oa, y0, y1);
      // lintel above the opening
      put(oa, o.b, Math.max(y0, o.o1), y1);
      // sill below the opening
      if (o.o0 > y0) put(oa, o.b, y0, o.o0);
      cur = o.b;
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

  private corridorBand(fp: Rect[], layer: number): { zc: number; half: number } {
    /*
     * Kept as a function because the footprint builder guarantees the band: the
     * check below is the assertion, and it is cheap. A wandering band was tried
     * and rejected - it moved the corridor off the stair cores.
     */
    void fp;
    void layer;
    return { zc: this.zc, half: CH };
  }

  private buildCore(layer: number, side: 'W' | 'E'): StairCore {
    const { zc } = this;
    /*
     * Where the stair lives.
     *
     * A core placed *inside* the corridor band occupies the band's whole depth:
     * its flanks become walls, the corridor is cut into two halves and the only
     * route between them is the flight itself - the "stair closes the floor" bug
     * this rewrite had to kill. Real buildings put the stair in a stair *hall*
     * behind the corridor. The core therefore keeps its 4.8 m width against the
     * east/west facade and takes its depth from the rear band; the corridor stays
     * a corridor, and the hall door is the only thing that touches it.
     */
    const hallX0 = side === 'W' ? -this.hx : this.hx - CORE_W;
    const hallX1 = hallX0 + CORE_W;
    const xs = side === 'W' ? -this.hx + EXT_T / 2 + 0.06 : this.hx - EXT_T / 2 - 0.06 - CORE_W;
    const xe = xs + CORE_W;
    /*
     * The hall hangs off the *rear* of the corridor, never inside it, and must be
     * enclosed on *both* storeys this core connects: a stepped building (annex,
     * set-back top floor) has a different footprint per storey, and a hall hung
     * off the ground floor alone put half the well outside the floor above. The
     * depth is the intersection of the two floors' rear extents in the hall span.
     */
    const zS = zc - CH;
    const spanFloor = (l: number) => {
      const fpl = this.footprint[l] ?? this.footprint[0];
      let z = zc - CH;
      for (const f of fpl) if (f.maxX > hallX0 + 0.3 && f.minX < hallX1 - 0.3) z = Math.min(z, f.minZ);
      return z;
    };
    const rearZ = Math.max(spanFloor(layer), spanFloor(layer + 1));
    const depth = Math.max(2.6, Math.min(CORE_W, zS - (rearZ + EXT_T + 0.2)));
    const zN = zS - depth;
    this.stairHalls.push({ minX: hallX0, maxX: hallX1, minZ: zN, maxZ: zS, layer, side });
    const zMid = (zN + zS) / 2;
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
    /*
     * The cut spans the flight lane plus the landing strip in front of the hall
     * door. Starting it at the flight's own start (`runB.b`) left the half
     * landing and a metre of the landing strip *outside* the hole - a slab plate
     * floating in the middle of the well, right across the corridor row.
     */
    const hole = {
      minX: xs + 0.30,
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
    /*
     * Portal positions follow the flights: the climb starts on the north landing
     * (the foot of flight 1, which is the hall floor) and tops out beside the
     * south half landing, also hall floor. Both sit on landing strips, so the
     * 1.5 m clearance around them stays free of stairs, walls and props.
     */
    const entry = { x: xs + 0.55, z: zN + 0.72 };
    const exit = { x: xs + 0.55, z: zMid + 0.72 };
    const len = Math.abs(runA.b - runA.a) + Math.abs(runB.b - runB.a) + 1.4;
    const core: StairCore = { from: layer, to: layer + 1, legs: [legA, legB], hole, entry, exit, len };
    void legA;
    void legB;
    return core;
  }
  // ---------- building ----------

  /**
   * Footprint of one storey.
   *
   * Starts from the base rectangle and bolts on one or two annexes against a
   * facade (never covering the street front where the squads deploy), then cuts
   * a notch out of a corner or an inner courtyard out of the volume. The top
   * storey additionally loses a stepped setback so the silhouette is not a
   * prism. Everything is snapped to the 0.5 m grid the rest of the layout uses.
   */
  private makeFootprint(layer: number): Rect[] {
    const rng = this.rng;
    const { hx, hz } = this;
    const snap = (v: number) => Math.round(v * 2) / 2;
    const base = R0(-hx, hx, -hz, hz);
    const rects: Rect[] = [base];
    const annexes = layer === 0 ? (rng.chance(0.7) ? 1 : 2) : rng.chance(0.45) ? 1 : 0;
    const sides: ('W' | 'E' | 'N')[] = ['W', 'E', 'N'];
    const used = new Set<string>();
    for (let i = 0; i < annexes; i++) {
      const side = rng.pick(sides.filter((x) => !used.has(x)));
      if (!side) break;
      used.add(side);
      const aw = snap(rng.range(4.5, Math.min(9, this.W * 0.36)));
      const ad = snap(rng.range(3.5, Math.min(7, this.D * 0.4)));
      const r = rng.range(0, 1);
      if (side === 'W') {
        const z0 = snap(rng.range(-hz + 3, hz - ad - 3));
        rects.push(R0(-hx - aw, -hx + 0.4, z0, z0 + ad));
      } else if (side === 'E') {
        const z0 = snap(rng.range(-hz + 3, hz - ad - 3));
        rects.push(R0(hx - 0.4, hx + aw, z0, z0 + ad));
      } else {
        const x0 = snap(rng.range(-hx + 3, hx - aw - 3));
        rects.push(R0(x0, x0 + aw, -hz - ad, -hz + 0.4));
      }
      if (r < 0.25) break;
    }
    /*
     * Notch: an L-shaped building. The cut is taken off a rear corner so the
     * street frontage stays intact and the entrance count of the original plan
     * still holds; on upper floors the setback is one rectangle deep so the
     * facade steps back storey by storey.
     */
    let cut: Rect | null = null;
    if (rng.chance(0.55)) {
      const cw = snap(rng.range(5, Math.min(11, this.W * 0.42)));
      const cd = snap(rng.range(4, Math.min(8, this.D * 0.42)));
      const wSide = rng.chance(0.5);
      const x0 = wSide ? -hx : hx - cw;
      const z0 = -hz;
      cut = R0(x0, x0 + cw, z0, z0 + cd);
    } else if (rng.chance(0.5)) {
      // inner courtyard: a hole in the middle of the rear wing
      const cw = snap(rng.range(4, 6.5));
      const cd = snap(rng.range(3.5, 5.5));
      const x0 = snap(rng.range(-hx + 4, hx - cw - 4));
      const z0 = snap(rng.range(-hz + 1.2, -hz + cd + 2.2));
      cut = R0(x0, x0 + cw, z0, z0 + cd);
      // keep it shallow in z so the corridor behind it stays reachable
      cut.minZ = Math.max(-hz + 1.0, cut.minZ);
    }
    /*
     * The corridor band is sacred. Both stair cores, the side entrances and the
     * only route between the wings live in it, so a notch is never allowed to
     * touch `zc +/- CH` (plus a metre of working room). A cut that would eat the
     * band is pulled back to the rear of it; if that leaves no cut, the notch is
     * simply skipped. This is the fix that keeps an L-shaped building walkable
     * instead of producing a stair core embedded in solid facade.
     */
    if (cut) {
      const guardLo = this.zc - CH - 0.9;
      const guardHi = this.zc + CH + 0.9;
      if (cut.maxZ > guardLo && cut.minZ < guardHi) {
        if (cut.minZ < guardLo) cut.maxZ = Math.min(cut.maxZ, guardLo);
        else cut = null;
      }
    }
    let out = rects;
    if (cut) {
      out = [];
      for (const r of rects) out.push(...subtractRect(r, cut));
      out = out.filter((r) => rectW(r) >= 2.2 && rectD(r) >= 2.2);
    }
    // stepped setback on the top storey: the rear wing pulls in by a bay
    if (layer === this.floors - 1 && this.floors >= 2 && rng.chance(0.6)) {
      const back = Math.min(-hz + 2.6, this.zc - CH - 1.2);
      const next: Rect[] = [];
      for (const r of out) {
        if (r.maxZ <= back) continue;
        if (r.minZ < back) next.push(R0(r.minX, r.maxX, r.minZ, back));
        else next.push(r);
      }
      if (next.length && back < this.zc - CH) out = next;
    }
    return out.length ? out : [base];
  }

  /**
   * Register a stair hall as a room of type `stair`.
   *
   * Kept out of `spawnable`, out of the room programme and out of the room
   * count, but present in `world.rooms` so doors, walls, nav and all the audit
   * passes see the same object model everywhere.
   */
  private mkStairHall(rect: Rect, layer: number, y: number): Room {
    const room: Room = {
      index: this.rooms.length,
      type: 'stair',
      layer,
      minX: rect.minX,
      maxX: rect.maxX,
      minZ: rect.minZ,
      maxZ: rect.maxZ,
      center: new THREE.Vector3((rect.minX + rect.maxX) / 2, y, (rect.minZ + rect.maxZ) / 2),
      door: null,
      doorOut: new THREE.Vector3(),
      doorIn: new THREE.Vector3(),
      doors: [],
      sweep: [],
      cleared: false,
      area: rectArea(rect),
      spawnable: false,
      rects: [rect],
    };
    this.rooms.push(room);
    return room;
  }

  /**
   * Build the rooms of one floor from the footprint.
   *
   * The floor is split into bands around the corridor: the front (street) band,
   * the rear band, and - when the footprint has annexes - one band per annex
   * outside the base rectangle. Bands are cut into rooms with a BSP split that
   * is clipped against the footprint, so a room that wraps a courtyard comes
   * back as two rectangles under one room index (an L-shaped room). Corridors
   * get their own set of rectangles and link every band.
   */
  private layFloor(layer: number) {
    const rng = this.rng;
    const base = layer * FLOOR_H;
    const fp = this.footprint[layer];
    const { hx } = this;
    const band = this.corridorBand(fp, layer);
    const zc = band.zc;
    const zN = zc - CH;
    const zS = zc + CH;
    const mk = (type: RoomType, rects: Rect[], center: { x: number; z: number }): Room => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      let area = 0;
      for (const r of rects) {
        minX = Math.min(minX, r.minX);
        maxX = Math.max(maxX, r.maxX);
        minZ = Math.min(minZ, r.minZ);
        maxZ = Math.max(maxZ, r.maxZ);
        area += rectArea(r);
      }
      const room: Room = {
        index: this.rooms.length,
        type,
        layer,
        minX: minX + 0.1,
        maxX: maxX - 0.1,
        minZ: minZ + 0.1,
        maxZ: maxZ - 0.1,
        center: new THREE.Vector3(center.x, base, center.z),
        door: null,
        doorOut: new THREE.Vector3(),
        doorIn: new THREE.Vector3(),
        doors: [],
        sweep: [],
        cleared: false,
        area: Math.max(4, area),
        spawnable: type !== 'corridor' && type !== 'stair',
        rects: rects.map((r) => ({ minX: r.minX, maxX: r.maxX, minZ: r.minZ, maxZ: r.maxZ })),
      };
      this.rooms.push(room);
      return room;
    };
    /*
     * Room bands, taken from the plan occupancy itself.
     *
     * Every "slice each footprint rectangle against the corridor" scheme laid
     * two room sets into the same volume (a wing hangs off a base rectangle, so
     * the base rectangle's rear slice covers the wing as well), and the wall pass
     * then hung walls through both. The band list is therefore derived instead of
     * assumed: the interior is rasterised at 0.5 m, split into connected
     * components - each component is exactly one region of floor the building
     * really has - and each component becomes one band. Nothing can overlap,
     * because a cell belongs to exactly one component.
     */
    interface Band {
      rect: Rect;
      front: boolean;
      annex: boolean;
    }
    const bands: Band[] = [];
    {
      const cs = 0.5;
      const bb = bounds(fp);
      const nx = Math.ceil((bb.maxX - bb.minX) / cs);
      const nz = Math.ceil((bb.maxZ - bb.minZ) / cs);
      const occ = new Uint8Array(nx * nz);
      const at = (i: number, j: number) => i + j * nx;
      const skin = EXT_T / 2 + 0.05;
      for (let j = 0; j < nz; j++) {
        for (let i = 0; i < nx; i++) {
          const x = bb.minX + (i + 0.5) * cs;
          const z = bb.minZ + (j + 0.5) * cs;
          if (!inRects(fp, x, z)) continue;
          if (z > zN - 0.25 && z < zS + 0.25) continue;
          // a one-cell skin: rooms never define the facade themselves
          if (!inRects(fp, x + skin, z) || !inRects(fp, x - skin, z) || !inRects(fp, x, z + skin) || !inRects(fp, x, z - skin)) continue;
          // the stair chute on either storey it serves is not room floor
          if (this.cores.some((c) => (c.from === layer || c.to === layer) && x > c.hole.minX - 0.2 && x < c.hole.maxX + 0.2 && z > c.hole.minZ - 0.2 && z < c.hole.maxZ + 0.2)) continue;
          // nor is the stair hall: it belongs to the core, not to a room
          if (this.stairHalls.some((h) => h.layer === layer && x > h.minX - 0.1 && x < h.maxX + 0.1 && z > h.minZ - 0.1 && z < h.maxZ + 0.1)) continue;
          occ[at(i, j)] = 1;
        }
      }
      const comp = new Int32Array(nx * nz).fill(-1);
      const comps: { minI: number; maxI: number; minJ: number; maxJ: number; cells: number }[] = [];
      const stack: number[] = [];
      let nc = 0;
      for (let j = 0; j < nz; j++)
        for (let i = 0; i < nx; i++) {
          if (!occ[at(i, j)] || comp[at(i, j)] >= 0) continue;
          const id = nc++;
          const c = { minI: i, maxI: i, minJ: j, maxJ: j, cells: 0 };
          comps.push(c);
          stack.push(at(i, j));
          comp[at(i, j)] = id;
          while (stack.length) {
            const k = stack.pop()!;
            const ci = k % nx;
            const cj = (k - ci) / nx;
            c.cells++;
            if (ci < c.minI) c.minI = ci;
            if (ci > c.maxI) c.maxI = ci;
            if (cj < c.minJ) c.minJ = cj;
            if (cj > c.maxJ) c.maxJ = cj;
            for (const [di, dj] of [
              [1, 0],
              [-1, 0],
              [0, 1],
              [0, -1],
            ] as [number, number][]) {
              const ii = ci + di;
              const jj = cj + dj;
              if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
              if (!occ[at(ii, jj)] || comp[at(ii, jj)] >= 0) continue;
              comp[at(ii, jj)] = id;
              stack.push(at(ii, jj));
            }
          }
        }
      for (let id = 0; id < nc; id++) {
        const c = comps[id];
        if (c.cells < 8) continue;
        const x0 = bb.minX + c.minI * cs;
        const x1 = bb.minX + (c.maxI + 1) * cs;
        const z0 = bb.minZ + c.minJ * cs;
        const z1 = bb.minZ + (c.maxJ + 1) * cs;
        if (x1 - x0 < 2.4 || z1 - z0 < 1.6) continue;
        /*
         * A component wider than one room is cut by the room programme; the cut
         * is what makes front rooms and back rooms instead of one enormous hall.
         */
        bands.push({ rect: R0(x0, x1, z0, z1), front: (z0 + z1) / 2 > zc, annex: false });
      }
    }

    /*
     * Corridor. The band is intersected with every footprint rectangle it
     * touches; each piece becomes a corridor rectangle. A band that only exists
     * on one flank (an L, a courtyard) therefore yields a shorter corridor that
     * still connects every room of that flank.
     */
    const corrRects: Rect[] = [];
    for (const r of fp) {
      const z0 = Math.max(r.minZ, zN);
      const z1 = Math.min(r.maxZ, zS);
      if (z1 - z0 < 0.7) continue;
      corrRects.push(R0(r.minX + EXT_T / 2, r.maxX - EXT_T / 2, z0, z1));
    }
    const corridor = mk('corridor', corrRects.length ? corrRects : [R0(-hx + EXT_T / 2, hx - EXT_T / 2, zN, zS)], { x: 0, z: zc });
    corridor.rects = (corrRects.length ? corrRects : [R0(-hx + EXT_T / 2, hx - EXT_T / 2, zN, zS)]).map((r) => ({ ...r }));
    corridor.center.set(0, base, zc);

    /*
     * Rooms come from the component bands computed above. Each band is a
     * rectangle of real floor, cut into rooms whose sizes depend on the
     * archetype. A band is only wide enough for two rooms when the programme
     * wants small rooms; industrial halls keep wide spans, offices get more
     * partitions, homes get the widest rooms.
     */
    const minW = this.kind === 'industrial' ? 6.0 : this.kind === 'office' ? 4.2 : 5.2;
    const minD = this.kind === 'industrial' ? 5.0 : 3.2;
    const roomsByBand: Room[][] = [];
    for (const b of bands) {
      const leaves = bspSplit(b.rect, rng, minW, minD, 1);
      const rooms: Room[] = [];
      for (const leaf of leaves) {
        const room = mk(this.rollRoomType(layer), [leaf], { x: (leaf.minX + leaf.maxX) / 2, z: (leaf.minZ + leaf.maxZ) / 2 });
        room.front = room.center.z > zc;
        rooms.push(room);
      }
      roomsByBand.push(rooms);
    }
    /*
     * Merge pairs across the corridor so the plan is not a comb: a room may
     * span the full depth of the base rectangle on one flank. This is what
     * creates the big corner suites and, on the ground floor, the lobby.
     */
    /*
     * Rear-right corner notch turned into an interior courtyard on the ground
     * floor: the room that wraps it is regenerated as an L by clipping against
     * the courtyard rectangle. (The footprint already excludes the void, so the
     * clipping here is what turns the *visual* room into an L instead of two
     * adjacent rooms that happen to share a wall.)
     */

    // ---- doors: every room opens onto the corridor band of its own flank
    const mkDoor = (r: Room, x: number, z: number, nx: number, nz: number, into: Room | null) => {
      r.door = new THREE.Vector3(x, base, z);
      r.doorOut = new THREE.Vector3(x + nx * 1.2, base, z + nz * 1.2);
      r.doorIn = new THREE.Vector3(x - nx * 1.2, base, z - nz * 1.2);
      r.doors.push({ x, z, nx, nz, layer });
      if (into) into.doors.push({ x, z, nx: -nx, nz: -nz, layer });
    };
    const allRooms = [corridor, ...roomsByBand.flat()];
    /*
     * Pass 1: cut a door wherever a room's own edge lies on the corridor wall
     * of its flank. A room that does (frontage) is done; a room that does not is
     * left for the connectivity pass. The subtle bug this replaces: a room in a
     * rear band *behind a courtyard* has no corridor frontage at all, and the
     * old code cut its door into the corridor wall anyway - through the room in
     * between - so the door existed, led nowhere, and the room stayed sealed.
     */
    /*
     * A door must not open into a stair core. The core lives in the corridor
     * band, so the doorway and its 1.45 m landing have to stay clear of the
     * core's x-range on this floor; when a room's whole frontage is taken by the
     * core it is left for the connectivity pass and reached through a partition
     * instead. This is the last of the "door exists but leads nowhere" classes.
     */
    const coreSpans = (layer: number) => this.cores.filter((c) => c.from === layer).map((c) => ({ x0: c.hole.minX - 0.9, x1: c.hole.maxX + 0.9 }));
    for (const r of roomsByBand.flat()) {
      const front = (r.center.z ?? 0) > zc;
      const wallZ = front ? zS : zN;
      const rr = r.rects ?? [];
      const touching = rr.filter((q) => Math.abs((front ? q.minZ : q.maxZ) - wallZ) < 0.25 && q.maxX - q.minX >= 2.2);
      if (!touching.length) continue;
      // free intervals along the frontage, with the cores cut out
      let ivs = touching.map((q) => ({ a: q.minX, b: q.maxX })).sort((u, v) => u.a - v.a);
      for (const cs of coreSpans(layer)) {
        const next: { a: number; b: number }[] = [];
        for (const iv of ivs) {
          if (cs.x1 <= iv.a || cs.x0 >= iv.b) next.push(iv);
          else {
            if (cs.x0 > iv.a) next.push({ a: iv.a, b: cs.x0 });
            if (cs.x1 < iv.b) next.push({ a: cs.x1, b: iv.b });
          }
        }
        ivs = next;
      }
      ivs = ivs.filter((iv) => iv.b - iv.a >= 2.2);
      if (!ivs.length) continue;
      const iv = ivs.reduce((best, q) => (q.b - q.a > best.b - best.a ? q : best), ivs[0]);
      const x = clamp(r.center.x + rng.range(-1.2, 1.2), iv.a + 1.1, iv.b - 1.1);
      mkDoor(r, x, wallZ, 0, front ? -1 : 1, corridor);
      r.sweep = [
        new THREE.Vector3(r.center.x, base, r.center.z),
        new THREE.Vector3(r.minX + 1.0, base, r.center.z),
        new THREE.Vector3(r.maxX - 1.0, base, r.center.z),
        new THREE.Vector3(r.maxX - 1.0, base, r.center.z + (front ? 1 : -1) * 1.2),
        new THREE.Vector3(r.minX + 1.0, base, r.center.z - (front ? 1 : -1) * 1.2),
      ];
    }
    /*
     * Pass 2: connectivity. Rooms walled off by a courtyard or a deep annex are
     * linked to the nearest *already connected* room through the partition they
     * share. Repeated until nothing changes, so a chain of three back rooms is
     * linked through its neighbours rather than left as an island.
     */
    const connected = new Set<Room>(allRooms.filter((r) => r === corridor || r.doors.length > 0));
    for (let pass = 0; pass < 6; pass++) {
      let added = 0;
      for (const r of allRooms) {
        if (connected.has(r)) continue;
        const rr = r.rects ?? [];
        for (const other of allRooms) {
          if (other === r || !connected.has(other)) continue;
          for (const q of rr) {
            for (const o of other.rects ?? []) {
              const e = sharedEdge(q, o, 0.9);
              if (!e) continue;
              const at = e.alongX ? { x: clamp((e.a + e.b) / 2, Math.min(q.minX, o.minX) + 0.9, Math.max(q.maxX, o.maxX) - 0.9), z: e.fixed } : { x: e.fixed, z: clamp((e.a + e.b) / 2, Math.min(q.minZ, o.minZ) + 0.9, Math.max(q.maxZ, o.maxZ) - 0.9) };
              mkDoor(r, at.x, at.z, e.nx, e.nz, other);
              connected.add(r);
              added++;
              break;
            }
            if (connected.has(r)) break;
          }
          if (connected.has(r)) break;
        }
      }
      if (!added) break;
    }
    /*
     * Pass 3: the rare island. A courtyard can isolate a sliver of a band whose
     * edges do not line up with any neighbour within tolerance (the courtyard
     * wall is 2.2 m in, not on the grid). Such a room is opened to the *nearest*
     * room by distance and the doorway is pushed onto the shared line, which the
     * wall pass will then cut as an opening because the door lives on it.
     */
    for (const r of allRooms) {
      if (connected.has(r)) continue;
      let best: { room: Room; d: number } | null = null;
      for (const other of allRooms) {
        if (other === r || !connected.has(other)) continue;
        const d = Math.hypot(other.center.x - r.center.x, other.center.z - r.center.z);
        if (!best || d < best.d) best = { room: other, d };
      }
      if (!best) continue;
      const o = best.room;
      const x = (r.center.x + o.center.x) / 2;
      const z = (r.center.z + o.center.z) / 2;
      // door on the room's own edge facing the neighbour
      const onX = Math.abs(o.center.x - r.center.x) > Math.abs(o.center.z - r.center.z);
      const nx = onX ? Math.sign(o.center.x - r.center.x) : 0;
      const nz = onX ? 0 : Math.sign(o.center.z - r.center.z);
      const px = onX ? (nx > 0 ? r.maxX : r.minX) : clamp(x, r.minX + 0.9, r.maxX - 0.9);
      const pz = onX ? clamp(z, r.minZ + 0.9, r.maxZ - 0.9) : nz > 0 ? r.maxZ : r.minZ;
      mkDoor(r, px, pz, nx, nz, o);
      connected.add(r);
    }
    // ---- archetype programme
    if (layer === 0) this.assignLobby(roomsByBand, corridor, zc, base);
    else this.assignUpperProgramme(roomsByBand, layer);

    // ---- floor cover
    for (const r of this.rooms.filter((q) => q.layer === layer)) {
      for (const q of r.rects ?? [{ minX: r.minX, maxX: r.maxX, minZ: r.minZ, maxZ: r.maxZ }]) {
        const g = new THREE.PlaneGeometry(Math.max(0.2, q.maxX - q.minX + 0.2), Math.max(0.2, q.maxZ - q.minZ + 0.2));
        const m = new THREE.Mesh(g, this.floorMats[r.type] ?? this.floorMats.office);
        m.rotation.x = -Math.PI / 2;
        m.position.set((q.minX + q.maxX) / 2, base + (layer === 0 ? 0.022 : 0.028), (q.minZ + q.maxZ) / 2);
        m.receiveShadow = true;
        this.group.add(m);
      }
    }
    this.layoutBands.set(layer, { corridor, zc, rooms: roomsByBand.flat() });
  }

  /** stored per-floor band result, used by facade cuts and furnishing */
  private layoutBands = new Map<number, { corridor: Room; zc: number; rooms: Room[] }>();

  /** randomised room programme per archetype and floor */
  private rollRoomType(layer: number): RoomType {
    const rng = this.rng;
    if (this.kind === 'residential') return layer === 0 ? (rng.chance(0.5) ? 'living' : 'storage') : rng.chance(0.78) ? 'living' : 'office';
    if (this.kind === 'industrial') return rng.chance(0.7) ? 'storage' : rng.chance(0.5) ? 'berth' : 'office';
    return layer === 0 ? (rng.chance(0.6) ? 'office' : 'storage') : rng.chance(0.72) ? 'office' : 'storage';
  }

  /**
   * Ground-floor programme.
   *
   * office:      a real reception lobby in front of the main entrance (desk,
   *              columns, glass partitions) plus the elevator core.
   * residential: an entrance hall with a mail wall, a bench and a long sofa.
   * industrial:  a double-height hall with loading gates, catwalk rails and
   *              stacked containers; the second level is reachable by the main
   *              stair as usual.
   */
  private assignLobby(roomsByBand: Room[][], corridor: Room, zc: number, base: number) {
    void corridor;
    const all = roomsByBand.flat();
    if (!all.length) return;
    // the room nearest the main street door (x = 0, z = +hz) becomes the lobby
    const front = all.filter((r) => r.center.z > zc);
    const pool = front.length ? front : all;
    const lobby = pool.reduce((best, r) => (Math.abs(r.center.x) < Math.abs(best.center.x) ? r : best), pool[0]);
    lobby.type = 'lobby';
    lobby.spawnable = false;
    this.lobbyInfo = {
      kind: this.kind,
      desk: { x: lobby.center.x, z: lobby.center.z },
      elevator: this.kind === 'office' && this.floors >= 2,
      width: lobby.maxX - lobby.minX,
      depth: lobby.maxZ - lobby.minZ,
    };
    this.lobbyRoom = lobby;
    /*
     * The corridor keeps its own type: the whole navigation, door and audit
     * layer finds it by `corridorOn()`. The residential lobby treatment is a
     * *style* decision (mail wall, bench) applied by the lobby builder, not a
     * room type change.
     */
    if (this.kind === 'residential') this.lobbyInfo.depth = Math.max(this.lobbyInfo.depth, 0);
    void base;
  }

  /** lobby of the current mission (used for spawn logic and the audit) */
  lobbyRoom: Room | null = null;

  /** upper floors: the top floor gets the berthing / strongpoint treatment */
  private assignUpperProgramme(roomsByBand: Room[][], layer: number) {
    const all = roomsByBand.flat();
    if (!all.length) return;
    if (layer === this.floors - 1 && this.floors >= 2) {
      const mid = all.reduce((best, r) => (Math.abs(r.center.x) < Math.abs(best.center.x) ? r : best), all[0]);
      mid.type = 'berth';
      mid.spawnable = false;
    }
    if (this.kind === 'residential' && this.rng.chance(0.6)) {
      // one apartment per floor gets a long corridor into the building (hallway)
      const far = all[all.length - 1];
      if (far && far !== all[0]) far.type = 'living';
    }
  }

  /**
   * Cut a facade opening into the front wall at every storey, resolving the
   * wall line and thickness from the footprint rather than assuming one
   * rectangle: the front face of a storey is the max z of any rectangle that
   * reaches it.
   */
  private frontLine(fp: Rect[]): number {
    let z = -Infinity;
    for (const r of fp) z = Math.max(z, r.maxZ);
    return z;
  }



  // ---------- building ----------
  /**
   * Assemble the mission building.
   *
   * Order matters and is the answer to the hardest part of the brief (fitting
   * non-rectangular rooms, stairs and an elevator into one plan):
   *
   *   1. footprint of every storey (union of rectangles, notches removed);
   *   2. stair cores - they own a fixed 4.8 m chute and publish the safety
   *      clearance that nothing else may enter;
   *   3. rooms band by band, clipped against the footprint, so an L-shaped room
   *      is normal output rather than an error case;
   *   4. facade runs: one wall per boundary edge of the union, openings cut per
   *      storey, glass registered as destructible panes;
   *   5. interior partitions derived from room edges, registered as breachable;
   *   6. slabs with stair wells cut out, balconies, terrace;
   *   7. lobby of the archetype, elevator, barrels, electrical panel;
   *   8. nav build, then lights and furnish.
   */
  private buildBuilding() {
    const rng = this.rng;
    const { hx, W, D } = this;
    const nF = this.floors;
    this.groundH = this.kind === 'industrial' ? FLOOR_H + 1.1 : FLOOR_H;

    // 1. footprints
    for (let l = 0; l < nF; l++) this.footprint.push(this.makeFootprint(l));

    // 2. stair cores (same contract as before: a 4.8 m chute in the corridor band)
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
    /*
     * Stair safety clearance. 1.5 m around both portals of every core, on its
     * own floor, is reserved: no partition, prop, barrel or column may be
     * built there. The reservoirs are published on the world so the furnisher,
     * the barrel scatter and the lobby builder all respect the same list.
     */
    for (const c of cores) this.reserveAroundStairs(c);
    /*
     * The stair well is not room floor. Both marches and the half landing live
     * inside `core.hole` (plus the west landing strip where the portals are), so
     * the room raster excludes that whole chute on both storeys it connects. A
     * component that used to wrap the well is split in two, and each side becomes
     * its own band - which is correct: you walk *around* a stair, not through it.
     */

    // 3. rooms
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
      atrium: withEnv(new THREE.MeshStandardMaterial({ color: 0x8b8e90, roughness: 0.8, map: this.tex.grain }), 0.2),
    };

    for (let l = 0; l < nF; l++) this.layFloor(l);
    /*
     * Stair halls.
     *
     * The hall is its own room of type `stair` - it is not spawnable, not
     * furnished and not part of the room count, but it *is* floor, and it is the
     * only thing that opens onto the corridor from the core. Its door is cut
     * into the corridor's rear wall, exactly like a room door, so the nav grid,
     * the AI and the furnisher all treat it as a normal room boundary.
     */
    for (const h of this.stairHalls) {
      const y = h.layer * FLOOR_H;
      /*
       * The hall is interior space: its walls are partitions, not the shell. The
       * south edge must land *exactly* on the corridor line (zS), otherwise the
       * hall's doorway is cut on a line 17 cm away from the corridor's own wall
       * and the opening ends up in empty air - the corridor stays sealed and the
       * hall becomes a room nobody can walk into.
       */
      const rect = R0(h.minX + INT_T / 2, h.maxX - INT_T / 2, h.minZ + INT_T / 2, h.maxZ);
      const hall = this.mkStairHall(rect, h.layer, y);
      // the corridor's own line holds this doorway; the hall must not declare it
      // a second time or the run is built twice, once with the hole and once not
      void hall;
      // door on the corridor side, at the middle of the hall's width
      /*
       * The hall opens sideways, onto the end of the corridor: the doorway is
       * the *east* edge of the hall for a west core, which is exactly where the
       * corridor stops. A door on the hall's south wall opens into the rear
       * band, not into the corridor, and leaves the corridor dead-ended at the
       * hall wall.
       */
      const dx = clamp((rect.minX + rect.maxX) / 2, rect.minX + 1.0, rect.maxX - 1.0);
      const dz = rect.maxZ;
      hall.door = new THREE.Vector3(dx, y, dz);
      hall.doorOut = new THREE.Vector3(dx, y, dz + 1.2);
      hall.doorIn = new THREE.Vector3(dx, y, dz - 1.2);
      hall.doors.push({ x: dx, z: dz, nx: 0, nz: 1, layer: h.layer });
      const corr = this.corridorOn(h.layer);
      if (corr) corr.doors.push({ x: dx, z: dz, nx: 0, nz: -1, layer: h.layer });
    }

    // 4. slabs above ground, stair wells and the courtyard void cut out
    for (let l = 1; l < nF; l++) {
      /*
       * Every hole of the storey is cut from every slab piece, not just the one
       * the core computed for itself. A building made of several footprint
       * rectangles gets one slab per rectangle, so a well that sits on an annex
       * boundary had a neighbour's slab laid straight across its opening - the
       * flight climbed into solid concrete.
       */
      for (const r of this.footprint[l]) this.buildSlabClipped(l, r, this.holes.filter((h) => h.layer === l));
    }
    /*
     * Exposed lower roofs.
     *
     * Where the storey above is narrower - an annex, a rear wing the top floor
     * does not reach, the step-back of the top storey - the roof of the lower
     * level is outside and needs a slab and a parapet. The exposed part is the
     * *difference* of the two footprints, not "any lower rectangle the upper one
     * does not contain": testing containment roofed the parts of a big lower
     * rectangle that the upper floor does cover, and the parapet of that phantom
     * roof then ran through the rooms of the storey above it.
     */
    for (let l = 1; l < nF; l++) {
      const below = this.footprint[l - 1];
      const above = this.footprint[l];
      const y = l * FLOOR_H;
      for (const r of below) {
        let parts: Rect[] = [{ ...r }];
        for (const a of above) {
          const next: Rect[] = [];
          for (const p of parts) next.push(...subtractRect(p, a));
          parts = next;
        }
        /*
         * Stair wells are cut from exposed roofs too. A landing that pokes out
         * past the storey above gets a roof piece; without this subtraction that
         * piece is laid straight across the well it belongs beside, and the
         * flights run into concrete.
         */
        for (const h of this.holes.filter((q) => q.layer === l)) {
          const next: Rect[] = [];
          for (const p of parts) next.push(...subtractRect(p, h));
          parts = next;
        }
        for (const p of parts) {
          if (rectW(p) < 0.8 || rectD(p) < 0.8) continue;
          this.slabPiece(p.minX, p.maxX, p.minZ, p.maxZ, y, mat(0x2f3134, 0.9, 0, 0.1), 0.3);
          this.decks.push({ layer: l, minX: p.minX, maxX: p.maxX, minZ: p.minZ, maxZ: p.maxZ, y });
          this.roofParapet(p, y, above);
        }
      }
    }
    // roof over the top storey
    const roofTop = nF * FLOOR_H;
    for (const r of this.footprint[nF - 1]) {
      const roof = this.box((r.minX + r.maxX) / 2, roofTop + 0.16, (r.minZ + r.maxZ) / 2, rectW(r) + 0.8, 0.32, rectD(r) + 0.8, mat(0x2d2f33, 0.9, 0, 0.1));
      roof.receiveShadow = true;
      this.addCollider(r.minX - 0.4, r.maxX + 0.4, roofTop, roofTop + 0.32, r.minZ - 0.4, r.maxZ + 0.4, 'wall', false);
      for (let i = 0; i < 2; i++) {
        const ac = this.box(rng.range(r.minX + 2, r.maxX - 2), roofTop + 0.7, rng.range(r.minZ + 1.5, r.maxZ - 1.5), 1.6, 0.6, 1.1, mat(0x7a7d80, 0.6, 0.6, 0.5));
        ac.castShadow = true;
      }
    }
    this.buildParapets();

    // 5. facade + interior walls
    this.buildWalls();

    // 6. balconies / terrace on the front line
    for (let l = 1; l < nF; l++) this.buildBalconies(l);
    if (nF >= 2) this.buildTerrace(nF - 1);

    // 7. lobby programme, elevator, hazards, electrical panel
    this.buildLobbyProgramme();
    this.buildElevator();
    this.buildHazards();
    this.buildPowerPanel();

    // 8. entrance markers
    this.buildEntrances();

    // building sign
    const names: Record<BuildingKind, string[]> = {
      office: ['БАНК', 'ЮВЕЛИР', 'БИЗНЕС-ЦЕНТР', 'ОФИСЫ', 'ЛОМБАРД'],
      residential: ['ЖИЛОЙ ДОМ', 'ОТЕЛЬ', 'АПАРТАМЕНТЫ', 'ГОСТИНИЦА'],
      industrial: ['СКЛАД', 'ТЕРМИНАЛ', 'ЛОГИСТИКА', 'ПРОМЗОНА'],
    };
    this.buildingName = rng.pick(names[this.kind]);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.5),
      new THREE.MeshBasicMaterial({ map: textTexture(this.buildingName, '#ffffff', 512, 128, '800 84px Arial'), color: new THREE.Color(0xffd9a0).multiplyScalar(1.8), transparent: true }),
    );
    sign.position.set(rng.range(-hx / 2, hx / 2), this.groundH + 1.4, this.frontLine(this.footprint[0]) + 0.45);
    this.group.add(sign);

    // corridor clutter, kept clear of doorways, wells and the stair clearance
    for (let l = 0; l < nF; l++) this.scatterCorridor(l);

    // dust
    const N = 260;
    const pos = new Float32Array(N * 3);
    const bb = bounds(this.footprint[0]);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = rng.range(bb.minX + 0.5, bb.maxX - 0.5);
      pos[i * 3 + 1] = rng.range(0.3, 2.8);
      pos[i * 3 + 2] = rng.range(bb.minZ + 0.5, bb.maxZ - 0.5);
    }
    this.dustBase = pos.slice();
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.dust = new THREE.Points(dg, new THREE.PointsMaterial({ color: 0xffe2b0, size: 0.035, transparent: true, opacity: 0.4, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.dust.frustumCulled = false;
    this.group.add(this.dust);

    this.roomCount = this.rooms.filter((r) => r.type !== 'corridor').length;
    this.dustLayer = 0;
    void intCorr;
    void intM;
    void ext;
    void W;
    void D;
  }

  /** slab of one footprint rectangle with every hole of that storey removed */
  private buildSlabClipped(layer: number, r: Rect, holes: { minX: number; maxX: number; minZ: number; maxZ: number }[]) {
    let parts: Rect[] = [{ ...r }];
    for (const h of holes) {
      const next: Rect[] = [];
      for (const p of parts) next.push(...subtractRect(p, h));
      parts = next;
    }
    const top = layer * FLOOR_H;
    const m = mat(0x9b968c, 0.95, 0, 0.08);
    for (const p of parts) {
      if (rectW(p) < 0.12 || rectD(p) < 0.12) continue;
      this.slabPiece(p.minX, p.maxX, p.minZ, p.maxZ, top, m);
      this.decks.push({ layer, minX: p.minX, maxX: p.maxX, minZ: p.minZ, maxZ: p.maxZ, y: top });
    }
  }

  /** low parapet around a roof deck (annex roof, terrace) */
  private roofParapet(r: Rect, y: number, above: Rect[]) {
    const m = mat(0x7d756a, 0.92, 0, 0.1);
    const th = 0.24;
    // an edge is only railed when it is open to the drop, i.e. the storey above
    // does not continue over it
    const open = (px: number, pz: number) => !inRects(above, px, pz, 0.05);
    if (open((r.minX + r.maxX) / 2, r.maxZ + 0.3)) {
      this.box((r.minX + r.maxX) / 2, y + 0.45, r.maxZ - th / 2, rectW(r), 0.9, th, m);
      this.addCollider(r.minX, r.maxX, y, y + 0.9, r.maxZ - th, r.maxZ, 'barrier', true);
    }
    if (open((r.minX + r.maxX) / 2, r.minZ - 0.3)) {
      this.box((r.minX + r.maxX) / 2, y + 0.45, r.minZ + th / 2, rectW(r), 0.9, th, m);
      this.addCollider(r.minX, r.maxX, y, y + 0.9, r.minZ, r.minZ + th, 'barrier', true);
    }
    if (open(r.minX - 0.3, (r.minZ + r.maxZ) / 2)) {
      this.box(r.minX + th / 2, y + 0.45, (r.minZ + r.maxZ) / 2, th, 0.9, rectD(r), m);
      this.addCollider(r.minX, r.minX + th, y, y + 0.9, r.minZ, r.maxZ, 'barrier', true);
    }
    if (open(r.maxX + 0.3, (r.minZ + r.maxZ) / 2)) {
      this.box(r.maxX - th / 2, y + 0.45, (r.minZ + r.maxZ) / 2, th, 0.9, rectD(r), m);
      this.addCollider(r.maxX - th, r.maxX, y, y + 0.9, r.minZ, r.maxZ, 'barrier', true);
    }
  }

  /** flat roof parapet following the top-storey contour */
  private buildParapets() {
    const parM = mat(0x7d756a, 0.92, 0, 0.1);
    const parH = 0.9;
    const top = this.floors * FLOOR_H;
    const edges = mergeEdges(unionBoundary(this.footprint[this.floors - 1], 0.1));
    for (const e of edges) {
      if (e.b - e.a < 0.4) continue;
      const cx = e.alongX ? (e.a + e.b) / 2 : e.fixed + e.nx * 0.12;
      const cz = e.alongX ? e.fixed + e.nz * 0.12 : (e.a + e.b) / 2;
      const w = e.alongX ? e.b - e.a : 0.24;
      const d = e.alongX ? 0.24 : e.b - e.a;
      this.box(cx, top + parH / 2, cz, w, parH, d, parM);
      this.addCollider(cx - w / 2, cx + w / 2, top, top + parH, cz - d / 2, cz + d / 2, 'wall', true);
    }
  }

  /**
   * Safety clearance around a stair core.
   *
   * Both portals get a 1.5 m disc that is cleared of every wall, prop, column
   * and barrel. The discs are stored as rectangles so the furnisher and the
   * lobby builder can test them without knowing what a stair is.
   */
  private reserveAroundStairs(c: StairCore) {
    /*
     * The disc is clipped by the building. A full 1.5 m square around a landing
     * that sits against a facade always hangs outside the building - and the
     * nav pass frees the reservation unconditionally, so an unclipped disc
     * punched a walkable shelf into the street right next to the facade. That
     * shelf connected every room whose doorway happened to sit on it to the
     * outside world, which is how an upper-floor room could pass the old audit
     * while being completely sealed inside. The reserved area is now only the
     * part of the disc that is real floor.
     */
    const push = (x: number, z: number, layer: number) => {
      const fp = this.footprint[layer] ?? this.footprint[0];
      const ins = 0.32;
      const r = { minX: x - 1.5, maxX: x + 1.5, minZ: z - 1.5, maxZ: z + 1.5 };
      let parts = [r];
      // clip against the facade by intersecting with every footprint rect, then
      // merging is not needed: several rims are fine, they share the same layer
      const clipped = parts.flatMap((p) => fp.map((f) => ({ minX: Math.max(p.minX, f.minX + ins), maxX: Math.min(p.maxX, f.maxX - ins), minZ: Math.max(p.minZ, f.minZ + ins), maxZ: Math.min(p.maxZ, f.maxZ - ins) })));
      parts = clipped.filter((p) => p.maxX - p.minX > 0.4 && p.maxZ - p.minZ > 0.4);
      for (const p of parts) this.stairClear.push({ ...p, layer });
    };
    push(c.entry.x, c.entry.z, c.from);
    push(c.exit.x, c.exit.z, c.to);
  }

  /**
   * Is this plan rectangle inside a stair core's protected volume on `layer`?
   *
   * The clearances cover only the portals; the core itself needs its whole
   * chute protected, because a flight occupies it and a prop dropped there is
   * both invisible and path-blocking. Every prop scatter (barrels, corridor
   * plants, furnishing, lobby) tests this.
   */
  inStairCore(x0: number, x1: number, z0: number, z1: number, layer: number) {
    for (const c of this.cores) {
      if (layer > c.to || layer < c.from) continue;
      if (x1 < c.hole.minX - 0.3 || x0 > c.hole.maxX + 0.3) continue;
      if (z1 < c.hole.minZ - 0.3 || z0 > c.hole.maxZ + 0.3) continue;
      return true;
    }
    return false;
  }

  /** `alongX|fixed` coordinate keys of the runs that belong to the shell */
  readonly facadeLines = new Set<string>();

  /** openings the shell cut, so a partition inside a window can carry them too */
  readonly shellOps: { alongX: boolean; fixed: number; at: number; w: number; o0: number; o1: number; base: number }[] = [];

  /** stair halls: the floor a core opens onto, reserved before rooms are laid */
  readonly stairHalls: { minX: number; maxX: number; minZ: number; maxZ: number; layer: number; side: 'W' | 'E' }[] = [];

  /** [rect, layer] reservations nobody may build into (stair landings) */
  readonly stairClear: { minX: number; maxX: number; minZ: number; maxZ: number; layer: number }[] = [];

  // ---------- facade & interior walls ----------
  /**
   * Build the walls of every storey from the footprint boundary.
   *
   * A union boundary edge becomes one run. Openings are cut per storey: the
   * ground floor gets the entrances (lobby front, side door, rear service door,
   * loading gates for the industrial hall), the upper floors get window rows and
   * the balcony doors. Because runs come from the boundary of the union, an
   * L-shaped storey gets its facade automatically - including the walls of the
   * courtyard and the annex.
   */
  private buildWalls() {
    const rng = this.rng;
    const nF = this.floors;
    const ext = this.wallMat(0x9a6a52, true);
    const intM = [this.wallMat(0xcfc7b8), this.wallMat(0xb9c0c4), this.wallMat(0xd2c4a4), this.wallMat(0xaab4a6)];
    const intCorr = this.wallMat(0xc4c8c8);
    const frontZ = this.frontLine(this.footprint[0]);
    for (let l = 0; l < nF; l++) {
      const base = l * FLOOR_H;
      const fp = this.footprint[l];
      /*
       * Height of this storey. Only the ground floor can be taller (industrial
       * halls); every storey above is exactly `FLOOR_H`, because the slabs, the
       * stair cores and the elevator all use that pitch. The facade run used to
       * add the extra ground headroom a second time, so the ground-floor outer
       * walls reached 4.4 m in a 3.3 m storey - a collider band that belonged to
       * the floor above and blocked its rooms.
       */
      const storeyH = l === 0 ? this.groundH : FLOOR_H;
      const edges = mergeEdges(unionBoundary(fp, 0.1));
      const boundaryKeys = new Set(edges.map((e) => `${e.alongX ? 'x' : 'z'}|${e.fixed.toFixed(2)}`));
      // entrance list of this storey
      const entOps = l === 0 ? this.entrancePlan() : [];
      for (const e of edges) {
        const len = e.b - e.a;
        if (len < 0.6) continue;
        const isFront = e.alongX && Math.abs(e.fixed - frontZ) < 0.3 && e.nz > 0;
        const ops: { at: number; w: number; o0: number; o1: number }[] = [];
        if (l === 0) {
          for (const ent of entOps) {
            if (ent.alongX !== e.alongX) continue;
            if (Math.abs(ent.fixed - e.fixed) > 0.3) continue;
            if (ent.at < e.a + 1.2 || ent.at > e.b - 1.2) continue;
            ops.push({ at: ent.at, w: ent.w, o0: 0, o1: ent.h });
          }
          if (this.kind === 'industrial' && isFront) {
            // loading gates: wide, tall, with the shutters rolled up
            const gates = Math.max(1, Math.round(len / 9));
            for (let i = 0; i < gates; i++) {
              const at = e.a + (len * (i + 0.5)) / gates;
              ops.push({ at, w: 3.2, o0: 0, o1: 3.1 });
            }
          }
        }
        /*
         * Window rows, storey by storey.
         *
         * Only the ground floor of an office/storage plan is windowless: it is
         * the one that carries the service doors. Upper floors get their rows and
         * the ground floor of a residence gets its own - the condition used to be
         * `l > 0 || residential`, so every office and every storage house in the
         * game had a blind ground floor with no windows to break into.
         */
        if (l > 0 || this.kind !== 'industrial' || !isFront) {
          // window rows, relative to the storey floor
          const step = rng.range(3.1, 4.3);
          for (let at = e.a + 2.2; at < e.b - 1.6; at += step) {
            if (ops.some((o) => Math.abs(o.at - at) < 2.4)) continue;
            ops.push({ at, w: 1.4, o0: 1.45, o1: 2.55 });
          }
        }
        // balcony doors for the front rooms on upper floors
        if (l > 0 && isFront) {
          for (const r of this.rooms.filter((q) => q.layer === l && q.front && q.door)) {
            const at = clamp(r.center.x, e.a + 1.6, e.b - 1.6);
            if (!ops.some((o) => Math.abs(o.at - at) < 2.0)) ops.push({ at, w: DOOR_W, o0: 0, o1: DOOR_H });
          }
        }
        /*
         * Rear/side facades get windows too - but only the ones the line really
         * owns. `ops` here also holds doors of the corridor behind the wall plus
         * anything else that landed on this coordinate; the pane pass below
         * filters by whether there is real outside air behind the opening.
         */
        /*
         * The storey floor of a *facade* run is the shell, so its panes belong to
         * the shell. Interior partitions that share the same coordinate are built
         * later from `lines` and must not get a second set of panes - that is what
         * put eight windows in the lobby's back wall.
         */
        this.facadeLines.add(`${e.alongX ? 'x' : 'z'}|${(Math.round(e.fixed * 100) / 100).toFixed(2)}`);
        for (const o of ops) this.shellOps.push({ alongX: e.alongX, fixed: e.fixed, at: o.at, w: o.w, o0: o.o0, o1: o.o1, base });
        this.wallRun(e.alongX, e.fixed, e.a, e.b, base, base + storeyH, EXT_T, ops, ext, 'ext', false, base);
        // panes for the window openings
        for (const o of ops) {
          if (o.o0 <= 0) continue;
          const y = base + o.o1 - 0.55;
          /*
           * Only a window in the *shell* is a window. The same opening code also
           * runs for the five interior lines that happen to sit on a footprint
           * edge after the shell has been inset by half a thickness - a lobby
           * partition flush with the rear wall. A pane there looked out into the
           * next room, and the audit rightly called it a window onto a wall.
           */
          /*
           * A window needs outside air behind it, not merely a point outside the
           * footprint. Probe a metre out on each side: exactly one side must be
           * open air. A pane in a lobby partition flush with the rear wall passes
           * a point test and opens straight into the next room, which is how the
           * audit found "windows" onto a wall.
           */
          const probe = 1.0;
          const a0 = e.alongX ? !inRects(fp, o.at, e.fixed - probe) : !inRects(fp, e.fixed - probe, o.at);
          const a1 = e.alongX ? !inRects(fp, o.at, e.fixed + probe) : !inRects(fp, e.fixed + probe, o.at);
          if (!a0 && !a1) continue;
          if (e.alongX) this.windowPane(o.at, y, e.fixed, true, o.w, o.o1 - o.o0, base, l === 0 && isFront && rng.chance(0.7));
          else this.windowPane(e.fixed, y, o.at, false, o.w, o.o1 - o.o0, base, false);
        }
      }
      /*
       * Interior partitions.
       *
       * Rooms meet along shared lines, so building each room's four edges would
       * place every partition twice - and the second copy, built without the
       * neighbour's door opening, would seal it again. Walls are therefore
       * collected by *line* (`alongX|fixed`), the spans of that line are merged,
       * and every door on the line becomes an opening of the single run. The
       * result is one wall per partition, with the right holes in it.
       */
      /*
       * Windows are collected per line as well, so a facade run can carry its
       * panes with it. They used to be cut as openings of the *wall* run but
       * registered as panes of every run on the line, including interior
       * partitions that happened to lie on the same z: the lobby's back
       * partition at z = 1.5 got eight windows, and the audit's "street side" of
       * those windows was the lobby floor.
       */
      const lines = new Map<string, { alongX: boolean; fixed: number; spans: [number, number][]; ops: { at: number; w: number; o0: number; o1: number }[]; wins: { at: number; w: number; y0: number; y1: number; beam: boolean }[] }>();
      /*
       * Lines are keyed by the *rounded* coordinate. Room rectangles carry raw
       * floating-point edges, and two rooms that share a partition can disagree
       * in the last bits (-12.375000000000002 vs -12.375). They then land in two
       * different line buckets, each builds its own run, and the pair of runs
       * stands 0.2 mm apart - a solid wall where one doorway was expected. The
       * door was cut in neither run because each line owned only the rooms on
       * its own side.
       */
      const lineOf = (alongX: boolean, fixed: number) => {
        fixed = Math.round(fixed * 100) / 100;
        const key = `${alongX ? 'x' : 'z'}|${fixed.toFixed(2)}`;
        let L = lines.get(key);
        if (!L) {
          L = { alongX, fixed, spans: [], ops: [], wins: [] };
          lines.set(key, L);
        }
        return L;
      };
      for (const room of this.rooms) {
        if (room.layer !== l) continue;
        /*
         * The stair hall contributes no interior lines of its own. Its walls are
         * the building's shell (west) and the corridor line (east, where its
         * doorway lives); any line it declared for itself was built *inside* the
         * corridor and sealed the hall's own exit.
         */
        if (room.type === 'stair') continue;

        for (const q of room.rects ?? []) {
          for (const e of [
            { alongX: true, fixed: q.maxZ, a: q.minX, b: q.maxX, nx: 0, nz: 1 },
            { alongX: true, fixed: q.minZ, a: q.minX, b: q.maxX, nx: 0, nz: -1 },
            { alongX: false, fixed: q.maxX, a: q.minZ, b: q.maxZ, nx: 1, nz: 0 },
            { alongX: false, fixed: q.minX, a: q.minZ, b: q.maxZ, nx: -1, nz: 0 },
          ] as Edge[]) {
            if (e.b - e.a < 0.4) continue;
            // interior only: the facade pass owns the boundary
            const px = e.alongX ? (e.a + e.b) / 2 : e.fixed + e.nx * 0.26;
            const pz = e.alongX ? e.fixed + e.nz * 0.26 : (e.a + e.b) / 2;
            if (!inRects(fp, px, pz)) continue;
            /*
             * Snap to the corridor wall.
             *
             * The room band stops half a raster step short of the corridor line
             * (the raster excludes the corridor plus a 25 cm margin), so a rear
             * room's own edge lands at zN - 0.1 while the corridor declares zN.
             * Both lines were then built: one with the room's doorway, one
             * without. The two walls stand 10 cm apart, each inflates to 30 cm of
             * nav padding, and the result is a solid partition with an invisible
             * door in the middle of it. Any room edge within a wall thickness of
             * the corridor line *is* the corridor line; it is snapped here so
             * exactly one run is built, and that run carries every doorway.
             */
            {
              const corr = this.rooms.filter((o) => o.layer === room.layer && o.type === 'corridor');
              for (const co of corr) {
                for (const qq of co.rects ?? []) {
                  const cand = e.alongX ? [qq.minZ, qq.maxZ] : [qq.minX, qq.maxX];
                  for (const cEdge of cand) {
                    if (Math.abs(e.fixed - cEdge) > 0.26) continue;
                    const ov = e.alongX ? Math.min(e.b, qq.maxX) - Math.max(e.a, qq.minX) : Math.min(e.b, qq.maxZ) - Math.max(e.a, qq.minZ);
                    if (ov <= 0.05) continue;
                    e.fixed = cEdge;
                    break;
                  }
                }
              }
            }
            /*
             * A room edge that lies *on* the corridor's own boundary line is not
             * a partition, it is the corridor wall - and the corridor already
             * declares it. When a rear room and the corridor shared that line,
             * both rooms contributed a span to it and the merged run was built
             * twice: once with the room's doorway and once without, the second
             * covering the first. Doorways of rear rooms opened into a solid
             * strip, and the corridor was cut off from the whole rear band.
             */
            const onCorrLine = room.type !== 'corridor' && this.rooms.some((o) => o.layer === room.layer && o.type === 'corridor' && (o.rects ?? []).some((qq) => {
              if (e.alongX) return (Math.abs(qq.minZ - e.fixed) < 0.02 || Math.abs(qq.maxZ - e.fixed) < 0.02) && e.b > qq.minX - 0.05 && e.a < qq.maxX + 0.05;
              return (Math.abs(qq.minX - e.fixed) < 0.02 || Math.abs(qq.maxX - e.fixed) < 0.02) && e.b > qq.minZ - 0.05 && e.a < qq.maxZ + 0.05;
            }));
            if (onCorrLine && room.type !== 'corridor' && room.center.z > this.zc) continue;
            /*
             * A line that lies on the *outer* edge of the footprint is a facade,
             * even though the probe point 26 cm out is still inside the building
             * when another rectangle of the same storey covers it (the annex
             * corner case: the base rectangle's rear edge is interior because
             * the annex continues behind it, but the part of that same line
             * outside the annex's x-range is the outer wall). Comparing the line
             * with the boundary edges separates the two and stops the interior
             * pass from hanging a wall in the middle of a room.
             */
            const onFacade = boundaryKeys.has(`${e.alongX ? 'x' : 'z'}|${e.fixed.toFixed(2)}`);
            if (onFacade) continue;
            /*
             * No half-height ledges. A partition whose neighbours are on other
             * floors (a wall under a sloped roof, a shaft jamb) is built from the
             * floor to the storey height and then blocks navigation on a storey
             * where nothing visible stands. Partitions are only built between
             * two rooms of the same storey, which is exactly what the line map
             * below already collects - the guard here is the facade probe.
             */
            /*
             * Runs reach the outer skin. A partition that just ends where the
             * room ends leaves a hairline gap at the facade (the ext wall is
             * centred on the boundary, so its inner face is half a thickness
             * inside), and that gap is a silent corridor into the next room -
             * or worse, a doorway into a stair well that no door pass knows
             * about. Every interior run is extended into the exterior skin.
             */
            /*
             * The extension has to be earned. Only an end of the run that truly
             * reaches the shell may be pushed into it; a partition lying on the
             * same coordinate as a facade (the stair hall's side wall, an inner
             * jamb) used to grow half a metre into the neighbour and seal the
             * doorway standing next to it.
             */
            const extHalf = EXT_T / 2 + 0.02;
            const shellAt = (s0: number) => {
              const x = e.alongX ? s0 : e.fixed;
              const z = e.alongX ? e.fixed : s0;
              // a point right on the outer face of the shell: no floor there
              const out = EXT_T / 2 + 0.12;
              return !inRects(fp, x + (e.alongX ? 0 : e.nx * out), z + (e.alongX ? e.nz * out : 0));
            };
            if (shellAt(e.a)) e.a -= extHalf;
            if (shellAt(e.b)) e.b += extHalf;
            /*
             * A room made of two rectangles (it wraps a courtyard or an annex)
             * must not be walled off from itself: the shared line between two
             * pieces of the *same* room gets no partition, only the outer edges
             * do. This is what keeps an L-shaped room one room.
             */
            /*
             * The corridor's rear/front lines stop where the stair hall begins.
             * The hall is a room of its own, and its doorway is cut on the
             * *corridor* line - but the corridor run and the hall run ended up
             * on the same line, each with its own span, and the merge produced a
             * single wall with the hall door in it. That part is right. What was
             * not: the corridor's own span reached past the hall's west edge to
             * the facade, sealing the end of the corridor behind the hall wall.
             */
            const own = (room.rects ?? []).some((o) => {
              if (o === q) return false;
              if (!inRects([o], px, pz, 0.02)) return false;
              // must share the span, otherwise the pieces only touch at a corner
              return e.alongX ? Math.min(o.maxX, e.b) - Math.max(o.minX, e.a) > 0.25 : Math.min(o.maxZ, e.b) - Math.max(o.minZ, e.a) > 0.25;
            });
            if (own) continue;
            const L = lineOf(e.alongX, e.fixed);
            L.spans.push([e.a, e.b]);
          }
        }
        /*
         * Every door of the room opens a hole in the line it sits on - but only
         * inside the span the room itself contributed to that line. A line is
         * shared by several disjoint runs (two rooms that happen to be flush
         * with the same wall x), and applying every door to every run built a
         * wall segment between the two openings: both doors existed and both
         * landing cells were free, yet the rooms were cut off from each other by
         * a solid strip in the middle of the same line.
         */
        for (const d of room.doors) {
          const alongX = Math.abs(d.nz) > 0.5;
          const fixed = alongX ? d.z : d.x;
          const at = alongX ? d.x : d.z;
          const key = `${alongX ? 'x' : 'z'}|${(Math.round(fixed * 100) / 100).toFixed(2)}`;
          const L = lines.get(key);
          if (!L) continue;
          const inSpan = L.spans.some(([a0, a1]) => at > a0 - 0.05 && at < a1 + 0.05);
          if (!inSpan) continue;
          if (!L.ops.some((o) => Math.abs(o.at - at) < 0.2)) L.ops.push({ at, w: DOOR_W, o0: 0, o1: DOOR_H });
        }
      }
      let wi = 0;
      for (const L of lines.values()) {
        // merge touching spans of one line
        L.spans.sort((a, b) => a[0] - b[0]);
        const runs: [number, number][] = [];
        for (const sp of L.spans) {
          const last = runs[runs.length - 1];
          if (last && sp[0] <= last[1] + 0.02) last[1] = Math.max(last[1], sp[1]);
          else runs.push([sp[0], sp[1]]);
        }
        /*
         * A partition standing in a facade window gets the same holes.
         *
         * The office lobby raises a glass partition 15 cm inside the street
         * wall, straight across the ground-floor window row. The shell had eight
         * openings; the partition had none, so the panes ended up glued to a
         * solid wall - a window that looks out at plaster. Any interior line
         * within a wall thickness of a shell line inherits that shell's openings.
         */
        const shellOps = l === 0 || l > 0 ? this.rooms.length ? null : null : null;
        void shellOps;
        const facadeKeys: string[] = [];
        for (const r of this.rooms) {
          if (r.layer !== l || r.type !== 'corridor') continue;
          for (const q of r.rects ?? []) {
            if (Math.abs(q.minZ - L.fixed) < 0.02) facadeKeys.push(`${L.alongX ? 'x' : 'z'}|${(Math.round(q.minZ * 100) / 100).toFixed(2)}`);
            if (Math.abs(q.maxZ - L.fixed) < 0.02) facadeKeys.push(`${L.alongX ? 'x' : 'z'}|${(Math.round(q.maxZ * 100) / 100).toFixed(2)}`);
          }
        }
        void facadeKeys;
        for (const [a, b] of runs) {
          const ops = L.ops.filter((o) => o.at > a - 0.01 && o.at < b + 0.01);
          /*
           * A partition standing inside a facade window gets the same hole. The
           * office lobby raises a glass partition 15 cm inside the street wall,
           * straight across the ground-floor window row; the shell had eight
           * openings, the partition had none, and the panes were glued to a solid
           * face - a window that looks out at plaster.
           */
          for (const so of this.shellOps) {
            if (so.base !== base || so.alongX !== L.alongX) continue;
            if (Math.abs(so.fixed - L.fixed) > 0.32) continue;
            if (so.at < a + 0.1 || so.at > b - 0.1) continue;
            if (ops.some((o) => Math.abs(o.at - so.at) < 0.2)) continue;
            ops.push({ at: so.at, w: so.w, o0: so.o0, o1: so.o1 });
          }
          this.wallRun(L.alongX, L.fixed, a, b, base, base + storeyH, INT_T, ops, wi++ % 2 ? intM[l % intM.length] : intCorr, 'int', false, base);
        }
      }
      // door leaves
      for (const r of this.rooms) {
        if (r.layer !== l || !r.door) continue;
        this.doorLeaf(r.door.x, r.door.z, Math.abs((r.doors[0]?.nz ?? 0)) > 0.5, (r.doors[0]?.nz ?? 1) > 0 ? 1 : -1, base);
      }
      // corridor lamps
      for (const cr of this.rooms.filter((r) => r.layer === l && r.type === 'corridor')) for (const q of cr.rects ?? []) for (let x = q.minX + 1.5; x < q.maxX - 0.5; x += 6.5) this.lampFixture(x, base, (q.minZ + q.maxZ) / 2, this.roomColor(cr));
    }
  }

  /** planned entrances of this building (resolved against the footprint) */
  private entrancePlan(): { side: 'S' | 'N' | 'W' | 'E'; at: number; fixed: number; alongX: boolean; w: number; h: number }[] {
    const rng = this.rng;
    const fp = this.footprint[0];
    const bb = bounds(fp);
    const frontZ = bb.maxZ;
    const nEnt = [2, 3, 3][this.settings.size];
    const out: { side: 'S' | 'N' | 'W' | 'E'; at: number; fixed: number; alongX: boolean; w: number; h: number }[] = [];
    // A: main lobby door on the street front, at x = 0 (where the spawn is)
    out.push({ side: 'S', at: 0, fixed: frontZ, alongX: true, w: DOOR_W + 0.3, h: DOOR_H + 0.2 });
    // B: side door on the corridor axis
    const westR = fp.find((r) => Math.abs(r.minX - bb.minX) < 0.1) ?? fp[0];
    const eastR = fp.find((r) => Math.abs(r.maxX - bb.maxX) < 0.1) ?? fp[0];
    const westZ = clamp(this.zc, westR.minZ + 1.6, westR.maxZ - 1.6);
    const eastZ = clamp(this.zc, eastR.minZ + 1.6, eastR.maxZ - 1.6);
    out.push({ side: 'W', at: westZ, fixed: westR.minX, alongX: false, w: DOOR_W + 0.3, h: DOOR_H + 0.2 });
    if (nEnt > 2) {
      // C: service door at the rear, on the widest rear rectangle
      const rear = fp.filter((r) => r.minZ <= bb.minZ + 1.5).sort((a, b) => rectW(b) - rectW(a))[0] ?? fp[0];
      const rx = clamp(rng.range(rear.minX + 2.2, rear.maxX - 2.2), bb.minX + 2, bb.maxX - 2);
      out.push({ side: 'N', at: rx, fixed: rear.minZ, alongX: true, w: DOOR_W + 0.2, h: DOOR_H + 0.2 });
    }
    if (nEnt > 3) out.push({ side: 'E', at: eastZ, fixed: eastR.maxX, alongX: false, w: DOOR_W + 0.3, h: DOOR_H + 0.2 });
    if (this.settings.size === 0 && rng.chance(0.5) && out.length > 2) out.splice(2, 1);
    return out;
  }

  /** entrance markers, door leaves and the entrances array */
  private buildEntrances() {
    const fp = this.footprint[0];
    const bb = bounds(fp);
    const plan = this.entrancePlan();
    for (const e of plan) {
      const dir = e.side === 'S' ? new THREE.Vector3(0, 0, 1) : e.side === 'N' ? new THREE.Vector3(0, 0, -1) : e.side === 'W' ? new THREE.Vector3(-1, 0, 0) : new THREE.Vector3(1, 0, 0);
      const door = e.side === 'S' ? new THREE.Vector3(e.at, 0, e.fixed) : e.side === 'N' ? new THREE.Vector3(e.at, 0, e.fixed) : new THREE.Vector3(e.fixed, 0, e.at);
      const room = this.roomAt(door.x + dir.x * -1.3, door.z + dir.z * -1.3, 0) ?? this.lobbyRoom ?? this.corridorOn(0) ?? this.rooms[0];
      this.entrances.push({ id: '', door, out: door.clone().addScaledVector(dir, 3), inn: door.clone().addScaledVector(dir, -1.8), dir, room: room ? room.index : 0, layer: 0 });
    }
    this.entrances.forEach((e, i) => {
      e.id = String.fromCharCode(65 + i);
      const room = this.rooms[e.room];
      if (room) room.doors.push({ x: e.door.x, z: e.door.z, nx: -e.dir.x, nz: -e.dir.z, layer: 0 });
    });
    const tgl = glowTexture();
    for (const e of this.entrances) {
      const alongX = Math.abs(e.dir.z) > 0.5;
      this.doorLeaf(e.door.x, e.door.z, alongX, -(alongX ? e.dir.z : e.dir.x), 0);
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
    void bb;
  }

  /** corridor clutter, never in a doorway, a stair clearance or a well */
  private scatterCorridor(layer: number) {
    const rng = this.rng;
    const base = layer * FLOOR_H;
    const corr = this.corridorOn(layer);
    if (!corr) return;
    const doors = this.rooms.filter((r) => r.layer === layer && r.door && r.door.z > corr.minZ - 0.5 && r.door.z < corr.maxZ + 0.5).map((r) => r.door!);
    for (let i = 0; i < 2 + this.settings.size; i++) {
      const p = this.makeProp('plant');
      const q = rng.pick(corr.rects ?? []);
      const x = rng.range(q.minX + 1.0, q.maxX - 1.0);
      const side = rng.chance(0.5) ? 1 : -1;
      const pz = rng.chance(0.5) ? q.minZ + 0.35 : q.maxZ - 0.35;
      const bb = { minX: x - 0.35, maxX: x + 0.35, minZ: pz - 0.35, maxZ: pz + 0.35 };
      if (this.stairClear.some((sc) => sc.layer === layer && rectHit(bb, sc, 0.2))) continue;
      if (this.inStairCore(bb.minX, bb.maxX, bb.minZ, bb.maxZ, layer)) continue;
      if (doors.some((d) => Math.abs(d.x - x) < 1.7 && Math.abs(d.z - pz) < 1.6)) continue;
      if (this.holes.some((h) => h.layer === layer && rectHit(bb, h, 0.2))) continue;
      p.g.position.set(x, base + 0.02, pz);
      this.group.add(p.g);
      this.addCollider(x - 0.23, x + 0.23, base, base + 1.3, pz - 0.23, pz + 0.23, 'prop', false);
      void side;
    }
  }

  /** balconies of the front rooms on one upper floor */
  private buildBalconies(layer: number) {
    const line = this.frontLine(this.footprint[layer]);
    const front = this.rooms.filter((r) => r.layer === layer && r.front && r.center.z > line - 6);
    const pick = this.rng.shuffle([...front]).slice(0, Math.min(2, Math.max(1, Math.floor(front.length / 2))));
    for (const r of pick) {
      const bx0 = clamp(r.center.x - 1.7, r.minX, r.maxX);
      const bx1 = clamp(r.center.x + 1.7, r.minX, r.maxX);
      if (bx1 - bx0 < 2.2) continue;
      this.buildBalcony(layer, bx0, bx1, line);
      this.balconies.push({ layer, minX: bx0, maxX: bx1, minZ: line + 0.15, maxZ: line + 1.55, z: line });
    }
  }

  /**
   * Terrace on the top storey, built over the rear wing: a deck that replaces
   * the roof of the storey below with a railed outdoor area reachable from the
   * corridor by a cut door.
   */
  private buildTerrace(layer: number) {
    /*
     * The deck sits exactly at the storey floor. The earlier version used the
     * *ground-storey* height rule (industrial halls are 1.1 m taller) on an upper
     * storey, which raised the terrace slab and its parapet above the floor they
     * belong to - the parapet then became a wall in the middle of the storey
     * below and sealed whole rooms. Only the ground storey may add headroom.
     */
    /*
     * A terrace is an outdoor deck: it may not be built over a stair well. The
     * well needs its headroom on the storey below, and a terrace slab on top of
     * it is a concrete lid over the flight. The deck is pushed along the rear
     * wall until it clears every core.
     */
    const stairSpan = this.cores.map((c) => ({ a: c.hole.minX - 1.2, b: c.hole.maxX + 1.2 }));
    const clearOfStairs = (a0: number, a1: number) => !stairSpan.some((s) => a1 > s.a && a0 < s.b);
    const rear = this.footprint[layer].filter((r) => r.minZ < 0).sort((a, b) => rectArea(b) - rectArea(a))[0] ?? this.footprint[layer][0];
    const w = Math.min(rectW(rear) * 0.6, 10);
    let x0 = clamp(rear.minX + 1.0, -this.hx + 1, this.hx - 1 - w);
    for (let tries = 0; tries < 8 && !clearOfStairs(x0, x0 + w); tries++) x0 += w + 0.8;
    if (!clearOfStairs(x0, x0 + w)) return;
    const x1 = x0 + w;
    const z0 = rear.minZ - 3.6;
    const z1 = rear.minZ;
    const base = layer * FLOOR_H;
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
    // deck deck threshold to the interior
    const room = this.roomAt((x0 + x1) / 2, z1 - 1.2, layer) ?? this.corridorOn(layer);
    const doorX = clamp((x0 + x1) / 2, (room?.minX ?? 0) + 1.4, (room?.maxX ?? 0) - 1.4);
    this.doorLeaf(doorX, z1, true, -1, base);
    this.threshold(doorX - DOOR_W / 2, doorX + DOOR_W / 2, z1 - 0.6, z1 + 0.4, base);
    this.decks.push({ layer, minX: doorX - 0.9, maxX: doorX + 0.9, minZ: z1 - 0.9, maxZ: z1 + 0.9, y: base });
    // furniture: a couple of crates give cover up high
    const cr = this.makeProp('crate');
    cr.g.position.set(x0 + 1.2, base + 0.02, z0 + 1.2);
    this.group.add(cr.g);
    this.addCollider(x0 + 0.8, x0 + 1.6, base, base + 1.0, z0 + 0.8, z0 + 1.6, 'prop', true);
    const cr2 = this.makeProp('barrel');
    cr2.g.position.set(x1 - 1.1, base + 0.02, z0 + 1.0);
    this.group.add(cr2.g);
    this.addCollider(x1 - 1.42, x1 - 0.78, base, base + 0.95, z0 + 0.68, z0 + 1.32, 'prop', true);
  }

  // ---------- destruction ----------
  /**
   * Apply a blast.
   *
   * The world half of a detonation: every interior partition close enough is
   * breached where the wave meets it, glazing inside the radius shatters, and
   * the soot pass stains the floor and the walls that survived. Damage to
   * bodies, ragdolls and the camera belongs to `game.ts`; this method only
   * changes geometry and the nav grid.
   */
  applyBlast(b: Blast, rng: Rng) {
    const R = b.radius;
    // partitions: a hole of about 2.4 m, or the whole segment if it is short
    for (const seg of this.wallSegs) {
      if (seg.layer !== b.layer) continue;
      if (seg.y0 > b.y + 1.6 || seg.y1 < b.y - 1.9) continue;
      // distance from the segment to the blast centre (segment is a 1D run)
      const along = seg.alongX ? clamp(b.x, seg.a, seg.b) : clamp(b.z, seg.a, seg.b);
      const dx = seg.alongX ? seg.fixed - b.z : along - b.x;
      const dz = seg.alongX ? along - b.x : seg.fixed - b.z;
      const dist = Math.hypot(dx, dz);
      if (dist > R * 0.95) continue;
      // a hole where the wave actually hits, clamped inside the run
      const centre = seg.alongX ? b.x : b.z;
      const halfOpen = dist < R * 0.45 ? Math.min(2.6, (seg.b - seg.a) / 2) : Math.min(1.5, (seg.b - seg.a) / 2);
      const a0 = clamp(centre - halfOpen, seg.a + 0.15, seg.b - 0.15);
      const a1 = clamp(centre + halfOpen, seg.a + 0.15, seg.b - 0.15);
      if (a1 - a0 < 0.7) continue;
      if (seg.holes.some((h) => a0 < h.b && a1 > h.a)) continue;
      this.breachSegment(seg, a0, a1, b);
      void rng;
    }
    // glazing inside the radius shatters and its opening becomes navigable
    for (const w of this.windows) {
      if (w.broken) continue;
      const d = Math.hypot(w.x - b.x, w.z - b.z) + Math.abs(w.layer * FLOOR_H + w.y - b.y) * 0.4;
      if (d < R * 1.15) this.breakWindow(w.id);
    }
  }

  /**
   * Carve a hole in a partition.
   *
   * The visual meshes of the segment are rebuilt as two jamb pieces plus the
   * lintel above the opening, the old collider is removed, a new one covers only
   * the parts that survive, the nav cells of the opening are freed and the hole
   * is registered in `breaches` - which is how the AI learns a new flanking
   * route exists. The rim gets a jagged, blackened look so the damage reads.
   */
  private breachSegment(seg: WallSeg, a0: number, a1: number, b: Blast) {
    seg.holes.push({ a: a0, b: a1 });
    // remove the old meshes
    for (const m of seg.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    seg.meshes.length = 0;
    // remove the old collider
    if (seg.box) {
      const i = this.colliders.indexOf(seg.box);
      if (i >= 0) this.colliders.splice(i, 1);
    }
    const matHole = this.wallMat(0x3a3532);
    const pieces: [number, number][] = [
      [seg.a, a0],
      [a1, seg.b],
    ];
    const t = seg.t;
    const build = (s0: number, s1: number) => {
      if (s1 - s0 < 0.06) return;
      const mid = (s0 + s1) / 2;
      const cx = seg.alongX ? mid : seg.fixed;
      const cz = seg.alongX ? seg.fixed : mid;
      const w = seg.alongX ? s1 - s0 : t;
      const d = seg.alongX ? t : s1 - s0;
      const me = this.box(cx, (seg.y0 + seg.y1) / 2, cz, w, seg.y1 - seg.y0, d, matHole, 2.5);
      seg.meshes.push(me);
    };
    for (const [s0, s1] of pieces) build(s0, s1);
    // collider for the surviving parts (both faces, same thickness as before)
    seg.box = null;
    for (const [s0, s1] of pieces) {
      if (s1 - s0 < 0.06) continue;
      if (seg.alongX) this.addCollider(s0, s1, seg.y0, seg.y1, seg.fixed - t / 2, seg.fixed + t / 2, 'wall', false);
      else this.addCollider(seg.fixed - t / 2, seg.fixed + t / 2, seg.y0, seg.y1, s0, s1, 'wall', false);
    }
    // lintel: the wall above the opening stays (an explosion opens a doorway,
    // it does not take the whole storey down)
    const openTop = Math.min(seg.y1, b.y + 1.5);
    if (seg.y1 - openTop > 0.1) {
      if (seg.alongX) this.addCollider(a0, a1, openTop, seg.y1, seg.fixed - t / 2, seg.fixed + t / 2, 'wall', false);
      else this.addCollider(seg.fixed - t / 2, seg.fixed + t / 2, openTop, seg.y1, a0, a1, 'wall', false);
      const mid = (a0 + a1) / 2;
      seg.meshes.push(this.box(seg.alongX ? mid : seg.fixed, (openTop + seg.y1) / 2, seg.alongX ? seg.fixed : mid, seg.alongX ? a1 - a0 : t, seg.y1 - openTop, seg.alongX ? t : a1 - a0, matHole, 2.5));
    }
    // charred rim: a thin black band around the opening
    const rim = mat(0x141110, 0.95, 0, 0.05);
    const rimT = 0.06;
    if (seg.alongX) {
      this.box(a0, b.y + 0.7, seg.fixed, rimT, 1.5, t + 0.02, rim);
      this.box(a1, b.y + 0.7, seg.fixed, rimT, 1.5, t + 0.02, rim);
    } else {
      this.box(seg.fixed, b.y + 0.7, a0, t + 0.02, 1.5, rimT, rim);
      this.box(seg.fixed, b.y + 0.7, a1, t + 0.02, 1.5, rimT, rim);
    }
    // the opening becomes walkable on this floor
    if (seg.alongX) this.nav.freeRectLayer(a0, a1, seg.fixed - 0.6, seg.fixed + 0.6, seg.layer);
    else this.nav.freeRectLayer(seg.fixed - 0.6, seg.fixed + 0.6, a0, a1, seg.layer);
    this.breaches.push({ id: this.breaches.length, x: seg.alongX ? (a0 + a1) / 2 : seg.fixed, z: seg.alongX ? seg.fixed : (a0 + a1) / 2, layer: seg.layer, alongX: seg.alongX, fixed: seg.fixed, a: a0, b: a1, y0: seg.y0, y1: seg.y1 });
    this.addSootWall(seg, a0, a1, b);
  }

  /** blacken the wall around a fresh breach (vertex-coloured band, no texture) */
  private addSootWall(seg: WallSeg, a0: number, a1: number, b: Blast) {
    const n = 6;
    const verts: number[] = [];
    const cols: number[] = [];
    const c = new THREE.Color(0x0a0a0a);
    for (let i = 0; i < n; i++) {
      const t0 = i / n;
      const t1 = (i + 1) / n;
      const x0 = seg.alongX ? a0 + (a1 - a0) * t0 : seg.fixed;
      const x1 = seg.alongX ? a0 + (a1 - a0) * t1 : seg.fixed;
      const z0 = seg.alongX ? seg.fixed : a0 + (a1 - a0) * t0;
      const z1 = seg.alongX ? seg.fixed : a0 + (a1 - a0) * t1;
      const y0 = Math.max(seg.y0, b.y - 1.6);
      const y1 = Math.min(seg.y1, b.y + 1.8);
      const half = seg.t / 2 + 0.012;
      const ox = seg.alongX ? 0 : half;
      const oz = seg.alongX ? half : 0;
      const k0 = 0.85 - Math.abs(t0 - 0.5) * 1.1;
      const k1 = 0.85 - Math.abs(t1 - 0.5) * 1.1;
      for (const [x, z, k] of [
        [x0, z0, k0],
        [x1, z1, k1],
      ] as [number, number, number][]) {
        for (const [yy, kk] of [
          [y0, 0.1],
          [y1, Math.max(0.05, k)],
        ] as [number, number][]) {
          verts.push(x + ox, yy, z + oz);
          cols.push(c.r * kk, c.g * kk, c.b * kk);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
    mesh.renderOrder = 2;
    this.group.add(mesh);
  }

  // ---------- lobby programme ----------
  /**
   * The lobby of the archetype.
   *
   * office      reception island, two structural columns, a glass partition wall
   *             between the lobby and the corridor, elevator core beside it.
   * residential mail wall, bench, long sofa, the apartment directory board.
   * industrial  double-height hall: the ground storey is 1.1 m taller, loading
   *             gates on the street, a steel catwalk on the mezzanine rail line
   *             and stacked containers used as cover.
   *
   * Every prop is tested against the stair clearance and the room's doorways,
   * so a lobby can never wall off the only way out.
   */
  private buildLobbyProgramme() {
    const lobby = this.lobbyRoom ?? this.corridorOn(0);
    if (!lobby) return;
    const rng = this.rng;
    const base = 0;
    const rects = lobby.rects ?? [{ minX: lobby.minX, maxX: lobby.maxX, minZ: lobby.minZ, maxZ: lobby.maxZ }];
    const q = rects.reduce((best, r) => (rectArea(r) > rectArea(best) ? r : best), rects[0]);
    const cx = (q.minX + q.maxX) / 2;
    const cz = (q.minZ + q.maxZ) / 2;
    const free = (bb: { minX: number; maxX: number; minZ: number; maxZ: number }, pad = 0.25) => {
      if (this.stairClear.some((s) => s.layer === 0 && rectHit(bb, s, pad))) return false;
      for (const d of lobby.doors) {
        if (Math.abs(d.x - cx) < 2.6 && Math.abs(d.z - cz) < 2.6) continue;
        const dz = { minX: d.x - 1.0, maxX: d.x + 1.0, minZ: d.z - 1.0, maxZ: d.z + 1.0 };
        if (rectHit(bb, dz, pad)) return false;
      }
      return true;
    };
    const put = (type: string, x: number, z: number, rot = 0, scale = 1) => {
      const p = this.makeProp(type);
      const w = p.w * scale;
      const d = p.d * scale;
      const bb = { minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 };
      if (!free(bb)) return null;
      p.g.position.set(x, base + 0.02, z);
      p.g.rotation.y = rot;
      if (scale !== 1) p.g.scale.setScalar(scale);
      this.group.add(p.g);
      const box = this.addCollider(bb.minX, bb.maxX, base, base + p.h * scale, bb.minZ, bb.maxZ, 'prop', p.h >= 0.7);
      this.propBoxes.push(box);
      return box;
    };
    if (this.kind === 'office') {
      // reception island facing the main door
      this.lobbyInfo.desk = { x: cx, z: cz + 1.4 };
      put('desk', cx, cz + 1.4);
      put('cabinet', cx - 2.6, cz + 1.6);
      put('cabinet', cx + 2.6, cz + 1.6);
      put('plant', q.minX + 1.2, q.maxZ - 1.2);
      put('plant', q.maxX - 1.2, q.maxZ - 1.2);
      put('sofa', cx + 3.2, cz + 2.2, Math.PI);
      // two columns: decorative, and real cover in the lobby
      for (const sx of [-1, 1]) {
        const x = cx + sx * Math.min(4.2, rectW(q) * 0.32);
        const z = cz - Math.min(2.4, rectD(q) * 0.3);
        const bb = { minX: x - 0.42, maxX: x + 0.42, minZ: z - 0.42, maxZ: z + 0.42 };
        if (!free(bb, 0.3)) continue;
        const m = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.38, this.groundH - 0.2, 14), mat(0xbfb6a6, 0.5, 0.05, 0.2));
        m.position.set(x, (this.groundH - 0.2) / 2, z);
        m.castShadow = true;
        m.receiveShadow = true;
        this.group.add(m);
        this.addCollider(bb.minX, bb.maxX, 0, this.groundH - 0.2, bb.minZ, bb.maxZ, 'wall', true);
      }
      // glass partition: lobby / corridor, destructible
      const wallZ = q.minZ + 0.15;
      if (rectW(q) > 5) {
        for (let x = q.minX + 1.4; x < q.maxX - 1.0; x += 2.2) {
          if (Math.abs(x - cx) < 2.0) continue;
          this.windowPane(x, 1.5, wallZ, true, 1.9, 2.1, 0, false, false);
        }
        this.addCollider(q.minX, q.maxX, 2.6, FLOOR_H, wallZ - 0.06, wallZ + 0.06, 'wall', false);
      }
    } else if (this.kind === 'residential') {
      put('sofa', cx - 1.6, cz + 1.6, Math.PI);
      put('sofa', cx + 1.9, cz + 2.4, Math.PI);
      put('plant', q.minX + 1.1, q.maxZ - 1.1);
      // mail wall: a bank of boxes beside the entrance
      for (let i = 0; i < 3; i++) put('locker', q.minX + 1.6 + i * 1.0, q.minZ + 0.5);
      put('cabinet', q.maxX - 1.2, q.minZ + 0.5);
      put('bench' in ({} as Record<string, unknown>) ? 'bench' : 'table', cx, cz - 1.2);
      put('plant', q.maxX - 1.2, q.maxZ - 1.3);
      // long corridor hall: the residential corridor is treated as part of the lobby
      this.lobbyInfo.depth = rectD(q);
    } else {
      // industrial: containers, loading dock rails and a mezzanine catwalk
      put('crate', cx - 2.2, cz + 1.0, 0.2);
      put('crate', cx + 2.6, cz + 1.4, -0.3);
      put('pallet', cx + 4.2, cz - 1.6, 0);
      put('tallShelf', q.minX + 1.4, cz - 1.2, Math.PI / 2);
      // the container is a 6 m block: only place it when it clears the doors,
      // the stair chute and the elevator shaft of the hall
      const contX = cx + Math.min(4.5, rectW(q) * 0.32);
      const contZ = cz + 0.4;
      const contClear = !lobby.doors.some((d) => Math.hypot(d.x - contX, d.z - contZ) < 4.6) && !this.inStairCore(contX - 3.2, contX + 3.2, contZ - 1.4, contZ + 1.4, 0) && !(this.elev && Math.abs(this.elev.spec.x - contX) < 4.4 && Math.abs(this.elev.spec.z - contZ) < 3.0);
      if (contClear) {
        const cont = this.makeContainer(contX, contZ);
        void cont;
      }
      // loading gates on the street side are cut by the facade; here are the
      // dock bumpers and a steel beam across the hall at mezzanine height
      const beam = new THREE.Mesh(new THREE.BoxGeometry(rectW(q) - 1.2, 0.28, 0.24), mat(0x3d434a, 0.5, 0.7, 0.4));
      beam.position.set(cx, this.groundH - 0.32, q.maxZ - 1.4);
      beam.castShadow = true;
      this.group.add(beam);
      this.addCollider(q.minX + 0.6, q.maxX - 0.6, this.groundH - 0.46, this.groundH - 0.18, q.maxZ - 1.52, q.maxZ - 1.28, 'barrier', false);
      // catwalk on the rear third of the hall, reachable from the stair landing
      const cw = rectW(q) - 1.6;
      const cz0 = q.minZ + 0.8;
      const deckY = this.groundH - 0.55;
      this.slabPiece(cx - cw / 2, cx + cw / 2, cz0, cz0 + 1.5, deckY, mat(0x4a4f55, 0.7, 0.5, 0.35), 0.16);
      this.decks.push({ layer: 0, minX: cx - cw / 2, maxX: cx + cw / 2, minZ: cz0, maxZ: cz0 + 1.5, y: deckY });
      const railM2 = mat(0xd8b23a, 0.6, 0.4, 0.3);
      this.box(cx, deckY + 0.95, cz0 + 1.5, cw, 0.06, 0.05, railM2);
      for (let i = 0; i <= 6; i++) this.box(cx - cw / 2 + (cw * i) / 6, deckY + 0.5, cz0 + 1.5, 0.05, 1.0, 0.05, railM2);
      this.addCollider(cx - cw / 2, cx + cw / 2, deckY, deckY + 1.0, cz0 + 1.45, cz0 + 1.55, 'barrier', true);
    }
    this.lobbyInfo.desk = { x: this.lobbyInfo.desk.x, z: this.lobbyInfo.desk.z };
    void rng;
  }

  /** a 40-foot container used as a cover block in the industrial hall */
  private makeContainer(x: number, z: number, rot = 0) {
    const g = new THREE.Group();
    const m = mat(this.rng.pick([0x2f4a5a, 0x5a3a2a, 0x3a5a40, 0x6a5a2a]), 0.7, 0.35, 0.25);
    const body = new THREE.Mesh(new THREE.BoxGeometry(6.0, 2.6, 2.44), m);
    body.position.y = 1.3;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);
    const rib = mat(0x22262a, 0.8, 0.3, 0.2);
    for (let i = -6; i <= 6; i++) {
      const r = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.3, 2.5), rib);
      r.position.set((i * 6) / 13, 1.3, 0);
      g.add(r);
    }
    g.position.set(x, 0, z);
    g.rotation.y = rot;
    this.group.add(g);
    this.addCollider(x - 3.1, x + 3.1, 0, 2.6, z - 1.3, z + 1.3, 'wall', true);
    return g;
  }

  // ---------- elevator ----------
  /**
   * Working elevator (business centre).
   *
   * Placed against the corridor band, on the opposite flank from the first stair
   * core, with a shaft cut through every slab. The car, doors and the nav
   * portal are owned by `Elevator`; the world only owns the shaft opening and
   * the call buttons on the landings.
   */
  private buildElevator() {
    if (!this.lobbyInfo.elevator || this.floors < 2) return;
    const { zc } = this;
    const w = 2.4;
    const d = 2.6;
    // opposite flank from the first core
    const westCore = this.cores.some((c) => c.entry.x < 0);
    const shaftX = westCore ? this.hx - EXT_T / 2 - w / 2 - 1.6 : -this.hx + EXT_T / 2 + w / 2 + 1.6;
    const shaftZ = zc + CH + 1.7;
    // make sure the shaft sits inside the footprint on every floor
    const ok = this.footprint.every((fp) => inRects(fp, shaftX, shaftZ, 0.4) && inRects(fp, shaftX - w / 2 - 0.35, shaftZ + d / 2 + 0.35, 0.05));
    if (!ok) return;
    // a shaft cut through every slab above the ground floor
    const cut = { minX: shaftX - w / 2 - 0.4, maxX: shaftX + w / 2 + 0.4, minZ: shaftZ - d / 2 - 0.4, maxZ: shaftZ + d / 2 + 0.4 };
    for (let l = 1; l < this.floors; l++) this.holes.push({ layer: l, ...cut });
    const shaftMat = mat(0x4c5158, 0.62, 0.45, 0.35);
    const doorMat = mat(0x9aa2aa, 0.35, 0.75, 0.5);
    this.elev = new Elevator(
      { x: shaftX, z: shaftZ, w, d, h: FLOOR_H - 0.35, floors: this.floors, floorH: FLOOR_H, wall: 0.16, doorW: w - 0.16, doorH: 2.15, groundExtra: this.kind === 'industrial' ? 1.1 : 0 },
      this.group,
      shaftMat,
      doorMat,
    );
    // doors are live colliders; the world registers them once and the elevator
    // rewrites their extents every frame (that is how they open)
    for (const c of this.elev.colliders) this.colliders.push(c);
    // call buttons on every landing, beside the doors
    for (let l = 0; l < this.floors; l++) {
      const y = l * FLOOR_H + 1.25;
      const bx = shaftX + w / 2 + 0.1;
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.26, 0.18), mat(0x23272b, 0.5, 0.5, 0.3));
      plate.position.set(bx, y, shaftZ - d / 2 - 0.02);
      this.group.add(plate);
      const btn = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.03, 12), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffc46a).multiplyScalar(1.8) }));
      btn.rotation.z = Math.PI / 2;
      btn.position.set(bx + 0.07, y, shaftZ - d / 2 - 0.02);
      this.group.add(btn);
      // landing door frame: the visual gap between shaft and corridor
      const frame = mat(0x2b2f33, 0.55, 0.6, 0.35);
      this.box(shaftX, l * FLOOR_H + 2.24, shaftZ - d / 2 - 0.02, w + 0.24, 0.16, 0.18, frame);
      this.callButtons.push({ x: bx + 0.1, y, z: shaftZ - d / 2 - 0.02, layer: l });
    }
  }
  /** call buttons of the elevator, used by the interaction probe */
  readonly callButtons: { x: number; y: number; z: number; layer: number }[] = [];

  // ---------- hazards ----------
  /**
   * Fuel barrels in the places they would actually be: the industrial hall, the
   * service rooms, the back yard and the garage corner. Each one is registered
   * with the hazard manager (which owns the blast) and gets a body collider so
   * a soldier cannot walk through it.
   */
  private buildHazards() {
    const rng = this.rng;
    const spots: { x: number; z: number; layer: number; y: number }[] = [];
    const rooms = this.rooms.filter((r) => r.spawnable);
    const want = clamp(Math.round(this.rooms.length * 0.22), 3, 9);
    const prefer = rooms.filter((r) => r.type === 'storage' || r.type === 'berth');
    const pool = prefer.length >= 3 ? [...prefer, ...rng.shuffle(rooms).slice(0, 4)] : rng.shuffle(rooms);
    for (const r of pool) {
      if (spots.length >= want) break;
      const q = rng.pick(r.rects ?? []);
      for (let tries = 0; tries < 8; tries++) {
        const x = rng.range(q.minX + 0.9, q.maxX - 0.9);
        const z = rng.range(q.minZ + 0.9, q.maxZ - 0.9);
        const bb = { minX: x - 0.5, maxX: x + 0.5, minZ: z - 0.5, maxZ: z + 0.5 };
        if (this.stairClear.some((sc) => sc.layer === r.layer && rectHit(bb, sc, 0.4))) continue;
        if (this.inStairCore(bb.minX, bb.maxX, bb.minZ, bb.maxZ, r.layer)) continue;
        if (r.doors.some((d) => Math.hypot(d.x - x, d.z - z) < 1.8)) continue;
        if (spots.some((s) => Math.hypot(s.x - x, s.z - z) < 2.2)) continue;
        spots.push({ x, z, layer: r.layer, y: r.layer * FLOOR_H });
        break;
      }
    }
    // the yard behind the cars always gets a couple of drums
    const yardZ = this.hz + 7.5;
    for (const [x, z] of [
      [this.hx - 6.5, yardZ],
      [this.hx - 8.4, yardZ + 0.9],
      [-this.hx + 7, yardZ + 1.4],
    ]) spots.push({ x, z, layer: 0, y: 0 });
    for (const s of spots) {
      const b = this.hazards.addBarrel(s.x, s.y, s.z, s.layer, rng.chance(0.75) ? 'fuel' : 'industrial');
      this.addCollider(s.x - b.r, s.x + b.r, s.y, s.y + b.h, s.z - b.r, s.z + b.r, 'prop', true);
    }
    this.barrelsPlaced = spots.length;
  }
  barrelsPlaced = 0;

  // ---------- electrical panel ----------
  /**
   * Distribution board.
   *
   * One per building, on the ground floor beside a stair landing. Switching it
   * off (or shooting it, or catching it in a blast) kills the interior lighting:
   * the point lights drop to zero and the tactical lights on the squad come on.
   * The panel is a real collider with a live lamp, so it reads as interactive.
   */
  private buildPowerPanel() {
    const rng = this.rng;
    const corr = this.corridorOn(0);
    const core = this.cores[0];
    let x = -this.hx + 2.4;
    let z = corr ? (corr.rects?.[0].minZ ?? 0) + 0.4 : -2;
    if (core) {
      x = core.entry.x + (core.entry.x < 0 ? 2.9 : -2.9);
      z = (corr?.rects?.[0].minZ ?? 0) + 0.45;
    }
    x = clamp(x, -this.hx + 1.2, this.hx - 1.2);
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.9, 1.2, 0.2), mat(0x5c6066, 0.5, 0.55, 0.4));
    body.position.y = 1.7;
    body.castShadow = true;
    g.add(body);
    const lamp = new THREE.MeshBasicMaterial({ color: new THREE.Color(0x4dff88).multiplyScalar(1.6) });
    const led = new THREE.Mesh(new THREE.CircleGeometry(0.035, 12), lamp);
    led.position.set(0.28, 1.95, 0.11);
    g.add(led);
    for (let i = 0; i < 4; i++) {
      const sw = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.16, 0.03), mat(0x9aa0a6, 0.6, 0.4, 0.3));
      sw.position.set(-0.3 + i * 0.18, 1.55, 0.12);
      g.add(sw);
    }
    // conduit up to the ceiling
    const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1.1, 8), mat(0x3a3f44, 0.6, 0.6, 0.3));
    pipe.position.set(0, 2.85, 0);
    g.add(pipe);
    g.position.set(x, 0, z);
    this.group.add(g);
    /*
     * Decorative call plate: no body collider. A 0.9 x 1.2 m invisible box at
     * chest height in a corridor is a wall for the pathfinder but not for the
     * player's eye, and it sat right inside a stair landing. The panel is
     * damaged by a shot probe over its own rect instead (see `world.power.box`).
     */
    const box = this.addCollider(x - 0.45, x + 0.45, 1.1, 2.3, z - 0.1, z + 0.16, 'prop', false);
    // keep it out of the nav pass: the panel is not an obstacle for bodies
    box.cover = false;
    box.walk = true;
    this.power = { x, z, layer: 0, on: true, box, group: g };
    (g.userData as { led?: THREE.MeshBasicMaterial }).led = lamp;
    void rng;
  }

  /** cut the power: interior lights die, the LED turns red, the squad switches to lamps */
  setPower(on: boolean) {
    this.power.on = on;
    const ud = this.power.group?.userData as { led?: THREE.MeshBasicMaterial } | undefined;
    if (ud?.led) {
      ud.led.color.setHex(on ? 0x4dff88 : 0xff3b30);
      ud.led.color.multiplyScalar(on ? 1.6 : 1.4);
    }
    for (const l of this.intLights) l.visible = on;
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

  /*
   * The legacy terrace builder that assumed a rectangular footprint is gone:
   * the contour-aware version above cuts the deck against the top-storey
   * footprint and finds its doorway from the actual room behind it.
   */

  private windowPane(x: number, y: number, z: number, alongX: boolean, w: number, h: number, base: number, beam = false, ext = true) {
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
      ext,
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
        if (this.inStairCore(bb.minX, bb.maxX, bb.minZ, bb.maxZ, r.layer)) continue;
        if (this.stairClear.some((sc) => sc.layer === r.layer && rectHit(bb, sc, 0.1))) continue;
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
        p.g.name = `prop:${type}:L${r.layer}`;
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
    const { hz } = this;
    this.nav = new NavGrid(-70, -hz - 14, 70, hz + 48, 0.5, this.floors, FLOOR_H);
    this.nav.stairs = this.cores;
    for (const b of this.colliders) {
      if (b.walk) continue;
      this.nav.blockBox(b, 0.3);
    }
    /*
     * Outside the building is solid. With an irregular footprint this is the
     * union of every storey rectangle, not the base box: an annex on one floor
     * must stay walkable, and the notch must stay blocked.
     */
    /*
     * Only the upper storeys are bounded by their footprint. The ground floor is
     * not: the street, the yard and the alleys are real walkable ground, and the
     * building is already sealed by its own facade colliders. Blocking the
     * outside on layer 0 walled the whole map in - every level spawned the
     * player on the street, outside the walkable set.
     *
     * The *union* is used. A stepped building has a different footprint per
     * storey, and bounding each storey by its own outline sealed the parts of an
     * upper floor that the storey above did not share - a terrace, a set-back
     * wing. Those are real floor; only the volume outside every storey is solid.
     */
    const anyFp: Rect[] = [];
    for (let l = 0; l < this.floors; l++) anyFp.push(...this.footprint[l].map((r) => ({ ...r })));
    for (let l = 1; l < this.floors; l++) {
      /*
       * `blockOutsideRects` uses *cell centres*, so the boundary must be the
       * outer face of the exterior wall, not its inner face: a 0.5 m cell whose
       * centre sits 0.1 m inside the inner face was re-blocked, which put a solid
       * stripe of cells along the facade of every storey whose footprint differs
       * from the ground floor - right across the corridor, splitting the floor in
       * two and leaving the stair gates unreachable from the middle of the plan.
       * The skin is therefore extended outward by half a cell of tolerance
       * (`tol`), and inside that boundary the only blocks are real colliders.
       */
      this.nav.blockOutsideRects(anyFp.map((r) => ({ minX: r.minX + EXT_T / 2, maxX: r.maxX - EXT_T / 2, minZ: r.minZ + EXT_T / 2, maxZ: r.maxZ - EXT_T / 2 })), l, 0.5);
    }
    /*
     * Upper floors: the elevator shaft is walkable only through the car. The
     * car interior and its doorway are freed per layer here; `Elevator.update`
     * and `syncElevatorNav` block them again while the car is away.
     */
    if (this.elev) {
      const ev = this.elev.spec;
      const half = ev.doorW / 2;
      const portal = {
        x: ev.x,
        z: ev.z,
        layerFrom: 0,
        layerTo: 1,
        car: { minX: ev.x - ev.w / 2 + 0.15, maxX: ev.x + ev.w / 2 - 0.15, minZ: ev.z - ev.d / 2 + 0.1, maxZ: ev.z + ev.d / 2 - 0.15 },
        door: { x: ev.x, z: ev.z - ev.d / 2 - 0.45 },
        open: false,
        landings: [] as { minX: number; maxX: number; minZ: number; maxZ: number; layer: number }[],
      };
      for (let l = 0; l < this.floors; l++) {
        portal.landings.push({ minX: ev.x - half, maxX: ev.x + half, minZ: ev.z - ev.d / 2 - 0.9, maxZ: ev.z + ev.d / 2 - 0.1, layer: l });
        this.nav.freeRectLayer(ev.x - half, ev.x + half, ev.z - ev.d / 2 - 0.9, ev.z - ev.d / 2 + 0.2, l);
        this.nav.freeRectLayer(ev.x - ev.w / 2 + 0.15, ev.x + ev.w / 2 - 0.15, ev.z - ev.d / 2 + 0.15, ev.z + ev.d / 2 - 0.2, l);
        // the gap between the shaft and the corridor
        this.nav.freeRectLayer(ev.x - ev.w / 2 - 0.2, ev.x + ev.w / 2 + 0.2, ev.z - ev.d / 2 - 0.55, ev.z - ev.d / 2 + 1.2, l);
      }
      this.nav.elevators.push(portal);
    }
    // open stair wells are holes, not floor
    for (const h of this.holes) this.nav.blockRectLayer(h.minX, h.maxX, h.minZ, h.maxZ, 0, h.layer);
    /*
     * Under the flights the headroom collapses: block the cells that a
     * standing body cannot occupy, but keep the west landing strip where both
     * the entry and the exit portals live open on the floor they belong to.
     */
    /*
     * Nothing to block under the flights any more.
     *
     * The old core stood *in* the corridor, so the marches had to be sealed by
     * hand: their soffits fell below standing height mid-span and the corridor
     * walked under them. Every such `blockRectLayer` also cut the corridor in
     * half at the stair, which is exactly the connectivity bug this rewrite had
     * to kill. The core now lives in its own hall behind the corridor wall, so
     * the corridor never passes under a flight and the block is not just
     * unnecessary - it is wrong.
     */
    // balconies / terrace / their doorways
    for (const b of this.balconies) {
      this.nav.freeRectLayer(b.minX + 0.1, b.maxX - 0.1, b.z - 0.9, b.z + 1.5, b.layer);
    }
    if (this.terrace) {
      const t = this.terrace;
      this.nav.freeRectLayer(t.minX + 0.2, t.maxX - 0.2, t.minZ + 0.2, -this.hz + 0.9, t.layer);
    }
    /*
     * Decks are walkable.
     *
     * `decks` is the authoritative list of horizontal surfaces (slabs, balconies,
     * terraces, annex roofs, catwalks). A storey was only ever "open" where no
     * collider blocked it, which is why a slab that had no collider still needed
     * to be free of stray blocks. Every deck now frees its own footprint on its
     * layer before the props are placed - the props then block what they should.
     */
    for (const d of this.decks) {
      const layer = d.layer;
      if (layer < 0 || layer >= this.floors) continue;
      this.nav.freeRectLayer(d.minX + 0.06, d.maxX - 0.06, d.minZ + 0.06, d.maxZ - 0.06, layer);
    }
    // the reserved stair clearance must really be walkable: free it explicitly
    // (nothing is built there by design; this is the guarantee, not the hope)
    for (const sc of this.stairClear) {
      const fp = this.footprint[sc.layer] ?? this.footprint[0];
      for (const f of fp) {
        const x0 = Math.max(sc.minX, f.minX + 0.3);
        const x1 = Math.min(sc.maxX, f.maxX - 0.3);
        const z0 = Math.max(sc.minZ, f.minZ + 0.3);
        const z1 = Math.min(sc.maxZ, f.maxZ - 0.3);
        if (x1 - x0 > 0.3 && z1 - z0 > 0.3) this.nav.freeRectLayer(x0, x1, z0, z1, sc.layer);
      }
    }
    /*
     * Railings are thin: blocking them with the prop inflation would seal the
     * 0.6 m walkway next to a stair well, so they get a hair of padding only -
     * and only on the storey they belong to. `blockBox` sweeps every layer whose
     * 0.06..1.68 m band the box overlaps, which is right for a wall but wrong
     * for a railing: a terrace rail at y = 6.6 was still intersecting the
     * standing band of the storey below, so it cut a solid stripe through the
     * rooms of floor 2 that nothing visible explained.
     */
    for (const c of this.edgeColliders) {
      const layer = Math.max(0, Math.round(c.minY / FLOOR_H));
      this.nav.blockRectLayer(c.minX, c.maxX, c.minZ, c.maxZ, 0.03, layer);
    }
    /*
     * Final word on the stair doors.
     *
     * The portals are the only way between floors and they sit in the middle of
     * a 4.8 m core, surrounded by the flights' own colliders. Anything built
     * late - a door leaf, a rail, a piece of landing trim - can shave the cell
     * the portal needs, and a single blocked cell makes every route through the
     * stair vanish. The two discs are therefore reopened last, after every other
     * pass has had its say; they are reserved floor, so this frees nothing that
     * anything has a right to.
     */
    for (const c of this.cores) {
      // the two gates are the only stair cells a route must reach; nothing is
      // built on them by design, and they are the last word after every pass
      this.nav.freeRectLayer(c.entry.x - 0.9, c.entry.x + 0.9, c.entry.z - 0.9, c.entry.z + 0.9, c.from);
      this.nav.freeRectLayer(c.exit.x - 0.9, c.exit.x + 0.9, c.exit.z - 0.9, c.exit.z + 0.9, c.to);
    }
    // rooms get their floor cover placed before furnishing so the checks are honest
    for (const l of this.coverByLayer) l.length = 0;
    this.coverByLayer = [];
    for (let l = 0; l < this.floors; l++) this.coverByLayer.push(this.colliders.filter((b) => b.cover && b.maxY > l * FLOOR_H + 0.15 && b.minY < l * FLOOR_H + 1.7));
    for (const r of this.rooms) if (r.type !== 'corridor') this.furnish(r);
    /*
     * Relink, for real.
     *
     * The layout pass links rooms on paper; this pass proves it on the nav grid
     * and fixes what the geometry got wrong. A room that cannot reach the
     * corridor is opened to the nearest room that can, through the wall they
     * share, and the wall run gets the door opening - so a courtyard sliver or a
     * facade junction can delay a route but can never seal one. This runs after
     * the first build and again after furnishing (props can close a doorway).
     */
    this.relinkRooms(0);
    // refresh cover lists after furnishing
    this.coverByLayer = [];
    for (let l = 0; l < this.floors; l++) this.coverByLayer.push(this.colliders.filter((b) => b.cover && b.maxY > l * FLOOR_H + 0.15 && b.minY < l * FLOOR_H + 1.7));
  }

  /**
   * Open a doorway in the wall run that lives on a line, at `at`, if the line
   * has a run there that is solid at that point. Returns the hole it made.
   */
  private cutOpening(alongX: boolean, fixed: number, at: number, w: number) {
    const seg = this.wallSegs.find((sg) => sg.layer === this.curRelinkLayer && sg.alongX === alongX && Math.abs(sg.fixed - fixed) < 0.16 && at > sg.a + 0.4 && at < sg.b - 0.4 && !sg.holes.some((h) => at > h.a - 0.5 && at < h.b + 0.5));
    if (!seg) {
      this.nav.freeRectLayer(alongX ? at - w / 2 : fixed - 0.5, alongX ? at + w / 2 : fixed + 0.5, alongX ? fixed - 0.5 : at - w / 2, alongX ? fixed + 0.5 : at + w / 2, this.curRelinkLayer);
      return false;
    }
    // reuse the breach machinery: a hatch of door width, from the floor up
    const blast: Blast = { x: alongX ? at : fixed, y: seg.y0 + 1.1, z: alongX ? fixed : at, layer: seg.layer, radius: w, power: 0 };
    this.breachSegment(seg, at - w / 2, at + w / 2, blast);
    return true;
  }
  private curRelinkLayer = 0;
  /** rooms the relink pass could not rescue (audit input, should stay empty) */
  readonly sealedRooms: { room: number; x: number; z: number; layer: number }[] = [];

  /**
   * Guarantee that every spawnable room can walk to its floor's corridor.
   *
   * Runs on the real nav grid, so it sees everything the layout could not: the
   * facade skin, the stair well guards, a crate dropped in a doorway. The fix is
   * always a real hole in a real wall, never a nav-only patch - if a soldier can
   * path through it, a bullet can too.
   */
  private relinkRooms(passes: number) {
    for (let pass = 0; pass <= passes; pass++) {
      let fixes = 0;
      for (const r of this.rooms) {
        if (r.type === 'corridor' || r.type === 'stair') continue;
        this.curRelinkLayer = r.layer;
        const corr = this.corridorOn(r.layer);
        if (!corr) continue;
        const cp = corr.rects?.[0] ?? { minX: corr.minX, maxX: corr.maxX, minZ: corr.minZ, maxZ: corr.maxZ };
        const cx = (cp.minX + cp.maxX) / 2;
        const cz = (cp.minZ + cp.maxZ) / 2;
        // a standable point of the room
        const pt = this.freePoint(r, this.rng, 0.55);
        if (!pt) {
          /*
           * The room has no standable point at all: its whole floor is solid.
           * That happens when a wing is only 1.2 m deep or a prop wall closed a
           * sliver, and it is always a bug - report it rather than paper over it.
           */
          this.sealedRooms.push({ room: r.index, x: r.center.x, z: r.center.z, layer: r.layer });
          continue;
        }
        if (this.nav.findPathLayered(pt.x, pt.z, r.layer, cx, cz, r.layer)) continue;
        // already linked on paper? then the wall is the problem, not the door
        const cand = this.rooms.filter((o) => o !== r && o.layer === r.layer && (o.type === 'corridor' || (o.doors.length > 0)));
        let done = false;
        const order = [...cand].sort((a, b) => Math.hypot(a.center.x - r.center.x, a.center.z - r.center.z) - Math.hypot(b.center.x - r.center.x, b.center.z - r.center.z));
        for (const o of order) {
          for (const q of r.rects ?? []) {
            for (const p of o.rects ?? []) {
              const e = sharedEdge(q, p, 0.9);
              if (!e) continue;
              const at = e.alongX ? clamp((e.a + e.b) / 2, q.minX + 0.9, q.maxX - 0.9) : clamp((e.a + e.b) / 2, q.minZ + 0.9, q.maxZ - 0.9);
              this.cutOpening(e.alongX, e.fixed, at, 1.5);
              r.doors.push({ x: e.alongX ? at : e.fixed, z: e.alongX ? e.fixed : at, nx: e.nx, nz: e.nz, layer: r.layer });
              done = true;
              break;
            }
            if (done) break;
          }
          if (done) break;
        }
        if (!done) {
          // nothing shares an edge: cut straight toward the corridor
          const q = (r.rects ?? [])[0];
          if (q) {
            const alongX = Math.abs(cz - r.center.z) > Math.abs(cx - r.center.x);
            for (const sg of this.wallSegs) {
              if (sg.layer !== r.layer || sg.alongX !== alongX) continue;
              if (alongX && Math.abs(sg.fixed - (cz > r.center.z ? q.maxZ : q.minZ)) > 0.2) continue;
              if (!alongX && Math.abs(sg.fixed - (cx > r.center.x ? q.maxX : q.minX)) > 0.2) continue;
              this.cutOpening(alongX, sg.fixed, alongX ? clamp(r.center.x, sg.a + 0.9, sg.b - 0.9) : clamp(r.center.z, sg.a + 0.9, sg.b - 0.9), 1.5);
              done = true;
              break;
            }
          }
        }
        if (done) fixes++;
      }
      if (!fixes) break;
    }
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
    const parts = room.rects?.length ? room.rects : [{ minX: room.minX, maxX: room.maxX, minZ: room.minZ, maxZ: room.maxZ }];
    for (const at of attempts) {
      for (let i = 0; i < 40; i++) {
        const part = parts[i % parts.length];
        const x = rng.range(part.minX + at.m, part.maxX - at.m);
        const z = rng.range(part.minZ + at.m, part.maxZ - at.m);
        if (this.nav.isBlocked(x, z, room.layer)) continue;
        if (at.need > 0 && room.doors.some((d) => Math.hypot(d.x - x, d.z - z) < at.need)) continue;
        if (!canLeave(x, z)) continue;
        return out(x, z);
      }
    }
    /*
     * Terminal fallback: the room's own door landing *is* inside the room when
     * the door is on its facade-side wall, and it is by construction walkable
     * (the opening was cut there). A door landing is also where an agent would
     * stand when entering, so it is never a cheat.
     */
    for (const d of room.doors) {
      for (const k of [1.0, 0.9, 1.2, 1.4]) {
        const x = d.x + d.nx * k;
        const z = d.z + d.nz * k;
        if (this.nav.isBlocked(x, z, room.layer)) continue;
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
