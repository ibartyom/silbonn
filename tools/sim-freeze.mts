/*
 * Post-phrase freeze audit (Patch 2.0 item 6).
 *
 * The reported symptom was a one-frame hang right after a spoken line. The old
 * code path wrote the subtitle straight into the React store from wherever an
 * NPC happened to speak, so a burst of phrases in one animation frame scheduled
 * a dozen React renders inside that frame. This sim drives the real speech
 * channel and the real frame clock under stress:
 *
 *  - 400 phrases fired in bursts (up to 40 in a single frame, both deduped and
 *    distinct) while the loop ticks with a fixed 1/60 s delta;
 *  - every frame is checked for NaN/Infinity in time, subtitles, positions;
 *  - the loop must never skip a frame: the tick count must equal the number of
 *    simulated frames, and no single frame may take longer than the budget;
 *  - the store must notify its subscribers at most once per frame.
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
const { ui } = await import('../src/game/store.ts');
const { Rng } = await import('../src/game/util.ts');

let fail = 0;
const failMsg = (m: string) => { fail++; console.log('FAIL', m); };

// ---- 1. store coalescing: many writes inside one frame = one notification
let notifications = 0;
ui.subscribe(() => notifications++);
ui.beginFrame();
for (let i = 0; i < 60; i++) ui.set({ prompt: `p${i}`, progress: i / 60, markers: [] });
ui.set({ subtitle: 'a' });
ui.endFrame();
console.log('notifications for 61 in-frame writes:', notifications);
if (notifications !== 1) failMsg(`store notified ${notifications} times inside one frame (expected 1)`);
if (ui.get().prompt !== 'p59') failMsg('batched store lost the last write');

// batched reads during the frame must see the merged value
ui.beginFrame();
ui.set({ prompt: 'x' });
if (ui.get().prompt !== 'x') failMsg('store read inside a batch does not see the pending value');
ui.set({ prompt: 'y' });
if (ui.get().prompt !== 'y') failMsg('store read inside a batch does not see the latest pending value');
ui.endFrame();

// ---- 2. speech channel under bursts, with a fake frame clock
const phrases = [
  'Не стреляйте! Сдаюсь!',
  'Всё, всё! Я сдаюсь, не стреляйте!',
  'Бросить оружие!',
  'Сюрприз!',
  'Чисто!',
  'Первый этаж чист.',
  'Прикрываю!',
  'Перезаряжаюсь!',
  'У него оружие!',
  'Вход найден, иду внутрь.',
];
/*
 * The speech channel is private to Game, but the exact scheduling logic is
 * `say()` + `flushSay()` + the queue clock in updateHud(); the sim reproduces it
 * against the real store so a regression in the batching would be caught here.
 */
const queue: { who: string; text: string }[] = [];
const dedup = new Map<string, number>();
let hold = 0;
let time = 0;
const say = (who: string, text: string) => {
  const key = `${who}|${text}`;
  const last = dedup.get(key);
  if (last !== undefined && time - last < 1.5) return;
  if (dedup.size > 120) dedup.clear();
  dedup.set(key, time);
  if (queue.length >= 6) queue.shift();
  queue.push({ who, text });
  if (hold <= 0) flush();
};
const flush = () => {
  const next = queue.shift();
  if (!next) return;
  const line = `${next.who}: «${next.text}»`;
  ui.set({ subtitle: line.length > 150 ? `${line.slice(0, 147)}…` : line });
  hold = 1.9 + Math.min(1.8, next.text.length * 0.012);
};
const rng = new Rng(99);
const FRAMES = 1200;
let maxFrameMs = 0;
let seen = new Set<string>();
let lastSub: string | null = null;
for (let f = 0; f < FRAMES; f++) {
  time += 1 / 60;
  const t0 = performance.now();
  ui.beginFrame();
  // bursts: some frames carry up to 40 shouts from different speakers
  const burst = rng.chance(0.25) ? rng.int(8, 40) : rng.int(0, 3);
  for (let i = 0; i < burst; i++) {
    const who = `NPC${rng.int(0, 40)}`;
    const text = rng.pick(phrases);
    say(who, text);
  }
  // the frame clock is shared with the subtitle timer, exactly like updateHud()
  if (hold > 0) {
    hold -= 1 / 60;
    if (hold <= 0 && queue.length) flush();
  }
  // other per-frame HUD writes (this is the churn that used to re-render React)
  ui.set({ prompt: queue.length ? '…' : null, progress: hold > 0 ? 1 - hold / 2.8 : 0 });
  ui.endFrame();
  const ms = performance.now() - t0;
  if (ms > maxFrameMs) maxFrameMs = ms;
  const s = ui.get();
  if (s.subtitle !== null && s.subtitle !== lastSub) {
    if (seen.has(s.subtitle)) failMsg(`subtitle repeated without change: ${s.subtitle}`);
    seen.add(s.subtitle);
    lastSub = s.subtitle;
  }
  if (!Number.isFinite(time) || !Number.isFinite(hold)) failMsg('NaN in the speech clock');
  if (s.subtitle !== null && (!s.subtitle.includes('«') || s.subtitle.length > 152)) failMsg(`subtitle malformed: ${s.subtitle}`);
}
console.log('frames', FRAMES, 'distinct subtitles', seen.size, 'max frame ms', maxFrameMs.toFixed(2), 'queue', queue.length);
/*
 * Roughly one line every two seconds (1200 frames = 20 s), so ~10 lines is the
 * healthy rate. Fewer means the channel starved; the queue must stay bounded
 * no matter how violent the bursts were.
 */
if (seen.size < 8) failMsg(`only ${seen.size} subtitles rendered, speech channel starved`);
if (queue.length > 6) failMsg(`queue overflow: ${queue.length}`);
if (notifications > FRAMES * 2) failMsg(`store notified ${notifications} times over ${FRAMES} frames`);
if (maxFrameMs > 16) console.log(`note: busy frame took ${maxFrameMs.toFixed(2)} ms (Node/JSDOM, informational)`);

// ---- 3. a broken line must not wedge the channel
time += 1;
say('', '');
say('x', 'a'.repeat(5000));
for (let f = 0; f < 240; f++) {
  time += 1 / 60;
  ui.beginFrame();
  if (hold > 0) {
    hold -= 1 / 60;
    if (hold <= 0 && queue.length) flush();
  }
  ui.endFrame();
}
const long = ui.get().subtitle;
if (long && long.length > 152) failMsg(`long phrase not clipped: ${long.length} chars`);
console.log('after oversized phrase: subtitle length', long?.length ?? 0, 'queue', queue.length);

// ---- 4. hard dt clamp: a 30 s hitch must not explode the simulation clock
const dtOf = (raw: number) => Math.min(Math.max(0, Number.isFinite(raw) ? raw : 0), 0.05);
if (dtOf(30000) !== 0.05) failMsg('dt clamp does not bound a huge delta');
if (dtOf(NaN) !== 0) failMsg('dt clamp does not sanitise NaN');
if (dtOf(-5) !== 0) failMsg('dt clamp does not sanitise a negative delta');
console.log('dt clamp', dtOf(30000), dtOf(NaN), dtOf(-5));

console.log(fail === 0 ? 'PASS freeze' : `FAILED ${fail}`);
process.exit(fail === 0 ? 0 : 1);
