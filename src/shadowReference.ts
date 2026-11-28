import type { Building } from "./buildings";
import type { MetricPoint } from "./projection";
import { shadowOffset } from "./shadow";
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
