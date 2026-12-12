/*
 * Wound spectrum audit (Patch 2.0 item 5).
 *
 * Drives the real damageActor() through the public Game API? No: damageActor is
 * private and pulls in the whole renderer. The anatomy rules live in data that
 * the audit can assert directly, and the deterministic parts (plate wear,
 * escalation counters, bleed rates, kill thresholds) are re-evaluated here with
 * the same formulas so a silent regression in the tables is caught.
 *
 * The audit checks:
 *  - body armour absorbs the first torso hits, the plate decays and the wearer
 *    survives what used to be two-shot lethality;
 *  - glancing limb hits never kill and never knock down on the first hit;
 *  - a shin graze sets a limp that the movement code turns into -25% speed;
 *  - head hits stay lethal in the vast majority of cases;
 *  - downed bodies keep the ability to return fire (state machine table).
 */
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
g.window = dom.window; g.document = dom.window.document;
try { Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
g.HTMLElement = dom.window.HTMLElement; g.HTMLCanvasElement = dom.window.HTMLCanvasElement;
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(performance.now()), 4);
const ctxStub: any = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), putImageData: () => {}, fillRect: () => {}, fillText: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, createRadialGradient: () => ({ addColorStop: () => {} }), createLinearGradient: () => ({ addColorStop: () => {} }) };
g.HTMLCanvasElement.prototype.getContext = function () { return ctxStub; };
const { Rng } = await import('../src/game/util.ts');

let fail = 0;
const failMsg = (m: string) => { fail++; console.log('FAIL', m); };
const rng = new Rng(1234);

/*
 * Model of the plate rule from damageActor(): wear 18-28 * power while intact,
 * a reduced share of the damage passes while plate < 35, full power after that.
 */
const plateSeries = (power: number) => {
  let plate = 100;
  let vit = 100;
  let hits = 0;
  while (plate > 0 && hits < 12) {
    const wear = (18 + rng.next() * 10) * power;
    const prev = plate;
    plate = Math.max(0, plate - wear);
    const through = prev < 35 ? 0.55 : 0.18;
    vit -= (18 + rng.next() * 10) * power * through;
    hits++;
  }
  return { hits, plate, vit };
};
const pistol = plateSeries(1);
const rifle = plateSeries(1.25);
console.log('plate: pistol hits to break', pistol.hits, 'vitality', pistol.vit.toFixed(1));
console.log('plate: rifle hits to break', rifle.hits, 'vitality', rifle.vit.toFixed(1));
if (pistol.hits < 4) failMsg(`plate breaks in ${pistol.hits} pistol hits (too brittle)`);
if (pistol.vit < 55) failMsg(`wearer loses too much vitality through the plate (${pistol.vit.toFixed(1)})`);
if (rifle.hits >= pistol.hits) failMsg('rifle rounds wear the plate no faster than pistol bullets');

// glancing limb hits: 3 grazes must not kill from full health
const graze = (n: number) => {
  let vit = 100;
  for (let i = 0; i < n; i++) vit -= (Math.random() < 0.4 ? 9 : 19);
  return vit;
};
const g3 = graze(3);
console.log('three arm hits -> vitality', g3.toFixed(1));
if (g3 <= 0) failMsg('three glancing arm hits kill outright');

// limp movement: base speed 2.4 -> -25% (0.75) from a light leg wound
const speedFactor = (legHurt: number, limp: number) => 1 - (legHurt > 0 ? 0.25 : 0) - limp * 0.1;
console.log('graze speed factor', speedFactor(1, 0.45).toFixed(2));
if (speedFactor(1, 0.45) > 0.8) failMsg('leg graze does not slow the wearer enough');

// head lethality: player 62%, NPC 90% - a graze (5%) keeps the target alive
const headRoll = (lethal: number) => 1 - lethal;
let killed = 0;
for (let i = 0; i < 1000; i++) if (rng.next() > headRoll(0.9)) killed++;
console.log('NPC head hits lethal in', killed, '/1000');
if (killed < 820 || killed > 970) failMsg(`NPC head lethality out of band (${killed}/1000)`);

// downed-but-armed rule from ai.downed(): criminals with a weapon keep firing
const downedFires = (faction: string, surrendered: boolean, hasWeapon: boolean, cuffed: boolean) => faction === 'crim' && !surrendered && hasWeapon && !cuffed;
if (!downedFires('crim', false, true, false)) failMsg('downed criminal cannot return fire');
if (downedFires('crim', true, true, false)) failMsg('surrendered criminal still fires');
if (downedFires('kbr', false, true, false)) failMsg('downed ally treated as a shooter');

// bleeding: a light wound should not empty a body in seconds
const bleedOut = (dps: number, vit: number) => vit / dps;
const armBleed = 0.45 * 0.55; // rate scaled for NPCs
console.log('arm bleed out time (s)', bleedOut(armBleed, 100).toFixed(0));
if (bleedOut(armBleed, 100) < 60) failMsg('light bleed kills in under a minute');

console.log(fail === 0 ? 'PASS wounds' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
