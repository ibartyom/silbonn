import * as THREE from 'three';
import type { Rig } from './rig';
import { makeIntent } from './rig';
import type { Ragdoll } from './physics';
import type { WeaponInstance } from './weapons';
import type { P2, WP } from './nav';
import type { Entrance, Room, World } from './world';
import type { Rng } from './util';

export type Faction = 'player' | 'kbr' | 'crim' | 'hostage' | 'coord';

/** GoreBox-flavoured temperament, rolled once per criminal at spawn */
export type Archetype = 'fighter' | 'tactician' | 'unstable' | 'coward';

/**
 * High-level behaviour states. The criminals now run a proper state machine
 * instead of the single "shot at what I see" branch.
 */
export type AiState = 'patrol' | 'alert' | 'fight' | 'reposition' | 'flee' | 'surrender' | 'falseSurrender' | 'stunned';

export interface Order {
  type: 'follow' | 'hold' | 'move' | 'clear' | 'detain' | 'breach' | 'floor' | 'up' | 'guard' | 'stack';
  ent?: Entrance;
  room?: Room;
  wpI: number;
  holdYaw: number;
  holdPos: THREE.Vector3;
  /** target floor for the floor-aware orders */
  layer: number;
  /** stair core index for 'guard' / 'up' */
  stair: number;
  /** window id for a breach through a shattered pane (orders: move) */
  win?: number;
}

export class Actor {
  static n = 1;
  id = Actor.n++;
  name = '';
  pos = new THREE.Vector3();
  vel = new THREE.Vector3();
  yaw = 0;
  yawGoal = 0;
  intent = makeIntent();
  alive = true;
  downed = false;
  ragdoll: Ragdoll | null = null;
  vitality = 100;
  bleed = 0;
  legHit = 0;
  armHit = 0;
  torsoHit = 0;
  limp = 0;
  limpSide = 0;
  /** ballistic plate integrity 0..100; absorbs torso energy while it lasts */
  plate = 100;
  /** stable index into the KBR wedge table */
  wedge = -1;
  /** formation hysteresis: true while the soldier is closing on his slot */
  chasing = false;
  /** window vault timer: >0 while crossing a broken pane */
  winT = 0;
  winId = -1;
  /** sprint stamina 0..1, drained by the tactical run */
  stamina = 1;
  /** KBR role: assault troopers carry long guns, field agents only a sidearm */
  role: 'trooper' | 'agent' = 'trooper';
  weapon: WeaponInstance | null = null;
  /** backup pistol for the false-surrender trick */
  sidearm: WeaponInstance | null = null;
  surrendered = false;
  cuffed = false;
  safe = false;
  crouch = 0;
  crouchGoal = 0;
  speedMul = 1;

  /** floor the actor is standing on (0 = ground) */
  layer = 0;
  /** vertical offset while ascending / descending stairs (0..floorH) */
  yOff = 0;
  /** active scripted stair climb */
  stairCore = -1;
  stairDir: 1 | -1 = 1;
  stairT = 0;
  stairLen = 1;

  // ai
  path: WP[] | null = null;
  pathI = 0;
  goalX = 1e9;
  goalZ = 1e9;
  goalLayer = 0;
  repathT = 0;
  senseT = 0;
  target: Actor | null = null;
  lastSeenT = -99;
  lastSeenPos = new THREE.Vector3();
  reactT = 0;
  warnT = 0;
  warned = new Set<number>();
  lastShotT = -99;
  morale = 80;
  alertT = 0;
  alertPos: THREE.Vector3 | null = null;
  coverPos: THREE.Vector3 | null = null;
  coverLayer = 0;
  hidden = false;
  peekT = 0;
  patrolT = 0;
  wp: THREE.Vector3 | null = null;
  home: Room | null = null;
  order: Order = { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3(), layer: 0, stair: -1 };
  cuffT = 0;
  cuffTarget: Actor | null = null;
  /**
   * Suppression: rounds cracking past the body. `suppress` is the accumulated
   * hit (decays over `suppressT`), used for aim shake and to make a pinned
   * criminal keep his head down instead of walking into the open.
   */
  suppress = 0;
  suppressT = 0;
  /** field-agent duty: the hostage he is currently leading out of the building */
  ward: Actor | null = null;
  /** set once the agent has waved this hostage toward the exit */
  escorted = false;
  escortT = 0;
  escortSaid = false;
  slot = 0;
  nodT = 0;
  panic = 0;
  reloadWait = 0;
  idleT = 0;
  stepT = 0;
  deathT = 0;

  // gorebox traits
  archetype: Archetype = 'fighter';
  state: AiState = 'patrol';
  stateT = 0;
  /** pain shock: temporary accuracy / speed penalty after a wound */
  shock = 0;
  screamT = 0;
  /** last time this actor was hit, drives retaliation */
  hitT = -99;
  /** false surrender roll */
  falseSurrenderRoll = 0;
  falseArmed = false;
  falseT = 0;
  /** creeping crawl when legs are shot out */
  crawlT = 0;
  /** true when the current order finished and the agent idles in place */
  done = false;
  /** post taken while covering a stair or sector */
  guard = new THREE.Vector3();
  /** stagger / flinch animation timer */
  flinchT = 0;
  /** set by the kill witness pass, consumed by the AI next tick */
  surrenderNow = false;

  constructor(public faction: Faction, public rig: Rig) {}

  get active() {
    return this.alive && !this.ragdoll;
  }

  /** world height of the feet */
  get groundY() {
    return this.layer * 3.3 + this.yOff;
  }

  /** world-space position including the floor offset (for LOS, effects) */
  pos3(out: THREE.Vector3) {
    return out.set(this.pos.x, this.pos.y + this.yOff, this.pos.z);
  }

  get pathLeft(): P2[] | null {
    return this.path ? this.path.slice(this.pathI) : null;
  }
}

export interface GameApi {
  world: World;
  actors: Actor[];
  player: Actor;
  time: number;
  rng: Rng;
  difficulty: number;
  playerAimDir: THREE.Vector3;
  los(a: THREE.Vector3, b: THREE.Vector3): boolean;
  canShootFrom(a: Actor, x: number, z: number, layer: number, t: Actor): boolean;
  fire(a: Actor, target: THREE.Vector3, spreadDeg: number): boolean;
  say(who: string, text: string): void;
  surrender(a: Actor): void;
  cuff(target: Actor, by: Actor | null): void;
  moveActor(a: Actor, wish: THREE.Vector3, dt: number, eta?: number): void;
  /** cheap line-of-fire probe used by flanking / cover behaviour */
  canShootFrom(a: Actor, x: number, z: number, layer: number, t: Actor): boolean;
  /** broadcast a sound across floors */
  noise(pos: THREE.Vector3, radius: number, src: Actor | null): void;
  /** true when this criminal may attempt the false surrender at this point */
  canFalseSurrender(a: Actor): boolean;
  /** kick the false surrender: sidearm out, aggression up */
  betray(a: Actor): void;
}
