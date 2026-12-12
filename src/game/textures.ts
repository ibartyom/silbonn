import * as THREE from 'three';
import { clamp, lerp } from './util';

function ph(x: number, y: number, s: number) {
  let h = (x * 374761393 + y * 668265263 + s * 982451653) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
// periodic value noise (tileable)
function pnoise(x: number, y: number, P: number, s: number) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const m = (n: number) => ((n % P) + P) % P;
  const a = ph(m(xi), m(yi), s);
  const b = ph(m(xi + 1), m(yi), s);
  const c = ph(m(xi), m(yi + 1), s);
  const d = ph(m(xi + 1), m(yi + 1), s);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}
function pfbm(x: number, y: number, P: number, oct: number, s: number) {
  let a = 0.5;
  let f = 1;
  let r = 0;
  for (let i = 0; i < oct; i++) {
    r += a * pnoise(x * f, y * f, P * f, s + i * 31);
    f *= 2;
    a *= 0.5;
  }
  return r;
}
const sstep = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/*
 * Procedural maps are pure functions of their parameters, so they are memoised
 * across missions. Regenerating the 512² asphalt fbm every restart cost ~2 s
 * of main-thread time; the cache removes that without touching the look.
 */
const texCache = new Map<string, unknown>();
function memo<T>(key: string, make: () => T): T {
  const hit = texCache.get(key);
  if (hit) return hit as T;
  const v = make();
  texCache.set(key, v);
  return v;
}

function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export interface SurfaceMaps {
  map: THREE.CanvasTexture;
  rough: THREE.CanvasTexture;
}

/** wet asphalt: dry patches rough ~0.85, puddles ~0.08-0.15 */
export function makeAsphalt(size = 512, wetness = 0.55, base = [42, 44, 48]): SurfaceMaps {
  return memo(`asphalt|${size}|${wetness}|${base.join(',')}`, () => makeAsphaltRaw(size, wetness, base));
}
function makeAsphaltRaw(size: number, wetness: number, base: number[]): SurfaceMaps {
  const c = canvas(size, size);
  const r = canvas(size, size);
  const cx = c.getContext('2d')!;
  const rx = r.getContext('2d')!;
  const ci = cx.createImageData(size, size);
  const ri = rx.createImageData(size, size);
  const P = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const puddleN = pfbm(u * P, v * P, P, 4, 5);
      const puddle = sstep(1 - wetness * 0.62 - 0.06, 1 - wetness * 0.62 + 0.06, puddleN);
      const grain = pnoise(u * 128, v * 128, 128, 9) * 0.6 + pnoise(u * 32, v * 32, 32, 3) * 0.4;
      const speck = ph(x, y, 4) > 0.985 ? 0.35 : 0;
      const patch = pfbm(u * 8, v * 8, 8, 3, 21);
      let lum = 0.62 + grain * 0.5 + speck + (patch - 0.5) * 0.4;
      lum *= 1 - puddle * 0.38;
      const i = (y * size + x) * 4;
      ci.data[i] = base[0] * lum;
      ci.data[i + 1] = base[1] * lum;
      ci.data[i + 2] = base[2] * lum * 1.04;
      ci.data[i + 3] = 255;
      const rough = lerp(0.9 - grain * 0.1, 0.09 + grain * 0.06, puddle);
      const rv = rough * 255;
      ri.data[i] = rv;
      ri.data[i + 1] = rv;
      ri.data[i + 2] = rv;
      ri.data[i + 3] = 255;
    }
  }
  cx.putImageData(ci, 0, 0);
  rx.putImageData(ri, 0, 0);
  const map = new THREE.CanvasTexture(c);
  const rough = new THREE.CanvasTexture(r);
  for (const t of [map, rough]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
  }
  map.colorSpace = THREE.SRGBColorSpace;
  return { map, rough };
}

/** paving slabs */
export function makePavement(size = 512): SurfaceMaps {
  return memo(`pavement|${size}`, () => makePavementRaw(size));
}
function makePavementRaw(size: number): SurfaceMaps {
  const c = canvas(size, size);
  const r = canvas(size, size);
  const cx = c.getContext('2d')!;
  const rx = r.getContext('2d')!;
  const ci = cx.createImageData(size, size);
  const ri = rx.createImageData(size, size);
  const slab = size / 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const gx = x % slab;
      const gy = y % slab;
      const seam = gx < 2 || gy < 2 ? 0.55 : 1;
      const n = pnoise(u * 64, v * 64, 64, 2) * 0.5 + pfbm(u * 6, v * 6, 6, 3, 8) * 0.5;
      const sl = ph(Math.floor(x / slab), Math.floor(y / slab), 3) * 0.12;
      const wet = sstep(0.62, 0.7, pfbm(u * 3, v * 3, 3, 3, 12));
      const lum = (0.7 + n * 0.45 + sl) * seam * (1 - wet * 0.25);
      const i = (y * size + x) * 4;
      ci.data[i] = 128 * lum;
      ci.data[i + 1] = 126 * lum;
      ci.data[i + 2] = 122 * lum;
      ci.data[i + 3] = 255;
      const rv = lerp(0.82, 0.15, wet) * 255;
      ri.data[i] = ri.data[i + 1] = ri.data[i + 2] = rv;
      ri.data[i + 3] = 255;
    }
  }
  cx.putImageData(ci, 0, 0);
  rx.putImageData(ri, 0, 0);
  const map = new THREE.CanvasTexture(c);
  const rough = new THREE.CanvasTexture(r);
  for (const t of [map, rough]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
  }
  map.colorSpace = THREE.SRGBColorSpace;
  return { map, rough };
}

/** subtle plaster / concrete grain used on walls */
export function makeGrain(base: number, size = 256, contrast = 0.25): THREE.CanvasTexture {
  return memo(`grain|${base}|${size}|${contrast}`, () => makeGrainRaw(base, size, contrast));
}
function makeGrainRaw(base: number, size: number, contrast: number): THREE.CanvasTexture {
  const c = canvas(size, size);
  const cx = c.getContext('2d')!;
  const im = cx.createImageData(size, size);
  const br = (base >> 16) & 255;
  const bg = (base >> 8) & 255;
  const bb = base & 255;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const n = pfbm(u * 8, v * 8, 8, 4, 41) * 0.6 + pnoise(u * 100, v * 100, 100, 7) * 0.4;
      const l = 1 - contrast + n * contrast * 2;
      const i = (y * size + x) * 4;
      im.data[i] = br * l;
      im.data[i + 1] = bg * l;
      im.data[i + 2] = bb * l;
      im.data[i + 3] = 255;
    }
  }
  cx.putImageData(im, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export function makeBrick(size = 256): THREE.CanvasTexture {
  return memo(`brick|${size}`, () => makeBrickRaw(size));
}
function makeBrickRaw(size: number): THREE.CanvasTexture {
  const c = canvas(size, size);
  const x = c.getContext('2d')!;
  x.fillStyle = '#4a3a34';
  x.fillRect(0, 0, size, size);
  const bh = size / 16;
  const bw = size / 6;
  for (let row = 0; row < 16; row++) {
    for (let col = -1; col < 7; col++) {
      const ox = (row % 2) * bw * 0.5;
      const v = ph(col, row, 1);
      const l = 60 + v * 28;
      x.fillStyle = `rgb(${l + 34},${l * 0.62 + 12},${l * 0.5 + 8})`;
      x.fillRect(col * bw + ox + 1.5, row * bh + 1.5, bw - 3, bh - 3);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export function makeFacade(seed: number, cols = 6, rows = 12): THREE.CanvasTexture {
  const w = 256;
  const h = 512;
  const c = canvas(w, h);
  const x = c.getContext('2d')!;
  x.fillStyle = '#1b1f26';
  x.fillRect(0, 0, w, h);
  const cw = w / cols;
  const rh = h / rows;
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < cols; k++) {
      const v = ph(k, r, seed);
      if (v > 0.62) x.fillStyle = v > 0.85 ? '#ffd493' : '#c6a470';
      else x.fillStyle = '#262c36';
      x.fillRect(k * cw + cw * 0.18, r * rh + rh * 0.2, cw * 0.64, rh * 0.58);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export function textTexture(text: string, color = '#ffffff', w = 512, h = 128, font = '700 72px Arial', bg?: string): THREE.CanvasTexture {
  const c = canvas(w, h);
  const x = c.getContext('2d')!;
  if (bg) {
    x.fillStyle = bg;
    x.fillRect(0, 0, w, h);
  }
  x.fillStyle = color;
  x.font = font;
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.fillText(text, w / 2, h / 2 + 4);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export function glowTexture(): THREE.CanvasTexture {
  const c = canvas(128, 128);
  const x = c.getContext('2d')!;
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

export function flashTexture(): THREE.CanvasTexture {
  const c = canvas(128, 128);
  const x = c.getContext('2d')!;
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,250,220,1)');
  g.addColorStop(0.3, 'rgba(255,190,90,0.8)');
  g.addColorStop(1, 'rgba(255,120,30,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  x.globalCompositeOperation = 'destination-in';
  const m = x.createLinearGradient(0, 0, 128, 0);
  m.addColorStop(0, 'rgba(0,0,0,0.2)');
  m.addColorStop(0.5, 'rgba(0,0,0,1)');
  m.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = m;
  x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

export function dotTexture(): THREE.CanvasTexture {
  const c = canvas(64, 64);
  const x = c.getContext('2d')!;
  x.fillStyle = '#fff';
  x.beginPath();
  x.arc(32, 32, 28, 0, Math.PI * 2);
  x.fill();
  return new THREE.CanvasTexture(c);
}

/** varnished plank floor */
export function makeWood(size = 512): SurfaceMaps {
  return memo(`wood|${size}`, () => makeWoodRaw(size));
}
function makeWoodRaw(size: number): SurfaceMaps {
  const c = canvas(size, size);
  const r = canvas(size, size);
  const cx = c.getContext('2d')!;
  const rx = r.getContext('2d')!;
  const ci = cx.createImageData(size, size);
  const ri = rx.createImageData(size, size);
  const rows = 8;
  const rh = size / rows;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / rh);
    for (let x = 0; x < size; x++) {
      const plank = (Math.floor((x / (size / 4)) + row * 0.5) % 2 + 2) % 2;
      const seed = 9 + row * 7 + plank * 3;
      const grain = pnoise(x / 14, y / 190, 64, seed) * 0.5 + pnoise(x / 220, y / 24, 64, seed + 5) * 0.5;
      const seam = x % (size / 4) < 2 ? 0.6 : 1;
      const lum = (0.82 + grain * 0.42 + ph(row, Math.floor(x / (size / 4)), 4) * 0.14) * seam;
      const i = (y * size + x) * 4;
      ci.data[i] = 150 * lum;
      ci.data[i + 1] = 108 * lum;
      ci.data[i + 2] = 70 * lum;
      ci.data[i + 3] = 255;
      const rv = (0.42 + grain * 0.22) * 255;
      ri.data[i] = ri.data[i + 1] = ri.data[i + 2] = rv;
      ri.data[i + 3] = 255;
    }
  }
  cx.putImageData(ci, 0, 0);
  rx.putImageData(ri, 0, 0);
  const map = new THREE.CanvasTexture(c);
  const rough = new THREE.CanvasTexture(r);
  for (const t of [map, rough]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
  }
  map.colorSpace = THREE.SRGBColorSpace;
  return { map, rough };
}

/** ceramic tiles for bathrooms / kitchens */
export function makeTile(size = 512, tone = 0.82): THREE.CanvasTexture {
  return memo(`tile|${size}|${tone}`, () => makeTileRaw(size, tone));
}
function makeTileRaw(size: number, tone: number): THREE.CanvasTexture {
  const c = canvas(size, size);
  const cx = c.getContext('2d')!;
  const im = cx.createImageData(size, size);
  const n = 6;
  const cell = size / n;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx = x % cell;
      const gy = y % cell;
      const grout = gx < 2 || gy < 2 ? 0.66 : 1;
      const v = 0.9 + ph(Math.floor(x / cell), Math.floor(y / cell), 17) * 0.16 + pnoise(x / 40, y / 40, 32, 3) * 0.08;
      const l = v * grout * tone * 255;
      const i = (y * size + x) * 4;
      im.data[i] = l;
      im.data[i + 1] = l * 0.99;
      im.data[i + 2] = l * 0.96;
      im.data[i + 3] = 255;
    }
  }
  cx.putImageData(im, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
