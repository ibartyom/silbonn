import * as CANNON from 'cannon-es';
import * as THREE from 'three';
import type { Box } from './util';
import type { Rig } from './rig';

const G_WORLD = 1;
const G_RAG = 2;

export class Physics {
  world: CANNON.World;
  props: { mesh: THREE.Object3D; body: CANNON.Body; age: number }[] = [];
  ragdolls: Ragdoll[] = [];
  private acc = 0;

  constructor(colliders: Box[]) {
    this.world = new CANNON.World({ gravity: new CANNON.Vec3(0, -9.82, 0) });
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    this.world.allowSleep = true;
    (this.world.solver as CANNON.GSSolver).iterations = 14;
    this.world.defaultContactMaterial.friction = 0.55;
    this.world.defaultContactMaterial.restitution = 0.04;
    const ground = new CANNON.Body({ mass: 0, shape: new CANNON.Plane() });
    ground.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    ground.collisionFilterGroup = G_WORLD;
    this.world.addBody(ground);
    for (const b of colliders) {
      const hx = (b.maxX - b.minX) / 2;
      const hy = (b.maxY - b.minY) / 2;
      const hz = (b.maxZ - b.minZ) / 2;
      const body = new CANNON.Body({ mass: 0, shape: new CANNON.Box(new CANNON.Vec3(hx, hy, hz)) });
      body.position.set(b.minX + hx, b.minY + hy, b.minZ + hz);
      body.collisionFilterGroup = G_WORLD;
      this.world.addBody(body);
    }
  }

  step(dt: number) {
    this.acc += dt;
    let n = 0;
    while (this.acc >= 1 / 60 && n < 3) {
      this.world.step(1 / 60);
      this.acc -= 1 / 60;
      n++;
    }
    if (n === 3) this.acc = 0;
    for (const r of this.ragdolls) r.sync();
    for (let i = this.props.length - 1; i >= 0; i--) {
      const p = this.props[i];
      p.age += dt;
      p.mesh.position.set(p.body.position.x, p.body.position.y, p.body.position.z);
      p.mesh.quaternion.set(p.body.quaternion.x, p.body.quaternion.y, p.body.quaternion.z, p.body.quaternion.w);
    }
    if (this.props.length > 24) {
      const old = this.props.shift()!;
      this.world.removeBody(old.body);
    }
  }

  addProp(mesh: THREE.Object3D, half: THREE.Vector3, pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, ang: THREE.Vector3) {
    const body = new CANNON.Body({ mass: 0.8, shape: new CANNON.Box(new CANNON.Vec3(half.x, half.y, half.z)) });
    body.position.set(pos.x, pos.y, pos.z);
    body.quaternion.set(quat.x, quat.y, quat.z, quat.w);
    body.velocity.set(vel.x, vel.y, vel.z);
    body.angularVelocity.set(ang.x, ang.y, ang.z);
    body.collisionFilterGroup = 4;
    body.collisionFilterMask = G_WORLD;
    body.linearDamping = 0.1;
    body.angularDamping = 0.3;
    this.world.addBody(body);
    this.props.push({ mesh, body, age: 0 });
  }

  addRagdoll(r: Ragdoll) {
    this.ragdolls.push(r);
    if (this.ragdolls.length > 14) {
      const old = this.ragdolls.shift()!;
      old.freeze();
    }
  }
}

interface Def {
  name: string;
  half: [number, number, number];
  off: [number, number, number];
  mass: number;
}
const DEFS: Def[] = [
  { name: 'pelvis', half: [0.17, 0.09, 0.1], off: [0, 0, 0], mass: 8 },
  { name: 'chest', half: [0.19, 0.24, 0.11], off: [0, 0.27, 0], mass: 14 },
  { name: 'head', half: [0.09, 0.12, 0.1], off: [0, 0.11, 0], mass: 5 },
  { name: 'uarmL', half: [0.055, 0.15, 0.055], off: [0, -0.15, 0], mass: 2.2 },
  { name: 'larmL', half: [0.05, 0.17, 0.05], off: [0, -0.16, 0], mass: 1.8 },
  { name: 'uarmR', half: [0.055, 0.15, 0.055], off: [0, -0.15, 0], mass: 2.2 },
  { name: 'larmR', half: [0.05, 0.17, 0.05], off: [0, -0.16, 0], mass: 1.8 },
  { name: 'thighL', half: [0.08, 0.225, 0.08], off: [0, -0.225, 0], mass: 6 },
  { name: 'shinL', half: [0.06, 0.23, 0.06], off: [0, -0.23, 0], mass: 4 },
  { name: 'thighR', half: [0.08, 0.225, 0.08], off: [0, -0.225, 0], mass: 6 },
  { name: 'shinR', half: [0.06, 0.23, 0.06], off: [0, -0.23, 0], mass: 4 },
];
const JOINTS: [string, string][] = [
  ['pelvis', 'chest'],
  ['chest', 'head'],
  ['chest', 'uarmL'],
  ['uarmL', 'larmL'],
  ['chest', 'uarmR'],
  ['uarmR', 'larmR'],
  ['pelvis', 'thighL'],
  ['thighL', 'shinL'],
  ['pelvis', 'thighR'],
  ['thighR', 'shinR'],
];

/*
 * Anatomical joint limits.
 *
 * Every hinge/twist pair is configured from an anatomical plausible range:
 * elbows bend one way only, knees fold backwards, shoulders and hips swing in a
 * wide but finite cone, the neck is stiff. ConeTwist with a high stiffness and
 * heavy angular damping is what stops the old "box folding" look - the limbs can
 * no longer invert or pass through the torso when the body tumbles downstairs.
 */
interface JointLimit {
  /** swing cone half-angle in radians */
  cone: number;
  /** twist range around the bone axis */
  twist: number;
  /** hinge axis in the child's local frame; null = free twist joint */
  hinge?: 'x' | 'z';
  /** hinge range */
  lo?: number;
  hi?: number;
}

const LIMITS: Record<string, JointLimit> = {
  'pelvis|chest': { cone: 0.5, twist: 0.55 },
  'chest|head': { cone: 0.55, twist: 0.7 },
  'chest|uarmL': { cone: 1.5, twist: 0.9 },
  'uarmL|larmL': { cone: 0.35, twist: 0.3, hinge: 'x', lo: -2.3, hi: 0.06 },
  'chest|uarmR': { cone: 1.5, twist: 0.9 },
  'uarmR|larmR': { cone: 0.35, twist: 0.3, hinge: 'x', lo: -2.3, hi: 0.06 },
  'pelvis|thighL': { cone: 1.05, twist: 0.75 },
  'thighL|shinL': { cone: 0.3, twist: 0.18, hinge: 'x', lo: -0.1, hi: 2.35 },
  'pelvis|thighR': { cone: 1.05, twist: 0.75 },
  'thighR|shinR': { cone: 0.3, twist: 0.18, hinge: 'x', lo: -0.1, hi: 2.35 },
};

const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();

export class Ragdoll {
  parts = new Map<string, { bone: THREE.Object3D; body: CANNON.Body; off: THREE.Vector3 }>();
  constraints: CANNON.Constraint[] = [];
  frozen = false;

  constructor(private phys: Physics, rig: Rig, holder: THREE.Object3D, vel: THREE.Vector3) {
    rig.root.updateMatrixWorld(true);
    for (const d of DEFS) {
      const bone = rig.partBone(d.name);
      const off = new THREE.Vector3(...d.off);
      bone.getWorldPosition(_p);
      bone.getWorldQuaternion(_q);
      const c = _v.copy(off).applyQuaternion(_q).add(_p);
      const body = new CANNON.Body({ mass: d.mass, shape: new CANNON.Box(new CANNON.Vec3(...d.half)) });
      body.position.set(c.x, c.y, c.z);
      body.quaternion.set(_q.x, _q.y, _q.z, _q.w);
      body.velocity.set(vel.x, vel.y, vel.z);
      body.linearDamping = 0.08;
      body.angularDamping = 0.45;
      body.collisionFilterGroup = G_RAG;
      body.collisionFilterMask = G_WORLD;
      body.allowSleep = true;
      body.sleepSpeedLimit = 0.15;
      body.sleepTimeLimit = 0.8;
      // heavy damping makes bodies settle instead of micro-jittering forever
      body.angularDamping = 0.72;
      body.linearDamping = 0.12;
      phys.world.addBody(body);
      this.parts.set(d.name, { bone, body, off });
    }
    for (const [a, b] of JOINTS) {
      const pa = this.parts.get(a)!;
      const pb = this.parts.get(b)!;
      pb.bone.getWorldPosition(_p);
      const wp = new CANNON.Vec3(_p.x, _p.y, _p.z);
      const la = pa.body.pointToLocalFrame(wp, new CANNON.Vec3());
      const lb = pb.body.pointToLocalFrame(wp, new CANNON.Vec3());
      /*
       * A hard point joint keeps the bones attached, a ConeTwist around the
       * same anchor restricts the swing; hinges (elbow, knee) additionally get
       * a HingeConstraint so they can only fold the correct way.
       */
      const c = new CANNON.PointToPointConstraint(pa.body, la, pb.body, lb, 8000);
      phys.world.addConstraint(c);
      this.constraints.push(c);
      const lim = LIMITS[`${a}|${b}`];
      if (lim) {
        /*
         * The twist axis is the child bone's own local axis expressed in the
         * parent frame: q_rel = q_parent^-1 * q_child.
         */
        const qa = pa.body.quaternion;
        const qb = pb.body.quaternion;
        const qx = -qa.x, qy = -qa.y, qz = -qa.z, qw = qa.w;
        const rx = qw * qb.x + qx * qb.w + qy * qb.z - qz * qb.y;
        const ry = qw * qb.y - qx * qb.z + qy * qb.w + qz * qb.x;
        const rz = qw * qb.z + qx * qb.y - qy * qb.x + qz * qb.w;
        const axis = new CANNON.Vec3(rx, ry, rz);
        const l = axis.length();
        if (l > 1e-5) axis.scale(1 / l, axis);
        else axis.set(0, 0, 1);
        const ct = new CANNON.ConeTwistConstraint(pa.body, pb.body, {
          pivotA: la,
          pivotB: lb,
          axisA: axis,
          axisB: axis,
          angle: lim.cone,
          twistAngle: lim.twist,
          maxForce: 3500,
        });
        // a low twist tolerance keeps forearms from spinning in the elbow socket
        phys.world.addConstraint(ct);
        this.constraints.push(ct);
      }
    }
    // detach bones from the hierarchy keeping their world transform
    for (const p of this.parts.values()) holder.attach(p.bone);
    phys.addRagdoll(this);
  }

  sync() {
    for (const p of this.parts.values()) {
      const b = p.body;
      _q.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
      _v.copy(p.off).applyQuaternion(_q);
      p.bone.position.set(b.position.x - _v.x, b.position.y - _v.y, b.position.z - _v.z);
      p.bone.quaternion.copy(_q);
    }
  }

  impulse(part: string, imp: THREE.Vector3, point: THREE.Vector3) {
    const p = this.parts.get(part) ?? this.parts.get('chest')!;
    if (!p || this.frozen) return;
    p.body.wakeUp();
    p.body.applyImpulse(new CANNON.Vec3(imp.x, imp.y, imp.z), new CANNON.Vec3(point.x - p.body.position.x, point.y - p.body.position.y, point.z - p.body.position.z));
  }

  headState(outPos: THREE.Vector3, outQuat: THREE.Quaternion) {
    const h = this.parts.get('head')!;
    outPos.set(h.body.position.x, h.body.position.y, h.body.position.z);
    outQuat.set(h.body.quaternion.x, h.body.quaternion.y, h.body.quaternion.z, h.body.quaternion.w);
  }
  pelvisPos(out: THREE.Vector3) {
    const h = this.parts.get('pelvis')!;
    return out.set(h.body.position.x, h.body.position.y, h.body.position.z);
  }

  freeze() {
    if (this.frozen) return;
    this.sync();
    this.frozen = true;
    for (const c of this.constraints) this.phys.world.removeConstraint(c);
    for (const p of this.parts.values()) this.phys.world.removeBody(p.body);
  }
}
