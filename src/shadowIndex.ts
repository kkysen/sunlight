import Flatbush from "flatbush";
import type { Building } from "./buildings";
import type { LocalProjection, MetricPoint } from "./projection";
import {
  buildingShadows,
  isSunUp,
  projectionFor,
  type BuildingShadow,
  type MetricRing,
  type ShadowOptions,
  type ShadowPiece,
} from "./shadow";
import type { SunPosition } from "./sun";

/** A straight stretch of path between two `[lng, lat]` points. */
export interface Segment {
  from: [lng: number, lat: number];
  to: [lng: number, lat: number];
}

/**
 * Per-building shadows for one sun position, indexed for fast segment queries.
 * Build it once per sun position with {@link createShadowIndex}, then query many segments.
 */
export interface ShadowIndex {
  /** True when the sun is at or below the horizon: everything is in shade. */
  readonly allShade: boolean;
  readonly projection: LocalProjection;
  readonly shadows: readonly BuildingShadow[];
  /** Static R-tree over the shadows' bounding boxes; absent when there are no shadows. */
  readonly tree: Flatbush | null;
}

/** Index the shadows cast by `buildings` for the given sun, for use with {@link shadedFraction}. */
export function createShadowIndex(
  buildings: readonly Building[],
  sun: SunPosition,
  options: ShadowOptions = {},
): ShadowIndex {
  const projection = projectionFor(buildings, options);
  if (!isSunUp(sun)) {
    return { allShade: true, projection, shadows: [], tree: null };
  }
  const shadows = buildingShadows(buildings, projection, sun, options.maxShadowLengthM) ?? [];
  if (shadows.length === 0) {
    return { allShade: false, projection, shadows, tree: null };
  }
  const tree = new Flatbush(shadows.length);
  for (const shadow of shadows) {
    tree.add(shadow.minX, shadow.minY, shadow.maxX, shadow.maxY);
  }
  tree.finish();
  return { allShade: false, projection, shadows, tree };
}

type Interval = [start: number, end: number];

/** Smallest gap between consecutive crossings that is worth testing, as a segment fraction. */
const MIN_PARAMETER_GAP = 1e-12;

/**
 * Slack on the edge parameter, so a segment passing exactly through a polygon vertex
 * is cut by both edges meeting there even when float noise puts the crossing a hair outside `[0, 1]`.
 * Extra cuts are harmless: every stretch is judged by its midpoint.
 */
const EDGE_EPSILON = 1e-9;

/** Even-odd point-in-polygon over all rings (outer ring and holes). */
function insideRings(x: number, y: number, rings: readonly MetricRing[]): boolean {
  let inside = false;
  for (const ring of rings) {
    let previous = ring[ring.length - 1];
    for (const current of ring) {
      if (previous !== undefined) {
        const [x0, y0] = previous;
        const [x1, y1] = current;
        if (y0 > y !== y1 > y && x < ((x1 - x0) * (y - y0)) / (y1 - y0) + x0) {
          inside = !inside;
        }
      }
      previous = current;
    }
  }
  return inside;
}

/**
 * Parameter intervals of the segment `a + t * (b - a)`, t in [0, 1], that lie inside the piece.
 * Holes are respected (even-odd over all rings).
 * The segment is cut at every crossing with a ring edge,
 * and each stretch between crossings is inside or outside as a whole, judged at its midpoint.
 * A stretch running exactly along an edge is a measure-zero tie decided by float noise.
 */
function pieceIntervals(
  a: MetricPoint,
  b: MetricPoint,
  piece: ShadowPiece,
  out: Interval[],
): void {
  const [ax, ay] = a;
  const rx = b[0] - ax;
  const ry = b[1] - ay;
  const cuts: number[] = [0, 1];
  for (const ring of piece.rings) {
    let previous = ring[ring.length - 1];
    for (const current of ring) {
      if (previous !== undefined) {
        const sx = current[0] - previous[0];
        const sy = current[1] - previous[1];
        const denominator = rx * sy - ry * sx;
        if (denominator !== 0) {
          const qx = previous[0] - ax;
          const qy = previous[1] - ay;
          const t = (qx * sy - qy * sx) / denominator;
          const u = (qx * ry - qy * rx) / denominator;
          if (t > 0 && t < 1 && u >= -EDGE_EPSILON && u <= 1 + EDGE_EPSILON) {
            cuts.push(t);
          }
        }
      }
      previous = current;
    }
  }
  cuts.sort((p, q) => p - q);
  for (let i = 0; i + 1 < cuts.length; i++) {
    const start = cuts[i] as number;
    const end = cuts[i + 1] as number;
    if (end - start <= MIN_PARAMETER_GAP) {
      continue;
    }
    const mid = (start + end) / 2;
    if (insideRings(ax + mid * rx, ay + mid * ry, piece.rings)) {
      out.push([start, end]);
    }
  }
}

/** Total length covered by a set of possibly overlapping intervals. */
function coveredLength(intervals: Interval[]): number {
  intervals.sort((p, q) => p[0] - q[0]);
  let total = 0;
  let current: Interval | undefined;
  for (const [start, end] of intervals) {
    if (current === undefined) {
      current = [start, end];
    } else if (start > current[1]) {
      total += current[1] - current[0];
      current = [start, end];
    } else if (end > current[1]) {
      current[1] = end;
    }
  }
  return current === undefined ? total : total + (current[1] - current[0]);
}

/**
 * Fraction (0 to 1) of the segment's length that lies in shadow, computed exactly:
 * the segment is intersected with every nearby building's shadow pieces,
 * the covered stretches are merged where they overlap, and their lengths are summed.
 * A stretch inside a building footprint counts as shaded (arcades, passages),
 * since the footprint is part of the building's shadow; a hole such as a courtyard does not.
 * A zero-length segment counts as 1 if its point is in shadow, else 0.
 * With the sun down the whole segment is in shade, so the result is 1.
 */
export function shadedFraction(segment: Segment, index: ShadowIndex): number {
  if (index.allShade) {
    return 1;
  }
  const tree = index.tree;
  if (tree === null) {
    return 0;
  }
  const a = index.projection.project(segment.from[0], segment.from[1]);
  const b = index.projection.project(segment.to[0], segment.to[1]);
  const intervals: Interval[] = [];
  const degenerate = a[0] === b[0] && a[1] === b[1];
  const hits = tree.search(
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
  );
  for (const hit of hits) {
    const shadow = index.shadows[hit];
    if (shadow === undefined) {
      continue;
    }
    for (const piece of shadow.pieces) {
      if (
        piece.maxX < Math.min(a[0], b[0]) ||
        piece.minX > Math.max(a[0], b[0]) ||
        piece.maxY < Math.min(a[1], b[1]) ||
        piece.minY > Math.max(a[1], b[1])
      ) {
        continue;
      }
      if (degenerate) {
        if (insideRings(a[0], a[1], piece.rings)) {
          return 1;
        }
      } else {
        pieceIntervals(a, b, piece, intervals);
      }
    }
  }
  if (degenerate) {
    return 0;
  }
  // Float noise in the crossing parameters can push the sum a hair past 1.
  return Math.min(1, coveredLength(intervals));
}
