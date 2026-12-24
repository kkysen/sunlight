import type { Building } from "./buildings";
import type { MetricPoint } from "./projection";
import { HEADROOM_M, shadowDirection, shadowOffset } from "./shadow";
import type { SunPosition } from "./sun";
import { projection } from "./testBuildings";

/**
 * Brute-force reference for the shadow tests: slow and simple on purpose,
 * so it can be trusted independently of the exact geometry in `src/shadow.ts` and `src/shadowIndex.ts`.
 */

/** Small deterministic PRNG (mulberry32) so runs are comparable. */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A footprint (outer ring first, then holes) in local meters, with a height. */
export interface Shape {
  name: string;
  rings: MetricPoint[][];
  heightM: number;
}

export const SHAPES: readonly Shape[] = [
  {
    name: "L",
    rings: [[[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]],
    heightM: 12,
  },
  {
    name: "U",
    rings: [[[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]]],
    heightM: 15,
  },
  {
    name: "rotated diamond with a courtyard",
    rings: [
      [[0, -20], [20, 0], [0, 20], [-20, 0]],
      [[0, -8], [8, 0], [0, 8], [-8, 0]],
    ],
    heightM: 6,
  },
  {
    name: "10-point star",
    rings: [
      Array.from({ length: 10 }, (_, i): MetricPoint => {
        const radius = i % 2 === 1 ? 6 : 20;
        const angle = (i * Math.PI) / 5;
        return [radius * Math.cos(angle), radius * Math.sin(angle)];
      }),
    ],
    heightM: 9,
  },
];

export const SUNS: readonly SunPosition[] = [
  { azimuthDeg: 135, altitudeDeg: 30 },
  { azimuthDeg: 200, altitudeDeg: 50 },
  { azimuthDeg: 300, altitudeDeg: 20 },
  { azimuthDeg: 30, altitudeDeg: 60 },
];

export function toBuilding(shape: Shape): Building {
  return {
    rings: shape.rings.map((ring) => ring.map(([x, y]) => projection.unproject(x, y))),
    heightM: shape.heightM,
  };
}

/** Even-odd point-in-polygon over all rings. */
export function insideRings(x: number, y: number, rings: readonly MetricPoint[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as MetricPoint;
      const [xj, yj] = ring[j] as MetricPoint;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function cross(o: MetricPoint, p: MetricPoint, q: MetricPoint): number {
  return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
}

function segmentsTouch(a: MetricPoint, b: MetricPoint, c: MetricPoint, d: MetricPoint): boolean {
  return cross(c, d, a) * cross(c, d, b) <= 0 && cross(a, b, c) * cross(a, b, d) <= 0;
}

/**
 * A point is in shadow when the segment from it back along the shadow offset
 * (toward the sun) touches the solid footprint.
 * A point inside the footprint is therefore shaded too.
 */
export function pointInShadow(p: MetricPoint, shape: Shape, sun: SunPosition): boolean {
  const [dx, dy] = shadowOffset(shape.heightM, sun);
  const q: MetricPoint = [p[0] - dx, p[1] - dy];
  if (insideRings(p[0], p[1], shape.rings) || insideRings(q[0], q[1], shape.rings)) {
    return true;
  }
  for (const ring of shape.rings) {
    for (let i = 0; i < ring.length; i++) {
      if (segmentsTouch(p, q, ring[i] as MetricPoint, ring[(i + 1) % ring.length] as MetricPoint)) {
        return true;
      }
    }
  }
  return false;
}

/** Fraction of the segment `a` to `b` in shadow, by testing `samples` evenly spaced points. */
export function sampledShadedFraction(
  a: MetricPoint,
  b: MetricPoint,
  shape: Shape,
  sun: SunPosition,
  samples = 1000,
): number {
  let shaded = 0;
  for (let i = 0; i < samples; i++) {
    const t = (i + 0.5) / samples;
    if (pointInShadow([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], shape, sun)) {
      shaded++;
    }
  }
  return shaded / samples;
}

/** A building in local meters whose roof is at `roofM` meters of elevation, for the 3D reference. */
export interface Prism {
  rings: MetricPoint[][];
  roofM: number;
}

/**
 * Whether the point `p` at elevation `z` is in the prism's shadow in 3D:
 * the ray toward the sun, `p - s d` at elevation `z + s t` for `0 <= s <= maxShadowLengthM`,
 * passes through the prism below its roof (it has no floor: below the ground the ray would be in the terrain's own shadow).
 * Found by clipping the ray's ground track exactly against the footprint and checking its height where it first enters,
 * since it only climbs from there.
 */
export function pointInPrismShadow(
  p: MetricPoint,
  z: number,
  prism: Prism,
  sun: SunPosition,
  maxShadowLengthM: number,
): boolean {
  if (z <= prism.roofM - HEADROOM_M && insideRings(p[0], p[1], prism.rings)) {
    return true;
  }
  const [dx, dy] = shadowDirection(sun);
  const t = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const q: MetricPoint = [p[0] - maxShadowLengthM * dx, p[1] - maxShadowLengthM * dy];
  // Every crossing of the track with an edge, as a distance along it.
  const crossings: number[] = [];
  for (const ring of prism.rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as MetricPoint;
      const b = ring[(i + 1) % ring.length] as MetricPoint;
      const hit = crossing(p, q, a, b);
      if (hit !== null) {
        crossings.push(hit * maxShadowLengthM);
      }
    }
  }
  crossings.sort((m, n) => m - n);
  crossings.push(maxShadowLengthM);
  let previous = 0;
  for (const s of crossings) {
    const mid = (previous + s) / 2;
    if (s > previous && insideRings(p[0] - mid * dx, p[1] - mid * dy, prism.rings)) {
      return z + previous * t <= prism.roofM;
    }
    previous = s;
  }
  return false;
}

/** Where the segment `p`-`q` crosses the segment `a`-`b`, as a fraction of `p`-`q`, or null. */
function crossing(p: MetricPoint, q: MetricPoint, a: MetricPoint, b: MetricPoint): number | null {
  const rx = q[0] - p[0];
  const ry = q[1] - p[1];
  const sx = b[0] - a[0];
  const sy = b[1] - a[1];
  const denominator = rx * sy - ry * sx;
  if (denominator === 0) {
    return null;
  }
  const along = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / denominator;
  const onEdge = ((a[0] - p[0]) * ry - (a[1] - p[1]) * rx) / denominator;
  return along >= 0 && along <= 1 && onEdge >= 0 && onEdge <= 1 ? along : null;
}

/** A tree's crown in local meters for the 3D reference: an ellipsoid around `(x, y)`, from `bottomM` to `topM` of elevation. */
export interface Ellipsoid {
  x: number;
  y: number;
  bottomM: number;
  topM: number;
  radiusM: number;
}

/**
 * Whether the point `p` at elevation `z` is under the crown in 3D:
 * the ray toward the sun, for `0 <= s <= maxShadowLengthM` along the ground, passes through the ellipsoid.
 * Found by scaling the crown to the unit sphere, which keeps the ray a straight segment,
 * and checking that segment's distance from the sphere's center.
 */
export function pointUnderCrown(
  p: MetricPoint,
  z: number,
  crown: Ellipsoid,
  sun: SunPosition,
  maxShadowLengthM: number,
): boolean {
  const [dx, dy] = shadowDirection(sun);
  const t = Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const half = (crown.topM - crown.bottomM) / 2;
  const middle = (crown.topM + crown.bottomM) / 2;
  const start = [(p[0] - crown.x) / crown.radiusM, (p[1] - crown.y) / crown.radiusM, (z - middle) / half];
  const step = [-dx / crown.radiusM, -dy / crown.radiusM, t / half];
  const startDotStep = (start[0] as number) * (step[0] as number) + (start[1] as number) * (step[1] as number)
    + (start[2] as number) * (step[2] as number);
  const stepSquared = (step[0] as number) ** 2 + (step[1] as number) ** 2 + (step[2] as number) ** 2;
  const s = Math.min(Math.max(-startDotStep / stepSquared, 0), maxShadowLengthM);
  const closest = start.map((value, i) => value + s * (step[i] as number));
  return Math.hypot(...closest) <= 1;
}

/**
 * The fraction of the segment `a`-`b`, with its ground linear from `zA` to `zB`, for which `shaded(point, z)` holds,
 * found by testing `samples` evenly spaced points and bisecting each change between neighbors to float precision.
 * Exact unless a shaded or lit stretch fits between two samples.
 */
export function bisectedFraction(
  a: MetricPoint,
  b: MetricPoint,
  zA: number,
  zB: number,
  shaded: (point: MetricPoint, z: number) => boolean,
  samples = 2000,
): number {
  const at = (w: number): boolean => shaded([a[0] + w * (b[0] - a[0]), a[1] + w * (b[1] - a[1])], zA + w * (zB - zA));
  let total = 0;
  let previousW = 0;
  let previous = at(0);
  let start = previous ? 0 : NaN;
  for (let i = 1; i <= samples; i++) {
    const w = i / samples;
    const value = at(w);
    if (value !== previous) {
      let lo = previousW;
      let hi = w;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        if (at(mid) === previous) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const edge = (lo + hi) / 2;
      if (value) {
        start = edge;
      } else {
        total += edge - start;
      }
    }
    previous = value;
    previousW = w;
  }
  if (previous) {
    total += 1 - start;
  }
  return total;
}
