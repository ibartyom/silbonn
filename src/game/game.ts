import * as THREE from 'three';
import { Engine } from './engine';
import { World, FLOOR_H, EXT_T, type Entrance, type Room } from './world';
import { Physics, Ragdoll } from './physics';
import { Effects } from './effects';
import { Actor, type GameApi, type Faction, type Archetype } from './actor';
import { AI } from './ai';
import { Rig, randomLook, type HitRegion } from './rig';
import { WeaponInstance, type WeaponKind } from './weapons';
import { ui, type Seg, type Settings, type Marker } from './store';
import { Rng, clamp, damp, dampAngle, angDiff, lerp, smooth, rayBox, raySeg, pushCircle } from './util';

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const RELOAD_T = 2.3;
/** vertical tolerance for stepping onto a kerb / stair step */
const STEP_LIP = 0.34;
const CALLSIGNS = ['Альфа', 'Браво', 'Чарли', 'Дельта', 'Эхо'];
const AGENT_CALLSIGNS = ['Ковач', 'Райт'];

type Interact =
  | { type: 'talk' | 'order' | 'cuff'; actor: Actor; d: number; win?: undefined; crate?: undefined }
  | { type: 'window'; win: number; d: number; actor?: undefined; crate?: undefined }
  | { type: 'crate'; d: number; actor?: undefined; win?: undefined };

const _a = V();
const _b = V();
const _c = V();
const _hit = { t: 0, dist: 0 };
const _m4 = new THREE.Matrix4();

export class Game implements GameApi {
  engine: Engine;
  world!: World;
  phys!: Physics;
  fx!: Effects;
  ai: AI;
  holder = new THREE.Group();
  actors: Actor[] = [];
  player!: Actor;
  pw!: WeaponInstance;
  rng = new Rng(1);
  settings: Settings;
  difficulty = 1;
  time = 0;
  timeScale = 1;
  mode: 'menu' | 'intro' | 'play' | 'dialog' | 'dead' = 'menu';
  paused = false;
  noLock = false;
  playerAimDir = V(0, 0, -1);
  private raf = 0;
  private last = performance.now();
  private keys = new Set<string>();
  private mdx = 0;
  private mdy = 0;
  private lmb = false;
  /** right mouse button: hold to aim */
  private rmb = false;
  private fireBuf = 0;
  /** true while the tactical run is actually moving the commander */
  private sprintAllowed = false;
  /** KBR close-protection element */
  squad: Actor[] = [];
  /** tactical weapon crate parked next to the KBR cars */
  crate: { group: THREE.Group; pos: THREE.Vector3; opened: boolean; guns: WeaponKind[] } | null = null;
  private rain!: THREE.LineSegments;
  private rainPos!: Float32Array;
  private camPos = V(0, 1.7, 0);
  private camQuat = new THREE.Quaternion();
  private cine = { blend: 0, pos: V(), quat: new THREE.Quaternion(), fov: 60 };
  private intro = { t: 0 };
  private subT = 0;
  private hintT = 0;
  private checkT = 0;
  private ended = false;
  private failT = -1;
  private endT = -1;
  private briefed = false;
  private interact: Interact | null = null;
  private stats = { shots: 0, hits: 0, crimKilled: 0, crimArrested: 0, hostKilled: 0, hostSaved: 0, agentsLost: 0, excess: 0, friendly: 0, glass: 0, start: 0 };
  private nCrim = 0;
  private nHost = 0;
  /** frame rate of the idle/play loop, exported through a helper for tools */
  ps = {
    yaw: 0,
    pitch: 0,
    drawn: 0,
    wantDrawn: false,
    aim: 0,
    reloadT: -1,
    magDropped: false,
    down: false,
    trauma: 0,
    hitFlash: 0,
    concuss: 0,
    kickP: 0,
    kickY: 0,
    eDown: false,
    eT: 0,
    eTarget: null as Interact | null,
    cuff: null as { target: Actor; t: number } | null,
    wheelOpen: false,
    wheelAgent: null as Actor | null,
    wheelX: 0,
    wheelY: 0,
    wheelSel: -1,
    wheelItems: [] as string[],
    stepT: 0,
    deadT: 0,
    deadOffQ: new THREE.Quaternion(),
    deadOffP: V(),
    suppress: 0,
    sway: 0,
    layer: 0,
    yOff: 0,
    vy: 0,
    grounded: true,
    floor: 0,
    legHurt: 0,
    limp: 0,
    sprint: 0,
    wantRun: false,
    stamina: 1,
    runLock: 0,
    yard: null as { x: number; z: number } | null,
    loadout: false,
    loadoutSel: 0,
    crawlT: 0,
    plate: 100,
  };

  constructor(public canvas: HTMLCanvasElement) {
    this.settings = ui.get().settings;
    this.engine = new Engine(canvas, this.settings);
    this.ai = new AI(this);
    this.buildRain();
    this.bind();
    this.loadMission((Math.random() * 1e9) | 0);
    this.mode = 'menu';
    this.raf = requestAnimationFrame(this.loop);
  }

  // =============== lifecycle ===============
  dispose() {
    cancelAnimationFrame(this.raf);
    this.unbind();
    this.engine.dispose();
  }

  private buildRain() {
    const N = 1400;
    this.rainPos = new Float32Array(N * 6);
    for (let i = 0; i < N; i++) {
      const x = (Math.random() - 0.5) * 50;
      const y = Math.random() * 22;
      const z = (Math.random() - 0.5) * 50;
      this.rainPos.set([x, y, z, x - 0.05, y + 0.7, z + 0.02], i * 6);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.rainPos, 3));
    this.rain = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xc8d2e0, transparent: true, opacity: 0.32, fog: false }));
    this.rain.frustumCulled = false;
    this.engine.scene.add(this.rain);
  }

  private disposeMission() {
    if (this.world) {
      this.world.dispose();
      this.holder.removeFromParent();
      this.fx.dispose();
      for (const a of this.actors) a.weapon?.model.group.removeFromParent();
      this.pw?.model.group.removeFromParent();
      // the tactical crate belongs to the mission, not to the game instance
      this.crate?.group.removeFromParent();
      this.crate = null;
      this.squad = [];
      this.sayQueue.length = 0;
      this.sayHold = 0;
      this.sayDedup.clear();
      ui.set({ loadout: null });
    }
  }

  loadMission(seed: number) {
    this.disposeMission();
    this.settings = ui.get().settings;
    this.engine.apply(this.settings);
    this.difficulty = this.settings.difficulty;
    this.rng = new Rng(seed);
    const rng = this.rng;
    this.world = new World(this.settings, seed);
    this.engine.scene.add(this.world.group);
    this.phys = new Physics(this.world.colliders);
    this.fx = new Effects(this.engine.scene);
    this.holder = new THREE.Group();
    this.engine.scene.add(this.holder);
    this.actors = [];
    this.ended = false;
    this.failT = -1;
    this.endT = -1;
    this.briefed = false;
    this.stats = { shots: 0, hits: 0, crimKilled: 0, crimArrested: 0, hostKilled: 0, hostSaved: 0, agentsLost: 0, excess: 0, friendly: 0, glass: 0, start: 0 };
    const w = this.world;

    // player
    const pa = this.makeActor('player', 'player', w.spawn.clone(), Math.PI);
    pa.name = 'Силбон';
    pa.layer = 0;
    this.player = pa;
    this.pw = new WeaponInstance('glock');
    this.pw.model.group.visible = false;
    this.engine.scene.add(this.pw.model.group);
    pa.weapon = this.pw;
    Object.assign(this.ps, { yaw: 0, pitch: 0, drawn: 0, wantDrawn: false, aim: 0, reloadT: -1, magDropped: false, down: false, trauma: 0, hitFlash: 0, concuss: 0, kickP: 0, kickY: 0, eDown: false, cuff: null, wheelOpen: false, deadT: 0, suppress: 0, layer: 0, yOff: 0, vy: 0, grounded: true, floor: 0 });

    /*
     * Squad composition. The close-protection team is not a uniform row of
     * riflemen anymore: the KBR group is a mix of assault troopers (helmet, full
     * plate carrier, long gun) and one or two field agents (shirt, trousers,
     * tactical vest thrown over) who only carry the Glock and are scripted to
     * stay at the back, watch the rear and take care of hostages.
     */
    const n = this.settings.agents;
    const nAgents = n >= 4 ? 2 : 1;
    this.squad = [];
    for (let i = 0; i < n; i++) {
      const role: 'trooper' | 'agent' = i >= n - nAgents ? 'agent' : 'trooper';
      const side = i - (n - 1) / 2;
      const p = w.spawn.clone().add(V(side * 1.8, 0, role === 'agent' ? 4.4 : 2.6 + (i % 2) * 0.7));
      const a = this.makeActor('kbr', role === 'agent' ? 'agent' : 'kbr', p, Math.PI);
      a.name = role === 'agent' ? `Агент ${AGENT_CALLSIGNS[i - (n - nAgents)]}` : CALLSIGNS[i];
      a.slot = i;
      a.role = role;
      a.weapon = role === 'agent' ? new WeaponInstance('glock', 0x24262a) : new WeaponInstance('rifle');
      a.weapon.model.group.visible = false;
      this.engine.scene.add(a.weapon.model.group);
      this.squad.push(a);
    }
    this.buildCrate();
    // coordinator
    const c = this.makeActor('coord', 'coord', w.coordPos.clone(), 0);
    c.name = 'Координатор';
    c.yaw = c.yawGoal = Math.atan2(w.spawn.x - c.pos.x, w.spawn.z - c.pos.z);

    // balance — scales with floors, not just area
    const rooms = w.rooms.filter((r) => r.spawnable);
    const base = rooms.length * 0.42 + (w.area * w.floors) / 420;
    const k = 0.62 + 0.1 * this.settings.agents;
    this.nCrim = clamp(Math.round(base * k), 3, 13);
    this.nHost = clamp(Math.round(rooms.length * 0.26 + rng.range(0, 1.5)), 1, 7);
    const order = rng.shuffle([...rooms]);
    // seed the ground floor with the sentries, upper floors hold the rest
    const byFloor: Room[][] = [];
    for (let l = 0; l < w.floors; l++) byFloor.push(order.filter((r) => r.layer === l));
    const crimRooms: Room[] = [];
    for (let l = 0; l < w.floors; l++) {
      const pool = byFloor[l];
      if (!pool.length) continue;
      const take = Math.max(1, Math.round((this.nCrim / w.floors) * 0.85));
      crimRooms.push(...pool.slice(0, Math.min(take, pool.length)));
    }
    if (!crimRooms.length) crimRooms.push(...order.slice(0, 1));
    const arch: Archetype[] = ['fighter', 'tactician', 'unstable', 'coward'];
    for (let i = 0; i < this.nCrim; i++) {
      const r = crimRooms[i % crimRooms.length];
      const pt = w.freePoint(r, rng, 0.9) ?? r.center.clone();
      const a = this.makeActor('crim', 'crim', pt, rng.range(0, Math.PI * 2));
      a.name = `Преступник ${i + 1}`;
      a.home = r;
      a.layer = r.layer;
      a.pos.y = r.layer * FLOOR_H;
      // archetype roll: a floor usually has one aggressive anchor and one nervous wreck
      a.archetype = i === 0 ? 'fighter' : i === 1 ? 'tactician' : rng.pick(arch);
      const brave = a.archetype === 'fighter' ? 18 : a.archetype === 'coward' ? -18 : a.archetype === 'tactician' ? 8 : 0;
      a.morale = clamp([68, 84, 98][this.difficulty] + brave + rng.range(-8, 12), 10, 100);
      /*
       * Criminal armoury. Archetypes map to a characterful gun: the fighter
       * carries the old machine pistol, the tactician a modern SMG, the
       * unstable one a sawed-off that is lethal in a corridor, and the cowards
       * make do with pistols of varying quality.
       */
      const roll = rng.next();
      let kind: WeaponKind = 'glock';
      if (a.archetype === 'fighter') kind = roll < 0.45 ? 'sawed' : roll < 0.8 ? 'smg' : 'glock';
      else if (a.archetype === 'tactician') kind = roll < 0.55 ? 'smg' : roll < 0.8 ? 'carbine' : 'glock';
      else if (a.archetype === 'unstable') kind = roll < 0.6 ? 'sawed' : 'glock';
      else kind = roll < 0.5 ? 'glock' : 'heavy';
      a.weapon = new WeaponInstance(kind, 0x3a3a3c);
      a.weapon.model.group.visible = false;
      this.engine.scene.add(a.weapon.model.group);
      // every armed criminal carries a backup — some will try the false surrender
      if (a.archetype !== 'coward' || rng.chance(0.4)) {
        a.sidearm = new WeaponInstance('glock', 0x2a2b2d);
        a.sidearm.model.group.visible = false;
        this.engine.scene.add(a.sidearm.model.group);
      }
      a.falseSurrenderRoll = a.archetype === 'coward' ? 0.04 : a.archetype === 'unstable' ? 0.22 : rng.chance(0.5) ? 0.16 : 0.09;
      a.state = 'patrol';
    }
    for (let i = 0; i < this.nHost; i++) {
      const withCrims = rng.chance(0.65);
      const r = withCrims ? crimRooms[i % crimRooms.length] : order[(i + crimRooms.length) % order.length];
      const pt = w.freePoint(r, rng, 0.9) ?? r.center.clone();
      const a = this.makeActor('hostage', 'civ', pt, rng.range(0, Math.PI * 2));
      a.name = `Заложник ${i + 1}`;
      a.home = r;
      a.layer = r.layer;
      a.pos.y = r.layer * FLOOR_H;
    }
    this.refreshOutline();
    ui.set({ markers: [], prompt: null, dialog: null, wheel: null, subtitle: null, letterbox: 0, report: null });
  }

  private makeActor(faction: Faction, kind: 'player' | 'kbr' | 'agent' | 'crim' | 'civ' | 'coord', pos: THREE.Vector3, yaw: number): Actor {
    const rig = new Rig(randomLook(kind, this.rng), this.holder);
    const a = new Actor(faction, rig);
    a.pos.copy(pos);
    a.layer = Math.round(pos.y / FLOOR_H);
    a.yaw = a.yawGoal = yaw;
    rig.root.position.copy(pos);
    rig.root.rotation.y = yaw;
    rig.root.updateMatrixWorld(true);
    this.actors.push(a);
    return a;
  }

  private refreshOutline() {
    const objs: THREE.Object3D[] = [];
    for (const a of this.actors) {
      if (a.faction !== 'kbr') continue;
      objs.push(a.rig.root);
      if (a.ragdoll) objs.push(...a.rig.boneList());
      if (a.weapon) objs.push(a.weapon.model.group);
    }
    this.engine.setOutline(objs);
  }

  // =============== input ===============
  private bind() {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mouseup', this.onMouseUp);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('contextmenu', this.noCtx);
    document.addEventListener('pointerlockchange', this.onLock);
    document.addEventListener('pointerlockerror', this.onLockErr);
  }
  private unbind() {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mouseup', this.onMouseUp);
    window.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('contextmenu', this.noCtx);
    document.removeEventListener('pointerlockchange', this.onLock);
    document.removeEventListener('pointerlockerror', this.onLockErr);
  }
  private noCtx = (e: Event) => e.preventDefault();
  private onBlur = () => {
    this.keys.clear();
    this.lmb = false;
    this.rmb = false;
  };
  private get locked() {
    return document.pointerLockElement === this.canvas;
  }
  requestLock() {
    try {
      const r = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (r && typeof r.catch === 'function') r.catch(() => (this.noLock = true));
    } catch {
      this.noLock = true;
    }
  }
  private onLock = () => {
    /*
     * The equipment window deliberately releases the pointer: losing the lock
     * because the crate UI is open must not pop the pause screen behind it.
     */
    if (this.ps.loadout) return;
    if (!this.locked && !this.noLock && !this.ended && ['play', 'dialog', 'intro'].includes(this.mode) && !this.paused) {
      this.paused = true;
      this.keys.clear();
      this.lmb = false;
      this.rmb = false;
      this.ps.eDown = false;
      this.closeWheel(false);
      ui.set({ screen: 'pause' });
    }
  };
  private onLockErr = () => {
    this.noLock = true;
  };
  resume() {
    this.paused = false;
    ui.set({ screen: 'game' });
    this.requestLock();
    this.last = performance.now();
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.paused || ui.get().screen === 'menu' || ui.get().screen === 'settings') return;
    if (e.repeat) {
      if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
      return;
    }
    this.keys.add(e.code);
    const p = this.ps;
    if (p.loadout) {
      // the loadout window owns the keyboard while it is open
      if (e.code === 'KeyE' || e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        this.pickLoadout();
      } else if (e.code === 'Escape') this.closeLoadout();
      else if (e.code === 'ArrowRight' || e.code === 'KeyD') this.cycleLoadout(1);
      else if (e.code === 'ArrowLeft' || e.code === 'KeyA') this.cycleLoadout(-1);
      return;
    }
    if (e.code === 'Space' || e.code === 'Enter') {
      e.preventDefault();
      if (this.mode === 'intro') this.intro.t = Math.max(this.intro.t, 13);
      else if (this.mode === 'dialog') this.advanceDialog();
    }
    if (this.mode === 'dialog' && e.code === 'KeyE') this.advanceDialog();
    if (this.mode !== 'play' || !this.player.alive) return;
    if (e.code === 'Digit1' && !p.cuff) p.wantDrawn = !p.wantDrawn;
    /*
     * Glass melee. With no other interaction in reach, E (or Space) at an
     * intact window swings the rifle butt and shatters the pane through the
     * same code path bullets use. Space over a broken window vaults through.
     */
    if (e.code === 'KeyE' && !p.cuff) {
      p.eDown = true;
      p.eT = 0;
      p.eTarget = this.interact;
      if (!this.interact) {
        const intact = this.windowAtHand(false);
        if (intact !== null) this.breakGlassByHand(intact);
      }
    }
    if (e.code === 'Space' && !p.cuff) {
      const op = this.windowAtHand(true);
      if (op !== null) this.vaultWindow(op);
    }
  };
  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
    const p = this.ps;
    if (p.loadout) return;
    if (e.code === 'KeyE' && p.eDown) {
      p.eDown = false;
      if (p.wheelOpen) {
        const sel = p.wheelSel;
        const ag = p.wheelAgent;
        this.closeWheel(true);
        if (sel >= 0 && ag) this.issueOrder(ag, sel);
      } else if (p.eT < 0.4 && p.eTarget && this.mode === 'play') this.tap(p.eTarget);
      p.eTarget = null;
    }
  };
  private onMouseDown = (e: MouseEvent) => {
    if (e.button === 2) {
      // hold RMB to aim; while a window is open it only dismisses nothing
      if (!this.paused && ui.get().screen === 'game' && this.mode === 'play') this.rmb = true;
      return;
    }
    if (e.button !== 0) return;
    if (this.paused || ui.get().screen !== 'game') return;
    if (this.ps.loadout) return this.pickLoadout();
    if (this.mode === 'dialog') return this.advanceDialog();
    if (this.mode === 'intro') {
      this.intro.t = Math.max(this.intro.t, 13);
      return;
    }
    if (!this.locked && !this.noLock) this.requestLock();
    this.lmb = true;
    this.fireBuf = 0.25;
    if (this.ps.wheelOpen && this.ps.wheelSel >= 0 && this.ps.wheelAgent) {
      const sel = this.ps.wheelSel;
      const ag = this.ps.wheelAgent;
      this.closeWheel(true);
      this.ps.eDown = false;
      this.issueOrder(ag, sel);
    }
  };
  private onMouseUp = (e: MouseEvent) => {
    if (e.button === 0) this.lmb = false;
    if (e.button === 2) this.rmb = false;
  };
  private onMouseMove = (e: MouseEvent) => {
    if (this.paused) return;
    if (this.locked || this.noLock) {
      this.mdx += e.movementX;
      this.mdy += e.movementY;
    }
  };

  // =============== main loop ===============
  /** longest frame the simulation may integrate, in seconds */
  private static readonly DT_MAX = 0.05;
  /** frames slower than this are counted as hitches for the diagnostics line */
  hitchT = 0;
  maxFrameMs = 0;
  private loop = (now: number) => {
    this.raf = requestAnimationFrame(this.loop);
    /*
     * The clock guard has to survive a tab switch, a debugger breakpoint or a
     * slow GC pause: a huge delta would fling the physics accumulator, the
     * camera smoothing and every damp() into overshoot in a single step. The
     * delta is therefore hard-clamped here, not only in update().
     */
    const raw = (now - this.last) / 1000;
    const dtReal = clamp(Number.isFinite(raw) ? raw : 0, 0, Game.DT_MAX);
    this.last = now;
    if (raw > 0.12) this.hitchT = Math.min(3, this.hitchT + 1);
    if (dtReal > this.maxFrameMs / 1000) this.maxFrameMs = dtReal * 1000;
    ui.beginFrame();
    try {
      if (!this.paused) this.update(dtReal);
    } catch (err) {
      /*
       * A single bad tick (a NaN in a ragdoll, a missing prop) must never kill
       * the render loop: the exception is contained, counted and the
       * simulation is repaired on the next frame instead of leaving the player
       * with a frozen image.
       */
      this.frameErrors = Math.min(999, this.frameErrors + 1);
      if (this.frameErrors <= 3) console.error('[silbonn] update failed', err);
      this.recover();
    }
    this.engine.render(this.time);
    ui.endFrame();
  };
  /** diagnostics collected by the headless self-check */
  frameErrors = 0;

  /**
   * Restore a sane simulation state after a failed tick: every actor keeps its
   * finite position, transient control state is released and the solver
   * accumulator is dropped so the next step starts from zero.
   */
  private recover() {
    for (const a of this.actors) {
      if (!Number.isFinite(a.pos.x) || !Number.isFinite(a.pos.y) || !Number.isFinite(a.pos.z)) {
        a.pos.copy(this.world.spawn);
        a.pos.y = 0;
        a.layer = 0;
        a.yOff = 0;
        a.vel.set(0, 0, 0);
      }
    }
    this.ps.concuss = 0;
    this.ps.trauma = 0;
    this.ps.suppress = 0;
    this.sayQueue.length = 0;
  }

  private update(dtReal: number) {
    this.time += dtReal;
    const p = this.ps;
    this.timeScale = damp(this.timeScale, p.wheelOpen ? 0.15 : 1, 8, dtReal);
    const dt = dtReal * this.timeScale;
    if (this.mode === 'intro') this.updateIntro(dtReal);
    this.updatePlayer(dt, dtReal);
    for (const a of this.actors) if (a !== this.player && a.active) this.ai.update(a, dt);
    this.updateActors(dt);
    this.phys.step(dt);
    this.fx.update(dt);
    this.world.update(this.time, this.mode === 'play' || this.mode === 'dead' ? this.player.pos : this.mode === 'menu' ? this.world.menuFocus : this.camPos);
    this.updateCamera(dt, dtReal);
    this.rain.visible = this.mode === 'menu';
    if (this.rain.visible) this.updateRain(dtReal);
    if (this.mode === 'play' || this.mode === 'dialog' || this.mode === 'dead') this.updateRules(dt, dtReal);
    this.updateHud(dtReal);
    this.mdx = 0;
    this.mdy = 0;
    this.fireBuf = Math.max(0, this.fireBuf - dtReal);
    if (!this.lmb) this.fireBuf = Math.max(0, this.fireBuf);
  }

  private updateRain(dt: number) {
    const cam = this.engine.camera.position;
    this.rain.position.set(cam.x, 0, cam.z);
    const a = this.rainPos;
    for (let i = 0; i < a.length; i += 6) {
      const fall = 30 * dt;
      a[i + 1] -= fall;
      a[i + 4] -= fall;
      if (a[i + 1] < 0) {
        const x = (Math.random() - 0.5) * 50;
        const z = (Math.random() - 0.5) * 50;
        a[i] = x;
        a[i + 3] = x - 0.05;
        a[i + 2] = z;
        a[i + 5] = z + 0.02;
        a[i + 1] = 20 + Math.random() * 4;
        a[i + 4] = a[i + 1] + 0.7;
      }
    }
    (this.rain.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  // =============== mission flow ===============
  startMission() {
    this.requestLock();
    ui.set({ black: 1, screen: 'game', report: null });
    this.paused = false;
    setTimeout(() => {
      try {
        this.loadMission((Math.random() * 1e9) | 0);
        this.mode = 'intro';
        this.intro.t = 0;
        this.timeScale = 1;
        this.stats.start = this.time;
        this.engine.fx.fade.value = 0;
        this.last = performance.now();
        ui.set({ black: 0, skipHint: true, letterbox: 0 });
      } catch (err) {
        // a generator failure must fall back to a menu, never to a dead screen
        console.error('[silbonn] mission build failed', err);
        this.toMenu();
      }
    }, 80);
  }

  toMenu() {
    if (document.pointerLockElement) document.exitPointerLock();
    ui.set({ black: 1 });
    setTimeout(() => {
      try {
        this.loadMission((Math.random() * 1e9) | 0);
      } catch (err) {
        console.error('[silbonn] menu world build failed', err);
      }
      this.mode = 'menu';
      this.paused = false;
      this.engine.fx.fade.value = 0;
      this.last = performance.now();
      ui.set({ screen: 'menu', black: 0, report: null, prompt: null, crosshair: false, hint: false, skipHint: false });
    }, 400);
  }

  private updateIntro(dtReal: number) {
    const it = this.intro;
    it.t += dtReal;
    const w = this.world;
    const T = 13;
    const tr = 2.4;
    const u = smooth(Math.min(1, it.t / T));
    const th = u * Math.PI * 2 * 0.94;
    const rx = w.hx + 17;
    const rz = w.hz + 17;
    const h = 8 + 3.5 * Math.sin(u * Math.PI * 2) + 2;
    this.cine.pos.set(Math.sin(th) * rx, h, Math.cos(th) * rz + 4);
    _m4.lookAt(this.cine.pos, _a.set(0, 2.2, 0), V(0, 1, 0));
    this.cine.quat.setFromRotationMatrix(_m4);
    this.cine.fov = 52;
    this.cine.blend = it.t < T ? 1 : 1 - smooth((it.t - T) / tr);
    const lb = it.t < T + 0.5 ? Math.min(1, it.t / 1.2) : 1 - smooth((it.t - T - 0.5) / 1.8);
    ui.set({ letterbox: lb, skipHint: it.t < T });
    if (it.t >= T + tr) {
      this.mode = 'play';
      this.cine.blend = 0;
      ui.set({ letterbox: 0, skipHint: false, hint: true });
      this.hintT = 16;
    }
  }

  private startDialog(c: Actor) {
    this.mode = 'dialog';
    this.ps.wantDrawn = false;
    const w = this.world;
    const crim = this.nCrim;
    const host = this.nHost + (Math.random() < 0.5 ? 1 : 0);
    const n = w.entrances.length;
    const ids = w.entrances.map((e) => `Вход ${e.id}`);
    const S = (t: string, b = false): Seg => ({ t, b });
    const size = ['небольшое', 'среднее', 'крупное'][this.settings.size];
    const pages: Seg[][] = [
      [S('Силбон, ситуация следующая. Внутри зафиксировано '), S('вооружённое ограбление с захватом заложников', true), S('. По предварительным данным, внутри '), S(`${crim} ${plural(crim, 'преступник', 'преступника', 'преступников')}`, true), S(' и около '), S(`${host} ${plural(host, 'гражданский', 'гражданских', 'гражданских')}`, true), S('.')],
      [S(`Здание — «${w.buildingName.toLowerCase()}», ${size}, около `), S(`${Math.round(w.area)} м²`, true), S(', '), S(`${w.roomCount} помещений`, true), S('. Здание имеет '), S(`${n} ${plural(n, 'вход', 'входа', 'входов')}`, true), S(': '), S(ids.join(', '), true), S('. Входы отмечены маркерами.')],
      [S('С тобой '), S(`${this.settings.agents} ${plural(this.settings.agents, 'боец', 'бойца', 'бойцов')}`, true), S('. Подойди к бойцу и '), S('удерживай E', true), S(' — откроется круг приказов. Сдавшихся и заложников — '), S('задерживать', true), S(' клавишей '), S('E', true), S('.')],
      [S('Огонь по заложникам '), S('недопустим', true), S(' — это провалит операцию. Оружие — '), S('1', true), S(', прицел — '), S('ПКМ', true), S(', бег — '), S('Shift', true), S('. У ящика у машин тебя ждёт снаряжение. Работаем, Силбон. Удачи.')],
    ];
    ui.set({ dialog: { pages, index: 0 }, letterbox: 1, prompt: null, hint: false });
    void c;
  }
  private advanceDialog() {
    const d = ui.get().dialog;
    // no dialog in the store means the state machine fell out of sync: resync
    if (!d) {
      if (this.mode === 'dialog') this.endDialog();
      return;
    }
    if (d.index + 1 >= d.pages.length) this.endDialog();
    else ui.set({ dialog: { ...d, index: d.index + 1 } });
  }

  /** single exit point of the briefing: restores control no matter what */
  private endDialog() {
    this.mode = 'play';
    this.briefed = true;
    this.ps.eDown = false;
    this.ps.eTarget = null;
    this.last = performance.now();
    ui.set({ dialog: null, letterbox: 0 });
  }

  // =============== interaction ===============
  private computeInteract(): Interact | null {
    const p = this.player;
    let best: Interact | null = null;
    const fx = Math.sin(p.yaw);
    const fz = Math.cos(p.yaw);
    // broken window within arm's reach: E (or Space) vaults through it
    for (const op of this.world.openings) {
      if (op.layer !== p.layer) continue;
      const d = Math.hypot(op.x - p.pos.x, op.z - p.pos.z);
      if (d > 1.9) continue;
      const vx = op.alongX ? 0 : Math.sign(op.x - p.pos.x);
      const vz = op.alongX ? Math.sign(op.z - p.pos.z) : 0;
      if (d > 0.05 && (vx * fx + vz * fz) / 1 < 0.25) continue;
      if (!best || d < best.d) best = { type: 'window', win: op.win, d };
    }
    // the tactical crate near the KBR cars
    if (this.crate && !this.crate.opened) {
      const d = Math.hypot(this.crate.pos.x - p.pos.x, this.crate.pos.z - p.pos.z);
      if (d < 2.2 && (!best || d < best.d)) best = { type: 'crate', d };
    }
    for (const a of this.actors) {
      if (a === p || !a.alive) continue;
      let type: Interact['type'] | null = null;
      if (a.faction === 'coord') type = 'talk';
      else if (a.faction === 'kbr') type = 'order';
      else if ((a.faction === 'crim' && (a.surrendered || a.downed) && !a.cuffed) || (a.faction === 'hostage' && !a.cuffed)) type = 'cuff';
      if (!type) continue;
      const dx = a.pos.x - p.pos.x;
      const dz = a.pos.z - p.pos.z;
      const d = Math.hypot(dx, dz);
      if (Math.abs(a.groundY - p.groundY) > 1.4) continue;
      if (d > 2.5 || d < 0.01) continue;
      if ((dx * fx + dz * fz) / d < 0.45) continue;
      if (!best || d < best.d) best = { type, actor: a, d };
    }
    return best;
  }

  private tap(t: Interact) {
    if (t.type === 'talk') this.startDialog(t.actor);
    else if (t.type === 'cuff') {
      this.ps.cuff = { target: t.actor, t: 0 };
      this.ps.wantDrawn = this.ps.wantDrawn && false;
    } else if (t.type === 'order') this.openWheel(t.actor);
    else if (t.type === 'window') this.vaultWindow(t.win);
    else if (t.type === 'crate') this.openLoadout();
  }

  /**
   * Vault through a broken window.
   *
   * The body is moved to the far side of the wall in one short hop: a lateral
   * push in the facing direction plus a short arc over the sill. The camera
   * keeps its yaw, so the player lands facing the same way he climbed in.
   */
  private vaultWindow(id: number) {
    const op = this.world.openings.find((o) => o.win === id);
    const a = this.player;
    if (!op || a.crouch > 0.5 || !a.alive) return;
    const p = this.ps;
    const dirX = op.alongX ? 0 : Math.sign(op.x - a.pos.x);
    const dirZ = op.alongX ? Math.sign(op.z - a.pos.z) : 0;
    if (!dirX && !dirZ) return;
    // keep the line of sight: the camera turns to face the hop
    p.yaw = Math.atan2(-dirX, -dirZ);
    const dist = 1.05 + EXT_T;
    a.pos.set(op.x + dirX * dist, 0, op.z + dirZ * dist);
    const surf = this.world.surfaceAt(a.pos.x, a.pos.z, op.layer * FLOOR_H + 0.6);
    a.pos.y = surf.y;
    a.vel.set(0, 0, 0);
    a.layer = op.layer;
    a.yOff = 0;
    p.trauma = Math.min(1, p.trauma + 0.12);
    this.noise(a.pos, 9, a);
  }

  private openWheel(agent: Actor) {
    const p = this.ps;
    p.wheelOpen = true;
    p.wheelAgent = agent;
    p.wheelX = p.wheelY = 0;
    p.wheelSel = -1;
    const w = this.world;
    const floorNo = this.player.layer + 1;
    /*
     * Window assault entry. It only appears when a shattered ground-floor pane
     * is within reach of the commander: the squad can then enter the building
     * through the hole instead of walking to a door.
     */
    const winOffer = this.nearWindow();
    p.wheelItems = [
      'Следовать за мной',
      'Ждать на позиции',
      ...w.entrances.map((e) => `Выдвинуться ко входу ${e.id}`),
      'Штурмовать и зачистить комнату',
      'Задержать / вывести заложника',
      `Зачистить этаж ${floorNo}`,
      this.player.layer + 1 < w.floors ? `Подняться на этаж ${floorNo + 1}` : 'Осмотреть крышу',
      'Держать сектор / лестницу',
      winOffer !== null ? 'Войти в окно и зачистить' : 'Собраться у двери — готовность к штурму',
    ];
    ui.set({ wheel: { items: p.wheelItems, sel: -1 }, prompt: null });
  }
  private closeWheel(_confirm: boolean) {
    const p = this.ps;
    if (!p.wheelOpen) return;
    p.wheelOpen = false;
    p.wheelAgent = null;
    ui.set({ wheel: null });
  }

  /** nearest uncleared room; prefers the player's own floor, then the floor above */
  private pickRoom(maxLayer = 99): Room | null {
    const w = this.world;
    const p = this.player;
    const inside = Math.abs(p.pos.x) < w.hx && Math.abs(p.pos.z) < w.hz;
    const ref = V();
    let refLayer = p.layer;
    if (inside) ref.set(p.pos.x + Math.sin(p.yaw) * 5, 0, p.pos.z + Math.cos(p.yaw) * 5);
    else {
      let bd = 1e9;
      for (const e of w.entrances) {
        const d = Math.hypot(e.door.x - p.pos.x, e.door.z - p.pos.z);
        if (d < bd) {
          bd = d;
          ref.copy(e.inn);
          refLayer = 0;
        }
      }
    }
    let best: Room | null = null;
    let bd = 1e9;
    for (const r of w.rooms) {
      if (r.type === 'corridor' || r.type === 'stair' || r.cleared) continue;
      if (r.layer > maxLayer) continue;
      const floorPenalty = Math.abs(r.layer - refLayer) * 14;
      const d = Math.hypot(r.center.x - ref.x, r.center.z - ref.z) + floorPenalty;
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best;
  }

  private issueOrder(a: Actor, idx: number) {
    const w = this.world;
    const nE = w.entrances.length;
    const o = a.order;
    a.nodT = 0.7;
    a.cuffTarget = null;
    a.cuffT = 0;
    a.stateT = 0;
    a.done = false;
    o.layer = a.layer;
    if (idx === 0) {
      o.type = 'follow';
      this.say(a.name, 'Есть, иду за вами.');
    } else if (idx === 1) {
      o.type = 'hold';
      o.holdPos.copy(a.pos);
      o.holdYaw = a.yaw;
      o.layer = a.layer;
      this.say(a.name, 'Принял. Жду на позиции.');
    } else if (idx < 2 + nE) {
      const e: Entrance = w.entrances[idx - 2];
      o.type = 'move';
      o.ent = e;
      o.layer = 0;
      this.say(a.name, `Выдвигаюсь ко входу ${e.id}.`);
    } else if (idx === 2 + nE) {
      const r = this.pickRoom();
      if (!r) {
        this.say(a.name, 'Все помещения уже зачищены.');
        return;
      }
      o.type = 'clear';
      o.room = r;
      o.wpI = 0;
      o.layer = r.layer;
      this.say(a.name, r.layer === a.layer ? 'Штурмую и зачищаю помещение.' : `Выдвигаюсь на этаж ${r.layer + 1}, штурмую помещение.`);
    } else if (idx === 3 + nE) {
      o.type = 'detain';
      this.say(a.name, 'Задерживаю подозреваемого.');
    } else if (idx === 4 + nE) {
      const l = this.player.layer;
      const hasRooms = w.roomsOn(l).some((r) => !r.cleared);
      if (!hasRooms) {
        this.say(a.name, `Этаж ${l + 1} уже чист.`);
        return;
      }
      o.type = 'floor';
      o.wpI = 0;
      o.layer = l;
      this.say(a.name, `Зачищаю этаж ${l + 1}.`);
    } else if (idx === 5 + nE) {
      const next = this.player.layer + 1;
      const core = w.stairUp(this.player.layer);
      if (next >= w.floors || !core) {
        o.type = 'floor';
        o.wpI = 0;
        o.layer = w.floors - 1;
        this.say(a.name, w.floors > 1 ? 'Выше этажей нет. Работаю по верхнему.' : 'Здание одноэтажное. Зачищаю этаж.');
        return;
      }
      o.type = 'up';
      o.stair = w.nav.stairs.indexOf(core);
      o.layer = next;
      o.wpI = 0;
      this.say(a.name, `Поднимаюсь на этаж ${next + 1}.`);
    } else if (idx === 6 + nE) {
      // hold the stair mouth of the nearest core on this floor
      const cores = w.nav.stairs.filter((c) => c.from === a.layer || c.to === a.layer);
      let core = cores[0] ?? null;
      let bd = 1e9;
      for (const c of cores) {
        const foot = w.stairFoot(c);
        const d = Math.hypot(foot.x - a.pos.x, foot.z - a.pos.z);
        if (d < bd) {
          bd = d;
          core = c;
        }
      }
      if (!core) {
        o.type = 'hold';
        o.holdPos.copy(a.pos);
        o.holdYaw = a.yaw;
        o.layer = a.layer;
        this.say(a.name, 'Лестниц нет. Держу сектор здесь.');
        return;
      }
      o.type = 'guard';
      o.stair = w.nav.stairs.indexOf(core);
      o.layer = a.layer;
      this.say(a.name, 'Держу лестницу. Сектор перекрыт.');
    } else {
      const win = this.nearWindow();
      if (win !== null) {
        o.type = 'move';
        o.win = win;
        o.ent = undefined;
        o.layer = 0;
        o.wpI = 0;
        this.say(a.name, 'Иду в окно, зачищаю.');
      } else {
        o.type = 'stack';
        o.ent = w.entrances[0];
        o.layer = 0;
        this.say(a.name, 'Собираюсь у двери. Готов к штурму.');
      }
    }
  }

  /**
   * Best shattered ground-floor pane for a window assault, measured from the
   * commander and from the squad: only panes close to the squad make sense,
   * otherwise the men would walk further than to the front door.
   */
  private nearWindow(): number | null {
    const p = this.player;
    let best: number | null = null;
    let bd = 26;
    for (const op of this.world.openings) {
      if (op.layer !== 0) continue;
      const d = Math.hypot(op.x - p.pos.x, op.z - p.pos.z);
      if (d < bd) {
        bd = d;
        best = op.win;
      }
    }
    return best;
  }

  // =============== tactical crate & loadout ===============
  /**
   * The equipment crate.
   *
   * A hard case with a stencilled lid sits behind the KBR cars. Its contents
   * are rolled per mission: three or four guns out of the shipment pool (SMG,
   * carbine, shotgun, heavy pistol), each with its own recoil and punch. The
   * case has a soft hover glow so it reads as usable from a distance.
   */
  private buildCrate() {
    const w = this.world;
    const base = w.spawn.clone();
    const pos = new THREE.Vector3(base.x + 3.4, 0.0, base.z - 1.2);
    const g = new THREE.Group();
    g.position.copy(pos);
    const shell = new THREE.MeshStandardMaterial({ color: 0x2c3226, roughness: 0.72, metalness: 0.12, emissive: new THREE.Color(0x1a2a12), emissiveIntensity: 0.25 });
    const trim = new THREE.MeshStandardMaterial({ color: 0x1a1d18, roughness: 0.55, metalness: 0.4 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.42, 0.72), shell);
    body.position.y = 0.21;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);
    const lid = new THREE.Mesh(new THREE.BoxGeometry(1.54, 0.12, 0.76), trim);
    lid.position.y = 0.47;
    lid.castShadow = true;
    g.add(lid);
    for (const sx of [-0.66, 0.66]) {
      const corner = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.5, 0.78), trim);
      corner.position.set(sx, 0.24, 0);
      g.add(corner);
    }
    // stencil plate (a bright rectangle reads as a label at gameplay distance)
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.2), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xd7b455).multiplyScalar(0.4) }));
    plate.position.set(0, 0.22, 0.37);
    g.add(plate);
    const glow = new THREE.PointLight(0xffd27a, 0.0, 3.2, 2);
    glow.position.set(0, 0.62, 0);
    g.add(glow);
    this.engine.scene.add(g);
    /*
     * Shipment roll: the pool is shuffled and the first three or four guns are
     * taken. The player always has his Glock, so the crate never leaves him
     * unarmed - it only offers a stronger primary.
     */
    const pool: WeaponKind[] = ['smg', 'carbine', 'shotgun', 'heavy'];
    const guns = this.rng.shuffle(pool).slice(0, this.rng.int(3, 4));
    this.crate = { group: g, pos, opened: false, guns };
    (g as unknown as { glow: THREE.PointLight }).glow = glow;
  }

  /** hover feedback for the crate, called from updateHud */
  private tintCrate(hover: boolean) {
    const c = this.crate;
    if (!c) return;
    const glow = (c.group as unknown as { glow?: THREE.PointLight }).glow;
    if (glow) glow.intensity = hover ? 1.6 + Math.sin(this.time * 5) * 0.4 : 0.35;
    const body = c.group.children[0] as THREE.Mesh;
    const m = body.material as THREE.MeshStandardMaterial;
    m.emissiveIntensity = hover ? 0.85 : 0.25;
  }

  /** calm equipment window, styled like the pause menu */
  private openLoadout() {
    const c = this.crate;
    if (!c || c.opened) return;
    const p = this.ps;
    p.loadout = true;
    p.loadoutSel = 0;
    p.wantDrawn = false;
    this.rmb = false;
    this.lmb = false;
    if (document.pointerLockElement) document.exitPointerLock();
    /*
     * The equipment window is calm: the commander does not fight while it is
     * open, but the world keeps running. Only the window's own flag gates his
     * input, so a pointer-lock hiccup can never strand the player in a frozen
     * "dialog-like" state - the old class of hang this patch is about.
     */
    ui.set({
      loadout: {
        guns: c.guns.map((k) => {
          const def = this.gunStats(k);
          return { kind: k, title: def.title, power: def.power, rate: def.rate, control: def.control, ammo: def.ammo, note: def.note };
        }),
        sel: 0,
        current: 'Glock-17',
      },
      prompt: null,
    });
  }

  /** presentation numbers for a weapon kind (UI bars only) */
  private gunStats(k: WeaponKind) {
    switch (k) {
      case 'smg':
        return { title: 'ПП «Вихрь»', power: 0.55, rate: 0.95, control: 0.7, ammo: 32, note: 'Высокий темп, слабый патрон. Хорош в коридорах.' };
      case 'carbine':
        return { title: 'Карабин 5.56', power: 0.9, rate: 0.72, control: 0.62, ammo: 20, note: 'Точный и пробивной, ощутимая отдача.' };
      case 'shotgun':
        return { title: 'Дробовик 12к', power: 1, rate: 0.3, control: 0.45, ammo: 6, note: 'В упор смертелен, дальше — нет. Громкий.' };
      case 'heavy':
        return { title: 'Тяжёлый пистолет .45', power: 0.8, rate: 0.5, control: 0.5, ammo: 12, note: 'Дуэльный пистолет: два попадания кладут человека.' };
      default:
        return { title: 'Glock-17', power: 0.45, rate: 0.65, control: 0.85, ammo: 17, note: 'Служебный, всегда с собой.' };
    }
  }

  private cycleLoadout(d: number) {
    const c = this.crate;
    const ld = ui.get().loadout;
    if (!c || !ld) return;
    const sel = (ld.sel + d + ld.guns.length) % ld.guns.length;
    this.ps.loadoutSel = sel;
    ui.set({ loadout: { ...ld, sel } });
  }

  private closeLoadout() {
    this.ps.loadout = false;
    this.ps.loadoutSel = 0;
    // the window released the pointer lock; without it the game would sit
    // with a visible cursor and no mouse look after the equipment screen
    this.last = performance.now();
    ui.set({ loadout: null, prompt: null, crosshair: false });
    if (!this.paused && ui.get().screen === 'game' && !document.pointerLockElement) this.requestLock();
  }

  private pickLoadout() {
    const c = this.crate;
    const ld = ui.get().loadout;
    if (!c || !ld) return;
    const kind = c.guns[Math.max(0, Math.min(c.guns.length - 1, ld.sel))];
    this.equipPrimary(kind);
    c.opened = true;
    // the crate visibly opens: the lid tips back and the glow dies
    const lid = c.group.children[1];
    lid.rotation.x = -0.85;
    lid.position.z = -0.3;
    lid.position.y = 0.58;
    this.closeLoadout();
    this.say('Силбон', `Взял ${this.gunStats(kind).title}.`);
    ui.set({ prompt: null, loadout: null });
  }

  /**
   * Swap the primary. The old model is unhooked from the scene and the new
   * instance takes over the hands, the ammo and the reload state.
   */
  private equipPrimary(kind: WeaponKind) {
    const p = this.ps;
    const old = this.pw;
    const next = new WeaponInstance(kind);
    next.model.group.visible = old.model.group.visible;
    this.engine.scene.add(next.model.group);
    old.model.group.removeFromParent();
    this.pw = next;
    this.player.weapon = next;
    p.reloadT = -1;
    p.magDropped = false;
    p.drawn = 0;
    p.wantDrawn = true;
    // the crate swap is calm but the hands need a beat to come up again
    p.kickP = 0;
  }

  /**
   * Nearest window the player could touch right now.
   * `broken` selects shattered apertures (vault) or intact panes (melee).
   */
  private windowAtHand(broken: boolean): number | null {
    const a = this.player;
    const p = this.ps;
    const fx = Math.sin(p.yaw);
    const fz = Math.cos(p.yaw);
    let best: number | null = null;
    let bd = 2.0;
    if (broken) {
      for (const op of this.world.openings) {
        if (op.layer !== a.layer) continue;
        const d = Math.hypot(op.x - a.pos.x, op.z - a.pos.z);
        if (d > bd || d < 0.2) continue;
        // must be roughly in front of the commander
        const vx = (op.x - a.pos.x) / d;
        const vz = (op.z - a.pos.z) / d;
        if (vx * fx + vz * fz < 0.35) continue;
        best = op.win;
        bd = d;
      }
      return best;
    }
    for (const w of this.world.windows) {
      if (w.broken || w.layer !== a.layer) continue;
      const d = Math.hypot(w.x - a.pos.x, w.z - a.pos.z);
      if (d > bd || d < 0.2) continue;
      const vx = (w.x - a.pos.x) / d;
      const vz = (w.z - a.pos.z) / d;
      if (vx * fx + vz * fz < 0.35) continue;
      // window band must overlap the chest of the player
      const chest = a.groundY + 1.3;
      if (chest < w.y - w.h / 2 - 0.4 || chest > w.y + w.h / 2 + 0.4) continue;
      best = w.id;
      bd = d;
    }
    return best;
  }

  /** melee swing that shatters a whole pane */
  private breakGlassByHand(id: number) {
    const win = this.world.windows[id];
    if (!win || win.broken) return;
    const a = this.player;
    const at = new THREE.Vector3(win.x, win.y, win.z);
    const n = new THREE.Vector3(a.pos.x - win.x, 0.15, a.pos.z - win.z).normalize();
    this.shatterWindow(id, at, n, 'melee', a);
    this.ps.kickP += 0.05;
    this.ps.trauma = Math.min(1, this.ps.trauma + 0.18);
  }

  /**
   * Shatter a pane: world bookkeeping + the audiovisual burst and the alarm the
   * noise raises. Melee, shoulder checks and bullets all funnel through here.
   */
  shatterWindow(id: number, at: THREE.Vector3, normal: THREE.Vector3, cause: 'bullet' | 'melee', who: Actor | null) {
    const win = this.world.breakWindow(id);
    if (!win) return;
    /*
     * Shards: a fan of glass debris and a short glittering spray. The effects
     * pool is instanced, so a window costs a couple of dozens of particles and
     * nothing else.
     */
    const inward = normal.clone().multiplyScalar(-1);
    this.fx.dust(at, inward, 10);
    this.fx.sparks(at, inward, 14);
    // debris cone: shards fly mostly along the impact direction, falling down
    for (let i = 0; i < 10; i++) {
      const p = at.clone().addScaledVector(inward, 0.1 + Math.random() * 0.5);
      p.x += (Math.random() - 0.5) * win.w * 0.8;
      p.y += (Math.random() - 0.5) * win.h * 0.6;
      p.y = Math.max(p.y, win.y - win.h / 2 + 0.05);
      this.fx.casing(p, inward, V(0, 1, 0));
    }
    // the crack carries: half the noise radius of a gunshot
    const loud = cause === 'bullet' ? 38 : 26;
    this.noise(_c.set(win.x, win.y, win.z), loud, who);
    this.stats.glass++;
  }

  // =============== player ===============
  /**
   * Keyboard layout that matches the brief:
   *  - RMB hold  = aim (replaces the old Shift aim)
   *  - Shift     = tactical run: a measured jog with camera sway, stamina
   *                drain, no shooting while running and a hard block on a
   *                wounded leg
   */
  private updatePlayer(dt: number, dtReal: number) {
    const p = this.ps;
    const a = this.player;
    const pw = this.pw;
    const play = this.mode === 'play';
    const alive = a.alive;
    const k = this.keys;
    const vit = clamp(a.vitality / 100, 0, 1);
    const inputOK = play && alive && !p.cuff && !p.down;

    if (!alive || this.mode === 'dead') {
      this.mdx = this.mdy = 0;
      return;
    }
    if (p.down) {
      // crawling is possible, walking is not: the body drags itself slowly
      this.sprintAllowed = false;
    }
    // look
    if (play && alive && !p.cuff && !p.wheelOpen) {
      const aimSens = p.aim > 0.5 ? 0.72 : 1;
      const runSens = p.sprint > 0.4 ? 1.08 : 1;
      const sens = 0.0022 * this.settings.sensitivity * aimSens * runSens;
      p.yaw -= this.mdx * sens;
      p.pitch = clamp(p.pitch - this.mdy * sens, -1.45, 1.4);
    }
    if (p.wheelOpen) {
      p.wheelX += this.mdx;
      p.wheelY += this.mdy;
      const l = Math.hypot(p.wheelX, p.wheelY);
      if (l > 130) {
        p.wheelX *= 130 / l;
        p.wheelY *= 130 / l;
      }
      let sel = -1;
      if (l > 28) {
        const n = p.wheelItems.length;
        let ang = Math.atan2(p.wheelX, -p.wheelY);
        if (ang < 0) ang += Math.PI * 2;
        sel = Math.round(ang / ((Math.PI * 2) / n)) % n;
      }
      if (sel !== p.wheelSel) {
        p.wheelSel = sel;
        ui.set({ wheel: { items: p.wheelItems, sel } });
      }
    }
    // interact
    this.interact = play && !p.cuff && !p.down ? this.computeInteract() : null;
    if (p.eDown) {
      p.eT += dtReal;
      if (p.eT >= 0.4 && !p.wheelOpen && p.eTarget && p.eTarget.type === 'order') this.openWheel(p.eTarget.actor);
    }
    // wish
    const wish = V();
    if (inputOK && !p.wheelOpen) {
      const fx = -Math.sin(p.yaw);
      const fz = -Math.cos(p.yaw);
      const rx = Math.cos(p.yaw);
      const rz = -Math.sin(p.yaw);
      if (k.has('KeyW')) wish.x += fx, (wish.z += fz);
      if (k.has('KeyS')) wish.x -= fx, (wish.z -= fz);
      if (k.has('KeyD')) wish.x += rx, (wish.z += rz);
      if (k.has('KeyA')) wish.x -= rx, (wish.z -= rz);
    }
    const crouchKey = k.has('KeyC') || k.has('ControlLeft') || k.has('ControlRight');
    a.crouchGoal = crouchKey && inputOK ? 1 : 0;
    a.crouch = damp(a.crouch, a.crouchGoal, 9, dt);

    /*
     * Tactical run. Shift only produces a jog: 1.55x the walk, capped by
     * stamina, disabled while aiming, reloading, crouched, downed or with a
     * wounded leg. Stamina regenerates whenever the commander is not running.
     */
    const runHeld = (k.has('ShiftLeft') || k.has('ShiftRight')) && inputOK && !p.wheelOpen;
    const legOK = p.legHurt === 0;
    const canRun = runHeld && wish.lengthSq() > 0 && p.aim < 0.4 && p.reloadT < 0 && a.crouch < 0.5 && legOK && p.stamina > 0.08;
    this.sprintAllowed = canRun;
    if (canRun) {
      p.stamina = Math.max(0, p.stamina - dt * 0.115);
      p.sprint = damp(p.sprint, 1, 7, dt);
    } else {
      p.stamina = Math.min(1, p.stamina + dt * (runHeld ? 0.05 : 0.16));
      p.sprint = damp(p.sprint, 0, 9, dt);
      if (p.stamina <= 0.02) p.runLock = 1.2;
      if (p.runLock > 0) {
        p.runLock -= dt;
        p.stamina = Math.max(0, p.stamina);
      }
    }

    let speed = lerp(2.4, 1.2, a.crouch);
    speed *= 1 + p.sprint * 0.55;
    speed *= 1 - 0.35 * p.aim;
    speed *= 0.5 + 0.5 * vit;
    speed *= 1 - p.limp * 0.3;
    if (p.down) speed = 0.7;
    if (wish.lengthSq() > 0) wish.normalize().multiplyScalar(speed);
    this.moveActor(a, wish, dt);
    a.yaw = a.yawGoal = p.yaw + Math.PI;
    // footsteps -> noise (a jog is louder)
    const sp = Math.hypot(a.vel.x, a.vel.z);
    if (sp > 0.8) {
      p.stepT -= dt;
      if (p.stepT <= 0) {
        p.stepT = p.sprint > 0.4 ? 0.38 : 0.55;
        this.noise(a.pos, a.crouch > 0.5 ? 3.5 : p.sprint > 0.5 ? 13 : 8, a);
      }
    }
    // weapon state
    if (this.mode !== 'play') p.wantDrawn = false;
    p.drawn = clamp(p.drawn + (p.wantDrawn && !p.cuff ? 1 : -1) * dt * 3.2, 0, 1);
    const wantShoot = (this.lmb || this.fireBuf > 0) && play && alive && !p.cuff && !p.wheelOpen && !p.down;
    /*
     * Aim is the right mouse button. There is no "aim key" fallback: the brief
     * puts the aim on RMB and the sprint on Shift. Shooting is impossible while
     * sprinting, so the two mechanics never fight over the same input.
     */
    let aimT = this.rmb && p.drawn > 0.8 && play && !p.cuff && p.reloadT < 0 && p.sprint < 0.3 ? 1 : 0;
    if (wantShoot && p.drawn > 0.5) aimT = Math.max(aimT, 0.65);
    p.aim = damp(p.aim, aimT, 13, dt);
    // aim direction w/ sway
    const lack = 1 - vit;
    const sway = 0.0012 + (1 - p.aim) * 0.0028 + (a.armHit ? 0.011 : 0) + lack * 0.003 + sp * 0.0016 + p.suppress * 0.002 + p.sprint * 0.0026;
    const t = this.time;
    const sx = (Math.sin(t * 1.1) + 0.5 * Math.sin(t * 2.3 + 1)) * sway;
    const sy = (Math.sin(t * 1.3 + 2) + 0.5 * Math.sin(t * 2.9)) * sway;
    const e = new THREE.Euler(p.pitch + p.kickP + sy, p.yaw + p.kickY + sx, p.sprint * Math.sin(t * 7.5) * 0.012, 'YXZ');
    this.playerAimDir.set(0, 0, -1).applyEuler(e);
    // fire
    if (wantShoot && p.drawn > 0.92 && p.aim > 0.5 && p.reloadT < 0 && pw.cd <= 0 && pw.ammo > 0 && !this.sprintAllowed) {
      const moving = sp > 0.5 ? 1.4 : 1;
      let spread = lerp(3.2, 0.22, smooth((p.aim - 0.5) / 0.5)) * moving;
      spread += pw.recoilAcc * 1.6;
      if (a.armHit) spread += 3.5 * Math.min(1, a.armHit * 0.5);
      if (p.concuss > 0) spread += 3;
      if (p.down) spread += 1.6;
      if (p.legHurt > 0) spread += 0.6;
      this.fireBuf = 0;
      this.fire(a, null, spread);
      if (this.pw.ammo === 0) p.reloadT = 0;
    }
    pw.recoilAcc = Math.max(0, pw.recoilAcc - dt * 1.6);
    if (p.reloadT >= 0) {
      p.reloadT += dt / RELOAD_T;
      if (!p.magDropped && p.reloadT > 0.24) {
        p.magDropped = true;
        this.dropMag(pw);
      }
      if (p.reloadT >= 1) {
        pw.ammo = pw.def.mag;
        p.reloadT = -1;
        p.magDropped = false;
      }
    }
    // reload also if empty and idle
    if (pw.ammo === 0 && p.reloadT < 0 && p.drawn > 0.9) p.reloadT = 0;
    p.kickP *= Math.exp(-dt * 9);
    p.kickY *= Math.exp(-dt * 9);
    p.suppress = Math.max(0, p.suppress - dt * 2);

    // cuffing
    if (p.cuff) {
      const c = p.cuff;
      const d = Math.hypot(c.target.pos.x - a.pos.x, c.target.pos.z - a.pos.z);
      if (!c.target.alive || c.target.cuffed || d > 3) p.cuff = null;
      else {
        c.t += dt;
        if (c.t >= 1.8) {
          this.cuff(c.target, a);
          p.cuff = null;
        }
      }
    }
    // intent
    const it = a.intent;
    it.hands = p.cuff ? 'cuff' : p.drawn > 0.02 ? 'weapon' : 'down';
    it.weapon = pw;
    it.weaponBlend = p.cuff ? 0 : smooth(p.drawn);
    it.aimDir.copy(this.playerAimDir);
    it.aimAmount = p.aim * smooth(p.drawn);
    it.eyePos = this.camPos;
    it.reload = p.reloadT;
    it.slideLock = pw.ammo === 0 || (p.reloadT >= 0 && p.reloadT < 0.86 && p.magDropped);
    it.recoil = pw.recoil;
    it.pose = p.down ? 'sit' : 'stand';
    it.tremble = a.armHit ? 1 : p.concuss > 0 ? 0.4 : 0;
    it.hunch = lack > 0.45 ? (lack - 0.45) * 0.6 : 0;
    it.fpv = true;
    it.limp = p.limp;
    if (a.legHit > 0) it.limp = Math.max(it.limp, 0.5);
    if (p.cuff) {
      const tg = p.cuff.target;
      it.cuffTarget = _a.set(tg.pos.x, tg.ragdoll ? tg.pos.y + 0.2 : 0.85, tg.pos.z).clone();
    }
    // bleeding
    this.tickBleed(a, dt);
  }

  /**
   * A destroyed ballistic plate drops out of the carrier. Purely cosmetic, but
   * it is the readable signal that the wearer's torso is now soft armour.
   */
  private dropPlate(a: Actor) {
    if (a.plate < 0) return;
    a.plate = -1;
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.32, 0.035), new THREE.MeshStandardMaterial({ color: 0x1b1e20, roughness: 0.6, metalness: 0.35 }));
    m.castShadow = true;
    a.rig.spine.getWorldPosition(_a);
    _a.y += 0.25;
    this.engine.scene.add(m);
    this.phys.addProp(m, V(0.13, 0.16, 0.02), _a.clone(), new THREE.Quaternion(), V((Math.random() - 0.5) * 0.5, -0.4, (Math.random() - 0.5) * 0.5), V(Math.random() * 2, Math.random() * 2, Math.random() * 2));
  }

  private dropMag(w: WeaponInstance) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.1, 0.042), new THREE.MeshStandardMaterial({ color: 0x0e0e0f, roughness: 0.5 }));
    m.castShadow = true;
    w.model.mag.getWorldPosition(_a);
    _a.y -= 0.06;
    this.engine.scene.add(m);
    this.phys.addProp(m, V(0.013, 0.05, 0.021), _a.clone(), new THREE.Quaternion(), V((Math.random() - 0.5) * 0.4, -0.3, (Math.random() - 0.5) * 0.4), V(Math.random() * 3, 0, Math.random() * 3));
  }

  private tickBleed(a: Actor, dt: number) {
    if (!a.alive || a.bleed <= 0) return;
    a.vitality -= a.bleed * dt * (a === this.player ? 0.8 : 0.55);
    if (a.vitality <= 0) this.killActor(a, V(0, 0, 1), null, a.pos, null);
  }

  // =============== actors ===============
  /**
   * Horizontal movement with floor-aware collision. Only colliders whose Y
   * span intersects the body volume of the actor's floor are pushed against,
   * so props on floor 1 never shove someone walking on floor 0.
   * The player additionally walks the visible stair ramps: the support
   * height is sampled from the same step boxes the geometry uses.
   */
  moveActor(a: Actor, wish: THREE.Vector3, dt: number, eta = 1) {
    a.vel.x = damp(a.vel.x, wish.x, 9, dt * eta);
    a.vel.z = damp(a.vel.z, wish.z, 9, dt * eta);
    a.pos.x += a.vel.x * dt;
    a.pos.z += a.vel.z * dt;
    const feet = a.groundY;
    for (const b of this.world.colliders) {
      // nothing that lies entirely below a step or entirely above the head
      // may push the body: this is what lets actors share a footprint across
      // floors without shoving each other through the slab
      if (b.maxY <= feet + STEP_LIP || b.minY >= feet + 1.72) continue;
      if (a.pos.x < b.minX - 0.4 || a.pos.x > b.maxX + 0.4 || a.pos.z < b.minZ - 0.4 || a.pos.z > b.maxZ + 0.4) continue;
      pushCircle(a.pos, 0.28, b);
    }
    for (const o of this.actors) {
      if (o === a || !o.active) continue;
      if (Math.abs(o.groundY - feet) > 1.1) continue;
      const dx = a.pos.x - o.pos.x;
      const dz = a.pos.z - o.pos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < 0.2 && d2 > 1e-6) {
        const d = Math.sqrt(d2);
        const push = (0.45 - d) * 0.5;
        a.pos.x += (dx / d) * push;
        a.pos.z += (dz / d) * push;
      }
    }
    if (a === this.player) this.playerVertical(a, dt);
  }

  /** walkable surface tracing + gravity for the commander */
  private playerVertical(a: Actor, dt: number) {
    const p = this.ps;
    if (a.ragdoll || p.down) return;
    const eyeY = a.pos.y + 1.6;
    const surf = this.world.surfaceAt(a.pos.x, a.pos.z, eyeY);
    const feet = a.pos.y;
    if (surf.y >= feet - 0.05 || (p.vy <= 0 && surf.y > feet - 0.55 && surf.y < feet + 0.55)) {
      // snap up / down to the support height
      if (surf.y > feet + 0.001) {
        a.pos.y = Math.min(surf.y, feet + Math.max(0.35, 6 * dt));
        p.vy = 0;
      } else if (surf.y < feet - 0.001) {
        const drop = feet - surf.y;
        if (drop < 0.62) {
          a.pos.y = surf.y;
          p.vy = 0;
          p.grounded = true;
        } else {
          p.vy -= 22 * dt;
          a.pos.y += p.vy * dt;
          p.grounded = false;
          if (a.pos.y <= surf.y) {
            a.pos.y = surf.y;
            p.vy = 0;
            p.grounded = true;
          }
        }
      } else {
        p.vy = 0;
        p.grounded = true;
      }
    } else {
      p.vy -= 22 * dt;
      a.pos.y += p.vy * dt;
      p.grounded = false;
      if (a.pos.y <= surf.y) {
        a.pos.y = surf.y;
        p.vy = 0;
        p.grounded = true;
      }
    }
    // falling out of a stair well or a hole is lethal-ish: clamp to the street
    if (a.pos.y < 0) a.pos.y = 0;
    /*
     * The commander's layer flips only once he is most of the way up a flight,
     * and yOff absorbs the remainder so groundY always equals the exact foot
     * height. Without this the rig would snap to the storey plane mid-stair
     * and enemies would aim a storey above or below the actual body.
     */
    a.layer = clamp(Math.floor((a.pos.y + 0.9) / FLOOR_H), 0, this.world.floors - 1);
    a.yOff = a.pos.y - a.layer * FLOOR_H;
    p.layer = a.layer;
    p.yOff = a.yOff;
    if (p.vy < -9) {
      // hard landing: stagger and damage
      const dmg = Math.min(30, (-p.vy - 9) * 5);
      if (dmg > 2) {
        p.trauma = Math.min(1, p.trauma + dmg / 40);
        a.vitality -= dmg;
        p.hitFlash = Math.min(1, dmg / 30);
        if (a.vitality <= 0) this.killActor(a, V(0, -1, 0), null, a.pos, null);
      }
      p.vy = 0;
    }
  }

  private updateActors(dt: number) {
    for (const a of this.actors) {
      const w = a.weapon;
      if (w) {
        w.cd = Math.max(0, w.cd - dt);
        w.recoil = Math.max(0, w.recoil - dt * 9);
        if (w.flashT > 0) {
          w.flashT -= dt;
          if (w.flashT <= 0) w.model.flash.visible = false;
        }
      }
      if (a.ragdoll) {
        a.ragdoll.pelvisPos(a.pos);
        a.vel.set(0, 0, 0);
        if (a.alive) this.tickBleed(a, dt);
        continue;
      }
      if (!a.alive) continue;
      if (a !== this.player) {
        a.crouch = damp(a.crouch, a.crouchGoal, 8, dt);
        a.yaw = dampAngle(a.yaw, a.yawGoal, 9, dt);
        this.tickBleed(a, dt);
        if (!a.alive) continue;
      }
      const it = a.intent;
      it.vel.copy(a.vel);
      it.crouch = a.crouch;
      it.time = this.time;
      it.limp = a.limp;
      it.limpSide = a.limpSide;
      if (a !== this.player) {
        it.fpv = false;
        if (a.limp > 0) it.hunch = Math.max(it.hunch, 0.2);
        if (a.torsoHit && it.hunch < 0.3 && a.faction !== 'hostage') it.hunch = 0.3;
      }
      if (a === this.player) {
        // the commander's pos.y already is his foot height (stairs, falls)
        a.yOff = a.pos.y - a.layer * FLOOR_H;
      } else {
        a.pos.y = a.groundY;
      }
      const feetY = a === this.player ? a.pos.y : a.groundY;
      a.rig.root.position.set(a.pos.x, feetY, a.pos.z);
      a.rig.root.rotation.y = a.yaw;
      const far = Math.abs(a.pos.x - this.camPos.x) + Math.abs(a.pos.z - this.camPos.z) + Math.abs(a.groundY - this.camPos.y) > 34;
      if (!far || a.ragdoll) a.rig.update(dt, it);
      if (w && !it.weapon) w.model.group.visible = false;
      // reset per-frame intent
      it.hands = 'down';
      if (a !== this.player) {
        it.weapon = null;
        it.weaponBlend = 0;
        it.aimAmount = 0;
        it.pose = 'stand';
        it.hunch = 0;
        it.tremble = 0;
        it.lookDir = null;
        it.cuffTarget = null;
        it.reload = -1;
      }
    }
  }

  // =============== ballistics ===============
  los(from: THREE.Vector3, to: THREE.Vector3): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const d = Math.hypot(dx, dy, dz);
    if (d < 0.01) return true;
    const ix = dx / d;
    const iy = dy / d;
    const iz = dz / d;
    for (const b of this.world.colliders) {
      if (rayBox(from.x, from.y, from.z, ix, iy, iz, b, d) < d) return false;
    }
    return true;
  }

  /**
   * Sound propagation across floors. Distance is measured in 3D with the
   * slab between floors acting as a strong attenuator: a gunshot in the
   * lobby reaches the staircase next to it at full strength but only 45% of
   * its radius on the floor above, which is exactly what makes upper-floor
   * guards react to a firefight below without magically knowing the layout.
   */
  /**
   * Cheap "would I have a shot from there" probe for flanking. Ignores the
   * shooter's current stance and only checks geometry + arc.
   */
  canShootFrom(a: Actor, x: number, z: number, layer: number, t: Actor): boolean {
    // a crouched body shoots from a much lower eye line; the probe must match
    const eyeY = layer * FLOOR_H + (a.crouch > 0.5 ? 1.05 : 1.5);
    const tx = t.pos.x;
    const tz = t.pos.z;
    const ty = t.groundY + 1.2;
    const dx = tx - x;
    const dz = tz - z;
    const dy = ty - eyeY;
    if (Math.hypot(dx, dz) < 0.6) return false;
    if (Math.abs(dy) > FLOOR_H * 2.1) return false;
    return this.los(_a.set(x, eyeY, z), _b.set(tx, ty, tz));
  }

  noise(pos: THREE.Vector3, radius: number, src: Actor | null) {
    for (const a of this.actors) {
      if (a === src || !a.active) continue;
      const d = Math.hypot(a.pos.x - pos.x, a.pos.z - pos.z);
      const dy = Math.abs(a.groundY + 1.4 - pos.y);
      let r = radius;
      if (dy > 1.9) {
        const floors = dy / FLOOR_H;
        r *= Math.max(0.32, 0.72 - (floors - 1) * 0.22);
      }
      const eff = Math.hypot(d, dy * 0.85);
      if (eff > r) continue;
      if (a.faction === 'crim') {
        if (a.surrendered || a.cuffed || a.downed) continue;
        if (!a.target && a.state !== 'falseSurrender') {
          a.alertT = 8;
          a.alertPos = new THREE.Vector3(pos.x, 0, pos.z);
          a.morale -= eff < 8 ? 0.5 : radius > 22 ? 3.5 : 0.4;
          if (!a.coverPos && Math.random() < 0.6) {
            a.coverPos = this.ai.findCover(a, pos);
            a.coverLayer = a.layer;
          }
          // nearby guards come to investigate: alert, from any state except fight
          if (a.state === 'patrol') a.state = 'alert';
          if (a.state === 'alert') a.stateT = 0;
        }
      } else if (a.faction === 'hostage' && radius > 20) a.panic = 1;
      else if (a.faction === 'kbr' && src && src.faction === 'crim' && !a.target) {
        // agents orient on the noise but never teleport their aim
        a.alertPos = new THREE.Vector3(pos.x, a.groundY, pos.z);
        a.alertT = Math.max(a.alertT, 3);
      }
    }
  }

  /*
   * Speech channel.
   *
   * Every NPC line goes through a bounded, de-duplicated queue. The previous
   * implementation wrote the subtitle straight into the store from wherever
   * the AI happened to be, so a burst of shouts (a kill witness pass, six
   * criminals shouting at once) rescheduled React a dozen times inside one
   * animation frame. The queue renders at most one line at a time, drops the
   * oldest line when it overflows and never blocks: a phrase can therefore
   * never stall the loop, no matter how many actors speak at once.
   */
  private sayQueue: { who: string; text: string }[] = [];
  private sayHold = 0;
  private sayDedup = new Map<string, number>();

  say(who: string, text: string) {
    if (!text) return;
    // the same line from the same speaker within 1.5 s is a repeat, not news
    const key = `${who}|${text}`;
    const now = this.time;
    const last = this.sayDedup.get(key);
    if (last !== undefined && now - last < 1.5) return;
    if (this.sayDedup.size > 120) this.sayDedup.clear();
    this.sayDedup.set(key, now);
    if (this.sayQueue.length >= 6) this.sayQueue.shift();
    this.sayQueue.push({ who, text });
    if (this.sayHold <= 0) this.flushSay();
  }

  /** pop the next queued line into the subtitle slot */
  private flushSay() {
    const next = this.sayQueue.shift();
    if (!next) return;
    const line = `${next.who}: «${next.text}»`;
    // keep the subtitle short enough that the HUD never reflows wildly
    ui.set({ subtitle: line.length > 150 ? `${line.slice(0, 147)}…` : line });
    this.sayHold = 1.9 + Math.min(1.8, next.text.length * 0.012);
    this.subT = this.sayHold;
  }

  fire(shooter: Actor, target: THREE.Vector3 | null, spreadDeg: number): boolean {
    const w = shooter.weapon;
    if (!w || w.ammo <= 0) return false;
    w.ammo--;
    w.cd = w.def.rate;
    w.recoil = 1;
    w.flashT = 0.05;
    w.model.flash.visible = true;
    w.model.flash.rotation.z = Math.random() * 6;
    shooter.lastShotT = this.time;
    const g = w.model.group;
    g.updateMatrixWorld(true);
    const muzzle = w.model.muzzle.getWorldPosition(V());
    const origin = V();
    const dir = V();
    const isP = shooter === this.player;
    if (isP) {
      origin.copy(this.camPos);
      dir.copy(this.playerAimDir);
    } else {
      origin.copy(muzzle);
      dir.subVectors(target!, muzzle).normalize();
    }
    /*
     * Weapon character. Every gun adds its own spread on top of the tactical
     * spread the shooter decided on, fires one or several projectiles and
     * carries its own punch. A shotgun sends a cone of pellets, the carbine is
     * tight and hits harder, the heavy pistol kicks.
     */
    const base = spreadDeg + (w.def.spread ?? 0);
    const pellets = Math.max(1, w.def.pellets ?? 1);
    const side = V().crossVectors(dir, V(0, 1, 0));
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    const up = V().crossVectors(side, dir).normalize();
    for (let k = 0; k < pellets; k++) {
      const dd = dir.clone();
      const sp = (Math.max(0, base) * Math.PI) / 180;
      if (sp > 0) {
        const ang = sp * Math.sqrt(Math.random());
        const rot = Math.random() * Math.PI * 2;
        dd.addScaledVector(side, Math.sin(ang) * Math.cos(rot)).addScaledVector(up, Math.sin(ang) * Math.sin(rot)).normalize();
      }
      this.castBullet(shooter, origin, dd, muzzle, w.def.power ?? 1);
    }
    this.fx.flash(muzzle, 50);
    const right = V(-1, 0, 0).transformDirection(g.matrixWorld);
    this.fx.casing(w.model.slide ? w.model.slide.getWorldPosition(V()).addScaledVector(V(0, 0.03, 0.05).transformDirection(g.matrixWorld), 0.5) : muzzle, right, V(0, 1, 0));
    // a shotgun booms across the whole building, a pistol only down the hall
    const loud = w.def.id === 'shotgun' || w.def.id === 'sawed' ? 62 : w.def.id === 'heavy' ? 52 : w.def.id === 'carbine' ? 50 : 45;
    this.noise(_c.set(shooter.pos.x, shooter.groundY + 1.2, shooter.pos.z), loud, shooter);
    if (isP) {
      const p = this.ps;
      const kick = (w.def.id === 'shotgun' ? 0.05 : w.def.id === 'heavy' ? 0.028 : w.def.id === 'carbine' ? 0.02 : 0.017) + Math.random() * 0.007;
      p.kickP += kick;
      p.kickY += (Math.random() - 0.5) * kick * 0.5;
      p.trauma = Math.min(1, p.trauma + kick);
      this.stats.shots += pellets;
      w.recoilAcc = Math.min(1.6, (w.recoilAcc ?? 0) + (w.def.id === 'shotgun' ? 0.5 : 0.18));
    }
    return true;
  }

  private castBullet(shooter: Actor, o: THREE.Vector3, d: THREE.Vector3, muzzle: THREE.Vector3, power = 1) {
    let bestT = 120;
    let hitBox = null as null | (typeof this.world.colliders)[number];
    let hitActor: Actor | null = null;
    let hitReg: HitRegion | null = null;
    let hitGlass: THREE.Vector3 | null = null;
    for (const b of this.world.colliders) {
      const t = rayBox(o.x, o.y, o.z, d.x, d.y, d.z, b, bestT);
      if (t < bestT) {
        bestT = t;
        hitBox = b;
        hitGlass = null;
      }
    }
    /*
     * Destructible glass. Panes share the ballistic volume list with the world
     * but live in `glazing`; a round that reaches one shatters the whole pane
     * (one bullet opens the window) and the pane disappears from the list, so
     * the following rounds pass through the new opening. The bullet itself is
     * caught by the pane only while the pane is still alive.
     */
    let hitPane: number | null = null;
    for (const b of this.world.glazing) {
      const t = rayBox(o.x, o.y, o.z, d.x, d.y, d.z, b, bestT);
      if (t < bestT) {
        bestT = t;
        hitBox = null;
        hitGlass = V().copy(o).addScaledVector(d, t);
        hitPane = b.paneId ?? null;
      }
    }
    for (const a of this.actors) {
      if (a === shooter) continue;
      const c = a.ragdoll ? a.ragdoll.pelvisPos(_a) : _a.set(a.pos.x, a.groundY + 0.9, a.pos.z);
      const rr = a.ragdoll ? 1.5 : 1.15;
      _b.subVectors(c, o);
      const tp = _b.dot(d);
      if (tp < -1.5) continue;
      if (_c.copy(_b).addScaledVector(d, -tp).length() > rr) continue;
      for (const reg of a.rig.regions) {
        reg.bone.updateWorldMatrix(true, false);
        const A = reg.bone.localToWorld(V().copy(reg.a));
        const B = reg.bone.localToWorld(V().copy(reg.b));
        raySeg(o, d, A, B, _hit);
        if (_hit.dist < reg.r) {
          let t = _hit.t - Math.sqrt(Math.max(0, reg.r * reg.r - _hit.dist * _hit.dist));
          if (t < 0.02) t = 0.02;
          if (t < bestT) {
            bestT = t;
            hitActor = a;
            hitReg = reg;
            hitBox = null;
          }
        }
      }
    }
    /*
     * Suppression.
     *
     * A round that passes close to a body pins it down whether or not it hits:
     * it cracks past the ear, chips the wall behind, and the target's aim and
     * courage suffer for a moment. This used to be wired for the player only,
     * so a squad hosing down a criminal's doorway had no effect on him at all.
     * Every actor is now tested against the shot line (nearest approach within
     * 1.6 m of the chest, in front of the muzzle, and the round did not hit
     * that body anyway), which is what makes suppressive fire a real tactic.
     */
    for (const a of this.actors) {
      if (a === shooter || !a.alive || !a.active) continue;
      if (a === this.player) {
        _b.set(a.pos.x, a.groundY + 1.4, a.pos.z).sub(o);
        const tp = _b.dot(d);
        if (tp > 0 && tp < bestT + 1) {
          const dd = _c.copy(_b).addScaledVector(d, -tp).length();
          if (dd < 1.6 && hitActor !== a) {
            this.ps.trauma = Math.min(1, this.ps.trauma + 0.12);
            this.ps.suppress = 1;
          }
        }
        continue;
      }
      if (hitActor === a) continue;
      _b.set(a.pos.x, a.groundY + 1.25, a.pos.z).sub(o);
      const tp = _b.dot(d);
      if (tp <= 0 || tp > bestT + 1) continue;
      const dd = _c.copy(_b).addScaledVector(d, -tp).length();
      if (dd > 1.7) continue;
      // near misses stack: a burst pins harder than a single round
      a.suppress = Math.min(1.2, (a.suppress ?? 0) + 0.4);
      a.suppressT = 1.1;
      a.flinchT = Math.max(a.flinchT, 0.22);
      a.morale = Math.max(0, a.morale - 1.6);
    }
    const pt = V().copy(o).addScaledVector(d, bestT);
    if (hitGlass) {
      const n = d.clone().negate();
      /*
       * A pane that is still whole does not merely spall: the impact shatters
       * it entirely, throws a cone of shards into the room and turns the
       * window into a vaultable, navigable opening. One bullet, one window.
       */
      this.fx.dust(hitGlass, n, 8);
      this.fx.sparks(hitGlass, n, hitPane !== null ? 3 : 4);
      if (hitPane !== null) this.shatterWindow(hitPane, hitGlass, n, 'bullet', shooter);
      if (shooter && shooter !== this.player) this.noise(hitGlass, 12, shooter);
    } else if (hitActor && hitReg) {
      if (shooter === this.player && hitActor.faction === 'crim') this.stats.hits++;
      this.damageActor(hitActor, hitReg, pt, d, shooter, power);
    } else if (hitBox) {
      const b = hitBox;
      const n = V(0, 1, 0);
      const ds = [
        [Math.abs(pt.x - b.minX), -1, 0, 0],
        [Math.abs(pt.x - b.maxX), 1, 0, 0],
        [Math.abs(pt.y - b.maxY), 0, 1, 0],
        [Math.abs(pt.z - b.minZ), 0, 0, -1],
        [Math.abs(pt.z - b.maxZ), 0, 0, 1],
      ];
      let m = 1e9;
      for (const q of ds) if (q[0] < m) (m = q[0]), n.set(q[1], q[2], q[3]);
      this.fx.dust(pt, n, 5);
      this.fx.sparks(pt, n, 3);
      this.fx.decal(pt, n, 0.035, 0x0e0e0e);
    } else if (bestT >= 119) {
      pt.copy(o).addScaledVector(d, 60);
    }
    if (shooter !== this.player || bestT > 3) this.fx.tracer(muzzle, pt);
  }

  // =============== damage ===============
  /**
   * Anatomical wound model.
   *
   * Survival balance: the old code removed ~50 vitality per torso hit, so two
   * stray rounds killed the commander through his plate. Now the plate absorbs
   * the kinetic energy (it loses durability instead), organs only take the
   * remainder and light hits never escalate straight into a downed state.
   * Every region keeps its own escalation counter so the third grazing wound
   * in the same limb still ends the fight.
   */
  private damageActor(v: Actor, reg: HitRegion, point: THREE.Vector3, dir: THREE.Vector3, shooter: Actor | null, power = 1) {
    const isP = v === this.player;
    const region = reg.region;
    this.fx.blood(point, dir, region === 'head' ? 16 : Math.round(9 * power));
    if (!v.alive) {
      v.ragdoll?.impulse(reg.part, dir.clone().multiplyScalar(14), point);
      return;
    }
    const byKbr = shooter && (shooter.faction === 'kbr' || shooter.faction === 'player');
    if (byKbr && v.surrendered && !v.cuffed) this.stats.excess++;
    if (byKbr && v.faction === 'hostage') this.stats.friendly++;
    let kill = false;
    v.hitT = this.time;
    v.flinchT = 0.35;
    if (!isP) {
      const wasNeutral = !v.target;
      v.shock = Math.min(1.6, v.shock + (region === 'torso' ? 0.9 : region === 'head' ? 1.4 : 0.7));
      v.screamT = 1.1;
      if (v.ragdoll) v.ragdoll.impulse(reg.part, dir.clone().multiplyScalar(region === 'head' ? 18 : 9), point);
      if (v.faction === 'crim' && !v.surrendered) {
        if (wasNeutral && shooter) {
          v.target = shooter;
          v.lastSeenT = this.time;
          v.lastSeenPos.copy(shooter.pos);
          if (v.state === 'patrol') v.state = 'fight';
        }
        v.morale += v.archetype === 'fighter' ? 6 : v.archetype === 'coward' ? -4 : 2;
        if (shooter) this.noise(point, 26, shooter);
      }
    }
    /** heavy single wound that puts the target on the floor this instant */
    const knockDown = (force: number) => {
      if (isP) {
        if (!this.ps.down) this.ps.down = true;
      } else if (!v.downed) {
        v.downed = true;
        this.dropWeapon(v);
        this.startRagdoll(v, dir, reg.part, point, force);
      }
    };
    switch (region) {
      case 'head': {
        const lethal = isP ? 0.62 : 0.9;
        if (Math.random() < lethal * (0.85 + 0.15 * Math.min(1.6, power))) kill = true;
        else {
          v.vitality -= 34 * power;
          v.morale = Math.max(0, v.morale - 60);
          if (isP) {
            this.ps.concuss = Math.max(this.ps.concuss, 9);
            this.ps.kickP += (Math.random() - 0.5) * 0.2;
          }
        }
        break;
      }
      case 'torso': {
        /*
         * Body armour. The plate eats a large share of the round's energy while
         * it lasts, the wearer suffers a concussion and a heavy breath-hold but
         * keeps fighting; a broken plate lets the full power through. Pellets
         * chip the plate fast, rifle rounds wear it faster than pistol bullets.
         */
        const plate = v.plate ?? 100;
        if (plate > 0) {
          const wear = (18 + Math.random() * 10) * power;
          v.plate = Math.max(0, plate - wear);
          const through = plate < 35 ? 0.55 : 0.18;
          v.vitality -= (18 + Math.random() * 10) * power * through;
          v.bleed += 0.22 * power * through;
          v.shock = Math.min(1.8, v.shock + 0.45);
          v.torsoHit++;
          if (isP) this.ps.plate = v.plate;
          v.morale -= v.archetype === 'fighter' ? 14 : 22;
          if (isP) {
            this.ps.concuss = Math.max(this.ps.concuss, plate < 35 ? 6 : 3.2);
            this.ps.trauma = Math.min(1, this.ps.trauma + 0.35);
            this.ps.kickP += (Math.random() - 0.5) * 0.035;
          }
          if (v.plate <= 0 && !isP) {
            v.morale -= 10;
            // the plate falls out of the carrier with a dull metal clang
            this.dropPlate(v);
          }
        } else {
          if (isP) this.ps.plate = 0;
          const vital = (44 + Math.random() * 14) * power;
          v.vitality -= vital;
          v.bleed += 1.1 * power;
          v.torsoHit++;
          v.morale -= v.archetype === 'fighter' ? 32 : 42;
          // a punctured lung drops the body, it does not stand and trade
          if (vital > 46 || v.torsoHit >= 2) knockDown(isP ? 0 : 26);
          if (isP) this.ps.concuss = Math.max(this.ps.concuss, 5.5);
        }
        break;
      }
      case 'armL':
      case 'armR': {
        // glancing hits bleed and shake the aim; the third one disables the arm
        const glancing = Math.random() < 0.4 && v.armHit < 2;
        const dmg = (glancing ? 9 : 19) * power;
        v.vitality -= dmg;
        v.bleed += glancing ? 0.22 : 0.45;
        v.armHit++;
        v.morale -= glancing ? 12 : 26;
        if (!isP && v.weapon && (v.armHit >= 3 || Math.random() < (glancing ? 0.15 : 0.55))) this.dropWeapon(v);
        else if (!isP && v.weapon) v.shock = Math.min(1.8, v.shock + (glancing ? 0.2 : 0.45));
        if (isP) {
          this.ps.trauma = Math.min(1, this.ps.trauma + (glancing ? 0.18 : 0.4));
          this.ps.concuss = this.ps.concuss;
        }
        break;
      }
      default: {
        /*
         * Legs. A graze makes the wearer limp (speed -25%, no sprint), a solid
         * hit breaks the leg and puts the body on the floor where it can still
         * return fire from a sitting position or crawl.
         */
        const glancing = Math.random() < 0.35 && v.legHit < 2;
        const dmg = (glancing ? 11 : 25) * power;
        v.vitality -= dmg;
        v.bleed += glancing ? 0.3 : 0.55;
        v.legHit++;
        v.limpSide = region === 'legL' ? 0 : 1;
        v.morale -= glancing ? 18 : 42;
        if (isP) {
          const p = this.ps;
          p.trauma = Math.min(1, p.trauma + (glancing ? 0.22 : 0.85));
          p.legHurt = Math.min(2, p.legHurt + (glancing ? 1 : 2));
          // a broken leg forces the commander down; a graze only limps
          if (!glancing || p.legHurt >= 2) p.down = true;
          p.limp = Math.max(p.limp, glancing ? 0.45 : 1);
        } else {
          if (!glancing || v.legHit >= 2) knockDown(22);
          else v.limp = 1;
        }
      }
    }
    if (isP) {
      const p = this.ps;
      p.hitFlash = 1;
      p.trauma = Math.min(1, p.trauma + (region === 'head' ? 1 : 0.45));
      p.kickY += (Math.random() - 0.5) * 0.06;
      p.cuff = null;
      if (region === 'head' && !kill) p.trauma = 1;
    }
    if (v.vitality <= 0) kill = true;
    if (kill) this.killActor(v, dir, reg, point, shooter);
    else if (v.faction === 'crim') {
      const desperate = v.torsoHit > 0 || v.armHit > 0 || v.legHit > 0 || (v.weapon ? v.weapon.ammo <= 0 : false);
      if (v.morale < 22 && desperate) this.surrender(v);
      else if (v.morale < 6) this.surrender(v);
      else if (!isP && !v.downed && v.morale < 46 && v.archetype !== 'fighter' && v.state === 'fight' && Math.random() < 0.25) {
        const cov = this.ai.findCover(v, point);
        if (cov) {
          v.coverPos = cov;
          v.coverLayer = v.layer;
          v.state = 'reposition';
          v.stateT = 0;
        }
      }
    }
  }

  private startRagdoll(a: Actor, dir: THREE.Vector3, part: string, point: THREE.Vector3, force: number) {
    if (a.ragdoll) return;
    a.rig.root.updateMatrixWorld(true);
    a.ragdoll = new Ragdoll(this.phys, a.rig, this.holder, a.vel);
    a.ragdoll.impulse(part, dir.clone().multiplyScalar(force), point);
    if (a.weapon && !a.intent.weapon) a.weapon.model.group.visible = false;
    this.refreshOutline();
  }

  dropWeapon(a: Actor) {
    const w = a.weapon;
    if (!w) return;
    a.weapon = null;
    const g = w.model.group;
    g.visible = true;
    w.model.flash.visible = false;
    g.updateMatrixWorld(true);
    const pos = g.getWorldPosition(V());
    const q = g.getWorldQuaternion(new THREE.Quaternion());
    this.phys.addProp(g, V(0.03, 0.06, 0.12), pos.add(V(0, 0.05, 0)), q, V((Math.random() - 0.5) * 1.5, 1.2, (Math.random() - 0.5) * 1.5), V(Math.random() * 6, Math.random() * 6, Math.random() * 6));
    if (a === this.player) a.weapon = null;
    this.refreshOutline();
  }

  surrender(a: Actor) {
    if (a.surrendered || !a.alive || a.cuffed) return;
    // some criminals fake it: they keep the sidearm and wait for an opening
    if (!a.downed && a.sidearm && a.faction === 'crim' && this.canFalseSurrender(a)) {
      a.surrendered = true;
      a.target = null;
      a.state = 'falseSurrender';
      a.stateT = 0;
      a.falseT = 0;
      this.dropWeapon(a);
      if (Math.random() < 0.7) this.say(a.name, 'Всё, всё! Я сдаюсь, не стреляйте!');
      return;
    }
    a.surrendered = true;
    a.state = 'surrender';
    a.target = null;
    this.dropWeapon(a);
    this.dropSidearm(a);
    if (Math.random() < 0.65) this.say(a.name, Math.random() < 0.5 ? 'Не стреляйте! Сдаюсь!' : 'Я без оружия! Хватит!');
  }

  canFalseSurrender(a: Actor): boolean {
    if (!a.sidearm || a.downed || a.cuffed) return false;
    if (this.player.ragdoll) return false;
    const d = Math.hypot(a.pos.x - this.player.pos.x, a.pos.z - this.player.pos.z);
    // works best when nobody is watching the hands
    const watched = this.actors.some((o) => o !== a && o.faction === 'kbr' && o.active && Math.hypot(o.pos.x - a.pos.x, o.pos.z - a.pos.z) < 3.4);
    const pFacing = Math.abs(angDiff(this.player.yaw + Math.PI, Math.atan2(a.pos.x - this.player.pos.x, a.pos.z - this.player.pos.z))) < 1.0;
    const risk = watched ? 0.3 : 1;
    void pFacing;
    void d;
    return Math.random() < a.falseSurrenderRoll * risk * 1.6;
  }

  betray(a: Actor) {
    if (a.state === 'falseSurrender') return;
    a.surrendered = false;
    a.state = 'fight';
    a.stateT = 0;
    a.weapon = a.sidearm;
    if (a.weapon && a.sidearm) a.sidearm = null;
    a.morale = Math.max(a.morale, 40);
    a.target = this.player;
    a.lastSeenT = this.time;
  }

  private dropSidearm(a: Actor) {
    const s = a.sidearm;
    if (!s) return;
    a.sidearm = null;
    s.model.group.removeFromParent();
  }


  cuff(t: Actor, by: Actor | null) {
    if (t.cuffed || !t.alive) return;
    t.cuffed = true;
    if (t.faction === 'crim') {
      t.surrendered = true;
      t.sidearm = null;
      this.stats.crimArrested++;
      this.dropWeapon(t);
    }
    void by;
    this.checkMission();
  }

  private killActor(v: Actor, dir: THREE.Vector3, reg: HitRegion | null, point: THREE.Vector3, shooter: Actor | null) {
    if (!v.alive) return;
    v.alive = false;
    v.vitality = 0;
    const wasDown = !!v.ragdoll;
    if (v === this.player) {
      this.dropWeapon(v);
    } else this.dropWeapon(v);
    if (!wasDown) this.startRagdoll(v, dir, reg ? reg.part : 'chest', point, reg ? (reg.region === 'head' ? 40 : 55) : 8);
    else v.ragdoll!.impulse(reg ? reg.part : 'chest', dir.clone().multiplyScalar(30), point);
    const byKbr = shooter && (shooter.faction === 'kbr' || shooter.faction === 'player');
    if (v.faction === 'crim') {
      if (byKbr || !shooter) this.stats.crimKilled++;
      else this.stats.crimKilled++;
    } else if (v.faction === 'kbr') this.stats.agentsLost++;
    else if (v.faction === 'hostage') {
      this.stats.hostKilled++;
      if (byKbr && this.failT < 0) this.failT = 2.5;
    }
    // morale: nearby criminals witness the death
    for (const a of this.actors) {
      if (a.faction !== 'crim' || !a.active || a.surrendered || a === v) continue;
      // bodies only demoralise the people who can actually see or hear them
      const dy = Math.abs(a.groundY - v.groundY);
      const d = Math.hypot(a.pos.x - v.pos.x, a.pos.z - v.pos.z) + dy * 2.5;
      if (d < 13) {
        a.morale -= (v.faction === 'crim' ? 30 : 9) * (1 - d / 18);
        if (a.state === 'patrol') {
          a.state = 'alert';
          a.stateT = 0;
          a.alertPos = new THREE.Vector3(v.pos.x, 0, v.pos.z);
          a.alertT = 7;
        }
        if (a.archetype === 'coward' && d < 7 && a.morale < 40 && Math.random() < 0.5) {
          a.surrenderNow = true;
        }
      }
    }
    if (v === this.player) this.onPlayerDeath(dir);
    this.refreshOutline();
    this.checkMission();
  }

  private onPlayerDeath(dir: THREE.Vector3) {
    void dir;
    const p = this.ps;
    this.mode = 'dead';
    p.deadT = 0;
    p.eDown = false;
    this.closeWheel(false);
    p.cuff = null;
    this.interact = null;
    // camera stays attached to the head
    const r = this.player.ragdoll!;
    const hp = V();
    const hq = new THREE.Quaternion();
    r.headState(hp, hq);
    const inv = hq.clone().invert();
    p.deadOffQ.copy(inv).multiply(this.camQuat);
    p.deadOffP.copy(this.camPos).sub(hp).applyQuaternion(inv);
    ui.set({ prompt: null, markers: [], crosshair: false, hint: false, dialog: null, letterbox: 0 });
  }

  // =============== rules / hud ===============
  private checkMission() {
    if (this.ended || this.mode === 'dead') return;
    let crimsOk = true;
    let hostOk = true;
    for (const a of this.actors) {
      if (a.faction === 'crim' && a.alive && !a.cuffed) crimsOk = false;
      if (a.faction === 'hostage' && a.alive && !a.safe) hostOk = false;
    }
    this.stats.hostSaved = this.actors.filter((a) => a.faction === 'hostage' && a.alive && a.safe).length;
    if (crimsOk && hostOk) this.endMission(true, 'Объект зачищен. Все заложники эвакуированы.');
  }

  private endMission(success: boolean, note: string) {
    if (this.ended) return;
    this.ended = true;
    this.endT = 0;
    this.endNote = note;
    this.endSuccess = success;
    this.say('Координатор', success ? 'Операция завершена.' : 'Операция провалена.');
  }
  private endNote = '';
  private endSuccess = false;

  private fmtTime(s: number) {
    const m = Math.floor(s / 60);
    const ss = Math.floor(s % 60);
    return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  private showReport(success: boolean, title: string, note: string) {
    const s = this.stats;
    const crimTotal = this.nCrim;
    const rows: [string, string][] = [
      ['Время операции', this.fmtTime(this.time - s.start)],
      ['Преступники нейтрализованы', `${s.crimArrested + s.crimKilled} из ${crimTotal}`],
      ['— задержаны', String(s.crimArrested)],
      ['— ликвидированы', String(s.crimKilled)],
      ['Заложники эвакуированы', `${this.actors.filter((a) => a.faction === 'hostage' && a.alive && a.safe).length} из ${this.nHost}`],
      /*
       * Rescue breakdown: the agents lead civilians out, the player cuffs them.
       * Showing both makes the field-agent duty visible in the debrief instead
       * of the number appearing from nowhere.
       */
      ['— выведены агентами', String(this.actors.filter((a) => a.faction === 'hostage' && a.alive && a.safe && a.escorted).length)],
      ['— освобождены вами', String(this.actors.filter((a) => a.faction === 'hostage' && a.alive && a.safe && !a.escorted && a.cuffed).length)],
      ['Заложники погибли', String(s.hostKilled)],
      ['Потери отряда', String(s.agentsLost + (this.player.alive ? 0 : 1))],
      ['Огонь по гражданским', String(s.friendly)],
      ['Избыточная сила', String(s.excess)],
      ['Выстрелов / попаданий', `${s.shots} / ${s.hits}`],
    ];
    if (document.pointerLockElement) document.exitPointerLock();
    ui.set({ screen: 'report', report: { success, title, note, rows }, prompt: null, markers: [], wheel: null, dialog: null, hint: false, subtitle: null });
  }

  private updateRules(dt: number, dtReal: number) {
    this.checkT += dtReal;
    if (this.checkT > 0.6 && !this.ended) {
      this.checkT = 0;
      this.checkMission();
    }
    if (this.failT >= 0 && !this.ended) {
      this.failT -= dtReal;
      if (this.failT < 0) this.endMission(false, 'Гражданский погиб от огня КБР. Операция провалена.');
    }
    if (this.ended && this.mode !== 'dead') {
      this.endT += dtReal;
      ui.set({ black: smooth((this.endT - 1.5) / 1.6) });
      if (this.endT > 3.4) {
        this.mode = 'dead';
        this.ps.deadT = 99;
        this.showReport(this.endSuccess, this.endSuccess ? 'ОПЕРАЦИЯ ЗАВЕРШЕНА' : 'ОПЕРАЦИЯ ПРОВАЛЕНА', this.endNote);
      }
    }
    // dead sequence
    if (this.mode === 'dead' && !this.ended) {
      const p = this.ps;
      p.deadT += dtReal;
      this.engine.fx.fade.value = smooth((p.deadT - 1.6) / 3.2);
      if (p.deadT > 6 && ui.get().screen !== 'report') {
        this.showReport(false, 'КОМАНДИР ПОГИБ', 'Силбон выбыл из строя. Операция прервана.');
      }
    }
    void dt;
  }

  private updateHud(dtReal: number) {
    if (this.subT > 0) {
      this.subT -= dtReal;
      if (this.subT <= 0) ui.set({ subtitle: null });
    }
    // the queue owns its own clock so a long phrase is never cut by the
    // witness pass that set subT directly
    if (this.sayHold > 0) {
      this.sayHold -= dtReal;
      if (this.sayHold <= 0 && this.sayQueue.length) this.flushSay();
    }
    if (this.hintT > 0) {
      this.hintT -= dtReal;
      if (this.hintT <= 0) ui.set({ hint: false });
    }
    const p = this.ps;
    if (this.mode === 'play') {
      let prompt: string | null = null;
      let progress = 0;
      const it = this.interact;
      if (p.cuff) {
        prompt = 'Связывание…';
        progress = p.cuff.t / 1.8;
      } else if (it && !p.wheelOpen) {
        prompt =
          it.type === 'talk'
            ? 'E — поговорить'
            : it.type === 'order'
              ? 'Удерживать E — приказы'
              : it.type === 'window'
                ? 'E / Space — перелезть через окно'
                : it.type === 'crate'
                  ? 'E — тактический ящик со снаряжением'
                  : it.actor.faction === 'hostage'
                    ? 'E — надеть стяжки'
                    : 'E — надеть наручники';
        if (it.type === 'order' && p.eDown) progress = Math.min(1, p.eT / 0.4);
      }
      ui.set({
        prompt,
        progress,
        crosshair: p.drawn > 0.9 && p.aim < 0.3 && !p.cuff && !p.loadout,
        // condition readout: stamina while jogging, plate integrity once hit
        stamina: p.stamina,
        plate: clamp((this.player.plate ?? 100) / 100, 0, 1),
        running: p.sprint > 0.5,
      });
      this.tintCrate(!!it && it.type === 'crate');
      // markers
      const markers: Marker[] = [];
      const cam = this.engine.camera;
      const proj = (pos: THREE.Vector3) => {
        const v = pos.clone().project(cam);
        if (v.z > 1 || Math.abs(v.x) > 1.05 || Math.abs(v.y) > 1.05) return null;
        return { x: (v.x * 0.5 + 0.5) * window.innerWidth, y: (-v.y * 0.5 + 0.5) * window.innerHeight };
      };
      const coord = this.actors.find((a) => a.faction === 'coord');
      if (coord && !this.briefed) {
        const d = Math.hypot(coord.pos.x - this.player.pos.x, coord.pos.z - this.player.pos.z);
        const s = proj(V(coord.pos.x, 2.15, coord.pos.z));
        if (s) markers.push({ id: 'coord', x: s.x, y: s.y, label: 'КООРДИНАТОР', sub: `${Math.round(d)} м`, kind: 'coord', opacity: d < 3 ? 0.35 : 1 });
      }
      if (this.briefed || true) {
        for (const e of this.world.entrances) {
          const d = Math.hypot(e.door.x - this.player.pos.x, e.door.z - this.player.pos.z);
          const s = proj(V(e.door.x, 3.3, e.door.z));
          if (s && d > 3) markers.push({ id: 'e' + e.id, x: s.x, y: s.y, label: `ВХОД ${e.id}`, sub: `${Math.round(d)} м`, kind: 'entrance', opacity: this.briefed ? 0.8 : 0.45 });
        }
      }
      ui.set({ markers });
    } else if (this.mode !== 'dialog') {
      if (ui.get().markers.length) ui.set({ markers: [] });
      if (ui.get().prompt) ui.set({ prompt: null });
    }
  }

  // =============== camera ===============
  private updateCamera(dt: number, dtReal: number) {
    const cam = this.engine.camera;
    const p = this.ps;
    const a = this.player;
    const w = this.world;
    const fxu = this.engine.fx;
    let fov = this.settings.fov;
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    if (this.mode === 'menu') {
      const f = w.menuFocus;
      const t = this.time * 0.07 + 0.6;
      const R = 11 + Math.sin(t * 0.8) * 1.5;
      this.camPos.set(f.x - 2 + Math.sin(t) * R, 3.6 + Math.sin(t * 0.6) * 0.6, f.z + Math.cos(t) * R);
      _m4.lookAt(this.camPos, _a.set(f.x - 2, 1.3, f.z), V(0, 1, 0));
      this.camQuat.setFromRotationMatrix(_m4);
      fov = 58;
      this.engine.focus.copy(f);
    } else if (this.mode === 'dead' && a.ragdoll) {
      const hp = V();
      const hq = new THREE.Quaternion();
      a.ragdoll.headState(hp, hq);
      this.camPos.copy(p.deadOffP).applyQuaternion(hq).add(hp);
      this.camQuat.copy(hq).multiply(p.deadOffQ);
      this.engine.focus.copy(a.pos);
    } else {
      // first person
      a.rig.headWorld(_a);
      this.camPos.set(_a.x - Math.sin(p.yaw) * 0.1, _a.y + 0.045, _a.z - Math.cos(p.yaw) * 0.1);
      const tr = p.trauma * p.trauma;
      const t = this.time;
      const shP = (Math.sin(t * 31) + Math.sin(t * 47 + 1)) * 0.5 * tr * 0.05;
      const shY = (Math.sin(t * 29 + 2) + Math.sin(t * 53)) * 0.5 * tr * 0.05;
      const lack = clamp(1 - a.vitality / 100, 0, 1);
      const breath = Math.sin(t * (1.3 + lack * 2.6)) * (0.0035 + lack * 0.012);
      /*
       * Tactical run feedback. A jog is not a sprint: the camera bobs with the
       * step cycle and rolls slightly on each footfall, the weapon sway grows,
       * and a wounded leg adds an asymmetric hitch so the limp is felt, not
       * just read off the numbers.
       */
      const spd = Math.hypot(a.vel.x, a.vel.z);
      const jog = p.sprint * clamp(spd / 2.4, 0, 1);
      const bobP = Math.sin(t * 9.4) * 0.0075 * jog + Math.sin(t * 18.8) * 0.0022 * jog;
      const limpP = p.limp * Math.sin(t * 3.1) * 0.012;
      euler.set(
        p.pitch + p.kickP + shP + breath + bobP + limpP,
        p.yaw + p.kickY + shY,
        Math.sin(t * 37) * tr * 0.04 + (p.concuss > 0 ? Math.sin(t * 0.9) * 0.03 : 0) + Math.sin(t * 9.4) * 0.008 * jog + p.limp * 0.02 * Math.sin(t * 3.1),
      );
      this.camQuat.setFromEuler(euler);
      fov -= p.aim * smooth(p.drawn) * 9;
      this.engine.focus.copy(a.pos);
    }
    // cinematic blend
    if (this.mode === 'dialog') {
      const c = this.actors.find((x) => x.faction === 'coord');
      // a missing coordinator must not throw inside the camera pass every frame
      if (!c) {
        this.mode = 'play';
        this.cine.blend = 0;
        return;
      }
      const head = V(c.pos.x, 1.66, c.pos.z);
      const fwd = V(Math.sin(c.yaw), 0, Math.cos(c.yaw));
      const right = V(Math.cos(c.yaw), 0, -Math.sin(c.yaw));
      this.cine.pos.copy(head).addScaledVector(fwd, 1.5).addScaledVector(right, 0.45);
      this.cine.pos.y -= 0.02;
      _m4.lookAt(this.cine.pos, _a.copy(head).addScaledVector(right, 0.06).add(V(0, -0.08, 0)), V(0, 1, 0));
      this.cine.quat.setFromRotationMatrix(_m4);
      this.cine.fov = 38;
      this.cine.blend = damp(this.cine.blend, 1, 3.2, dtReal);
    } else if (this.mode !== 'intro') {
      this.cine.blend = damp(this.cine.blend, 0, 3.2, dtReal);
      if (this.cine.blend < 0.002) this.cine.blend = 0;
    }
    const b = this.mode === 'menu' ? 0 : this.cine.blend;
    if (b > 0.001) {
      cam.position.lerpVectors(this.camPos, this.cine.pos, b);
      cam.quaternion.slerpQuaternions(this.camQuat, this.cine.quat, b);
      fov = lerp(fov, this.cine.fov, b);
      if (this.mode === 'intro') this.engine.focus.set(0, 0, 0);
    } else {
      cam.position.copy(this.camPos);
      cam.quaternion.copy(this.camQuat);
    }
    if (Math.abs(cam.fov - fov) > 0.01) {
      cam.fov = damp(cam.fov, fov, 14, dtReal);
      cam.updateProjectionMatrix();
    }
    // screen effects
    if (this.mode === 'play' || this.mode === 'dialog' || this.mode === 'dead') {
      const lack = clamp(1 - a.vitality / 100, 0, 1);
      p.hitFlash = Math.max(0, p.hitFlash - dt * 1.6);
      p.trauma = Math.max(0, p.trauma - dt * 0.9);
      p.concuss = Math.max(0, p.concuss - dt);
      const cz = clamp(p.concuss / 3, 0, 1);
      const pulse = 0.85 + 0.15 * Math.sin(this.time * (2 + lack * 3));
      const alive = a.alive ? 1 : 0.6;
      fxu.aberration.value = p.hitFlash * 0.03 + cz * 0.013 + lack * 0.005;
      fxu.tunnel.value = (clamp((lack - 0.18) * 1.25, 0, 0.92) * pulse + p.hitFlash * 0.22 + cz * 0.5) * alive;
      fxu.ghost.value = cz;
      fxu.desat.value = lack * 0.6 + cz * 0.4;
      fxu.redTint.value = lack * 0.8 + p.hitFlash * 0.45;
      fxu.vignette.value = 0.2 + lack * 0.3;
    } else {
      fxu.aberration.value = 0;
      fxu.tunnel.value = 0;
      fxu.ghost.value = 0;
      fxu.desat.value = 0;
      fxu.redTint.value = 0;
      fxu.vignette.value = 0.18;
      p.hitFlash = p.trauma = 0;
    }
    if (this.mode === 'menu' || this.mode === 'intro') fxu.fade.value = 0;
  }
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}
