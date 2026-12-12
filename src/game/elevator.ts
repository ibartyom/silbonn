/**
 * Elevator.
 *
 * A physical car that rides a shaft cut through every slab: the doors are two
 * sliding leaves with their own colliders, the call buttons live on every
 * landing and the panel owns the floor queue. The car is deliberately not a
 * nav node of its own - it is a *dynamic portal*: when the doors are open and
 * the car is level with a floor, the nav grid exposes the landing cells; while
 * it is moving or closed, those cells are blocked again. That way the squad
 * paths into the car exactly like it paths through a broken window or a stair
 * core, without the pathfinder ever knowing an elevator exists.
 *
 * Motion is a critically damped spring toward the target floor, clamped so the
 * ride always feels mechanical: acceleration is limited, the arrival settles in
 * about a fifth of a second and a soft "ding" track is exposed for audio.
 */
import * as THREE from 'three';
import type { Box } from './util';
import { clamp } from './util';

export type ElevState = 'idle' | 'moving' | 'open';

export interface ElevatorSpec {
  /** shaft centre in plan space */
  x: number;
  z: number;
  /** clear car interior (doors are on the -Z face) */
  w: number;
  d: number;
  h: number;
  floors: number;
  floorH: number;
  /** wall thickness of the shaft walls */
  wall: number;
  doorW: number;
  doorH: number;
  /** extra height of the ground storey (industrial halls) */
  groundExtra?: number;
}

export class Elevator {
  readonly group = new THREE.Group();
  /** interior box of the car at rest height (y is rewritten every frame) */
  readonly car: Box;
  state: ElevState = 'idle';
  /** floor the car is parked at / moving toward */
  targetFloor = 0;
  /** continuous car height, in metres */
  y = 0;
  vy = 0;
  /** 0 closed .. 1 fully open */
  open = 0;
  /** where the doors are on screen, mirrored to the colliders */
  private doorL: Box;
  private doorR: Box;
  private cL: THREE.Mesh;
  private cR: THREE.Mesh;
  private frameMats: THREE.Material;
  private panelLamps: THREE.MeshBasicMaterial[] = [];
  /** floor requested from a landing (call button) */
  callFloor = -1;
  /** floors queued from inside the car */
  queue: number[] = [];
  /** seconds until the doors start closing again */
  holdT = 0;
  /** true during the frame the car starts / stops, for the audio layer */
  dingT = 0;
  /** shaft opening (aperture) dimensions, used by nav portals */
  readonly portW: number;
  readonly portH: number;
  private readonly groundExtra: number;

  constructor(
    readonly spec: ElevatorSpec,
    parent: THREE.Group,
    shaftMat: THREE.Material,
    doorMat: THREE.Material,
  ) {
    const { x, z, w, d, h, wall, doorW, doorH } = spec;
    this.portW = doorW;
    this.portH = doorH;
    this.groundExtra = spec.groundExtra ?? 0;
    // static shaft walls: back, left, right (the front face is the doorway)
    const put = (bx: Box) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(bx.maxX - bx.minX, bx.maxY - bx.minY, bx.maxZ - bx.minZ), shaftMat);
      m.position.set((bx.minX + bx.maxX) / 2, (bx.minY + bx.maxY) / 2, (bx.minZ + bx.maxZ) / 2);
      m.castShadow = true;
      m.receiveShadow = true;
      parent.add(m);
    };
    /*
     * Shaft walls, per storey.
     *
     * The building's own partitions stop at the hole cut through every slab, so
     * the shaft has to be enclosed by the elevator itself - otherwise the well
     * is an open drop in the middle of the floor and anything standing beside it
     * can fall (or walk) straight through the storey below. The leaves are built
     * storey by storey because the storeys differ in height: the ground floor of
     * an industrial hall is 1.1 m taller than the rest.
     */
    for (let l = 0; l < spec.floors; l++) {
      const y0 = l * spec.floorH;
      const segH = spec.floorH * (l === 0 ? 1 + (this.groundExtra ?? 0) : 1);
      const y1 = l === spec.floors - 1 ? y0 + spec.floorH : y0 + segH;
      put({ minX: x + w / 2, maxX: x + w / 2 + wall, minY: y0, maxY: y1, minZ: z - d / 2 - wall, maxZ: z + d / 2, kind: 'wall', cover: false });
      put({ minX: x - w / 2 - wall, maxX: x - w / 2, minY: y0, maxY: y1, minZ: z - d / 2 - wall, maxZ: z + d / 2, kind: 'wall', cover: false });
      put({ minX: x - w / 2 - wall, maxX: x + w / 2 + wall, minY: y0, maxY: y1, minZ: z + d / 2, maxZ: z + d / 2 + wall, kind: 'wall', cover: false });
      // the doorway wall of each landing: two jambs and a lintel around the
      // opening, so the shaft mouth is a door and not a slot in the facade
      const zf = z - d / 2 - wall;
      const half = spec.doorW / 2;
      // the doorway wall is the thin band in front of the car (zf..zf+wall)
      put({ minX: x - w / 2 - wall, maxX: x - half, minY: y0, maxY: y1, minZ: zf, maxZ: zf + wall, kind: 'wall', cover: false });
      put({ minX: x + half, maxX: x + w / 2 + wall, minY: y0, maxY: y1, minZ: zf, maxZ: zf + wall, kind: 'wall', cover: false });
      put({ minX: x - half, maxX: x + half, minY: y0 + spec.doorH, maxY: y1, minZ: zf, maxZ: zf + wall, kind: 'wall', cover: false });
    }
    // car
    this.car = { minX: x - w / 2 + 0.06, maxX: x + w / 2 - 0.06, minY: 0, maxY: h, minZ: z - d / 2 + 0.05, maxZ: z + d / 2 - 0.06, kind: 'elevator', cover: false };
    this.doorL = { minX: x - w / 2, maxX: x - 0.02, minY: 0, maxY: doorH, minZ: z - d / 2 - 0.06, maxZ: z - d / 2 + 0.06, kind: 'wall', cover: false };
    this.doorR = { minX: x + 0.02, maxX: x + w / 2, minY: 0, maxY: doorH, minZ: z - d / 2 - 0.06, maxZ: z - d / 2 + 0.06, kind: 'wall', cover: false };
    // car floor + ceiling
    this.frameMats = new THREE.MeshStandardMaterial({ color: 0x3a3f45, roughness: 0.5, metalness: 0.55 });
    const floor = new THREE.Mesh(new THREE.BoxGeometry(w - 0.1, 0.08, d - 0.1), this.frameMats);
    floor.position.set(x, 0.04, z);
    floor.receiveShadow = true;
    this.group.add(floor);
    const ceil = new THREE.Mesh(new THREE.BoxGeometry(w - 0.1, 0.1, d - 0.1), this.frameMats);
    ceil.position.set(x, h - 0.05, z);
    this.group.add(ceil);
    // car walls (back + sides), thin
    const wallM = shaftMat;
    for (const [cx, cz, cw, cd] of [
      [x, z + d / 2 - 0.05, w - 0.08, 0.08],
      [x - w / 2 + 0.05, z, 0.08, d - 0.08],
      [x + w / 2 - 0.05, z, 0.08, d - 0.08],
    ] as [number, number, number, number][]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(cw, h - 0.1, cd), wallM);
      m.position.set(cx, h / 2, cz);
      this.group.add(m);
    }
    // doors
    const gL = new THREE.BoxGeometry(w / 2 - 0.04, doorH, 0.07);
    gL.translate(-w / 4, doorH / 2, 0);
    this.cL = new THREE.Mesh(gL, doorMat);
    const gR = new THREE.BoxGeometry(w / 2 - 0.04, doorH, 0.07);
    gR.translate(w / 4, doorH / 2, 0);
    this.cR = new THREE.Mesh(gR, doorMat);
    this.group.add(this.cL, this.cR);
    // car light
    const l = new THREE.PointLight(0xdfe8ff, 6, 6, 2);
    l.position.set(x, h - 0.3, z);
    this.group.add(l);
    // floor indicator inside the panel
    for (let i = 0; i < spec.floors; i++) {
      const lamp = new THREE.MeshBasicMaterial({ color: new THREE.Color(0x24303a) });
      const q = new THREE.Mesh(new THREE.CircleGeometry(0.035, 12), lamp);
      q.position.set(x + w / 2 - 0.09, h * 0.5 + i * 0.09, z + 0.1);
      q.rotation.y = -Math.PI / 2;
      this.group.add(q);
      this.panelLamps.push(lamp);
    }
    parent.add(this.group);
    this.applyCar();
    this.setDoorVisual();
  }

  /** vertical offset of the car body at the current floor */
  get maxFloor() {
    return this.spec.floors - 1;
  }

  /** true when a body may walk in: car level, doors wide enough */
  get passable() {
    return this.open > 0.55 && Math.abs(this.y - this.targetFloor * this.spec.floorH) < 0.12;
  }

  /** floor a body standing at height `y` would step out onto */
  floorAt(y: number) {
    return clamp(Math.round(y / this.spec.floorH), 0, this.maxFloor);
  }

  /** call the car to a landing (from a call button) */
  call(floor: number) {
    const f = clamp(Math.round(floor), 0, this.maxFloor);
    if (this.state === 'idle' && Math.abs(this.y - f * this.spec.floorH) < 0.08) {
      this.openDoors();
      return;
    }
    if (this.state === 'open' && Math.abs(this.y - f * this.spec.floorH) < 0.12) {
      this.holdT = 3.4;
      return;
    }
    this.callFloor = f;
    if (this.state === 'idle') this.state = 'moving';
  }

  /** request a floor from the panel inside the car */
  press(floor: number) {
    const f = clamp(Math.round(floor), 0, this.maxFloor);
    if (this.queue.includes(f)) return;
    this.queue.push(f);
    if (this.state !== 'moving') {
      this.targetFloor = f;
      this.state = 'moving';
      this.dingT = 0.4;
    }
  }

  /** floor the panel would take you to on the next press */
  get currentFloorRequest() {
    return this.queue.length ? this.queue[0] : this.targetFloor;
  }

  private openDoors() {
    this.state = 'open';
    this.holdT = 4.2;
    this.dingT = 0.5;
  }

  /**
   * One simulation step. The car moves on a rate-limited spring; the doors open
   * only once it is stationary, and start closing after `holdT` unless a body is
   * standing in the doorway.
   */
  update(dt: number, blocked: boolean) {
    if (this.dingT > 0) this.dingT = Math.max(0, this.dingT - dt);
    if (this.state === 'moving') {
      const ty = this.targetFloor * this.spec.floorH;
      // limited-speed critically damped approach
      const err = ty - this.y;
      const vmax = 3.1;
      const desired = clamp(err * 3.4, -vmax, vmax);
      this.vy += (desired - this.vy) * Math.min(1, dt * 9);
      this.y += this.vy * dt;
      if (Math.abs(err) < 0.02 && Math.abs(this.vy) < 0.06) {
        this.y = ty;
        this.vy = 0;
        this.queue = this.queue.filter((f) => Math.abs(f * this.spec.floorH - ty) > 0.2);
        this.openDoors();
        if (this.queue.length) {
          // continue to the next call once the doors have had their time
          this.state = 'open';
        }
        this.callFloor = -1;
      }
    } else if (this.state === 'open') {
      this.holdT -= dt;
      const wantOpen = this.holdT > 0 || blocked;
      this.open = clamp(this.open + (wantOpen ? dt * 2.2 : -dt * 2.6), 0, 1);
      if (this.open <= 0.001 && !wantOpen) {
        this.open = 0;
        if (this.queue.length) {
          this.targetFloor = this.queue[0];
          this.state = 'moving';
          this.dingT = 0.4;
        } else if (this.callFloor >= 0 && Math.abs(this.callFloor * this.spec.floorH - this.y) > 0.2) {
          this.targetFloor = this.callFloor;
          this.callFloor = -1;
          this.state = 'moving';
          this.dingT = 0.4;
        } else {
          this.state = 'idle';
        }
      }
    } else {
      // idle: answer a queued call
      if (this.queue.length) {
        this.targetFloor = this.queue[0];
        this.state = 'moving';
        this.dingT = 0.4;
      } else if (this.callFloor >= 0 && Math.abs(this.callFloor * this.spec.floorH - this.y) > 0.2) {
        this.targetFloor = this.callFloor;
        this.callFloor = -1;
        this.state = 'moving';
        this.dingT = 0.4;
      }
    }
    this.applyCar();
    this.setDoorVisual();
  }

  private applyCar() {
    const floorY = this.y;
    this.car.minY = floorY + 0.02;
    this.car.maxY = floorY + this.spec.h;
    this.group.position.y = floorY;
    for (let i = 0; i < this.panelLamps.length; i++) {
      const on = i === this.targetFloor || (this.state === 'open' && Math.abs(i * this.spec.floorH - floorY) < 0.15);
      this.panelLamps[i].color.setHex(on ? 0xffc46a : 0x24303a);
      this.panelLamps[i].color.multiplyScalar(on ? 2.2 : 1);
    }
  }

  private setDoorVisual() {
    const half = this.spec.doorW / 2;
    const slide = this.open * half;
    const zf = this.spec.z - this.spec.d / 2 - 0.02;
    this.cL.position.set(this.spec.x - half - slide + half / 2 - this.spec.doorW / 4 + half / 2, this.spec.doorH / 2, zf);
    this.cR.position.set(this.spec.x + half + slide - half / 2 + this.spec.doorW / 4 - half / 2, this.spec.doorH / 2, zf);
    // mirror into colliders (they are the only physics that matters)
    const shrink = slide;
    this.doorL.maxX = this.spec.x - 0.02 - shrink;
    this.doorR.minX = this.spec.x + 0.02 + shrink;
    this.doorL.minY = this.car.minY;
    this.doorL.maxY = this.car.minY + this.spec.doorH;
    this.doorR.minY = this.car.minY;
    this.doorR.maxY = this.car.minY + this.spec.doorH;
    this.doorL.minZ = this.doorR.minZ = zf - 0.05;
    this.doorL.maxZ = this.doorR.maxZ = zf + 0.05;
  }

  /** colliders that the world must register (doors update in place) */
  get colliders() {
    return [this.doorL, this.doorR];
  }

  /** nav cells of the doorway on `floor`, to open or re-block */
  doorwayCells(floor: number, cs: number) {
    const { x, z, d } = this.spec;
    const half = this.spec.doorW / 2;
    const out: { x0: number; x1: number; z0: number; z1: number; layer: number }[] = [];
    out.push({ x0: x - half, x1: x + half, z0: z - d / 2 - 0.6, z1: z - d / 2 + 0.4, layer: floor });
    out.push({ x0: x - this.spec.w / 2 + 0.15, x1: x + this.spec.w / 2 - 0.15, z0: z - d / 2 + 0.1, z1: z + d / 2 - 0.15, layer: floor });
    void cs;
    return out;
  }

  dispose() {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
    });
  }
}
