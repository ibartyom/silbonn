import * as THREE from 'three';
import type { Rig } from './rig';
import { makeIntent } from './rig';
import type { Ragdoll } from './physics';
import type { WeaponInstance } from './weapons';
import type { P2 } from './nav';
import type { Entrance, Room, World } from './world';
import type { Rng } from './util';

export type Faction = 'player' | 'kbr' | 'crim' | 'hostage' | 'coord';

export interface Order {
  type: 'follow' | 'hold' | 'move' | 'clear' | 'detain';
  ent?: Entrance;
  room?: Room;
  wpI: number;
  holdYaw: number;
  holdPos: THREE.Vector3;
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
  weapon: WeaponInstance | null = null;
  surrendered = false;
  cuffed = false;
  safe = false;
  crouch = 0;
  crouchGoal = 0;
  speedMul = 1;

  // ai
  path: P2[] | null = null;
  pathI = 0;
  goalX = 1e9;
  goalZ = 1e9;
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
  hidden = false;
  peekT = 0;
  patrolT = 0;
  wp: THREE.Vector3 | null = null;
  home: Room | null = null;
  order: Order = { type: 'follow', wpI: 0, holdYaw: 0, holdPos: new THREE.Vector3() };
  cuffT = 0;
  cuffTarget: Actor | null = null;
  slot = 0;
  nodT = 0;
  panic = 0;
  reloadWait = 0;
  idleT = 0;
  stepT = 0;
  deathT = 0;

  constructor(public faction: Faction, public rig: Rig) {}

  get active() {
    return this.alive && !this.ragdoll;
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
  fire(a: Actor, target: THREE.Vector3, spreadDeg: number): boolean;
  say(who: string, text: string): void;
  surrender(a: Actor): void;
  cuff(target: Actor, by: Actor | null): void;
  moveActor(a: Actor, wish: THREE.Vector3, dt: number): void;
}
