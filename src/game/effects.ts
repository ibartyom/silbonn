import * as THREE from 'three';
import { rnd } from './util';

interface Particle {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  life: number;
  max: number;
  size: number;
  grav: number;
  blood: boolean;
}

const MAXP = 420;
const MAXD = 260;
const MAXC = 40;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const Z = new THREE.Vector3(0, 0, 1);

export class Effects {
  group = new THREE.Group();
  private pm: THREE.InstancedMesh;
  private parts: Particle[] = [];
  private dm: THREE.InstancedMesh;
  private dIdx = 0;
  private cm: THREE.InstancedMesh;
  private cas: { pos: THREE.Vector3; vel: THREE.Vector3; rot: THREE.Vector3; spin: THREE.Vector3; life: number; rest: boolean }[] = [];
  private cIdx = 0;
  private tracers: { line: THREE.Line; life: number }[] = [];
  light: THREE.PointLight;
  private lightI = 0;

  constructor(scene: THREE.Scene) {
    scene.add(this.group);
    for (let i = 0; i < MAXP; i++) this.parts.push({ pos: new THREE.Vector3(), vel: new THREE.Vector3(), life: 0, max: 1, size: 0.02, grav: 9, blood: false });
    this.pm = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 5, 4), new THREE.MeshLambertMaterial({ color: 0xffffff }), MAXP);
    this.pm.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAXP * 3), 3);
    this.pm.frustumCulled = false;
    this.pm.castShadow = false;
    this.group.add(this.pm);
    for (let i = 0; i < MAXP; i++) this.pm.setMatrixAt(i, _m.makeScale(0, 0, 0));

    const dmat = new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: true, opacity: 0.92, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    this.dm = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 10), dmat, MAXD);
    this.dm.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAXD * 3), 3);
    this.dm.frustumCulled = false;
    this.group.add(this.dm);
    for (let i = 0; i < MAXD; i++) this.dm.setMatrixAt(i, _m.makeScale(0, 0, 0));

    const cmat = new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 0.9, roughness: 0.3 });
    this.cm = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.019, 6), cmat, MAXC);
    this.cm.frustumCulled = false;
    this.cm.castShadow = true;
    this.group.add(this.cm);
    for (let i = 0; i < MAXC; i++) {
      this.cas.push({ pos: new THREE.Vector3(), vel: new THREE.Vector3(), rot: new THREE.Vector3(), spin: new THREE.Vector3(), life: 0, rest: true });
      this.cm.setMatrixAt(i, _m.makeScale(0, 0, 0));
    }

    for (let i = 0; i < 8; i++) {
      const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, 1)]);
      const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffe2a0, transparent: true, opacity: 0.6, fog: false }));
      l.visible = false;
      l.frustumCulled = false;
      this.group.add(l);
      this.tracers.push({ line: l, life: 0 });
    }
    this.light = new THREE.PointLight(0xffb468, 0, 12, 2);
    this.group.add(this.light);
  }

  private emit(pos: THREE.Vector3, vel: THREE.Vector3, life: number, size: number, color: number, grav: number, blood = false) {
    const p = this.parts.find((q) => q.life <= 0);
    if (!p) return;
    const idx = this.parts.indexOf(p);
    p.pos.copy(pos);
    p.vel.copy(vel);
    p.life = p.max = life;
    p.size = size;
    p.grav = grav;
    p.blood = blood;
    _c.setHex(color);
    this.pm.setColorAt(idx, _c);
    if (this.pm.instanceColor) this.pm.instanceColor.needsUpdate = true;
  }

  blood(point: THREE.Vector3, dir: THREE.Vector3, n: number, spread = 1) {
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      v.set(rnd.range(-1, 1), rnd.range(-0.3, 1), rnd.range(-1, 1)).multiplyScalar(1.4 * spread).addScaledVector(dir, rnd.range(1, 4));
      this.emit(point, v, rnd.range(0.6, 1.4), rnd.range(0.012, 0.03), rnd.chance(0.5) ? 0x7a0b0b : 0x5a0707, 9, true);
    }
  }
  dust(point: THREE.Vector3, normal: THREE.Vector3, n = 6, color = 0x9a958a) {
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      v.set(rnd.range(-1, 1), rnd.range(-1, 1), rnd.range(-1, 1)).multiplyScalar(0.5).addScaledVector(normal, rnd.range(0.5, 1.6));
      this.emit(point, v, rnd.range(0.3, 0.7), rnd.range(0.02, 0.045), color, -0.4);
    }
  }
  sparks(point: THREE.Vector3, normal: THREE.Vector3, n = 4) {
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      v.set(rnd.range(-1, 1), rnd.range(-1, 1), rnd.range(-1, 1)).multiplyScalar(1.2).addScaledVector(normal, rnd.range(1, 3));
      this.emit(point, v, rnd.range(0.15, 0.35), 0.008, 0xffc060, 9);
    }
  }

  decal(point: THREE.Vector3, normal: THREE.Vector3, size: number, color: number, stretch = 1) {
    const i = this.dIdx++ % MAXD;
    _q.setFromUnitVectors(Z, normal);
    const rot = new THREE.Quaternion().setFromAxisAngle(Z, rnd.range(0, 6.28));
    _q.multiply(rot);
    _m.compose(point.clone().addScaledVector(normal, 0.01 + (i % 5) * 0.0006), _q, _s.set(size * stretch, size, size));
    this.dm.setMatrixAt(i, _m);
    _c.setHex(color);
    this.dm.setColorAt(i, _c);
    this.dm.instanceMatrix.needsUpdate = true;
    if (this.dm.instanceColor) this.dm.instanceColor.needsUpdate = true;
  }

  casing(pos: THREE.Vector3, right: THREE.Vector3, up: THREE.Vector3) {
    const i = this.cIdx++ % MAXC;
    const c = this.cas[i];
    c.pos.copy(pos);
    c.vel.copy(right).multiplyScalar(rnd.range(1.5, 2.6)).addScaledVector(up, rnd.range(1.2, 2.2));
    c.vel.x += rnd.range(-0.3, 0.3);
    c.rot.set(rnd.range(0, 6), rnd.range(0, 6), rnd.range(0, 6));
    c.spin.set(rnd.range(-30, 30), rnd.range(-30, 30), rnd.range(-30, 30));
    c.life = 25;
    c.rest = false;
  }

  tracer(from: THREE.Vector3, to: THREE.Vector3) {
    const t = this.tracers.find((q) => q.life <= 0);
    if (!t) return;
    const a = t.line.geometry.attributes.position as THREE.BufferAttribute;
    a.setXYZ(0, from.x, from.y, from.z);
    a.setXYZ(1, to.x, to.y, to.z);
    a.needsUpdate = true;
    t.line.visible = true;
    t.life = 0.05;
  }

  flash(pos: THREE.Vector3, intensity = 45) {
    this.light.position.copy(pos);
    this.lightI = intensity;
  }

  update(dt: number) {
    // particles
    for (let i = 0; i < MAXP; i++) {
      const p = this.parts[i];
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) {
        this.pm.setMatrixAt(i, _m.makeScale(0, 0, 0));
        continue;
      }
      p.vel.y -= p.grav * dt;
      p.vel.multiplyScalar(1 - dt * 0.6);
      p.pos.addScaledVector(p.vel, dt);
      if (p.pos.y < 0.015 && p.grav > 0) {
        if (p.blood && rnd.chance(0.35)) this.decal(new THREE.Vector3(p.pos.x, 0, p.pos.z), new THREE.Vector3(0, 1, 0), p.size * rnd.range(2, 6), 0x4a0606, rnd.range(1, 1.6));
        p.life = 0;
        this.pm.setMatrixAt(i, _m.makeScale(0, 0, 0));
        continue;
      }
      const k = p.grav < 0 ? 1 + (1 - p.life / p.max) * 1.8 : Math.min(1, p.life / p.max * 2);
      _m.compose(p.pos, _q.identity(), _s.setScalar(p.size * k));
      this.pm.setMatrixAt(i, _m);
    }
    this.pm.instanceMatrix.needsUpdate = true;
    // casings
    for (let i = 0; i < MAXC; i++) {
      const c = this.cas[i];
      if (c.life <= 0) continue;
      c.life -= dt;
      if (c.life <= 0) {
        this.cm.setMatrixAt(i, _m.makeScale(0, 0, 0));
        continue;
      }
      if (!c.rest) {
        c.vel.y -= 9.8 * dt;
        c.pos.addScaledVector(c.vel, dt);
        c.rot.addScaledVector(c.spin, dt);
        if (c.pos.y < 0.01) {
          c.pos.y = 0.01;
          c.vel.y *= -0.3;
          c.vel.x *= 0.55;
          c.vel.z *= 0.55;
          c.spin.multiplyScalar(0.5);
          if (Math.abs(c.vel.y) < 0.4) {
            c.rest = true;
            c.rot.x = Math.PI / 2;
            c.rot.z = 0;
          }
        }
      }
      _e.set(c.rot.x, c.rot.y, c.rot.z);
      _m.compose(c.pos, _q.setFromEuler(_e), _s.set(1, 1, 1));
      this.cm.setMatrixAt(i, _m);
    }
    this.cm.instanceMatrix.needsUpdate = true;
    for (const t of this.tracers) {
      if (t.life > 0) {
        t.life -= dt;
        if (t.life <= 0) t.line.visible = false;
      }
    }
    this.lightI *= Math.exp(-dt * 40);
    this.light.intensity = this.lightI < 0.5 ? 0 : this.lightI;
  }

  dispose() {
    this.group.removeFromParent();
  }
}
