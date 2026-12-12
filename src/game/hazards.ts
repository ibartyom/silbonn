/**
 * Explosive hazards: fuel barrels, their detonation, the blast wave it emits
 * and the soot it leaves behind.
 *
 * The module is deliberately free of gameplay rules: it owns the barrel
 * objects, the flash / shockwave visuals and the soot decals, and it hands the
 * caller a plain description of the blast (`Blast`) that `game.ts` turns into
 * damage, ragdolls, wall breaching and window shattering. That split keeps the
 * physics honest - everything lethal is decided in one place, in world units.
 */
import * as THREE from 'three';
import type { Rng } from './util';
import { clamp } from './util';

export interface Barrel {
  id: number;
  pos: THREE.Vector3;
  group: THREE.Group;
  /** intact barrels are solid and can be shot */
  alive: boolean;
  /** detonation chain: a barrel inside another blast goes up shortly after */
  fuse: number;
  layer: number;
  /** half extents used for the ballistic test */
  r: number;
  h: number;
}

export interface Blast {
  /** centre of the detonation */
  x: number;
  y: number;
  z: number;
  layer: number;
  /** lethal radius in metres */
  radius: number;
  /** peak overpressure damage at the centre */
  power: number;
}

const _v = new THREE.Vector3();

/**
 * One detonation's audiovisual package: a hot core, an expanding shell, a
 * ground ring and a light that decays in about a third of a second. All of it
 * lives on one instanced-friendly group that is recycled, never respawned as a
 * pile of individual meshes.
 */
interface Burst {
  group: THREE.Group;
  core: THREE.Mesh;
  shell: THREE.Mesh;
  ring: THREE.Mesh;
  light: THREE.PointLight;
  t: number;
  life: number;
  radius: number;
  /** soot decals dropped once */
  smoked: boolean;
}

/** soot patches painted on the surfaces the wave touched */
export interface SootMark {
  pos: THREE.Vector3;
  normal: THREE.Vector3;
  size: number;
  strength: number;
}

const CORE_GEO = new THREE.SphereGeometry(1, 16, 12);
const SHELL_GEO = new THREE.SphereGeometry(1, 20, 14);
const RING_GEO = new THREE.RingGeometry(0.82, 1, 48);

export class Hazards {
  readonly group = new THREE.Group();
  readonly barrels: Barrel[] = [];
  private bursts: Burst[] = [];
  private marks: SootMark[] = [];
  private markMesh: THREE.InstancedMesh;
  private markCount = 0;
  private readonly maxMarks = 260;
  /** every detonation this mission, for the debrief and the audit */
  blasts = 0;

  constructor(private rng: Rng) {
    this.group.name = 'hazards';
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({ color: 0x0a0a0a, transparent: true, opacity: 0.62, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    this.markMesh = new THREE.InstancedMesh(geo, mat, this.maxMarks);
    this.markMesh.frustumCulled = false;
    this.markMesh.count = 0;
    this.group.add(this.markMesh);
  }

  /** build one barrel mesh at a world position */
  addBarrel(x: number, groundY: number, z: number, layer: number, kind: 'fuel' | 'industrial' = 'fuel') {
    const g = new THREE.Group();
    const r = 0.31;
    const h = 0.95;
    const body = kind === 'fuel' ? new THREE.MeshStandardMaterial({ color: 0x8d1f16, roughness: 0.55, metalness: 0.45 }) : new THREE.MeshStandardMaterial({ color: 0x4a5560, roughness: 0.5, metalness: 0.6 });
    const band = new THREE.MeshStandardMaterial({ color: kind === 'fuel' ? 0xd8c38a : 0x2c3238, roughness: 0.5, metalness: 0.3 });
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 14), body);
    cyl.position.y = h / 2;
    cyl.castShadow = true;
    cyl.receiveShadow = true;
    g.add(cyl);
    for (const yy of [0.28, 0.62]) {
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.012, r + 0.012, 0.05, 14, 1, true), band);
      ring.position.y = yy;
      g.add(ring);
    }
    const lid = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.02, r + 0.02, 0.04, 14), band);
    lid.position.y = h + 0.01;
    g.add(lid);
    // hazard placard so the barrel reads at a distance
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.26, 0.2), new THREE.MeshBasicMaterial({ color: new THREE.Color(kind === 'fuel' ? 0xffb020 : 0x8fa6b8).multiplyScalar(1.3) }));
    plate.position.set(0, 0.5, r + 0.006);
    g.add(plate);
    g.position.set(x, groundY, z);
    this.group.add(g);
    const b: Barrel = { id: this.barrels.length, pos: new THREE.Vector3(x, groundY, z), group: g, alive: true, fuse: 0, layer, r, h };
    this.barrels.push(b);
    return b;
  }

  /** ballistic volumes of every intact barrel */
  solids(out: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number; barrel: number }[] = []) {
    out.length = 0;
    for (const b of this.barrels) {
      if (!b.alive) continue;
      out.push({
        minX: b.pos.x - b.r,
        maxX: b.pos.x + b.r,
        minY: b.pos.y,
        maxY: b.pos.y + b.h,
        minZ: b.pos.z - b.r,
        maxZ: b.pos.z + b.r,
        barrel: b.id,
      });
    }
    return out;
  }

  barrelAtBox(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Barrel | null {
    for (const b of this.barrels) {
      if (!b.alive) continue;
      if (x0 > b.pos.x + b.r || x1 < b.pos.x - b.r) continue;
      if (z0 > b.pos.z + b.r || z1 < b.pos.z - b.r) continue;
      if (y0 > b.pos.y + b.h || y1 < b.pos.y) continue;
      return b;
    }
    return null;
  }

  /**
   * Detonate a barrel. Returns the blast description and hides the barrel.
   * Chained barrels inside the radius are armed with a short fuse instead of
   * exploding in the same frame, which produces the expected rolling series of
   * secondary blasts rather than one mathematically perfect simultaneous bang.
   */
  detonate(b: Barrel, radius = 7.4, power = 1): Blast | null {
    if (!b.alive) return null;
    b.alive = false;
    b.group.visible = false;
    this.blasts++;
    this.spawnBurst(b.pos, radius);
    for (const o of this.barrels) {
      if (o === b || !o.alive || o.fuse > 0) continue;
      const d = Math.hypot(o.pos.x - b.pos.x, o.pos.z - b.pos.z) + Math.abs(o.pos.y - b.pos.y) * 0.6;
      if (d < radius * 0.85) o.fuse = 0.12 + this.rng.range(0, 0.22);
    }
    return { x: b.pos.x, y: b.pos.y + 0.55, z: b.pos.z, layer: b.layer, radius, power };
  }

  /** barrels whose fuse has run out */
  private tickFuses(dt: number, out: Barrel[]) {
    out.length = 0;
    for (const b of this.barrels) {
      if (!b.alive || b.fuse <= 0) continue;
      b.fuse -= dt;
      if (b.fuse <= 0) out.push(b);
    }
    return out;
  }

  update(dt: number, onChain: (b: Barrel, blast: Blast) => void) {
    const due = this.tickFuses(dt, this._due);
    for (const b of due) {
      const blast = this.detonate(b, 7.4, 1);
      if (blast) onChain(b, blast);
    }
    for (const b of this.bursts) {
      b.t += dt;
      const k = b.t / b.life;
      if (k >= 1) {
        b.group.visible = false;
        continue;
      }
      // core: hot, brief, grows then collapses
      const ck = Math.min(1, k * 3.2);
      const cs = b.radius * (0.12 + 0.5 * ck);
      b.core.scale.setScalar(cs);
      (b.core.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - k * 2.2);
      // shell: expands to 1.6x the lethal radius and fades
      const sk = 1 - Math.pow(1 - k, 2);
      b.shell.scale.setScalar(b.radius * (0.25 + 1.45 * sk));
      (b.shell.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.55 * (1 - k) * (1 - k));
      // ground ring: flat, fast, thin
      const rk = 1 - Math.pow(1 - Math.min(1, k * 1.5), 2.4);
      b.ring.scale.setScalar(b.radius * (0.4 + 1.9 * rk));
      (b.ring.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.7 * (1 - k) * (1 - k * 0.4));
      b.light.intensity = 900 * Math.pow(Math.max(0, 1 - k * 1.7), 3);
    }
  }
  private _due: Barrel[] = [];

  private spawnBurst(pos: THREE.Vector3, radius: number) {
    let b = this.bursts.find((q) => !q.group.visible && q.t >= q.life);
    if (!b) {
      const group = new THREE.Group();
      const core = new THREE.Mesh(CORE_GEO, new THREE.MeshBasicMaterial({ color: new THREE.Color(0xfff0c8).multiplyScalar(3.4), transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      const shell = new THREE.Mesh(SHELL_GEO, new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff7a1e).multiplyScalar(1.9), transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      const ring = new THREE.Mesh(RING_GEO, new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffc27a).multiplyScalar(1.6), transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false, fog: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.06;
      const light = new THREE.PointLight(0xffa040, 0, radius * 3.2, 2);
      light.position.y = 1.1;
      group.add(core, shell, ring, light);
      group.visible = false;
      this.group.add(group);
      b = { group, core, shell, ring, light, t: 1, life: 0.95, radius, smoked: false };
      this.bursts.push(b);
    }
    b.group.visible = true;
    b.group.position.copy(pos);
    b.t = 0;
    b.life = 0.95;
    b.radius = radius;
    b.smoked = false;
    b.core.scale.setScalar(radius * 0.12);
    b.core.position.y = 0.9;
    b.shell.position.y = 0.9;
    (b.core.material as THREE.MeshBasicMaterial).opacity = 1;
    (b.shell.material as THREE.MeshBasicMaterial).opacity = 0.55;
    (b.ring.material as THREE.MeshBasicMaterial).opacity = 0.7;
    b.light.intensity = 900;
    void _v;
  }

  /**
   * Soot.
   *
   * The blast paints the surfaces it reached: floor patches with a soft radial
   * falloff, wall stains on the vertical faces the wave hit. Marks are written
   * into one instanced mesh, so a dozen barrels cost one draw call and the trail
   * of destruction stays visible for the whole mission.
   */
  smoke(blast: Blast, surfaces: { y: number; walls: { x: number; z: number; nx: number; nz: number; layer: number }[] }, rng: Rng) {
    const R = blast.radius;
    // floor: scattered patches, denser near the centre
    const floorN = Math.round(clamp(R * 1.6, 6, 22));
    for (let i = 0; i < floorN; i++) {
      const a = rng.range(0, Math.PI * 2);
      const rr = Math.sqrt(rng.next()) * R * 0.95;
      const x = blast.x + Math.cos(a) * rr;
      const z = blast.z + Math.sin(a) * rr;
      const strength = clamp(1 - rr / R, 0.12, 1);
      this.addMark(new THREE.Vector3(x, blast.y - 0.55 + rr * 0.02, z), new THREE.Vector3(0, 1, 0), rng.range(0.55, 1.5) * (0.5 + strength), strength);
      void surfaces.y;
    }
    // vertical faces: the wave stains the wall it ran into
    for (const w of surfaces.walls) {
      const d = Math.hypot(w.x - blast.x, w.z - blast.z);
      if (d > R * 1.1) continue;
      const strength = clamp(1 - d / R, 0.1, 1) * 0.9;
      const size = rng.range(0.8, 1.8) * (0.5 + strength);
      this.addMark(new THREE.Vector3(w.x, blast.y + 0.15, w.z), new THREE.Vector3(w.nx, 0, w.nz), size, strength);
    }
  }

  private addMark(pos: THREE.Vector3, normal: THREE.Vector3, size: number, strength: number) {
    const i = this.markCount++ % this.maxMarks;
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
    const roll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), this.rng.range(0, Math.PI * 2));
    q.multiply(roll);
    const m = new THREE.Matrix4().compose(pos.clone().addScaledVector(normal, 0.012 + (i % 7) * 0.0009), q, new THREE.Vector3(size, size, size));
    this.markMesh.setMatrixAt(i, m);
    const c = new THREE.Color(0x0b0b0c).multiplyScalar(0.55 + strength * 0.55);
    this.markMesh.setColorAt(i, c);
    this.markMesh.count = Math.min(this.maxMarks, Math.max(this.markMesh.count, i + 1));
    this.markMesh.instanceMatrix.needsUpdate = true;
    if (this.markMesh.instanceColor) this.markMesh.instanceColor.needsUpdate = true;
    this.marks.push({ pos, normal, size, strength });
  }

  get sootCount() {
    return this.markCount;
  }

  clear() {
    for (const b of this.barrels) b.group.removeFromParent();
    this.barrels.length = 0;
    for (const b of this.bursts) b.group.removeFromParent();
    this.bursts.length = 0;
    this.marks.length = 0;
    this.markCount = 0;
    this.markMesh.count = 0;
  }

  dispose() {
    this.clear();
    this.group.removeFromParent();
  }
}
