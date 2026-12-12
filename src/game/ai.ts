import * as THREE from 'three';
import type { Actor, GameApi } from './actor';
import { clamp, angDiff } from './util';
import type { Room } from './world';

const V = () => new THREE.Vector3();
const _e = V();
const _c = V();
const _d = V();
const _z = V();

export class AI {
  constructor(private g: GameApi) {}

  update(a: Actor, dt: number) {
    a.nodT = Math.max(0, a.nodT - dt);
    a.intent.nod = a.nodT > 0 ? 1 - a.nodT / 0.7 : 0;
    a.panic = Math.max(0, a.panic - dt * 0.15);
    switch (a.faction) {
      case 'crim':
        return this.crim(a, dt);
      case 'kbr':
        return this.kbr(a, dt);
      case 'hostage':
        return this.hostage(a, dt);
      case 'coord':
        return this.coord(a, dt);
    }
  }

  // ---------- helpers ----------
  private eye(a: Actor, out: THREE.Vector3) {
    return out.set(a.pos.x, 1.62 - a.crouch * 0.55 - (a.intent.pose === 'kneel' ? 0.55 : 0), a.pos.z);
  }
  private chest(t: Actor, out: THREE.Vector3) {
    return out.set(t.pos.x, 1.28 - t.crouch * 0.5 - (t.intent.pose === 'kneel' ? 0.5 : 0), t.pos.z);
  }
  private canSee(a: Actor, t: Actor, maxD: number, fovCos: number) {
    const dx = t.pos.x - a.pos.x;
    const dz = t.pos.z - a.pos.z;
    const d = Math.hypot(dx, dz);
    if (d > maxD) return false;
    if (d > 0.5 && fovCos > -1) {
      const dot = (dx * Math.sin(a.yaw) + dz * Math.cos(a.yaw)) / d;
      if (dot < fovCos) return false;
    }
    return this.g.los(this.eye(a, _e), this.chest(t, _c));
  }
  goTo(a: Actor, gx: number, gz: number, speed: number, dt: number): boolean {
    const g = this.g;
    if (Math.hypot(gx - a.pos.x, gz - a.pos.z) < 0.45) {
      a.path = null;
      a.goalX = 1e9;
      g.moveActor(a, _z.set(0, 0, 0), dt);
      return true;
    }
    a.repathT -= dt;
    if (a.repathT <= 0 || Math.hypot(gx - a.goalX, gz - a.goalZ) > 0.8) {
      a.goalX = gx;
      a.goalZ = gz;
      a.repathT = 1.2 + Math.random() * 0.6;
      a.path = g.world.nav.findPath(a.pos.x, a.pos.z, gx, gz);
      a.pathI = 0;
    }
    if (!a.path) {
      g.moveActor(a, _z.set(0, 0, 0), dt);
      return false;
    }
    while (a.pathI < a.path.length - 1 && Math.hypot(a.path[a.pathI].x - a.pos.x, a.path[a.pathI].z - a.pos.z) < 0.4) a.pathI++;
    const wp = a.path[a.pathI];
    _d.set(wp.x - a.pos.x, 0, wp.z - a.pos.z);
    const l = _d.length();
    if (l < 0.08) {
      g.moveActor(a, _z.set(0, 0, 0), dt);
      return a.pathI >= a.path.length - 1;
    }
    _d.multiplyScalar(1 / l);
    a.yawGoal = Math.atan2(_d.x, _d.z);
    const sp = speed * a.speedMul * (1 - a.limp * 0.55);
    g.moveActor(a, _d.multiplyScalar(sp), dt);
    return false;
  }
  stop(a: Actor, dt: number) {
    this.g.moveActor(a, _z.set(0, 0, 0), dt);
  }
  private faceTo(a: Actor, x: number, z: number) {
    a.yawGoal = Math.atan2(x - a.pos.x, z - a.pos.z);
  }
  private hold(a: Actor, aim: number) {
    const it = a.intent;
    if (!a.weapon) return;
    it.hands = 'weapon';
    it.weapon = a.weapon;
    it.weaponBlend = 1;
    it.aimAmount = aim;
    it.recoil = a.weapon.recoil;
    it.slideLock = a.weapon.ammo === 0;
    it.reload = -1;
  }
  private aimAt(a: Actor, t: Actor, jitter = 0) {
    const it = a.intent;
    this.chest(t, _c);
    it.aimDir.set(_c.x - a.pos.x, _c.y - 1.5, _c.z - a.pos.z);
    if (jitter) it.aimDir.x += (Math.random() - 0.5) * jitter;
    it.aimDir.normalize();
    this.faceTo(a, t.pos.x, t.pos.z);
  }
  findCover(a: Actor, threat: THREE.Vector3): THREE.Vector3 | null {
    const g = this.g;
    let best: THREE.Vector3 | null = null;
    let bd = 1e9;
    for (const b of g.world.colliders) {
      if (!b.cover) continue;
      const cx = (b.minX + b.maxX) / 2;
      const cz = (b.minZ + b.maxZ) / 2;
      const d0 = Math.hypot(cx - a.pos.x, cz - a.pos.z);
      if (d0 > 9) continue;
      _d.set(cx - threat.x, 0, cz - threat.z);
      if (_d.lengthSq() < 0.01) continue;
      _d.normalize();
      const hd = Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) / 2;
      const px = cx + _d.x * (hd * 0.85 + 0.6);
      const pz = cz + _d.z * (hd * 0.85 + 0.6);
      if (g.world.nav.isBlocked(px, pz)) continue;
      if (g.los(_e.set(threat.x, 1.3, threat.z), _c.set(px, 0.95, pz))) continue;
      const d = Math.hypot(px - a.pos.x, pz - a.pos.z) + Math.abs(px - threat.x) * 0.0;
      if (d < bd) {
        bd = d;
        best = new THREE.Vector3(px, 0, pz);
      }
    }
    return best;
  }

  // ---------- criminals ----------
  private crim(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    if (a.downed) return;
    if (a.cuffed) {
      it.pose = 'kneel';
      it.hands = 'behind';
      this.stop(a, dt);
      return;
    }
    if (a.surrendered || !a.weapon) {
      if (!a.surrendered) g.surrender(a);
      it.pose = 'kneel';
      it.hands = 'up';
      it.tremble = 0.5;
      this.stop(a, dt);
      return;
    }
    a.senseT -= dt;
    if (a.senseT <= 0) {
      a.senseT = 0.14 + Math.random() * 0.08;
      this.senseCrim(a);
    }
    if (a.morale < 28) {
      g.surrender(a);
      return;
    }
    a.reactT -= dt;
    a.alertT = Math.max(0, a.alertT - dt);
    const t = a.target;
    const diff = g.difficulty;
    const w = a.weapon;
    if (w.reload >= 0) {
      w.reload += dt / 2.0;
      if (w.reload >= 1) {
        w.reload = -1;
        w.ammo = w.def.mag;
      }
    }
    const inCover = a.coverPos && Math.hypot(a.coverPos.x - a.pos.x, a.coverPos.z - a.pos.z) < 0.7;
    if (t && g.time - a.lastSeenT < 0.4) {
      a.alertT = 6;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (!a.coverPos && d > 4.5 && Math.random() < dt * 1.5) a.coverPos = this.findCover(a, t.pos);
      if (a.coverPos && !inCover) {
        this.goTo(a, a.coverPos.x, a.coverPos.z, 3.1, dt);
        this.hold(a, 0.4);
        it.crouch = 0;
        a.crouchGoal = 0;
        return;
      }
      this.stop(a, dt);
      this.aimAt(a, t, 0.02);
      this.hold(a, 1);
      if (inCover) {
        a.peekT -= dt;
        if (a.peekT <= 0) {
          a.hidden = !a.hidden;
          a.peekT = a.hidden ? 0.8 + Math.random() * 1.2 : 1.6 + Math.random() * 1.6;
        }
        a.crouchGoal = a.hidden ? 1 : 0.35;
      } else a.crouchGoal = d > 9 ? 0.4 : 0;
      if (!(inCover && a.hidden) && a.reactT <= 0 && w.cd <= 0 && w.reload < 0) {
        if (w.ammo <= 0) {
          w.reload = 0;
        } else {
          const spread = [4.2, 3, 2.1][diff] + d * 0.1 + (a.armHit ? 4 : 0);
          this.chest(t, _c);
          g.fire(a, _c, spread);
          w.cd = [0.95, 0.65, 0.42][diff] + Math.random() * 0.3;
        }
      }
      return;
    }
    // lost target
    if (a.alertT > 0) {
      if (a.coverPos) {
        if (!inCover) this.goTo(a, a.coverPos.x, a.coverPos.z, 3, dt);
        else {
          this.stop(a, dt);
          a.peekT -= dt;
          if (a.peekT <= 0) {
            a.hidden = !a.hidden;
            a.peekT = a.hidden ? 1.5 + Math.random() * 1.5 : 1.0 + Math.random();
          }
          a.crouchGoal = a.hidden ? 1 : 0.2;
        }
        this.hold(a, 0.6);
        return;
      }
      const tgt = a.alertPos ?? a.lastSeenPos;
      this.hold(a, 0.6);
      if (this.goTo(a, tgt.x, tgt.z, 1.8, dt)) a.alertPos = null;
      a.crouchGoal = 0;
      return;
    }
    a.coverPos = null;
    a.hidden = false;
    a.crouchGoal = 0;
    this.hold(a, 0.12);
    // patrol
    a.patrolT -= dt;
    if (a.patrolT > 0) {
      this.stop(a, dt);
      return;
    }
    if (!a.wp || Math.hypot(a.wp.x - a.pos.x, a.wp.z - a.pos.z) < 0.6) {
      if (a.wp) {
        a.patrolT = 1.5 + Math.random() * 3;
        a.wp = null;
        return;
      }
      const room: Room | null = a.home;
      a.wp = room ? g.world.freePoint(room, g.rng, 0.8) : null;
      if (!a.wp) a.patrolT = 2;
      return;
    }
    if (this.goTo(a, a.wp.x, a.wp.z, 1.05, dt)) a.wp = null;
  }

  private senseCrim(a: Actor) {
    const g = this.g;
    let best: Actor | null = null;
    let bd = 1e9;
    const diff = g.difficulty;
    for (const t of g.actors) {
      if (!t.active || (t.faction !== 'kbr' && t.faction !== 'player')) continue;
      const fov = a.target === t ? -1 : 0.25;
      if (!this.canSee(a, t, 30, fov)) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d < bd) {
        bd = d;
        best = t;
      }
      // pressure: a weapon aimed at me from close range
      if (d < 10 && t.intent.weapon && t.intent.aimAmount > 0.6) {
        const aim = t === g.player ? g.playerAimDir : t.intent.aimDir;
        _d.set(a.pos.x - t.pos.x, 0, a.pos.z - t.pos.z).normalize();
        const flat = Math.hypot(aim.x, aim.z) || 1;
        if ((aim.x / flat) * _d.x + (aim.z / flat) * _d.z > 0.97) a.morale -= (3.2 + (2 - diff) * 1.6) * (1 - d / 14) * 1.2;
      }
    }
    if (best) {
      if (a.target !== best) a.reactT = [0.9, 0.6, 0.35][diff] + Math.random() * 0.3;
      a.target = best;
      a.lastSeenT = g.time;
      a.lastSeenPos.copy(best.pos);
      if (a.alertT < 6) a.alertT = 6;
    } else if (a.target && g.time - a.lastSeenT > 1.2) a.target = null;
  }

  // ---------- hostages ----------
  private hostage(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    if (a.downed) return;
    if (a.cuffed) {
      it.hands = 'behind';
      it.pose = 'stand';
      it.hunch = 0.25;
      it.tremble = 0.4;
      if (a.safe) {
        this.stop(a, dt);
        return;
      }
      const ev = g.world.evac;
      if (Math.hypot(ev.x - a.pos.x, ev.z - a.pos.z) < 6.5) a.safe = true;
      else this.goTo(a, ev.x, ev.z, 1.4, dt);
      return;
    }
    it.pose = 'kneel';
    it.hands = 'head';
    it.hunch = 0.9;
    it.tremble = 0.5 + Math.min(1, a.panic) * 0.8;
    this.stop(a, dt);
  }

  // ---------- coordinator ----------
  private coord(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    it.hands = 'tablet';
    this.stop(a, dt);
    const p = g.player;
    const d = Math.hypot(p.pos.x - a.pos.x, p.pos.z - a.pos.z);
    if (d < 14) {
      this.faceTo(a, p.pos.x, p.pos.z);
      it.lookDir = _d.set(p.pos.x - a.pos.x, 1.6 - 1.7, p.pos.z - a.pos.z).normalize().clone();
    } else it.lookDir = null;
  }

  // ---------- KBR agents ----------
  private findCuffable(a: Actor, maxD: number, any: boolean): Actor | null {
    let best: Actor | null = null;
    let bd = maxD;
    for (const t of this.g.actors) {
      if (!t.alive || t.cuffed) continue;
      const ok = (t.faction === 'crim' && (t.surrendered || t.downed)) || t.faction === 'hostage';
      if (!ok) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d < bd && (any || this.g.los(this.eye(a, _e), this.chest(t, _c)))) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  private kbr(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    const o = a.order;
    if (!a.weapon) return;
    const w = a.weapon;
    if (w.ammo <= 0) {
      a.reloadWait += dt;
      if (a.reloadWait > 1.6) {
        w.ammo = w.def.mag;
        a.reloadWait = 0;
      }
    }
    // sense armed criminals
    a.senseT -= dt;
    if (a.senseT <= 0) {
      a.senseT = 0.15 + Math.random() * 0.1;
      let best: Actor | null = null;
      let bd = 1e9;
      for (const t of g.actors) {
        if (t.faction !== 'crim' || !t.active || t.surrendered || t.downed || !t.weapon) continue;
        if (!this.canSee(a, t, 32, a.target === t ? -1 : 0.2)) continue;
        const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      if (best) {
        if (a.target !== best) a.reactT = 0.25 + Math.random() * 0.25;
        a.target = best;
        a.lastSeenT = g.time;
      } else if (a.target && g.time - a.lastSeenT > 0.8) a.target = null;
    }
    const t = a.target;
    if (t && t.active && !t.surrendered && !t.downed && t.weapon && g.time - a.lastSeenT < 0.5) {
      // combat
      this.stop(a, dt);
      this.aimAt(a, t, 0.01);
      this.hold(a, 1);
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      a.crouchGoal = d > 7 ? 0.55 : 0;
      a.reactT -= dt;
      const hostile = g.time - t.lastShotT < 3.5;
      if (!hostile && !a.warned.has(t.id)) {
        a.warned.add(t.id);
        a.warnT = 1.1;
        g.say(a.name, 'Бросить оружие!');
      }
      if (a.warnT > 0) {
        a.warnT -= dt;
        return;
      }
      if (a.reactT <= 0 && w.cd <= 0 && w.ammo > 0) {
        this.chest(t, _c);
        g.fire(a, _c, 1.1 + d * 0.06);
        w.cd = 0.16 + Math.random() * 0.14;
      }
      return;
    }
    a.crouchGoal = 0;
    // auto-detain nearby surrendered suspects / hostages
    if (a.cuffTarget || (o.type !== 'hold' && o.type !== 'move')) {
      const tgt = a.cuffTarget && a.cuffTarget.alive && !a.cuffTarget.cuffed ? a.cuffTarget : this.findCuffable(a, o.type === 'detain' ? 80 : 4.5, o.type === 'detain');
      if (tgt && o.type !== 'clear') {
        a.cuffTarget = tgt;
        const d = Math.hypot(tgt.pos.x - a.pos.x, tgt.pos.z - a.pos.z);
        this.hold(a, 0.1);
        if (d > 1.05) {
          a.cuffT = 0;
          this.goTo(a, tgt.pos.x, tgt.pos.z, 2.4, dt);
          return;
        }
        this.stop(a, dt);
        this.faceTo(a, tgt.pos.x, tgt.pos.z);
        it.hands = 'cuff';
        it.weapon = null;
        it.cuffTarget = _c.set(tgt.pos.x, 0.85, tgt.pos.z).clone();
        a.cuffT += dt;
        if (a.cuffT > 2.2) {
          a.cuffT = 0;
          g.cuff(tgt, a);
          a.cuffTarget = null;
        }
        return;
      } else if (o.type === 'detain') {
        a.cuffTarget = null;
        g.say(a.name, 'Задерживать некого. Возвращаюсь.');
        o.type = 'follow';
      } else a.cuffTarget = null;
    }
    switch (o.type) {
      case 'follow': {
        const p = g.player;
        const fx = Math.sin(p.yaw);
        const fz = Math.cos(p.yaw);
        const back = 1.9 + Math.floor(a.slot / 2) * 1.2;
        const side = (a.slot % 2 ? 1 : -1) * (0.9 + Math.floor(a.slot / 4) * 0.4);
        const sx = p.pos.x - fx * back + fz * side;
        const sz = p.pos.z - fz * back - fx * side;
        const d = Math.hypot(sx - a.pos.x, sz - a.pos.z);
        if (d > 0.9) {
          this.goTo(a, sx, sz, clamp(1.4 + d * 0.9, 1.4, 3.4), dt);
          this.hold(a, 0.1);
        } else {
          this.stop(a, dt);
          a.yawGoal = p.yaw + Math.sin(g.time * 0.4 + a.id) * 0.5 + (a.slot % 2 ? 0.4 : -0.4);
          this.hold(a, 0.15);
          it.aimDir.set(Math.sin(a.yawGoal), -0.05, Math.cos(a.yawGoal));
        }
        break;
      }
      case 'hold': {
        const d = Math.hypot(o.holdPos.x - a.pos.x, o.holdPos.z - a.pos.z);
        if (d > 0.6) this.goTo(a, o.holdPos.x, o.holdPos.z, 2.6, dt);
        else {
          this.stop(a, dt);
          a.yawGoal = o.holdYaw + Math.sin(g.time * 0.5 + a.id) * 0.35;
        }
        this.hold(a, 0.3);
        it.aimDir.set(Math.sin(a.yawGoal), -0.02, Math.cos(a.yawGoal));
        break;
      }
      case 'move': {
        const e = o.ent!;
        const perp = _d.set(-e.dir.z, 0, e.dir.x);
        const off = ((a.slot % 3) - 1) * 1.1;
        const row = Math.floor(a.slot / 3) * 1.3;
        const px = e.out.x + perp.x * off + e.dir.x * row;
        const pz = e.out.z + perp.z * off + e.dir.z * row;
        this.hold(a, 0.2);
        if (this.goTo(a, px, pz, 3, dt)) {
          o.type = 'hold';
          o.holdPos.set(px, 0, pz);
          o.holdYaw = Math.atan2(-e.dir.x, -e.dir.z);
          g.say(a.name, `На позиции, вход ${e.id}.`);
        }
        break;
      }
      case 'clear': {
        const r = o.room!;
        const wps = [r.doorOut, r.doorIn, ...r.sweep];
        const wp = wps[Math.min(o.wpI, wps.length - 1)];
        this.hold(a, 0.75);
        if (r.type !== 'corridor' && o.wpI >= 1) a.crouchGoal = 0;
        if (this.goTo(a, wp.x, wp.z, 2.0, dt)) {
          o.wpI++;
          if (o.wpI >= wps.length) {
            r.cleared = true;
            o.type = 'hold';
            o.holdPos.copy(r.doorIn);
            o.holdYaw = a.yawGoal;
            g.say(a.name, 'Комната чисто.');
          }
        }
        const dx = wp.x - a.pos.x;
        const dz = wp.z - a.pos.z;
        const l = Math.hypot(dx, dz) || 1;
        it.aimDir.set(dx / l, -0.03, dz / l);
        break;
      }
    }
    void angDiff;
  }
}
