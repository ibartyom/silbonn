/**
 * Plan geometry for the procedural building.
 *
 * The generator no longer thinks in terms of one rectangle. A storey is a
 * *union of rectangles*: the base slab, one or two annexes bolted onto a
 * facade, minus notches cut out of the perimeter (a corner, an inner courtyard,
 * a stepped setback on the top floor) and minus the safety clearances around
 * the stair landings. Everything downstream - rooms, walls, slabs, the nav
 * grid - is derived from that union, which is what makes the outer contour
 * irregular without special-casing any of the consumers.
 *
 * The helpers here are pure geometry: no THREE, no world state, so the headless
 * audits can exercise them directly.
 */
import type { Rng } from './util';

export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export const R0 = (minX: number, maxX: number, minZ: number, maxZ: number): Rect => ({ minX, maxX, minZ, maxZ });

export function rectW(r: Rect) {
  return r.maxX - r.minX;
}
export function rectD(r: Rect) {
  return r.maxZ - r.minZ;
}
export function rectArea(r: Rect) {
  return Math.max(0, rectW(r)) * Math.max(0, rectD(r));
}
export function rectCenter(r: Rect) {
  return { x: (r.minX + r.maxX) / 2, z: (r.minZ + r.maxZ) / 2 };
}

/** point strictly inside a rectangle (margin shrinks the rect) */
export function inRect(r: Rect, x: number, z: number, margin = 0) {
  return x >= r.minX + margin && x <= r.maxX - margin && z >= r.minZ + margin && z <= r.maxZ - margin;
}

/** point inside any of the rectangles */
export function inRects(rs: readonly Rect[], x: number, z: number, margin = 0) {
  for (const r of rs) if (inRect(r, x, z, margin)) return true;
  return false;
}

export function rectsArea(rs: readonly Rect[]) {
  let a = 0;
  for (const r of rs) a += rectArea(r);
  return a;
}

/** bounding box of a rectangle list */
export function bounds(rs: readonly Rect[]): Rect {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const r of rs) {
    minX = Math.min(minX, r.minX);
    maxX = Math.max(maxX, r.maxX);
    minZ = Math.min(minZ, r.minZ);
    maxZ = Math.max(maxZ, r.maxZ);
  }
  return { minX, maxX, minZ, maxZ };
}

export function overlapArea(a: Rect, b: Rect) {
  const w = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const d = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
  return w > 0 && d > 0 ? w * d : 0;
}

/**
 * `rect` minus `hole`, returned as zero, one, two or four rectangles that tile
 * the remainder exactly. This is the workhorse behind L-shaped rooms: a room
 * rectangle clipped by a courtyard or a stair clearance comes back as two
 * rectangles that the room keeps as its `rects` list.
 */
export function subtractRect(rect: Rect, hole: Rect): Rect[] {
  if (overlapArea(rect, hole) <= 0) return [rect];
  const out: Rect[] = [];
  // top band (north of the hole)
  if (hole.minZ > rect.minZ) out.push({ minX: rect.minX, maxX: rect.maxX, minZ: rect.minZ, maxZ: Math.min(hole.minZ, rect.maxZ) });
  // bottom band (south of the hole)
  if (hole.maxZ < rect.maxZ) out.push({ minX: rect.minX, maxX: rect.maxX, minZ: Math.max(hole.maxZ, rect.minZ), maxZ: rect.maxZ });
  // middle strip, split left / right of the hole
  const z0 = Math.max(rect.minZ, hole.minZ);
  const z1 = Math.min(rect.maxZ, hole.maxZ);
  if (z1 > z0) {
    if (hole.minX > rect.minX) out.push({ minX: rect.minX, maxX: Math.min(hole.minX, rect.maxX), minZ: z0, maxZ: z1 });
    if (hole.maxX < rect.maxX) out.push({ minX: Math.max(hole.maxX, rect.minX), maxX: rect.maxX, minZ: z0, maxZ: z1 });
  }
  return out.filter((r) => rectW(r) > 0.05 && rectD(r) > 0.05);
}

/** subtract every hole from every rectangle, dropping crumbs and merging slivers */
export function clipRects(rects: readonly Rect[], holes: readonly Rect[], minSize = 0.9): Rect[] {
  let cur: Rect[] = rects.map((r) => ({ ...r }));
  for (const h of holes) {
    const next: Rect[] = [];
    for (const r of cur) next.push(...subtractRect(r, h));
    cur = next;
  }
  return cur.filter((r) => rectW(r) >= minSize && rectD(r) >= minSize);
}

/**
 * Merge two rectangles into one when they share a full edge and their union is
 * a rectangle. Used to tidy the BSP output (two leaves of the same band that
 * happen to line up) before rooms are created.
 */
export function mergeIfRect(a: Rect, b: Rect, eps = 0.02): Rect | null {
  if (Math.abs(a.minZ - b.minZ) < eps && Math.abs(a.maxZ - b.maxZ) < eps && Math.abs(a.maxX - b.minX) < eps) return { minX: a.minX, maxX: b.maxX, minZ: a.minZ, maxZ: a.maxZ };
  if (Math.abs(a.minZ - b.minZ) < eps && Math.abs(a.maxZ - b.maxZ) < eps && Math.abs(b.maxX - a.minX) < eps) return { minX: b.minX, maxX: a.maxX, minZ: a.minZ, maxZ: a.maxZ };
  if (Math.abs(a.minX - b.minX) < eps && Math.abs(a.maxX - b.maxX) < eps && Math.abs(a.maxZ - b.minZ) < eps) return { minX: a.minX, maxX: a.maxX, minZ: a.minZ, maxZ: b.maxZ };
  if (Math.abs(a.minX - b.minX) < eps && Math.abs(a.maxX - b.maxX) < eps && Math.abs(b.maxZ - a.minZ) < eps) return { minX: a.minX, maxX: a.maxX, minZ: b.minZ, maxZ: a.maxZ };
  return null;
}

/**
 * Recursive binary split of a rectangle.
 *
 * The classic BSP subdivision, but with two twists that matter for the look of
 * the building: the split ratio is biased per axis (rooms along a corridor come
 * out shallow and wide, corner rooms deep and square), and the recursion stops
 * early in one branch, so a band ends up with one large room and a cluster of
 * small ones instead of an even grid. Minimum sizes are enforced on every cut.
 */
export function bspSplit(
  rect: Rect,
  rng: Rng,
  minW: number,
  minD: number,
  maxDepth = 3,
  depth = 0,
  out: Rect[] = [],
): Rect[] {
  const w = rectW(rect);
  const d = rectD(rect);
  const canX = w >= minW * 2 + 0.4;
  const canZ = d >= minD * 2 + 0.4;
  const stop = depth >= maxDepth || (!canX && !canZ) || (depth > 0 && rng.chance(0.22));
  if (stop) {
    out.push(rect);
    return out;
  }
  // bias the axis by aspect: a wide band splits along x, a deep one along z
  const preferX = w / Math.max(0.001, d) > 1.25 ? 0.78 : 0.3;
  const splitX = canX && (!canZ || rng.chance(preferX));
  const lo = splitX ? minW : minD;
  const span = splitX ? w : d;
  const ratio = rng.range(0.36, 0.64);
  const cut = Math.min(span - lo, Math.max(lo, span * ratio));
  if (splitX) {
    const base = rect.minX;
    const x = base + cut;
    bspSplit({ ...rect, maxX: x }, rng, minW, minD, maxDepth, depth + 1, out);
    bspSplit({ ...rect, minX: x }, rng, minW, minD, maxDepth, depth + 1, out);
  } else {
    const z = rect.minZ + cut;
    bspSplit({ ...rect, maxZ: z }, rng, minW, minD, maxDepth, depth + 1, out);
    bspSplit({ ...rect, minZ: z }, rng, minW, minD, maxDepth, depth + 1, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wall derivation
// ---------------------------------------------------------------------------

/** one edge of a rectangle, with its outward normal */
export interface Edge {
  alongX: boolean;
  fixed: number;
  a: number;
  b: number;
  nx: number;
  nz: number;
}

export function rectEdges(r: Rect): Edge[] {
  return [
    { alongX: true, fixed: r.maxZ, a: r.minX, b: r.maxX, nx: 0, nz: 1 },
    { alongX: true, fixed: r.minZ, a: r.minX, b: r.maxX, nx: 0, nz: -1 },
    { alongX: false, fixed: r.maxX, a: r.minZ, b: r.maxZ, nx: 1, nz: 0 },
    { alongX: false, fixed: r.minX, a: r.minZ, b: r.maxZ, nx: -1, nz: 0 },
  ];
}

/**
 * Boundary of a rectangle union.
 *
 * Every rectangle contributes its four edges; an edge is kept only where the
 * outer face actually looks at open space, i.e. where a point pushed half a
 * wall thickness outward leaves the union. The result is the true silhouette of
 * the storey: the shared face between the base volume and an annex disappears,
 * the courtyard walls and the stepped setbacks appear as their own runs, and no
 * wall is ever built through the middle of the building.
 */
export function unionBoundary(footprint: readonly Rect[], outward = 0.22): Edge[] {
  const seen = new Set<string>();
  const out: Edge[] = [];
  for (const r of footprint) {
    for (const e of rectEdges(r)) {
      if (e.b - e.a < 0.2) continue;
      const px = e.alongX ? (e.a + e.b) / 2 : e.fixed + e.nx * outward;
      const pz = e.alongX ? e.fixed + e.nz * outward : (e.a + e.b) / 2;
      if (inRects(footprint, px, pz)) continue;
      // quantise so two rectangles sharing a boundary produce one run
      const key = `${e.alongX ? 'x' : 'z'}|${e.fixed.toFixed(2)}|${e.a.toFixed(2)}|${e.b.toFixed(2)}|${e.nx},${e.nz}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}

/** merge collinear, touching boundary edges into long runs */
export function mergeEdges(edges: readonly Edge[], eps = 0.05): Edge[] {
  const groups = new Map<string, Edge[]>();
  for (const e of edges) {
    const key = `${e.alongX ? 'x' : 'z'}|${e.fixed.toFixed(2)}|${e.nx},${e.nz}`;
    const list = groups.get(key);
    if (list) list.push(e);
    else groups.set(key, [e]);
  }
  const out: Edge[] = [];
  for (const list of groups.values()) {
    list.sort((p, q) => p.a - q.a);
    let cur: Edge | null = null;
    for (const e of list) {
      if (!cur) {
        cur = { ...e };
        continue;
      }
      if (e.a <= cur.b + eps) {
        cur.b = Math.max(cur.b, e.b);
        cur.a = Math.min(cur.a, e.a);
      } else {
        out.push(cur);
        cur = { ...e };
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

/**
 * Interior wall segments: every room edge whose outward face is still inside
 * the footprint is a partition (the facade pass owns the rest).
 */
export function interiorEdges(rooms: readonly (readonly Rect[])[], footprint: readonly Rect[], outward = 0.24): Edge[] {
  const out: Edge[] = [];
  for (const rects of rooms) {
    for (const r of rects) {
      for (const e of rectEdges(r)) {
        if (e.b - e.a < 0.2) continue;
        const px = e.alongX ? (e.a + e.b) / 2 : e.fixed + e.nx * outward;
        const pz = e.alongX ? e.fixed + e.nz * outward : (e.a + e.b) / 2;
        if (!inRects(footprint, px, pz)) continue; // facade
        out.push(e);
      }
    }
  }
  return out;
}

/**
 * Try to find the two rooms sharing a wall segment, used to place an opening
 * between two leaves that are connected but not merged. Returns the segment
 * midpoint and the normals.
 */
export function sharedEdge(a: Rect, b: Rect, minLen = 1.4, eps = 0.06): { alongX: boolean; fixed: number; a: number; b: number; nx: number; nz: number } | null {
  // vertical wall: a.maxX == b.minX (or the mirror)
  for (const [p, q, sign] of [
    [a, b, 1],
    [b, a, -1],
  ] as [Rect, Rect, number][]) {
    if (Math.abs(p.maxX - q.minX) < eps) {
      const z0 = Math.max(p.minZ, q.minZ);
      const z1 = Math.min(p.maxZ, q.maxZ);
      if (z1 - z0 >= minLen) return { alongX: false, fixed: p.maxX, a: z0, b: z1, nx: sign, nz: 0 };
    }
    if (Math.abs(p.maxZ - q.minZ) < eps) {
      const x0 = Math.max(p.minX, q.minX);
      const x1 = Math.min(p.maxX, q.maxX);
      if (x1 - x0 >= minLen) return { alongX: true, fixed: p.maxZ, a: x0, b: x1, nx: 0, nz: sign };
    }
  }
  return null;
}

/** rectangle covering both given rects (used for room bounds / door placement) */
export function unionRect(a: Rect, b: Rect): Rect {
  return { minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX), minZ: Math.min(a.minZ, b.minZ), maxZ: Math.max(a.maxZ, b.maxZ) };
}
