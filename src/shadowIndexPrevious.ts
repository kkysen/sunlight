/**
 * `shadedFraction` as it was before it was sped up, kept to check the faster one against:
 * without trees every result must be the same to the last bit, since routes are chosen by comparing sums of them,
 * and with trees the same but for rounding, since they are clipped another way.
 * It tests every tree's polygon, without the index's grid of them, so it also checks that the grid's boxes leave none out.
 * Test-only.
 */
import type { MetricPoint } from "./projection";
import type { MetricRing, ShadowPiece } from "./shadow";
import type { Segment, ShadowIndex } from "./shadowIndex";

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
 * Least distance, in meters, at which a segment counts as clear of a shadow:
 * far more than float noise and `EDGE_EPSILON`'s slack, so a shadow ruled out that far away
 * is one the full test would have found no stretch in.
 * It is also the float slack the R-tree query adds around the segment's box.
 */
const CLEARANCE_M = 1e-3;

/**
 * Whether both ends of the segment `a`-`b` lie outside the same edge of a convex ring,
 * at least {@link CLEARANCE_M} beyond its line, `winding` being the ring's (see `ShadowPiece.convex`).
 * The ring then lies wholly on the other side of that line, so the segment neither crosses an edge
 * (not even within the slack of `EDGE_EPSILON`) nor has a stretch inside it,
 * and {@link pieceIntervals} would find nothing.
 * With a low sun, a short segment passes the bounding-box test of many long, thin swept walls
 * that it doesn't touch, and this rules them out far more cheaply than cutting the segment by every edge.
 */
function clearOfConvex(a: MetricPoint, b: MetricPoint, ring: MetricRing, winding: 1 | -1): boolean {
  let previous = ring[ring.length - 1];
  for (const current of ring) {
    if (previous !== undefined) {
      const sx = current[0] - previous[0];
      const sy = current[1] - previous[1];
      // A point's side is its distance from the edge's line times the edge's length,
      // negative outside the edge (to its right when counterclockwise).
      // `|sx| + |sy|` is at least that length, so the clearance is never less than asked.
      const tolerance = -CLEARANCE_M * (Math.abs(sx) + Math.abs(sy));
      if (winding * (sx * (a[1] - previous[1]) - sy * (a[0] - previous[0])) < tolerance
          && winding * (sx * (b[1] - previous[1]) - sy * (b[0] - previous[0])) < tolerance) {
        return true;
      }
    }
    previous = current;
  }
  return false;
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
  if (piece.convex !== undefined && clearOfConvex(a, b, piece.rings[0] ?? [], piece.convex)) {
    return;
  }
  const rx = b[0] - ax;
  const ry = b[1] - ay;
  // The crossings found, in a buffer reused across calls: this runs millions of times per window.
  const cuts = crossingsBuffer;
  cuts[0] = 0;
  let count = 1;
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
            // Insertion sort, since there are only a few: `Array.prototype.sort` dominated the time.
            let i = count++;
            while (i > 1 && (cuts[i - 1] as number) > t) {
              cuts[i] = cuts[i - 1] as number;
              i--;
            }
            cuts[i] = t;
          }
        }
      }
      previous = current;
    }
  }
  cuts[count++] = 1;
  for (let i = 0; i + 1 < count; i++) {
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

/**
 * Scratch space for {@link pieceIntervals}: 0, the crossings in order, then 1.
 * It grows to the largest ring's edge count plus 2 and never shrinks, which is fine.
 */
const crossingsBuffer: number[] = [];

/** Most intervals {@link mergeIntervals} sorts by insertion, which takes time quadratic in their number. */
const MAX_INSERTION_SORT = 64;

/** Possibly overlapping intervals merged into disjoint ones, in order. */
function mergeIntervals(intervals: Interval[]): Interval[] {
  // By start: insertion sort is faster than `Array.prototype.sort` for the few a segment usually has.
  // Any order of equal starts merges the same.
  if (intervals.length > MAX_INSERTION_SORT) {
    intervals.sort((p, q) => p[0] - q[0]);
  } else {
    for (let i = 1; i < intervals.length; i++) {
      const interval = intervals[i] as Interval;
      let j = i;
      while (j > 0 && (intervals[j - 1] as Interval)[0] > interval[0]) {
        intervals[j] = intervals[j - 1] as Interval;
        j--;
      }
      intervals[j] = interval;
    }
  }
  const merged: Interval[] = [];
  let current: Interval | undefined;
  for (const [start, end] of intervals) {
    if (current === undefined || start > current[1]) {
      current = [start, end];
      merged.push(current);
    } else if (end > current[1]) {
      current[1] = end;
    }
  }
  return merged;
}

/** Total length covered by a set of possibly overlapping intervals. */
function coveredLength(intervals: Interval[]): number {
  return mergeIntervals(intervals).reduce((total, [start, end]) => total + end - start, 0);
}

/** A stretch of the segment under one tree's shadow, and the share of sun that tree blocks. */
type TreeInterval = [start: number, end: number, opacity: number];

/**
 * Shade along the segment, as a fraction of its length, from building shadows and tree shadows:
 * a stretch in a building's shadow counts fully, and elsewhere a stretch under trees counts as
 * the share of sun they block together, `1 - product(1 - opacity)`, so shade never adds past 1.
 */
function combinedShade(buildingIntervals: Interval[], treeIntervals: TreeInterval[]): number {
  const covered = mergeIntervals(buildingIntervals);
  const cuts = [0, 1];
  for (const [start, end] of covered) {
    cuts.push(start, end);
  }
  for (const [start, end] of treeIntervals) {
    cuts.push(start, end);
  }
  cuts.sort((p, q) => p - q);
  let shade = 0;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const start = cuts[i] as number;
    const end = cuts[i + 1] as number;
    if (end - start <= MIN_PARAMETER_GAP) {
      continue;
    }
    const mid = (start + end) / 2;
    if (covered.some(([s, e]) => s <= mid && mid <= e)) {
      shade += end - start;
      continue;
    }
    let light = 1;
    for (const [s, e, opacity] of treeIntervals) {
      if (s <= mid && mid <= e) {
        light *= 1 - opacity;
      }
    }
    shade += (end - start) * (1 - light);
  }
  return shade;
}

/**
 * Fraction (0 to 1) of the segment's length that lies in shadow, computed exactly:
 * the segment is intersected with every nearby building's shadow pieces,
 * the covered stretches are merged where they overlap, and their lengths are summed.
 * Tree shadows count as the share of sun they block (see `combinedShade`),
 * so a stretch under one bare tree in winter is half shaded.
 * A stretch inside a building footprint counts as shaded (arcades, passages),
 * since the footprint is part of the building's shadow; a hole such as a courtyard does not.
 * A zero-length segment counts as 1 if its point is in shadow, else 0.
 * With the sun down the whole segment is in shade, so the result is 1.
 */
export function previousShadedFraction(segment: Segment, index: ShadowIndex): number {
  if (index.allShade) {
    return 1;
  }
  const tree = index.tree;
  if (tree === null && index.treeGrid === null) {
    return 0;
  }
  const a = index.projection.project(segment.from[0], segment.from[1]);
  const b = index.projection.project(segment.to[0], segment.to[1]);
  const intervals: Interval[] = [];
  const degenerate = a[0] === b[0] && a[1] === b[1];
  const minX = Math.min(a[0], b[0]);
  const minY = Math.min(a[1], b[1]);
  const maxX = Math.max(a[0], b[0]);
  const maxY = Math.max(a[1], b[1]);
  // The R-tree finds the shadows whose boxes in its frame come within `CLEARANCE_M` of the segment's.
  // The rest lie farther than that from it, so they would add no stretch.
  // The building stretches are merged, so the order the R-tree finds them in doesn't matter.
  const [ux, uy] = index.along;
  const au = a[0] * ux + a[1] * uy;
  const av = a[1] * ux - a[0] * uy;
  const bu = b[0] * ux + b[1] * uy;
  const bv = b[1] * ux - b[0] * uy;
  const hits = tree === null ? [] : tree.search(
    Math.min(au, bu) - CLEARANCE_M,
    Math.min(av, bv) - CLEARANCE_M,
    Math.max(au, bu) + CLEARANCE_M,
    Math.max(av, bv) + CLEARANCE_M,
  );
  for (const hit of hits) {
    const shadow = index.shadows[hit];
    if (shadow === undefined) {
      continue;
    }
    for (const piece of shadow.pieces) {
      if (
        piece.maxX < minX ||
        piece.minX > maxX ||
        piece.maxY < minY ||
        piece.minY > maxY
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
  // In the order of `treeShadows`, so the product of their light comes out the same,
  // to the last bit, from an index over just some of the same trees in the same order
  // (as a route's slice indexes only the trees near the walks it allows).
  const treeIntervals: TreeInterval[] = [];
  let light = 1;
  for (const shadow of index.treeShadows) {
    const { piece } = shadow;
    if (piece.maxX < minX || piece.minX > maxX || piece.maxY < minY || piece.minY > maxY) {
      continue;
    }
    if (degenerate) {
      if (insideRings(a[0], a[1], shadow.piece.rings)) {
        light *= 1 - shadow.opacity;
      }
    } else {
      const found: Interval[] = [];
      pieceIntervals(a, b, shadow.piece, found);
      for (const [start, end] of found) {
        treeIntervals.push([start, end, shadow.opacity]);
      }
    }
  }
  if (degenerate) {
    return 1 - light;
  }
  // Float noise in the crossing parameters can push the sum a hair past 1.
  if (treeIntervals.length === 0) {
    return Math.min(1, coveredLength(intervals));
  }
  return Math.min(1, combinedShade(intervals, treeIntervals));
}
