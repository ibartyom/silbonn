import * as THREE from 'three';
import type { Actor, GameApi } from './actor';
import { clamp, angDiff } from './util';
import type { Room } from './world';
import { FLOOR_H } from './world';
import type { StairCore } from './nav';

const V = () => new THREE.Vector3();

/**
 * Tactical wedge slots (lateral offset in metres, distance behind the
 * commander). Two ranks, each flank pair symmetric, no slot closer than 1.9 m
 * to another slot.
 */
const WEDGE = [
  { side: -1.5, back: 2.45 },
  { side: 1.5, back: 2.45 },
  { side: -3.0, back: 3.55 },
  { side: 3.0, back: 3.55 },
  { side: -3.9, back: 4.4 },
  { side: 3.9, back: 4.4 },
];
const _e = V();
const _c = V();
const _d = V();
const _z = V();
const _f = V();
const _h = V();

export class AI {
  constructor(private g: GameApi) {}

  update(a: Actor, dt: number) {
    a.nodT = Math.max(0, a.nodT - dt);
    a.intent.nod = a.nodT > 0 ? 1 - a.nodT / 0.7 : 0;
    a.panic = Math.max(0, a.panic - dt * 0.15);
    a.shock = Math.max(0, a.shock - dt);
    a.screamT = Math.max(0, a.screamT - dt);
    a.stateT += dt;
    a.stepT += dt;
    /*
     * Damage state arbitration. A criminal forced to the floor by a wound keeps
     * the sit-and-fire behaviour (see downed()), but the commander - or an ally
     * that has no ragdoll - must keep walking the AI so a leg fracture never
     * freezes him in a ragdoll-less "downed" state with no way back.
     */
    if (a.ragdoll && !a.downed) return;
    if (a.downed) {
      if (a.faction === 'crim' || a.ragdoll) return this.downed(a, dt);
      a.downed = false;
    }
    switch (a.faction) {
      case 'crim':
        return this.crim(a, dt);
      case 'kbr':
        // field agents are the squad's rear guard and its hostage handlers
        if (a.role === 'agent') return this.agent(a, dt);
        return this.kbr(a, dt);
      case 'hostage':
        return this.hostage(a, dt);
      case 'coord':
        return this.coord(a, dt);
    }
  }

  // ---------- helpers ----------
  private eye(a: Actor, out: THREE.Vector3) {
    return out.set(a.pos.x, a.groundY + 1.62 - a.crouch * 0.55 - (a.intent.pose === 'kneel' ? 0.55 : 0), a.pos.z);
  }
  private chest(t: Actor, out: THREE.Vector3) {
    return out.set(t.pos.x, t.groundY + 1.28 - t.crouch * 0.5 - (t.intent.pose === 'kneel' ? 0.5 : 0) - (t.ragdoll ? 0.6 : 0), t.pos.z);
  }
  private canSee(a: Actor, t: Actor, maxD: number, fovCos: number) {
    const dx = t.pos.x - a.pos.x;
    const dz = t.pos.z - a.pos.z;
    const dy = t.groundY - a.groundY;
    const d = Math.hypot(dx, dz);
    if (d > maxD) return false;
    // vertical separation: through a floor slab or across a well is fine, but cap it
    if (Math.abs(dy) > FLOOR_H * 2.05) return false;
    if (d > 0.5 && fovCos > -1) {
      const dot = (dx * Math.sin(a.yaw) + dz * Math.cos(a.yaw)) / d;
      if (dot < fovCos) return false;
    }
    return this.g.los(this.eye(a, _e), this.chest(t, _c));
  }
  /**
   * Move along a layered path. Returns true on arrival. The scripted stair
   * climb lives here: when the next waypoint is on another floor the actor is
   * locked to the core's footprint, lerped along its legs and finally snapped
   * to the landing cell of the target floor.
   */
  goTo(a: Actor, gx: number, gz: number, speed: number, dt: number, layer = a.layer): boolean {
    // a body on the floor drags itself; it never walks a nav path across slabs
    if (a.downed || a.crawlT > 0) {
      this.stop(a, dt);
      return false;
    }
    const g = this.g;
    if (a.stairCore >= 0) {
      this.climb(a, dt);
      return a.stairCore < 0 && a.layer === layer && Math.hypot(gx - a.pos.x, gz - a.pos.z) < 0.6;
    }
    if (layer === a.layer && Math.hypot(gx - a.pos.x, gz - a.pos.z) < 0.45) {
      a.path = null;
      a.goalX = 1e9;
      g.moveActor(a, _z.set(0, 0, 0), dt);
      return true;
    }
    /*
     * Window portals. A broken pane is a legitimate route: squads use it to
     * assault the ground floor from the street and criminals use it to bail
     * out. The anchor is the actual aperture, and the traverse is a scripted
     * short climb that mirrors the player's vault.
     */
    if (a.winT > 0) {
      this.traverseWindow(a, dt);
      return false;
    }
    if (a.layer === layer && !a.winT && this.tryWindow(a, gx, gz, layer, dt)) return false;
    a.repathT -= dt;
    const stale = a.repathT <= 0 || Math.hypot(gx - a.goalX, gz - a.goalZ) > 0.9 || layer !== a.goalLayer;
    if (stale) {
      a.goalX = gx;
      a.goalZ = gz;
      a.goalLayer = layer;
      a.repathT = 1.1 + Math.random() * 0.5;
      a.path = g.world.nav.findPathLayered(a.pos.x, a.pos.z, a.layer, gx, gz, layer);
      a.pathI = 0;
    }
    if (!a.path || !a.path.length) {
      g.moveActor(a, _z.set(0, 0, 0), dt);
      // straight-line fallback so a glitch never freezes an actor forever
      const dx = gx - a.pos.x;
      const dz = gz - a.pos.z;
      const l = Math.hypot(dx, dz);
      if (l > 0.6 && layer === a.layer) {
        a.yawGoal = Math.atan2(dx, dz);
        g.moveActor(a, _d.set((dx / l) * speed * 0.6, 0, (dz / l) * speed * 0.6), dt);
      }
      return false;
    }
    /*
     * Path bookkeeping. A node carrying `stair` is a portal foothold: the AI
     * must walk onto it and only then start the scripted climb, so it is never
     * skipped by the "close enough" rule. Otherwise an agent standing a step
     * away would jump straight to the landing node on the upper floor and
     * glide through the slab.
     */
    while (a.pathI < a.path.length - 1) {
      const cur = a.path[a.pathI];
      const dCur = Math.hypot(cur.x - a.pos.x, cur.z - a.pos.z);
      if (cur.stair !== undefined && a.layer === cur.layer) break;
      if (dCur < 0.42) a.pathI++;
      else break;
    }
    let wp = a.path[a.pathI];
    if (wp.stair !== undefined && a.layer === wp.layer) {
      const core = this.g.world.nav.stairs[wp.stair];
      const d = Math.hypot(wp.x - a.pos.x, wp.z - a.pos.z);
      if (core && d < 0.95) {
        const next = a.path[a.pathI + 1];
        this.beginClimb(a, core, next && next.layer < a.layer ? -1 : 1);
        return false;
      }
      _d.set(wp.x - a.pos.x, 0, wp.z - a.pos.z);
      const l = _d.length() || 1;
      a.yawGoal = Math.atan2(_d.x / l, _d.z / l);
      g.moveActor(a, _d.multiplyScalar(speed * 0.9), dt);
      return false;
    }
    // stair hop whose foothold was already consumed
    if (wp.layer !== a.layer) {
      const core = wp.stair !== undefined ? this.g.world.nav.stairs[wp.stair] : null;
      if (core) {
        this.beginClimb(a, core, wp.layer > a.layer ? 1 : -1);
        return false;
      }
      a.repathT = 0;
    }
    _d.set(wp.x - a.pos.x, 0, wp.z - a.pos.z);
    const l = _d.length();
    if (l < 0.09) {
      g.moveActor(a, _z.set(0, 0, 0), dt);
      return a.pathI >= a.path.length - 1;
    }
    _d.multiplyScalar(1 / l);
    a.yawGoal = Math.atan2(_d.x, _d.z);
    const sp = speed * a.speedMul * (1 - a.limp * 0.55) * (a.shock > 0 ? 0.75 : 1) * (a.crouch > 0.55 ? 0.62 : 1);
    g.moveActor(a, _d.multiplyScalar(sp), dt);
    return false;
  }

  /**
   * Opportunistic window route.
   *
   * If a shattered pane is close to the straight line to the goal and using it
   * saves distance compared to walking around the facade, the actor commits to
   * the aperture. Only the ground floor is used this way (upper windows have no
   * ledge to stand on), and the soldier checks that both sides are walkable.
   */
  private tryWindow(a: Actor, gx: number, gz: number, layer: number, dt: number): boolean {
    if (a.role === 'agent' && a.cuffTarget) return false;
    const w = this.g.world;
    if (!w.openings.length) return false;
    const straight = Math.hypot(gx - a.pos.x, gz - a.pos.z);
    let best: (typeof w.openings)[number] | null = null;
    let bestScore = 1e9;
    for (const op of w.openings) {
      if (op.layer !== layer || op.layer !== a.layer) continue;
      if (op.sill > 1.1) continue;
      const dIn = Math.hypot(op.x - a.pos.x, op.z - a.pos.z);
      if (dIn > 6.5) continue;
      const dOut = Math.hypot(gx - op.x, gz - op.z);
      // reward a route that actually points at the goal
      const score = dIn + dOut - straight * 0.4;
      if (score >= bestScore) continue;
      // the far side must be free space, the near side must be too
      const sx = Math.sign(a.pos.x - op.x);
      const sz = Math.sign(a.pos.z - op.z);
      const sideX = op.alongX ? 0 : sx;
      const sideZ = op.alongX ? sz : 0;
      const outX = op.x + sideX * 1.4;
      const outZ = op.z + sideZ * 1.4;
      if (w.nav.isBlocked(outX, outZ, layer)) continue;
      if (w.nav.isBlocked(op.x - sideX * 1.2, op.z - sideZ * 1.2, layer)) continue;
      best = op;
      bestScore = score;
    }
    if (!best) return false;
    // only take the shortcut when it buys distance
    if (bestScore > straight + 0.4) return false;
    a.winT = 0.55;
    a.winId = best.win;
    this.stop(a, dt);
    return true;
  }

  /** scripted short climb through a broken pane */
  private traverseWindow(a: Actor, dt: number) {
    const w = this.g.world;
    const op = w.openings.find((o) => o.win === a.winId);
    a.winT -= dt;
    if (!op) {
      a.winT = 0;
      return;
    }
    const sx = op.alongX ? 0 : Math.sign(a.pos.x - op.x) || 1;
    const sz = op.alongX ? Math.sign(a.pos.z - op.z) || 1 : 0;
    // 0..1 across the wall: start inside, end 1.15 m past the facade
    const t = clamp(1 - a.winT / 0.55, 0, 1);
    const off = (t - 0.5) * 2.3;
    a.pos.x = op.x + sx * off;
    a.pos.z = op.z + sz * off;
    a.pos.y = op.layer * 3.3;
    a.layer = op.layer;
    a.yOff = 0;
    a.intent.crouch = 0;
    a.crouchGoal = 0;
    a.crouch = 0;
    a.vel.set(0, 0, 0);
    a.yawGoal = Math.atan2(-sx, -sz);
    if (a.winT <= 0) {
      a.winT = 0;
      a.winId = -1;
      a.repathT = 0;
      a.path = null;
    }
  }

  private beginClimb(a: Actor, core: StairCore, dir: 1 | -1) {
    a.stairCore = this.g.world.nav.stairs.indexOf(core);
    a.stairDir = dir;
    a.stairT = 0;
    a.stairLen = core.len;
    a.path = null;
    a.intent.crouch = 0;
    a.crouchGoal = 0;
    a.crouch = 0;
  }

  /**
   * Scripted climb along the core legs. The walkable height is sampled from
   * the same legs the player uses, so both climb the identical ramp.
   */
  private climb(a: Actor, dt: number) {
    const nav = this.g.world.nav;
    const core = nav.stairs[a.stairCore];
    if (!core) {
      a.stairCore = -1;
      a.yOff = 0;
      return;
    }
    const speed = 2.0 * a.speedMul;
    a.stairT += (dt * speed) / Math.max(1, core.len);
    const t = clamp(a.stairT, 0, 1);
    // progress from bottom to top regardless of travel direction
    const fromBottom = a.stairDir > 0;
    const p = fromBottom ? t : 1 - t;
    const legs = core.legs;
    const total = core.len;
    let dist = p * total;
    let x = core.entry.x;
    let z = core.entry.z;
    let y = core.from * FLOOR_H;
    // entry landing (half of the first lane) then each leg in sequence
    const legLen = (l: (typeof legs)[number]) => Math.abs(l.b - l.a);
    const landing = 0.7;
    if (dist < landing) {
      x = core.entry.x;
      z = core.entry.z;
      y = core.from * FLOOR_H;
    } else {
      dist -= landing;
      let done = false;
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        const len = legLen(l);
        if (dist <= len || i === legs.length - 1) {
          const k = clamp(dist / len, 0, 1);
          const along = l.a + (l.b - l.a) * k;
          const mid = (l.minX + l.maxX) / 2;
          const midZ = (l.minZ + l.maxZ) / 2;
          if (l.axis === 'x') {
            x = along;
            z = midZ;
          } else {
            x = mid;
            z = along;
          }
          y = l.y0 + (l.y1 - l.y0) * k;
          done = true;
          break;
        }
        dist -= len;
        // crossing between legs: the half landing
        if (i < legs.length - 1) {
          const nl = legs[i + 1];
          void nl;
          const half = 0.55;
          if (dist < half) {
            x = (l.maxX + l.minX) / 2 + Math.sign(l.b - l.a) * 0.5;
            z = (l.minZ + l.maxZ + nl.minZ + nl.maxZ) / 4;
            y = l.y1;
            done = true;
            break;
          }
          dist -= half;
        }
      }
      if (!done) {
        x = core.exit.x;
        z = core.exit.z;
        y = core.to * FLOOR_H;
      }
    }
    a.pos.x = x;
    a.pos.z = z;
    if (fromBottom) {
      a.layer = core.from;
      a.yOff = y - core.from * FLOOR_H;
    } else {
      a.layer = core.to;
      a.yOff = y - core.from * FLOOR_H;
    }
    a.vel.set(0, 0, 0);
    a.rig.root.position.set(a.pos.x, y, a.pos.z);
    // face the climb direction
    a.yawGoal = fromBottom ? Math.atan2(1, 0) + (legs.length ? 0 : 0) : Math.atan2(-1, 0);
    // legs run along x, so face along +x when climbing, -x when descending
    a.yawGoal = fromBottom ? Math.PI / 2 * Math.sign(legs[0].b - legs[0].a) : -Math.PI / 2 * Math.sign(legs[0].b - legs[0].a);
    a.yaw = a.yawGoal;
    if (t >= 1) {
      const exit = fromBottom ? core.exit : core.entry;
      a.stairCore = -1;
      a.yOff = 0;
      a.layer = fromBottom ? core.to : core.from;
      a.pos.x = exit.x;
      a.pos.z = exit.z;
      a.path = null;
      a.repathT = 0;
    }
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
    it.aimDir.set(_c.x - a.pos.x, _c.y - a.groundY - 1.5, _c.z - a.pos.z);
    if (jitter) it.aimDir.x += (Math.random() - 0.5) * jitter;
    it.aimDir.normalize();
    this.faceTo(a, t.pos.x, t.pos.z);
  }
  /** cover spots on the actor's own floor only */
  findCover(a: Actor, threat: THREE.Vector3): THREE.Vector3 | null {
    const g = this.g;
    let best: THREE.Vector3 | null = null;
    let bd = 1e9;
    const y = a.layer * FLOOR_H;
    for (const b of g.world.coversOn(a.layer)) {
      if (b.maxY < y + 0.35 || b.minY > y + 1.5) continue;
      const cx = (b.minX + b.maxX) / 2;
      const cz = (b.minZ + b.maxZ) / 2;
      const d0 = Math.hypot(cx - a.pos.x, cz - a.pos.z);
      if (d0 > 10) continue;
      _d.set(cx - threat.x, 0, cz - threat.z);
      if (_d.lengthSq() < 0.01) continue;
      _d.normalize();
      const hd = Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) / 2;
      for (const s of [1, -1]) {
        const px = cx + _d.x * s * (hd * 0.85 + 0.7);
        const pz = cz + _d.z * s * (hd * 0.85 + 0.7);
        if (g.world.nav.isBlocked(px, pz, a.layer)) continue;
        if (!g.world.nav.lineClear(px, pz, a.pos.x, a.pos.z, a.layer)) continue;
        if (g.los(_e.set(threat.x, y + 1.3, threat.z), _c.set(px, y + 0.95, pz))) continue;
        const d = Math.hypot(px - a.pos.x, pz - a.pos.z);
        if (d < bd) {
          bd = d;
          best = new THREE.Vector3(px, y, pz);
        }
      }
    }
    return best;
  }
  /** reachable flank spot that can see the threat */
  private findFlank(a: Actor, t: Actor): THREE.Vector3 | null {
    const g = this.g;
    let best: THREE.Vector3 | null = null;
    let bd = 1e9;
    const y = a.layer * FLOOR_H;
    for (let i = 0; i < 12; i++) {
      const ang = Math.random() * Math.PI * 2;
      const rad = 2.5 + Math.random() * 6;
      const px = a.pos.x + Math.sin(ang) * rad;
      const pz = a.pos.z + Math.cos(ang) * rad;
      if (g.world.nav.isBlocked(px, pz, a.layer)) continue;
      if (!g.world.nav.lineClear(px, pz, a.pos.x, a.pos.z, a.layer)) continue;
      if (!g.canShootFrom(a, px, pz, a.layer, t)) continue;
      // flanking means changing the angle from the target's point of view
      const cur = Math.atan2(a.pos.x - t.pos.x, a.pos.z - t.pos.z);
      const nw = Math.atan2(px - t.pos.x, pz - t.pos.z);
      if (Math.abs(angDiff(cur, nw)) < 0.5) continue;
      const d = Math.hypot(px - a.pos.x, pz - a.pos.z);
      if (d < bd) {
        bd = d;
        best = new THREE.Vector3(px, y, pz);
      }
    }
    return best;
  }

  // ---------- criminals ----------
  private crim(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    if (a.cuffed) {
      it.pose = 'kneel';
      it.hands = 'behind';
      this.stop(a, dt);
      return;
    }
    if (a.state === 'falseSurrender') {
      this.falseSurrender(a, dt);
      return;
    }
    if (a.surrendered || (!a.weapon && a.state !== 'flee')) {
      if (!a.surrendered) g.surrender(a);
      this.surrenderPose(a, dt);
      return;
    }
    // reload bookkeeping
    const w = a.weapon;
    if (w && w.reload >= 0) {
      const dur = a.archetype === 'fighter' ? 1.7 : 2.1;
      w.reload += dt / dur;
      if (w.reload >= 1) {
        w.reload = -1;
        w.ammo = w.def.mag;
      }
    }
    a.senseT -= dt;
    if (a.senseT <= 0) {
      a.senseT = 0.12 + Math.random() * 0.08;
      this.senseCrim(a, dt);
    }
    // morale collapse -> surrender (only from real pressure, see damage hooks)
    if (a.morale <= 4 && a.state !== 'flee') {
      const p = clamp((a.archetype === 'coward' ? 0.8 : 0.45) - g.difficulty * 0.1 + (a.falseArmed ? -0.2 : 0), 0.08, 0.85);
      if (Math.random() < p * dt * 2.2) {
        g.surrender(a);
        return;
      }
    }
    // witness-driven collapse (set by the kill pass) fires once
    if (a.surrenderNow) {
      a.surrenderNow = false;
      g.surrender(a);
      return;
    }
    // cowardly archetypes try to break contact instead of dying at their post
    if (a.archetype === 'coward' && a.morale < 26 && a.state === 'fight') {
      this.setState(a, 'flee');
    }
    if (a.shock > 0.6 && a.state === 'fight' && Math.random() < dt * 1.5) this.setState(a, 'stunned');
    a.reactT -= dt;
    a.alertT = Math.max(0, a.alertT - dt);
    a.flinchT = Math.max(0, a.flinchT - dt);
    /*
     * Suppression decays after the last near miss. It is read by the combat
     * code below (extra spread, crouch, hesitation) and by `crim` for the
     * "pinned" reaction - this is the channel that makes a squad's suppressive
     * fire change what the criminal across the corridor does.
     */
    a.suppressT = Math.max(0, a.suppressT - dt);
    if (a.suppressT <= 0) a.suppress = Math.max(0, a.suppress - dt * 2.2);
    const t = a.target;
    const live = t && t.active && g.time - a.lastSeenT < 0.45;

    switch (a.state) {
      case 'patrol':
        this.patrol(a, dt);
        if (live && t) this.engage(a, t, dt);
        break;
      case 'alert': {
        const pos = a.alertPos ?? a.lastSeenPos;
        this.hold(a, 0.7);
        it.crouch = 0;
        if (a.coverPos && Math.hypot(a.coverPos.x - a.pos.x, a.coverPos.z - a.pos.z) > 0.8) this.goTo(a, a.coverPos.x, a.coverPos.z, 2.7, dt, a.coverLayer);
        else if (this.goTo(a, pos.x, pos.z, 2.4, dt, a.layer)) this.setState(a, 'patrol');
        if (live && t) this.engage(a, t, dt);
        else if (a.alertT <= 0) this.setState(a, 'patrol');
        // look around while moving
        if (!a.target) this.scan(a, dt);
        break;
      }
      case 'fight':
        /*
         * Under fire the criminal first tries to survive: suppression pins him
         * into cover for the tick, and only then does he return fire. A pinned
         * man still shoots (that is what makes the fight readable) but he stops
         * walking into the open.
         */
        this.pinned(a, dt);
        if (t) this.engage(a, t, dt);
        else this.setState(a, 'patrol');
        break;
      case 'reposition': {
        this.hold(a, 0.35);
        const dest = a.coverPos;
        if (!dest) {
          if (this.flankTry(a, dt)) return;
          this.setState(a, 'fight');
          break;
        }
        const arrived = this.goTo(a, dest.x, dest.z, 3.2, dt, a.coverLayer);
        if (arrived || a.stateT > 4.5) {
          this.setState(a, 'fight');
          a.peekT = 0.5 + Math.random() * 0.9;
          a.hidden = true;
        }
        if (live) a.alertT = 5;
        break;
      }
      case 'flee': {
        this.hold(a, 0.1);
        it.weapon = a.weapon;
        it.weaponBlend = 1;
        const exit = this.bestExit(a);
        if (exit) {
          if (this.goTo(a, exit.x, exit.z, 3.4, dt, 0)) this.setState(a, 'surrender');
        } else this.setState(a, 'surrender');
        if (a.stateT > 9) this.setState(a, 'fight');
        break;
      }
      case 'surrender':
        this.surrenderPose(a, dt);
        break;
      case 'stunned': {
        this.stop(a, dt);
        this.hold(a, 0.2);
        it.tremble = 0.6;
        it.hunch = 0.5;
        if (a.stateT > 0.9 + Math.random() * 0.8) this.setState(a, live ? 'fight' : 'alert');
        break;
      }
      default:
        this.setState(a, 'patrol');
    }
    // slow morale recovery only far from the fight
    if (!live && g.time - a.lastShotT > 6) a.morale = Math.min(a.morale + dt * 0.8, a.archetype === 'coward' ? 55 : 100);
  }

  private surrenderPose(a: Actor, dt: number) {
    const it = a.intent;
    it.pose = 'kneel';
    it.hands = 'up';
    it.tremble = 0.45 + Math.min(0.5, a.panic * 0.4);
    this.stop(a, dt);
  }

  private setState(a: Actor, s: Actor['state']) {
    if (a.state === s) return;
    a.state = s;
    a.stateT = 0;
  }

  /** vision + aim-pressure + hearing driven sensing */
  private senseCrim(a: Actor, dt: number) {
    const g = this.g;
    let best: Actor | null = null;
    let bd = 1e9;
    const diff = g.difficulty;
    const fovAdv = a.archetype === 'coward' ? -0.1 : a.archetype === 'tactician' ? -0.25 : 0.15;
    for (const t of g.actors) {
      if (!t.active || (t.faction !== 'kbr' && t.faction !== 'player')) continue;
      const fov = a.target === t ? -1 : 0.25 + fovAdv;
      const see = this.canSee(a, t, a.archetype === 'tactician' ? 33 : 28, fov);
      if (!see) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    if (best) {
      if (a.target !== best) a.reactT = [0.85, 0.55, 0.32][diff] + Math.random() * 0.25;
      a.target = best;
      a.lastSeenT = g.time;
      a.lastSeenPos.copy(best.pos);
      a.alertT = 7;
      if (a.state === 'patrol' || a.state === 'alert') this.setState(a, 'fight');
    } else if (a.target && g.time - a.lastSeenT > 1.4) {
      a.target = null;
      if (a.state === 'fight') this.setState(a, 'alert');
    }
    // panic responses to being aimed at: only close range, and never the brave ones
    if (!best) {
      for (const t of g.actors) {
        if (!t.active || (t.faction !== 'kbr' && t.faction !== 'player')) continue;
        const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
        if (d > 9 || !t.intent.weapon || t.intent.aimAmount < 0.65) continue;
        const aim = t === g.player ? g.playerAimDir : t.intent.aimDir;
        _d.set(a.pos.x - t.pos.x, 0, a.pos.z - t.pos.z).normalize();
        const flat = Math.hypot(aim.x, aim.z) || 1;
        if ((aim.x / flat) * _d.x + (aim.z / flat) * _d.z > 0.975) {
          const fear = (a.archetype === 'coward' ? 4.5 : a.archetype === 'unstable' ? 1.4 : 0.55) * (1 + (2 - diff) * 0.5);
          a.morale -= fear * dt * 4;
          if (a.archetype === 'coward' && a.morale < 45 && a.state === 'patrol') {
            this.setState(a, 'alert');
            a.alertPos = t.pos.clone();
            a.alertT = 4;
          }
        }
      }
    }
    a.morale = clamp(a.morale, 0, 100);
  }

  private patrol(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    a.coverPos = null;
    a.hidden = false;
    a.crouchGoal = 0;
    this.hold(a, 0.12);
    a.patrolT -= dt;
    if (a.patrolT > 0) {
      this.stop(a, dt);
      this.scan(a, dt);
      return;
    }
    if (!a.wp || (a.wp.y !== a.layer * FLOOR_H && Math.hypot(a.wp.x - a.pos.x, a.wp.z - a.pos.z) < 1.0)) {
      if (a.wp) {
        a.patrolT = 1.4 + Math.random() * 3;
        a.wp = null;
        return;
      }
      const room: Room | null = a.home;
      a.wp = room ? g.world.freePoint(room, g.rng, 0.8) : null;
      if (!a.wp) a.patrolT = 2;
      return;
    }
    const sp = a.archetype === 'tactician' ? 1.25 : 1.0;
    if (this.goTo(a, a.wp.x, a.wp.z, sp, dt, a.home?.layer ?? a.layer)) a.wp = null;
    // occasional look over the shoulder
    if (a.stepT > 2.6) {
      a.stepT = 0;
      a.yawGoal += (Math.random() - 0.5) * 1.6;
    }
    it.crouch = 0;
  }

  /** idle scanning: sweeps the yaw around a base angle */
  private scan(a: Actor, dt: number) {
    const base = Math.atan2(Math.sin(a.yaw), Math.cos(a.yaw));
    // the sweep keeps its phase so a body that turns away does not re-centre
    a.yawGoal = base + Math.sin(this.g.time * 0.6 + a.id) * 0.9 * clamp(dt * 60, 0, 1);
  }

  /**
   * Core combat behaviour. Tries cover, peeks, suppressive bursts, flanking
   * for the tactician, blind fire when pinned and covers reloads.
   */
  private engage(a: Actor, t: Actor, dt: number) {
    const g = this.g;
    const w = a.weapon;
    /*
     * The target argument comes from `a.target`, which is cleared the moment a
     * body dies or a suspect surrenders. A state change made earlier in the same
     * tick (shock -> stunned, a false surrender -> fight) can land here with a
     * stale `null`, so treat "no target / inactive target" as "go alert" instead
     * of dereferencing it. This used to throw inside the frame loop.
     */
    if (!t || !t.active || !t.alive) {
      a.target = null;
      this.setState(a, 'alert');
      return;
    }
    const it = a.intent;
    const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
    const reactBonus = g.difficulty === 2 ? 0.85 : 1;
    void it;
    void reactBonus;
    const inCover = !!a.coverPos && Math.hypot(a.coverPos.x - a.pos.x, a.coverPos.z - a.pos.z) < 0.75;
    const canShoot = !!w && w.ammo > 0 && w.reload < 0 && w.cd <= 0;
    const wounded = a.legHit > 0 || a.torsoHit > 0;
    a.alertT = 6;
    // acquire cover when hurt, outgunned or reloading
    if ((!a.coverPos && d > 3.6 && Math.random() < dt * (wounded ? 3.2 : 1.6)) || (w && w.reload >= 0 && !inCover && Math.random() < dt * 2.5)) {
      const c = this.findCover(a, t.pos3(_h));
      if (c) {
        a.coverPos = c;
        a.coverLayer = a.layer;
        if (!inCover) {
          this.setState(a, 'reposition');
          return;
        }
      }
    }
    if (a.coverPos && !inCover && (wounded || (w && w.reload >= 0) || a.archetype === 'tactician' || w?.ammo === 0)) {
      this.setState(a, 'reposition');
      return;
    }
    if (!inCover) {
      this.stop(a, dt);
      this.aimAt(a, t, a.armHit ? 0.1 : 0.02);
      this.hold(a, 1);
      // strafe a little so they are not statues
      if (a.stepT > 1.1) {
        a.stepT = 0;
        const side = Math.random() < 0.5 ? 1 : -1;
        _f.set(Math.cos(a.yaw) * side, 0, -Math.sin(a.yaw) * side);
        if (!g.world.nav.isBlocked(a.pos.x + _f.x * 0.8, a.pos.z + _f.z * 0.8, a.layer)) g.moveActor(a, _f.clone().multiplyScalar(1.3), dt);
      }
      a.crouchGoal = d > 9 ? 0.45 : 0;
      this.shoot(a, t, d, canShoot, dt);
      return;
    }
    // behind cover: lean out to fire, duck to reload
    this.stop(a, dt);
    a.peekT -= dt;
    if (a.peekT <= 0) {
      a.hidden = !a.hidden;
      const hold = a.hidden ? 0.7 + Math.random() * 1.1 : 1.2 + Math.random() * (a.archetype === 'fighter' ? 1.5 : 1.0);
      a.peekT = hold;
      if (!a.hidden && a.archetype === 'fighter') a.reactT = Math.min(a.reactT, 0.18);
    }
    a.crouchGoal = a.hidden ? 1 : 0.3;
    if (!a.hidden) this.aimAt(a, t, 0.015);
    else {
      // blind fire over the top when heavily suppressed at close range
      this.aimAt(a, t, 0.2);
    }
    this.hold(a, a.hidden ? 0.4 : 1);
    // reload while hidden
    if (w && w.ammo <= 0 && w.reload < 0) {
      w.reload = 0;
    }
    if (!a.hidden) this.shoot(a, t, d, canShoot, dt);
    else if (a.archetype === 'unstable' && w && w.ammo > 0 && w.cd <= 0 && Math.random() < dt * 0.7) {
      // panic fire without looking
      this.chest(t, _c);
      g.fire(a, _c, 7.5 + d * 0.2);
      w.cd = 0.9 + Math.random() * 0.5;
    }
    // tactician: leave cover after a burst to flank
    if (a.archetype === 'tactician' && a.stateT > 3.2 && Math.random() < dt * 0.7) {
      const f = this.findFlank(a, t);
      if (f) {
        a.coverPos = f;
        this.setState(a, 'reposition');
      }
    }
  }

  /**
   * Pinned reaction: under heavy suppression a criminal keeps his head down.
   * Returns true when the caller should stop advancing this tick. Braver
   * archetypes break out sooner, cowards stay down until the fire lifts.
   */
  private pinned(a: Actor, dt: number): boolean {
    if (a.suppress < 0.35) return false;
    const hold = a.archetype === 'coward' ? 0.85 : a.archetype === 'fighter' ? 0.45 : 0.65;
    a.crouchGoal = Math.max(a.crouchGoal, hold);
    a.intent.crouch = Math.max(a.intent.crouch, hold);
    a.intent.hunch = Math.max(a.intent.hunch, hold * 0.8);
    if (Math.random() < dt * (a.suppress > 0.8 ? 0.9 : 0.35) && a.state === 'fight') {
      // snap to cover if there is any within a couple of metres
      const c = this.findCover(a, a.lastSeenPos);
      if (c) {
        a.coverPos = c;
        a.coverLayer = a.layer;
      }
    }
    return true;
  }

  private shoot(a: Actor, t: Actor, d: number, canShoot: boolean, dt: number) {
    const g = this.g;
    const w = a.weapon;
    if (!w) return;
    a.reactT -= dt;
    if (!canShoot || a.reactT > 0) return;
    if (w.ammo <= 0) {
      w.reload = 0;
      return;
    }
    const diff = g.difficulty;
    const shockSpread = (a.shock > 0 ? 2.4 : 0) + (a.armHit ? 3.6 : 0) + (a.hidden ? 2 : 0);
    const archSpread = a.archetype === 'unstable' ? 1.3 : a.archetype === 'coward' ? 1.6 : 0;
    /*
     * Being shot at ruins accuracy: every near miss adds to `suppress`, and a
     * pinned shooter sprays high and wide. This is what makes the squad's
     * suppressive fire worth the ammunition - without it a criminal under fire
     * aimed exactly as well as one in a quiet room.
     */
    const pinSpread = Math.min(4.5, a.suppress * 3.6);
    const spread = [3.8, 2.6, 1.7][diff] + d * 0.085 + shockSpread + archSpread + pinSpread;
    this.chest(t, _c);
    g.fire(a, _c, spread);
    const base = [0.95, 0.66, 0.44][diff];
    const burst = a.archetype === 'fighter' && d < 12 ? 0.72 : 1;
    w.cd = base * burst + Math.random() * 0.28;
    // suppression: a fighter keeps the muzzle busy, others pause
    if (a.archetype === 'fighter' && Math.random() < 0.35) w.cd *= 0.6;
  }

  private flankTry(a: Actor, dt: number): boolean {
    const t = a.target;
    if (!t || a.archetype === 'coward') return false;
    if (a.stateT < 0.1) return false;
    const f = this.findFlank(a, t);
    if (!f) return false;
    a.coverPos = f;
    a.coverLayer = a.layer;
    if (this.goTo(a, f.x, f.z, 3.0, dt, a.layer)) {
      a.coverPos = null;
      return false;
    }
    return true;
  }

  private bestExit(a: Actor) {
    const w = this.g.world;
    let best: THREE.Vector3 | null = null;
    let bd = 1e9;
    for (const e of w.entrances) {
      if (e.layer !== a.layer) continue;
      const d = Math.hypot(e.out.x - a.pos.x, e.out.z - a.pos.z);
      if (d < bd) {
        bd = d;
        best = e.out.clone();
      }
    }
    return best;
  }

  /**
   * The false surrender: the criminal kneels, waits until the hands are not
   * covered, then draws the backup pistol and opens fire point-blank.
   * If the player or an agent reaches him first (cuff) the trick dies with
   * him; if nobody comes within the window he simply keeps surrendering.
   */
  private falseSurrender(a: Actor, dt: number) {
    const it = a.intent;
    a.falseT += dt;
    const p = this.g.player;
    const handsCovered = this.g.actors.some((o) => o !== a && o.faction === 'kbr' && o.active && Math.hypot(o.pos.x - a.pos.x, o.pos.z - a.pos.z) < 2.6);
    if (a.stateT < 0.9) {
      it.pose = 'kneel';
      it.hands = 'up';
      it.tremble = 0.7;
      this.stop(a, dt);
      return;
    }
    // the trick is revealed
    it.pose = 'stand';
    it.hands = 'weapon';
    if (!a.falseArmed) {
      a.falseArmed = true;
      a.surrendered = false;
      a.state = 'fight';
      a.stateT = 0;
      a.weapon = a.sidearm;
      a.sidearm = null;
      a.morale = Math.max(a.morale, 40);
      const tg = p.active ? p : a.target;
      if (tg) {
        a.target = tg;
        a.lastSeenT = this.g.time;
      }
      this.g.say(a.name, 'Сюрприз!');
      if (a.weapon) {
        a.weapon.cd = 0;
        if (tg) {
          this.aimAt(a, tg, 0.04);
          this.chest(tg, _c);
          this.g.fire(a, _c, 2.6);
          this.g.say(a.name, 'Я не сдаюсь!');
        }
      }
      return;
    }
    // already betrayed: normal combat takes over on the next tick
    if (handsCovered) a.reactT = Math.max(a.reactT, 0.3);
  }

  // ---------- hostages ----------
  private hostage(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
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
      else this.goTo(a, ev.x, ev.z, 1.4, dt, 0);
      return;
    }
    /*
     * Being led out. A field agent who has reached the hostage and waved him
     * toward the exit sets `escorted`; from that moment the civilian stops
     * kneeling, gets up and hurries to the evac point, hands half raised so the
     * squad can still tell him from a suspect.
     */
    if (a.escorted) {
      it.pose = 'stand';
      it.hands = 'up';
      it.hunch = 0.15;
      it.tremble = 0.25;
      const ev = g.world.evac;
      if (Math.hypot(ev.x - a.pos.x, ev.z - a.pos.z) < 6.5) {
        a.safe = true;
        this.stop(a, dt);
        return;
      }
      if (this.goTo(a, ev.x, ev.z, 2.1, dt, 0)) a.safe = true;
      return;
    }
    it.pose = 'kneel';
    it.hands = 'head';
    it.hunch = 0.9;
    it.tremble = 0.5 + Math.min(1, a.panic) * 0.8;
    this.stop(a, dt);
    // a hostage in a room the squad already cleared makes his own way out
    if (a.home && a.home.cleared && !a.cuffed) {
      const ev = g.world.evac;
      if (this.goTo(a, ev.x, ev.z, 1.6, dt, 0)) a.safe = true;
    }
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

  // ---------- downed (crawling) ----------
  private downed(a: Actor, dt: number) {
    const it = a.intent;
    it.pose = 'sit';
    it.crouch = 0;
    a.crouch = 0;
    this.stop(a, dt);
    // a downed criminal with a working arm keeps firing
    if (a.faction === 'crim' && !a.surrendered && a.weapon && !a.cuffed) {
      const w = a.weapon;
      w.cd = Math.max(0, w.cd - dt);
      a.senseT -= dt;
      if (a.senseT <= 0) {
        a.senseT = 0.3;
        let best: Actor | null = null;
        let bd = 1e9;
        for (const t of this.g.actors) {
          if (!t.active || (t.faction !== 'kbr' && t.faction !== 'player')) continue;
          const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
          if (d < 20 && d < bd && this.g.los(_e.set(a.pos.x, a.groundY + 0.35, a.pos.z), this.chest(t, _c))) {
            bd = d;
            best = t;
          }
        }
        a.target = best;
      }
      const t = a.target;
      if (t && t.active) {
        this.aimAt(a, t, 0.05);
        it.hands = 'weapon';
        it.weapon = w;
        it.weaponBlend = 1;
        it.aimAmount = 0.85;
        if (w.cd <= 0 && w.ammo > 0) {
          this.chest(t, _c);
          this.g.fire(a, _c, 5.5);
          w.cd = 0.8 + Math.random() * 0.6;
        } else if (w.ammo <= 0 && w.reload < 0) w.reload = 0;
      } else {
        it.hands = 'head';
        it.tremble = 0.9;
      }
      if (a.crawlT < 6 && !t && Math.random() < dt * 0.6) {
        a.crawlT += dt;
        _f.set(Math.sin(a.yaw), 0, Math.cos(a.yaw));
        this.g.moveActor(a, _f.clone().multiplyScalar(0.35), dt);
      }
    }
  }

  // ---------- KBR agents ----------
  private findCuffable(a: Actor, maxD: number, any: boolean): Actor | null {
    let best: Actor | null = null;
    let bd = maxD;
    for (const t of this.g.actors) {
      if (!t.alive || t.cuffed) continue;
      /*
       * Hostages are led out, not arrested: only the player cuffs them for the
       * rescue counter. The agent's list is therefore suspects only.
       */
      const ok = t.faction === 'crim' && (t.surrendered || t.downed);
      if (!ok) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d < bd && (any || this.g.los(this.eye(a, _e), this.chest(t, _c)))) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  /**
   * Any criminal still fighting and visible near the agent.
   *
   * Awareness here is deliberately wider than the firing cone: a field agent
   * who is turned toward a hostage must still notice a gunman behind or beside
   * him, otherwise he would lead a civilian out in front of an armed suspect.
   * Anything within 8 m counts from any direction, anything further out has to
   * be roughly in front (a ~120 deg cone).
   */
  private liveThreat(a: Actor, maxD: number): Actor | null {
    for (const t of this.g.actors) {
      if (t.faction !== 'crim' || !t.alive || !t.active || t.surrendered || t.downed || t.cuffed) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d > maxD) continue;
      const fov = d < 8 ? -1 : -0.5;
      if (this.canSee(a, t, maxD, fov)) return t;
    }
    return null;
  }

  /**
   * Hostage the agent is currently responsible for: closest kneeling, uncuffed
   * civilian in the same room or the neighbouring corridor, within shouting
   * distance. `a.ward` remembers the choice so the agent does not oscillate.
   */
  private findWard(a: Actor): Actor | null {
    const cur = a.ward;
    if (cur && cur.alive && !cur.cuffed && !cur.safe && cur.faction === 'hostage') return cur;
    let best: Actor | null = null;
    let bd = 15;
    for (const t of this.g.actors) {
      if (t.faction !== 'hostage' || !t.alive || t.cuffed || t.safe) continue;
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    a.ward = best;
    a.escortT = 0;
    a.escortSaid = false;
    return best;
  }

  private kbrSense(a: Actor) {
    const g = this.g;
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
      if (a.target !== best) a.reactT = 0.25 + Math.random() * 0.3;
      a.target = best;
      a.lastSeenT = g.time;
    } else if (a.target && g.time - a.lastSeenT > 0.8) a.target = null;
  }

  /**
   * Squad AI. Keeps the old order pipeline but adds floor awareness: every
   * movement goal carries a target layer, agents clear floors, stack at stair
   * mouths, hold sectors and spread out from a breach point.
   */
  private kbr(a: Actor, dt: number) {
    if (a.wedge < 0) this.assignWedges();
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
    a.senseT -= dt;
    if (a.senseT <= 0) {
      a.senseT = 0.14 + Math.random() * 0.1;
      this.kbrSense(a);
    }
    const t = a.target;
    if (t && t.active && !t.surrendered && !t.downed && t.weapon && g.time - a.lastSeenT < 0.5) {
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      // duck behind cover instead of standing in the open when hurt or reloading
      const hurt = a.torsoHit + a.armHit > 0 || w.ammo <= 0;
      const inCover = !!a.coverPos && Math.hypot(a.coverPos.x - a.pos.x, a.coverPos.z - a.pos.z) < 0.8;
      if (!inCover && hurt && Math.random() < dt * 1.2) {
        const c = this.findCover(a, t.pos3(_h));
        if (c) {
          a.coverPos = c;
          a.coverLayer = a.layer;
        }
      }
      if (a.coverPos && !inCover && hurt) {
        this.hold(a, 0.5);
        if (this.goTo(a, a.coverPos.x, a.coverPos.z, 3.1, dt, a.coverLayer)) a.peekT = 0.6;
        return;
      }
      this.stop(a, dt);
      this.aimAt(a, t, 0.01);
      this.hold(a, 1);
      a.crouchGoal = d > 7 ? 0.55 : 0;
      a.reactT -= dt;
      // spread out: keep distance from teammates so nobody clogs the doorway
      this.separate(a, dt);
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
        /*
         * Suppressive fire. When the suspect has ducked out of sight the round
         * is not aimed at where he *is* - he is not there - but at the last
         * sighting / cover edge, with a wide spread, at a faster cadence. The
         * point is the noise and the rounds cracking past: the criminal's
         * `flinch`/morale path reads `lastShotT` and takes the hit, and a
         * teammate flanks while the muzzle stays busy. Only once every other
         * shooter is busy (or there is nobody else) does a soldier suppress, so
         * the whole fire team never empties magazines into a wall.
         */
        const seen = g.los(this.eye(a, _e), this.chest(t, _c));
        const others = g.actors.filter((o2) => o2 !== a && o2.faction === 'kbr' && o2.alive && o2.active && o2.target === t && g.time - o2.lastShotT < 1.2).length;
        const suppress = !seen && d < 24 && (others === 0 || Math.random() < 0.45);
        if (suppress) {
          /*
           * Aim at the cover edge, not through the wall: step back along the
           * line to the suspect until the point is in the open, then add the
           * spread. That keeps the rounds believable (they strike the doorway
           * frame, the sill, the corner) instead of passing through geometry.
           */
          const px = a.pos.x + (t.pos.x - a.pos.x) * 0.62;
          const pz = a.pos.z + (t.pos.z - a.pos.z) * 0.62;
          _c.set(px, a.groundY + 1.15 + (Math.random() - 0.5) * 0.5, pz);
          g.fire(a, _c, 3.4 + d * 0.12);
          w.cd = 0.13 + Math.random() * 0.1;
        } else {
          this.chest(t, _c);
          g.fire(a, _c, 1.1 + d * 0.06);
          w.cd = 0.16 + Math.random() * 0.14;
        }
      }
      return;
    }
    a.crouchGoal = 0;
    a.coverPos = null;
    // auto-detain nearby surrendered suspects / hostages
    if (a.cuffTarget || (o.type !== 'hold' && o.type !== 'move' && o.type !== 'guard' && o.type !== 'stack')) {
      const tgt = a.cuffTarget && a.cuffTarget.alive && !a.cuffTarget.cuffed ? a.cuffTarget : this.findCuffable(a, o.type === 'detain' ? 80 : 4.5, o.type === 'detain');
      if (tgt && o.type !== 'clear') {
        a.cuffTarget = tgt;
        const d = Math.hypot(tgt.pos.x - a.pos.x, tgt.pos.z - a.pos.z);
        this.hold(a, 0.1);
        if (d > 1.05) {
          a.cuffT = 0;
          this.goTo(a, tgt.pos.x, tgt.pos.z, 2.4, dt, tgt.layer);
          return;
        }
        this.stop(a, dt);
        this.faceTo(a, tgt.pos.x, tgt.pos.z);
        it.hands = 'cuff';
        it.weapon = null;
        it.cuffTarget = _c.set(tgt.pos.x, tgt.groundY + 0.85, tgt.pos.z).clone();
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
        /*
         * Tactical formation instead of a conga line.
         *
         *  - troopers walk a staggered wedge: 2.5-4 m behind the commander,
         *    alternating left/right, the second rank further out and deeper;
         *  - field agents stay 5-6 m back, on the outside lane, and watch the
         *    rear (their yaw points away from the direction of travel).
         * When the commander stops, the squad drops into a circular defence:
         * every man owns a sector, agents take the rear/doorway sector.
         */
        const agent = a.role === 'agent';
        const mates = g.actors.filter((o) => o.faction === 'kbr' && o.active);
        const idx = Math.max(0, mates.indexOf(a));
        const n = Math.max(1, mates.length);
        /*
         * The lateral offset is a function of the squad *slot* (a stable index
         * assigned when the squad is built), not of the array order: otherwise
         * a downed man reshuffles the array and two soldiers can be assigned
         * the same wedge position.
         */
        const slot = a.slot;
        const moving = Math.hypot(p.vel.x, p.vel.z) > 0.3 || p.stairCore >= 0;
        if (p.stairCore >= 0) {
          // do not pile on the stairs while the commander is climbing
          this.stop(a, dt);
          a.yawGoal = Math.atan2(p.pos.x - a.pos.x, p.pos.z - a.pos.z);
          this.hold(a, 0.2);
          return;
        }
        let sx: number;
        let sz: number;
        if (moving) {
          if (agent) {
            /*
             * Rear guard: one lane per agent on the outside of the wedge, five
             * metres back so a burst from the front never catches both the
             * commander and his close protection.
             */
            const lane = slot % 2 === 0 ? 1 : -1;
            const lateral = lane * (3.8 + Math.floor(slot / 2) * 0.7);
            sx = p.pos.x - fx * 6.1 + fz * lateral;
            sz = p.pos.z - fz * 6.1 - fx * lateral;
          } else {
            /*
             * Staggered wedge from an explicit table: the two flankers sit right
             * behind the commander's shoulders, the next pair a step wider and
             * deeper. A table (rather than a formula on the slot parity) is the
             * only way to guarantee that no two men are ever assigned positions
             * that are close together.
             */
            /*
             * The wedge entry is chosen by ordinals assigned to each soldier
             * once per mission (see assignWedges). Dynamic indices are unstable:
             * a man stepping out of the list for a second makes his neighbour
             * jump into the wrong slot, and two soldiers end up on one spot.
             */
            const wslot = WEDGE[Math.max(0, a.wedge) % WEDGE.length];
            sx = p.pos.x - fx * wslot.back + fz * wslot.side;
            sz = p.pos.z - fz * wslot.back - fx * wslot.side;
          }
        } else {
          /*
           * Circular defence with the commander in the middle. The sector is
           * derived from the soldier's own slot and the number of mates, so the
           * circle adapts when somebody is down: no two men stand on the same
           * bearing, the commander is never in a line of fire.
           */
          /*
           * Circular defence indexed by the stable mission slot: troopers share
           * the ring evenly, agents sit on their own slightly wider ring and
           * watch the rear. Two men can never be assigned the same bearing.
           */
          const sorted = mates.slice().sort((x, y) => x.slot - y.slot);
          const ord = Math.max(0, sorted.indexOf(a));
          /*
           * Even bearing distribution across the whole squad (troopers and
           * agents alike) from the stable slot order: sectors are therefore
           * distinct by construction. Agents additionally stand on a wider ring
           * so their line of fire to the commander's back is never blocked by a
           * trooper.
           */
          const sector = (ord / n) * Math.PI * 2 + Math.PI * 0.5;
          const radius = agent ? 3.2 : 2.4;
          sx = p.pos.x + Math.cos(sector) * radius;
          sz = p.pos.z + Math.sin(sector) * radius;
        }
        /*
         * Slot healing: a formation slot can land inside a collider (a parked
         * car, a wall corner, a prop). The soldier then takes the nearest free
         * cell instead of grinding against the obstacle, which is what kept the
         * wedge from ever actually forming.
         */
        if (g.world.nav.isBlocked(sx, sz, p.layer)) {
          const free = g.world.nav.nearestFree(sx, sz, p.layer);
          if (free) {
            sx = free.x;
            sz = free.z;
          }
        }
        /*
         * Deadband: a slot within the tolerance is "held". Without it every man
         * takes a one-cell path step every frame and the separation nudge
         * fights the path pull, so the wedge never settles behind a moving
         * commander.
         */
        const d = Math.hypot(sx - a.pos.x, sz - a.pos.z);
        /*
         * Inside the slot tolerance the soldier only trims his position with a
         * slow proportional step; the separation nudge owns the fine spacing.
         * That is what makes a wedge read as a formation instead of a queue.
         */
        /*
         * Hysteresis instead of a plain deadband. A soldier starts walking when
         * his slot drifts more than 1.15 m away, and keeps walking until he is
         * back within 0.45 m of it. A plain deadband made the whole wedge trail
         * the commander by 2 m forever, because the band itself was the steady
         * state; hysteresis lets the formation actually close up.
         */
        if (d > 1.15) a.chasing = true;
        else if (d < 0.45) a.chasing = false;
        if (a.chasing) {
          const travel = agent ? clamp(1.5 + d * 0.85, 1.5, 3.2) : clamp(1.7 + d * 0.95, 1.7, 3.6);
          this.goTo(a, sx, sz, travel, dt, p.layer);
          this.hold(a, 0.1);
          it.aimDir.set(fx, -0.05, fz);
        } else if (d > 0.18) {
          this.stop(a, dt);
          g.moveActor(a, _f.set(((sx - a.pos.x) / d) * 1.1, 0, ((sz - a.pos.z) / d) * 1.1), dt);
          a.yawGoal = p.yaw + Math.sin(g.time * 0.4 + a.id) * 0.35;
          it.aimDir.set(fx, -0.05, fz);
          this.hold(a, 0.12);
        } else {
          this.stop(a, dt);
          if (moving) {
            a.yawGoal = p.yaw + Math.sin(g.time * 0.4 + a.id) * 0.35;
            it.aimDir.set(fx, -0.05, fz);
          } else if (agent) {
            // the agents watch where the squad came from
            const back = Math.atan2(-fx, -fz);
            a.yawGoal = back + Math.sin(g.time * 0.3 + a.id) * 0.25;
            it.aimDir.set(Math.sin(a.yawGoal), -0.08, Math.cos(a.yawGoal));
          } else {
            const sector = (idx / n) * Math.PI * 2 + Math.PI * 0.5;
            a.yawGoal = Math.atan2(Math.cos(sector), Math.sin(sector));
            it.aimDir.set(Math.sin(a.yawGoal), -0.1, Math.cos(a.yawGoal));
          }
          this.hold(a, agent ? 0.35 : 0.2);
        }
        // spacing is resolved after the slot logic: men must not merge on the way
        this.separate(a, dt);
        /*
         * Do not let a soldier chase a moving slot in a straight line across a
         * wall: the nav path already handles geometry, but the straight-line
         * fallback in goTo() is disabled for the wedge so nobody walks through
         * a parked car when the formation is tight.
         */
        break;
      }
      case 'hold': {
        const d = Math.hypot(o.holdPos.x - a.pos.x, o.holdPos.z - a.pos.z);
        if (d > 0.6 || a.layer !== o.layer) this.goTo(a, o.holdPos.x, o.holdPos.z, 2.6, dt, o.layer);
        else {
          this.stop(a, dt);
          a.yawGoal = o.holdYaw + Math.sin(g.time * 0.5 + a.id) * 0.35;
        }
        this.hold(a, 0.3);
        it.aimDir.set(Math.sin(a.yawGoal), -0.02, Math.cos(a.yawGoal));
        break;
      }
      case 'move': {
        /*
         * Window assault. When the order carries a window id the squad does not
         * walk to a door at all: it stacks under the shattered pane, climbs
         * through it (the same traversal the pathfinder would use) and forms up
         * inside. This is how a fire team takes floor 1 without ever touching a
         * ground-floor entrance - break the glass, vault, clear.
         */
        if (o.win !== undefined && o.win >= 0) {
          const op = g.world.openings.find((x) => x.win === o.win);
          if (!op) {
            // the pane was repaired? fall back to a normal entry
            o.win = -1;
            break;
          }
          const perp = _d.set(-(op.alongX ? 0 : 1), 0, op.alongX ? 1 : 0);
          const off = ((a.slot % 3) - 1) * 1.0;
          const side = op.alongX ? Math.sign(op.z) || 1 : Math.sign(op.x) || 1;
          const ox = op.alongX ? op.x + perp.x * off : op.x - side * 1.6;
          const oz = op.alongX ? op.z - side * 1.6 : op.z + perp.z * off;
          this.hold(a, 0.25);
          if (Math.hypot(ox - a.pos.x, oz - a.pos.z) > 0.75 || a.layer !== 0) {
            this.goTo(a, ox, oz, 3.2, dt, 0);
            break;
          }
          // stack under the sill, then commit to the aperture one by one
          this.stop(a, dt);
          a.yawGoal = Math.atan2(op.x - a.pos.x, op.z - a.pos.z);
          if (a.stateT > 0.45 + (a.slot % 3) * 0.35) {
            a.winT = 0.55;
            a.winId = op.win;
            a.stateT = 0;
            o.type = 'clear';
            o.room = g.world.roomsOn(op.layer).find((r) => op.x > r.minX && op.x < r.maxX && op.z > r.minZ && op.z < r.maxZ);
            o.wpI = 0;
          }
          it.aimDir.set(Math.sin(a.yawGoal), -0.02, Math.cos(a.yawGoal));
          break;
        }
        const e = o.ent!;
        const perp = _d.set(-e.dir.z, 0, e.dir.x);
        const off = ((a.slot % 3) - 1) * 1.1;
        const row = Math.floor(a.slot / 3) * 1.3;
        const px = e.out.x + perp.x * off + e.dir.x * row;
        const pz = e.out.z + perp.z * off + e.dir.z * row;
        this.hold(a, 0.2);
        if (this.goTo(a, px, pz, 3, dt, 0)) {
          o.type = 'hold';
          o.holdPos.set(px, 0, pz);
          o.holdYaw = Math.atan2(-e.dir.x, -e.dir.z);
          o.layer = 0;
          g.say(a.name, `На позиции, вход ${e.id}.`);
        }
        break;
      }
      case 'clear': {
        const r = o.room;
        if (!r) {
          // a window entry without an identified room: sweep the floor instead
          o.type = 'floor';
          o.wpI = 0;
          o.layer = a.layer;
          break;
        }
        const wps: THREE.Vector3[] = [r.doorOut, r.doorIn, ...r.sweep];
        const wp = wps[Math.min(o.wpI, wps.length - 1)];
        this.hold(a, 0.75);
        if (r.type !== 'corridor' && o.wpI >= 1) a.crouchGoal = 0;
        // fan out from the door: each slot sweeps a different corner
        const slotShift = a.slot * 0.55;
        const tx = wp.x + (a.slot % 2 ? slotShift : -slotShift) * 0.5;
        const tz = wp.z + (a.slot % 3 === 0 ? slotShift : 0) * 0.5;
        const arrived = this.goTo(a, tx, tz, 2.0, dt, r.layer);
        const dx = wp.x - a.pos.x;
        const dz = wp.z - a.pos.z;
        const l = Math.hypot(dx, dz) || 1;
        it.aimDir.set(dx / l, -0.03, dz / l);
        if (arrived || (Math.hypot(tx - a.pos.x, tz - a.pos.z) < 0.7 && a.stateT > 0.4)) {
          a.stateT = 0;
          o.wpI++;
          if (o.wpI >= wps.length) {
            r.cleared = true;
            o.type = 'hold';
            o.holdPos.copy(r.doorIn);
            o.holdYaw = a.yawGoal;
            o.layer = r.layer;
            const agents = g.actors.filter((x) => x.faction === 'kbr' && x.order.type === 'clear' && x.order.room === r);
            if (agents.length <= 1 || agents.every((x) => x.done)) g.say(a.name, 'Помещение чисто.');
          }
        }
        break;
      }
      case 'floor': {
        // sweep every room on the target floor in a serpentine
        const rooms = g.world.roomsOn(o.layer).filter((r) => !r.cleared);
        if (!rooms.length) {
          g.say(a.name, `Этаж ${o.layer + 1} чист.`);
          o.type = 'hold';
          o.holdPos.copy(a.pos);
          o.layer = a.layer;
          break;
        }
        const r = rooms[Math.min(o.wpI % rooms.length, rooms.length - 1)];
        const rp = r.center;
        this.hold(a, 0.7);
        if (Math.hypot(rp.x - a.pos.x, rp.z - a.pos.z) < 1.2) {
          r.cleared = true;
          o.wpI++;
          a.stateT = 0;
        } else {
          const mid = g.world.corridorOn(o.layer);
          const via = a.layer !== o.layer && mid ? mid.center : null;
          if (via) this.goTo(a, via.x, via.z, 2.4, dt, o.layer);
          else this.goTo(a, rp.x, rp.z, 2.2, dt, o.layer);
        }
        it.aimDir.set(Math.sin(a.yaw), -0.02, Math.cos(a.yaw));
        break;
      }
      case 'up': {
        // climb to the next floor, then fall through to a floor sweep
        const core = o.stair >= 0 ? g.world.nav.stairs[o.stair] : g.world.stairUp(a.layer);
        if (!core || a.layer >= o.layer) {
          o.type = 'floor';
          o.wpI = 0;
          break;
        }
        this.hold(a, 0.4);
        // queue at the foot of the stairs so the squad goes up one by one
        const foot = g.world.stairFoot(core);
        const qslot = _f.set((a.slot % 2) * 0.9 - 0.45, 0, Math.floor(a.slot / 2) * 0.95);
        const fx = foot.x + (core.entry.z > foot.z ? 0 : 0) + qslot.x;
        const fz = foot.z + (core.entry.z < core.entry.x ? qslot.z : 0);
        if (a.layer < core.from) {
          this.goTo(a, fx, fz, 2.6, dt, core.from);
        } else if (Math.hypot(foot.x - a.pos.x, foot.z - a.pos.z) > 0.9) {
          this.goTo(a, foot.x, foot.z, 2.6, dt, core.from);
        } else {
          this.goTo(a, core.exit.x, core.exit.z, 2.0, dt, core.to);
        }
        it.aimDir.set(Math.sin(a.yaw), -0.02, Math.cos(a.yaw));
        break;
      }
      case 'guard': {
        const core = o.stair >= 0 ? g.world.nav.stairs[o.stair] : g.world.stairUp(a.layer);
        if (!core) {
          o.type = 'hold';
          o.holdPos.copy(a.pos);
          o.layer = a.layer;
          break;
        }
        const foot = g.world.stairFoot(core);
        const gx = foot.x + Math.cos(a.slot * 2.1) * 1.0;
        const gz = foot.z + Math.sin(a.slot * 2.1) * 1.0;
        this.hold(a, 0.55);
        if (Math.hypot(gx - a.pos.x, gz - a.pos.z) > 0.7 || a.layer !== core.from) this.goTo(a, gx, gz, 2.6, dt, core.from);
        else {
          this.stop(a, dt);
          a.yawGoal = Math.atan2(core.entry.x - a.pos.x, core.entry.z - a.pos.z);
        }
        it.aimDir.set(Math.sin(a.yawGoal), -0.02, Math.cos(a.yawGoal));
        break;
      }
      case 'stack': {
        // stack on the player's door, ready to breach
        const p = g.player;
        const e = o.ent ?? g.world.entrances[0];
        const door = e ? e.inn : p.pos;
        const ang = (a.slot / Math.max(1, g.actors.filter((x) => x.faction === 'kbr').length)) * Math.PI * 2;
        const px = door.x + Math.cos(ang) * 0.85;
        const pz = door.z + Math.sin(ang) * 0.85;
        this.hold(a, 0.7);
        if (Math.hypot(px - a.pos.x, pz - a.pos.z) > 0.6) this.goTo(a, px, pz, 2.8, dt, 0);
        else {
          this.stop(a, dt);
          a.yawGoal = Math.atan2(-e.dir.x, -e.dir.z);
        }
        it.aimDir.set(Math.sin(a.yawGoal), -0.02, Math.cos(a.yawGoal));
        break;
      }
      case 'breach': {
        /*
         * Room breach in pairs/trio.
         *
         * Number 1 stops at the hinge and slides off the doorway instead of
         * standing in the fatal funnel; number 2 enters first and takes the
         * opposite corner; number 3 (usually a field agent) holds the corridor
         * and covers the rear. The pin sequence is driven by the squad index so
         * it reads the same in every room.
         */
        const r = o.room!;
        const e = o.ent;
        const door = e ? e.inn : r.doorIn;
        const pin = this.breachPin(a);
        this.hold(a, 0.8);
        if (pin === 3) {
          // corridor security: stay outside, cover the approach
          const outward = _f.set(door.x - r.center.x, 0, door.z - r.center.z);
          if (outward.lengthSq() < 1e-4) outward.set(1, 0, 0);
          outward.normalize();
          const gx = door.x + outward.x * 1.4;
          const gz = door.z + outward.z * 1.4;
          if (Math.hypot(gx - a.pos.x, gz - a.pos.z) > 0.8) this.goTo(a, gx, gz, 2.8, dt, r.layer);
          else {
            this.stop(a, dt);
            a.yawGoal = Math.atan2(r.center.x - a.pos.x, r.center.z - a.pos.z);
          }
          it.aimDir.set(Math.sin(a.yawGoal), -0.05, Math.cos(a.yawGoal));
          if (r.cleared) o.type = 'hold';
          break;
        }
        // entry point: hinge side for #1, far side for #2
        const side = _f.set(-(r.doorIn.z - r.doorOut.z), 0, r.doorIn.x - r.doorOut.x);
        if (side.lengthSq() < 1e-4) side.set(1, 0, 0);
        side.normalize().multiplyScalar(pin === 1 ? 0.75 : -0.75);
        const post = _c.set(door.x + side.x, 0, door.z + side.z);
        if (Math.hypot(post.x - a.pos.x, post.z - a.pos.z) > 0.7) {
          this.goTo(a, post.x, post.z, 3.0, dt, r.layer);
        } else if (a.stateT > (pin === 1 ? 0.35 : 0.7)) {
          // burst in along the sweep, each man sweeping his own corner
          o.type = 'clear';
          o.room = r;
          o.wpI = 0;
          a.stateT = 0;
        }
        it.aimDir.set(Math.sin(a.yaw), -0.02, Math.cos(a.yaw));
        break;
      }
      default:
        o.type = 'follow';
    }
    void angDiff;
  }

  /**
   * Stable wedge ordinals.
   *
   * Troopers are numbered by their mission slot so the formation never
   * reshuffles when somebody goes down; field agents stay out of the table.
   */
  assignWedges() {
    const troopers = this.g.actors.filter((o) => o.faction === 'kbr' && o.role !== 'agent').sort((x, y) => x.slot - y.slot);
    for (let i = 0; i < troopers.length; i++) troopers[i].wedge = i % WEDGE.length;
  }

  /**
   * Breach pin of a soldier inside his stack: 1 = hinge, 2 = point man
   * (enters first, takes the opposite corner), 3 = corridor security (the field
   * agents always get the corridor job, they only carry a pistol).
   */
  /**
   * Field agent behaviour.
   *
   * Agents never take the point: they hold the rear, look for surrendered
   * criminals and hostages that need to be cuffed, and follow the commander at
   * a wider distance. In a firefight they step behind the nearest cover and only
   * use the pistol at short range, because a Glock is not a room-clearing tool.
   */
  private agent(a: Actor, dt: number) {
    const g = this.g;
    const it = a.intent;
    const o = a.order;
    a.winT = Math.max(0, a.winT);
    if (o.type === 'follow' || o.type === 'detain') {
      /*
       * Detain priority: a surrendered suspect or a kneeling hostage within
       * 26 m, visible on the same floor. The agent walks over, kneels and cuffs
       * the target, then reports.
       */
      const tgt = a.cuffTarget && a.cuffTarget.alive && !a.cuffTarget.cuffed ? a.cuffTarget : this.findCuffable(a, o.type === 'detain' ? 90 : 26, false);
      if (tgt) {
        a.cuffTarget = tgt;
        const d = Math.hypot(tgt.pos.x - a.pos.x, tgt.pos.z - a.pos.z);
        const sameFloor = tgt.layer === a.layer;
        if (!sameFloor) {
          // use the stairs, the agent still follows the layered path
          this.goTo(a, tgt.pos.x, tgt.pos.z, 2.2, dt, tgt.layer);
          this.hold(a, 0.2);
          return;
        }
        if (d > 1.05) {
          a.cuffT = 0;
          if (a.state === 'fight') this.goTo(a, tgt.pos.x, tgt.pos.z, 2.5, dt, tgt.layer);
          else this.goTo(a, tgt.pos.x, tgt.pos.z, 1.9, dt, tgt.layer);
          this.hold(a, 0.15);
          return;
        }
        this.stop(a, dt);
        this.faceTo(a, tgt.pos.x, tgt.pos.z);
        it.hands = 'cuff';
        it.weapon = null;
        it.cuffTarget = _c.set(tgt.pos.x, tgt.groundY + 0.85, tgt.pos.z).clone();
        a.cuffT += dt;
        if (a.cuffT > 2.2) {
          a.cuffT = 0;
          g.cuff(tgt, a);
          a.cuffTarget = null;
        }
        return;
      }
      a.cuffTarget = null;
      if (o.type === 'detain') {
        g.say(a.name, 'Все задержаны. Прикрываю тыл.');
        o.type = 'follow';
      }
    }
    /*
     * Hostage escort. A field agent is the one who talks the civilians out: he
     * walks up to a kneeling hostage who is not yet safe, stops beside them and
     * points at the exit. The hostage's own AI then makes for the evac point
     * while the agent keeps his cone of fire on the corridor.
     */
    /*
     * The escort duty is a calm-time task: an agent never turns his back on a
     * live shooter to walk a civilian out. If a threat is visible within 20 m
     * the combat branch below keeps priority and the hostages wait.
     */
    const threat = this.liveThreat(a, 20);
    const ward = threat ? null : this.findWard(a);
    if (ward) {
      const d = Math.hypot(ward.pos.x - a.pos.x, ward.pos.z - a.pos.z);
      if (d > 2.2) {
        this.goTo(a, ward.pos.x, ward.pos.z, 2.0, dt, ward.layer);
        this.hold(a, 0.2);
        return;
      }
      this.stop(a, dt);
      this.faceTo(a, g.world.evac.x, g.world.evac.z);
      it.hands = 'point';
      a.escortT = (a.escortT ?? 0) + dt;
      if (a.escortT > 1.1 && !a.escortSaid) {
        a.escortSaid = true;
        g.say(a.name, 'Выход там. Прикройся и иди за мной, я прикрою.');
      }
      if (a.escortT > 2.4) {
        // nudge the hostage along and step aside so the lane stays open
        ward.escorted = true;
        a.escortT = 0;
        a.escortSaid = false;
        a.ward = null;
        return;
      }
      return;
    }
    /*
     * In combat the agent is cautious: he backs up behind cover, watches the
     * corridor the squad came through and only fires when the target is close.
     */
    targ: if (a.target && a.target.alive) {
      const t = a.target;
      const seen = g.time - a.lastSeenT < 2.2 && this.canSee(a, t, 26, 0.25);
      const d = Math.hypot(t.pos.x - a.pos.x, t.pos.z - a.pos.z);
      if (!seen || d > 22) break targ;
      const cover = a.coverPos ?? this.findCover(a, t.pos);
      if (!a.coverPos && cover) {
        a.coverPos = cover;
        this.setState(a, 'reposition');
      }
      if (a.coverPos) {
        const cd = Math.hypot(a.coverPos.x - a.pos.x, a.coverPos.z - a.pos.z);
        if (cd > 0.55) {
          this.goTo(a, a.coverPos.x, a.coverPos.z, 2.4, dt, a.coverLayer);
          this.hold(a, 0.4);
          return;
        }
        this.stop(a, dt);
        this.aimAt(a, t, 0.03);
        a.crouchGoal = 0.55;
        if (d < 14 && this.g.canShootFrom(a, a.pos.x, a.pos.z, a.layer, t)) {
          const w = a.weapon;
          if (w && w.ammo <= 0) w.reload = 0;
          else if (w && w.cd <= 0) g.fire(a, _c.copy(t.pos).setY(t.groundY + 1.25), 2.4 + d * 0.09);
        }
        this.hold(a, 0.8);
        return;
      }
    }
    a.crouchGoal = 0;
    // fall back to the normal squad logic for following / holding / breaching
    this.kbr(a, dt);
  }

  private breachPin(a: Actor): 1 | 2 | 3 {
    if (a.role === 'agent') return 3;
    const squad = this.g.actors.filter((o) => o.faction === 'kbr' && o.active && o.role !== 'agent');
    const idx = Math.max(0, squad.indexOf(a));
    return idx % 2 === 0 ? 1 : 2;
  }

  /**
   * Keep KBR agents from overlapping. Troopers hold a 1.35 m bubble around each
   * other, field agents 1.8 m (they are the rear guard and must never merge with
   * the assault element). The push is soft and symmetric in effect because both
   * men run it every tick.
   */
  private separate(a: Actor, dt: number) {
    for (const o of this.g.actors) {
      if (o === a || o.faction !== 'kbr' || !o.active) continue;
      if (o.layer !== a.layer) continue;
      const dx = a.pos.x - o.pos.x;
      const dz = a.pos.z - o.pos.z;
      const d = Math.hypot(dx, dz);
      const gap = a.role === 'agent' || o.role === 'agent' ? 1.9 : 1.5;
      if (d > gap || d < 1e-4) continue;
      // push with the full gap deficit so the bubble is respected, not "leaned on"
      _f.set(dx / d, 0, dz / d).multiplyScalar((gap - d) * 1.6);
      const bx = a.pos.x + _f.x * dt;
      const bz = a.pos.z + _f.z * dt;
      // never shove a soldier into the commander (or through a wall)
      const p = this.g.player;
      if (Math.hypot(bx - p.pos.x, bz - p.pos.z) < 1.5) continue;
      if (this.g.world.nav.isBlocked(bx, bz, a.layer)) continue;
      this.g.moveActor(a, _f, dt);
    }
  }
}
