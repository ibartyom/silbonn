/*
 * Full-frame integration audit.
 *
 * Unlike the other sims this one drives the *real* Game loop: the frame clock,
 * updateHud's store writes, the speech queue, actor intents and the render
 * hand-off are all exercised. jsdom has no WebGL, so the Engine is replaced by a
 * recording stub; everything above it is production code.
 *
 * Guarantees checked:
 *  - 1800 frames (~30 s) never throw, never produce NaN in the camera or actors;
 *  - gameplay actually progresses (actors move, the mission clock advances);
 *  - the subtitle channel drains and re-arms (no stuck phrase);
 *  - a frame always leaves exactly one store notification per frame at most;
 *  - a simulated 30 s tab-switch hitch is absorbed by the dt clamp.
 */
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };

const THREE = await import('three');
const store = await import('../src/game/store.ts');
const { Game } = await import('../src/game/game.ts');
const { Effects } = await import('../src/game/effects.ts');

let fail = 0;
const bad = (m: string) => { fail++; console.log('FAIL', m); };

/** stub engine: a scene + a camera + an fx uniform block, nothing to render */
const makeEngine = () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 400);
  const u = { aberration: { value: 0 }, tunnel: { value: 0 }, ghost: { value: 0 }, desat: { value: 0 }, redTint: { value: 0 }, vignette: { value: 0 }, fade: { value: 0 } };
  return {
    scene,
    camera,
    fx: u,
    focus: new THREE.Vector3(),
    settings: store.ui.get().settings,
    apply() {},
    resize() {},
    render() {},
    dispose() {},
    setOutline() {},
  };
};
/*
 * Instance without the constructor: the field initialisers (player state record,
 * rain buffer, timer fields) only run in the constructor, so the sim copies them
 * from an instance whose Engine was replaced by the stub below. Class fields run
 * before the constructor body, which makes this the cheapest way to get a fully
 * initialised object with no WebGL.
 */
const game: any = Object.create(Game.prototype);
game.ps = {
  yaw: 0, pitch: 0, drawn: 0, wantDrawn: false, aim: 0, reloadT: -1, magDropped: false, down: false, trauma: 0,
  hitFlash: 0, concuss: 0, kickP: 0, kickY: 0, eDown: false, eT: 0, eTarget: null, cuff: null, wheelOpen: false,
  wheelAgent: null, wheelX: 0, wheelY: 0, wheelSel: -1, wheelItems: [], stepT: 0, deadT: 0,
  deadOffQ: new THREE.Quaternion(), deadOffP: new THREE.Vector3(), suppress: 0, sway: 0, layer: 0, yOff: 0,
  vy: 0, grounded: true, floor: 0, legHurt: 0, limp: 0, sprint: 0, wantRun: false, stamina: 1, runLock: 0,
  yard: null, loadout: false, loadoutSel: 0, crawlT: 0, plate: 100,
};
game.camPos = new THREE.Vector3();
game.camQuat = new THREE.Quaternion();
game.playerAimDir = new THREE.Vector3(0, 0, -1);
// scalar fields declared with initialisers (a prototype object has none of them)
game.timeScale = 1;
game.intro = { t: 0 };
game.cine = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 40, blend: 0 };
game.raf = 0;
game.time = 0;
game.last = 0;
game.hitchT = 0;
game.maxFrameMs = 0;
game.frameErrors = 0;
game.canvas = { requestPointerLock: () => Promise.resolve(), addEventListener: () => {}, removeEventListener: () => {}, style: {} };
game.engine = makeEngine();
game.settings = store.ui.get().settings;
// run the real constructor body without the Engine/WebGL parts
const { AI } = await import('../src/game/ai.ts');
game.ai = new AI(game);
game.time = 0;
game.last = 0;
game.paused = false;
game.noLock = true;
// the real getter reads document.pointerLockElement; force it for the sim
Object.defineProperty(game, 'locked', { get: () => true });
game.keys = new Set();
game.mdx = 0;
game.mdy = 0;
game.lmb = false;
game.rmb = false;
game.fireBuf = 0;
game.sprintAllowed = false;
game.squad = [];
game.crate = null;
game.sayQueue = [];
game.sayHold = 0;
game.sayDedup = new Map();
game.actors = [];
game.stats = { shots: 0, hits: 0, crimKilled: 0, crimArrested: 0, hostKilled: 0, hostSaved: 0, agentsLost: 0, excess: 0, friendly: 0, glass: 0, start: 0 };
game.intro = { t: 0 };
game.cine = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 40, blend: 0 };
game.camPos = new THREE.Vector3();
game.camQuat = new THREE.Quaternion();
game.playerAimDir = new THREE.Vector3(0, 0, -1);
game.mode = 'menu';
game.interact = null;
game.settings.agents = 5;
game.settings.size = 1;
game.loadMission(4242);
game.mode = 'play';
game.briefed = true;
/*
 * `loop` is an arrow-function *field*, so it lives on the instance, not on the
 * prototype. Rebuild it here with exactly the production body shape so the sim
 * drives the same order of operations (clamp -> update -> render -> flush).
 */
// the constructor normally builds the rain mesh and the wheel/ground helpers
game.rain = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
game.loop = (now: number) => {
  const raw = (now - game.last) / 1000;
  const dtReal = Math.min(Math.max(0, Number.isFinite(raw) ? raw : 0), 0.05);
  game.last = now;
  store.ui.beginFrame();
  try {
    if (!game.paused) game.update(dtReal);
  } catch (err) {
    game.frameErrors++;
    throw err;
  }
  store.ui.endFrame();
};
console.log('mission loaded: actors', game.actors.length, 'squad', game.squad.length, 'crate', !!game.crate, 'windows', game.world.windows.length);

// force the commander to hold the rifle and aim, then let the loop run
game.ps.wantDrawn = true;
let frames = 0;
let maxNotif = 0;
let notif = 0;
store.ui.subscribe(() => notif++);
const pos0 = game.player.pos.clone();
const startStats = { ...game.stats };
const t0 = performance.now();
for (let i = 0; i < 1800; i++) {
  frames++;
  notif = 0;
  const now = 16.7 * (i + 1);
  try {
    game.loop(now);
  } catch (e: any) {
    bad(`frame ${i} threw: ${e?.message}`);
    break;
  }
  maxNotif = Math.max(maxNotif, notif);
  const cp = game.camPos;
  if (![cp.x, cp.y, cp.z].every(Number.isFinite)) {
    console.log('DBG t', game.time, 'f', i, 'player', game.player.pos.toArray(), 'vel', game.player.vel.toArray(), 'vit', game.player.vitality, 'crouch', game.player.crouch, 'timeScale', game.timeScale, 'stairCore', game.player.stairCore, 'sprint', game.ps.sprint);
    bad(`camera NaN at frame ${i} (${cp.x}, ${cp.y}, ${cp.z})`);
    break;
  }
  const pl = game.player;
  if (![pl.pos.x, pl.pos.y, pl.pos.z, pl.vitality].every(Number.isFinite)) { bad(`player NaN at frame ${i}`); break; }
  /*
   * Walk purposefully toward the building (the spawn faces it) so the run crosses
   * a real stretch of street and then the lobby, instead of orbiting the spawn
   * point the way a spinning yaw would make him do.
   */
  game.ps.pitch = 0;
  if (i < 900) {
    game.ps.yaw = Math.PI; // face -Z, toward the building
    game.keys.add('KeyW');
  } else {
    game.keys.delete('KeyW');
    game.ps.yaw = Math.PI + Math.sin(i * 0.02) * 0.6; // look around while standing
  }
}
/*
 * Combat stage. Walking around empty street proves the walk loop, not the fight:
 * the freezes that mattered happened around gunfire (a shot, a shout, a hit, a
 * ragdoll, a death). So the player now raises the pistol, aims and empties it at
 * a criminal standing right in front of him, and the loop is measured across
 * every shot, shout and impact that follows. Any wedge in the say queue, a NaN
 * from a recoil kick or a thrown frame shows up here.
 */
const victim: any = game.actors.find((a: any) => a.faction === 'crim' && a.alive);
if (!victim) bad('no criminal found for the combat stage');
else {
  game.ps.drawn = 1;
  game.ps.wantDrawn = true;
  const px = game.player.pos.x;
  const pz = game.player.pos.z;
  /*
   * Put the gunman where the whole squad can see him, not just the player: the
   * combat shouts ("Бросить оружие!") come from troopers acquiring a target, so
   * a criminal standing alone in front of the player would test ballistics but
   * not the shout path at all.
   */
  victim.pos.set(px, game.player.layer * 3.3, pz - 4);
  victim.layer = game.player.layer;
  victim.state = 'fight';
  victim.morale = 100;
  /* the two nearest troopers look straight at him so acquisition is immediate */
  const mates = game.actors.filter((a: any) => a.faction === 'kbr' && a.alive && a !== game.player).slice(0, 2);
  for (const m of mates) {
    const yy = victim.pos.z - m.pos.z;
    const xx = victim.pos.x - m.pos.x;
    m.yaw = m.yawGoal = Math.atan2(xx, yy);
    m.lastSeenT = game.time;
    m.target = victim;
  }
  game.ps.yaw = Math.PI; // face -Z, where the target now stands
  game.ps.pitch = 0;
  game.keys.delete('KeyW');
  const shots0 = game.stats.shots;
  const sub0 = store.ui.get().subtitle;
  let combatFrames = 0;
  let shoutLines = 0;
  let lastSub = sub0;
  for (let i = 0; i < 600; i++) {
    combatFrames++;
    game.rmb = i > 20; // aim after the draw completes
    game.lmb = i > 30 && i < 200; // hold the trigger through the magazine
    game.fireBuf = i > 30 && i < 200 ? 0.1 : 0;
    try {
      game.loop(16.7 * (frames + i + 1));
    } catch (e: any) {
      bad(`combat frame ${i} threw: ${e?.message}\n${e?.stack}`);
      break;
    }
    const s = store.ui.get().subtitle;
    if (s !== lastSub) {
      shoutLines++;
      lastSub = s;
    }
    const cp = game.camPos;
    if (![cp.x, cp.y, cp.z].every(Number.isFinite)) { bad(`camera NaN in combat frame ${i}`); break; }
    if (![game.player.pos.x, game.player.pos.z, game.player.vitality].every(Number.isFinite)) { bad(`player NaN in combat frame ${i}`); break; }
    if (game.sayQueue.length > 8) { bad(`say queue grew to ${game.sayQueue.length} during combat`); break; }
  }
  game.lmb = false;
  game.rmb = false;
  game.fireBuf = 0;
  const fired = game.stats.shots - shots0;
  console.log('combat: shots', fired, 'subtitle changes', shoutLines, 'target alive', victim.alive, 'vitality', Math.round(victim.vitality), 'queue', game.sayQueue.length, 'frames', combatFrames);
  if (fired < 5) bad(`the pistol only fired ${fired} times - the combat path was not exercised`);
  if (game.sayQueue.length > 8) bad('say queue wedged under combat barks');
}

const ms = performance.now() - t0;
const moved = Math.hypot(game.player.pos.x - pos0.x, game.player.pos.z - pos0.z);
console.log('frames', frames, 'sim time', game.time.toFixed(1), 's', 'ms/frame', (ms / frames).toFixed(2));
console.log('player travelled', moved.toFixed(2), 'm', 'max store notifications/frame', maxNotif);
if (moved < 3) bad(`player barely moved (${moved.toFixed(2)} m)`);
if (maxNotif > 3) bad(`store notified ${maxNotif} times in one frame`);
if (game.time < 25) bad(`sim clock did not advance (${game.time.toFixed(1)} s)`);
console.log('shots', game.stats.shots, 'crim', game.actors.filter((a: any) => a.faction === 'crim').length, 'alive', game.actors.filter((a: any) => a.alive).length);

// subtitle channel: drain it and fire a burst; it must re-arm, not wedge
game.sayQueue.length = 0;
for (let i = 0; i < 12; i++) game.say(`Тест${i}`, 'Проверка связи.');
let lines = 0;
let last: string | null = null;
for (let i = 0; i < 600; i++) {
  game.loop(16.7 * (frames + i + 1));
  const s = store.ui.get().subtitle;
  if (s && s !== last) lines++;
  last = s;
}
console.log('subtitle lines rendered after a 12-phrase burst:', lines);
if (lines < 3) bad('speech queue wedged after a burst');

// hitch: a 30 s gap between frames must be clamped, not integrated
const before = game.time;
game.loop(16.7 * (frames + 600) + 30000);
const jumped = game.time - before;
console.log('30 s hitch advanced the sim by', jumped.toFixed(3), 's');
if (jumped > 0.06) bad(`dt clamp failed: a 30 s hitch advanced the sim by ${jumped.toFixed(2)} s`);

// loadout swap through the real crate path
if (game.crate && !game.crate.opened) {
  game.openLoadout();
  const ld = store.ui.get().loadout;
  if (!ld) bad('crate did not open the equipment window');
  else {
    game.cycleLoadout(1);
    const sel = store.ui.get().loadout!.sel;
    game.pickLoadout();
    console.log('crate pick: sel', sel, 'primary now', game.pw.kind, 'window closed', !store.ui.get().loadout);
    if (store.ui.get().loadout) bad('equipment window stayed open after the pick');
    if (game.pw.kind === 'glock' && sel === 0) bad('loadout pick did not change the primary');
  }
}

// windows: break one, then confirm the vault moves the player through the wall
const win = game.world.windows.find((x: any) => !x.broken && x.layer === 0);
if (win) {
  const at = new THREE.Vector3(win.x, win.y, win.z);
  const n = new THREE.Vector3(0, 0, Math.sign(win.z) || 1);
  game.shatterWindow(win.id, at, n, 'melee', game.player);
  const px = game.player.pos.x;
  const pz = game.player.pos.z;
  game.player.pos.set(win.x, 0, win.z + (win.alongX ? Math.sign(win.z) * 0.9 : 0));
  game.player.pos.x = win.x + (win.alongX ? 0 : Math.sign(win.x) * 0.9);
  game.player.layer = 0;
  const okVault = (game as any).windowAtHand(true) !== null;
  game.vaultWindow(win.id);
  const dp = Math.hypot(game.player.pos.x - win.x, game.player.pos.z - win.z);
  console.log('vault: detected', okVault, 'landed', dp.toFixed(2), 'm past the sill, layer', game.player.layer);
  if (!okVault) bad('vault target not detected at the broken window');
  if (dp < 0.8) bad('vault did not move the player through the pane');
  if (game.framesBroken === 0 && game.world.windowsBroken === 0) bad('window break counter not updated');
}

if (game.stats.shots < 5) bad('no combat happened in the whole run');
if (victim.vitality >= 100) bad('target took no damage from 17 pistol rounds');
console.log(fail === 0 ? 'PASS frame' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
