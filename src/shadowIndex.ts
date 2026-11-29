import Flatbush from "flatbush";
import type { Building } from "./buildings";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import {
  buildingShadows,
  isSunUp,
  projectionFor,
  shadowDirection,
  SweptShadow,
  widenFrameBox,
  type BuildingShadow,
  type FootprintCache,
  type MetricRing,
  type ShadowOptions,
  type ShadowPiece,
} from "./shadow";
import type { ShedPolygon } from "./sheds";
import type { SunPosition } from "./sun";
import { treeShadows, type TreeShadow } from "./treeShadow";
import type { Tree } from "./treeTiles";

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
  /** Unit vector along the shadows, away from the sun: the first axis of the frame `tree` uses. */
  readonly along: readonly [x: number, y: number];
  /**
   * Static R-tree over the shadows' bounding boxes in a frame turned to `along` (see `frameIndex`);
   * absent when there are no shadows.
   */
  readonly tree: Flatbush | null;
  /** Tree shadows, which block only part of the sun. */
  readonly treeShadows: readonly TreeShadow[];
  /** Static R-tree over the tree shadows' bounding boxes; absent when there are none. */
  readonly treeTree: Flatbush | null;
}

export interface ShadowIndexOptions extends ShadowOptions {
  /** Street trees to add, and the date that sets their leaves. */
  trees?: { trees: readonly Tree[]; date: Date };
  /** Sidewalk shed bands, in shade whatever the sun does (see `src/sheds.ts`). */
  sheds?: readonly ShedPolygon[];
  /** Footprints to reuse and keep, for indexing several suns over the same buildings (see `FootprintCache`). */
  footprints?: FootprintCache;
}

/** A shed band as a shadow: one piece, the band itself. */
function shedShadow(polygon: ShedPolygon, projection: LocalProjection): BuildingShadow {
  const rings = polygon.map((ring) => ring.map(([lng, lat]) => projection.project(lng, lat)));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of rings[0] ?? []) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const box = { minX, minY, maxX, maxY };
  return { pieces: [{ rings, ...box }], ...box };
}

/**
 * Static R-tree over the shadows' bounding boxes in the frame whose first axis runs along the shadows
 * (`along`) and whose second runs across them.
 * A building's shadow there is a box no wider than the building,
 * where its box in local meters, with a low sun on a diagonal, covers whole blocks
 * and so passes hundreds of swept walls to every segment query.
 */
function frameIndex(shadows: readonly BuildingShadow[], along: readonly [number, number]): Flatbush | null {
  if (shadows.length === 0) {
    return null;
  }
  const [ux, uy] = along;
  const index = new Flatbush(shadows.length);
  const box = new Float64Array(4);
  for (const shadow of shadows) {
    box[0] = Infinity;
    box[1] = Infinity;
    box[2] = -Infinity;
    box[3] = -Infinity;
    if (shadow instanceof SweptShadow) {
      // Without sweeping its walls, which most queries never need.
      shadow.frameBox(ux, uy, box);
    } else {
      for (const piece of shadow.pieces) {
        for (const [x, y] of piece.rings[0] ?? []) {
          widenFrameBox(box, x, y, ux, uy);
        }
      }
    }
    index.add(box[0] as number, box[1] as number, box[2] as number, box[3] as number);
  }
  index.finish();
  return index;
}

function boxIndex(boxes: ReadonlyArray<{ minX: number; minY: number; maxX: number; maxY: number }>): Flatbush | null {
  if (boxes.length === 0) {
    return null;
  }
  const index = new Flatbush(boxes.length);
  for (const box of boxes) {
    index.add(box.minX, box.minY, box.maxX, box.maxY);
  }
  index.finish();
  return index;
}

/** Index the shadows cast by `buildings` (and trees) for the given sun, for use with {@link shadedFraction}. */
export function createShadowIndex(
  buildings: readonly Building[],
  sun: SunPosition,
  options: ShadowIndexOptions = {},
): ShadowIndex {
  const firstTree = options.trees?.trees[0];
  const projection = buildings.length === 0 && options.reference === undefined && firstTree !== undefined
    ? createProjection(firstTree.lng, firstTree.lat)
    : projectionFor(buildings, options);
  if (!isSunUp(sun)) {
    return { allShade: true, projection, shadows: [], along: [0, 1], tree: null, treeShadows: [], treeTree: null };
  }
  // A shed shades the sidewalk under it the same way a building's shadow does.
  const shadows = [
    ...(buildingShadows(buildings, projection, sun, options.maxShadowLengthM, options.footprints) ?? []),
    ...(options.sheds ?? []).map((polygon) => shedShadow(polygon, projection)),
  ];
  const trees = options.trees === undefined
    ? []
    : treeShadows(options.trees.trees, projection, sun, options.trees.date, options.maxShadowLengthM);
  const along = shadowDirection(sun);
  return {
    allShade: false,
    projection,
    shadows,
    along,
    tree: frameIndex(shadows, along),
    treeShadows: trees,
    // By the shadows' own boxes, so that no tree's polygon is made until a query reaches it.
    treeTree: boxIndex(trees),
  };
}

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
  // Indexed loops rather than `for...of` and destructuring: this runs tens of millions of times per window.
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r] as MetricRing;
    const last = ring[ring.length - 1];
    if (last === undefined) {
      continue;
    }
    let x0 = last[0];
    let y0 = last[1];
    for (let i = 0; i < ring.length; i++) {
      const current = ring[i] as MetricPoint;
      const x1 = current[0];
      const y1 = current[1];
      if (y0 > y !== y1 > y && x < ((x1 - x0) * (y - y0)) / (y1 - y0) + x0) {
        inside = !inside;
      }
      x0 = x1;
      y0 = y1;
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
function clearOfConvex(ax: number, ay: number, bx: number, by: number, ring: MetricRing, winding: 1 | -1): boolean {
  const last = ring[ring.length - 1];
  if (last === undefined) {
    return false;
  }
  let px = last[0];
  let py = last[1];
  for (let i = 0; i < ring.length; i++) {
    const current = ring[i] as MetricPoint;
    const cx = current[0];
    const cy = current[1];
    const sx = cx - px;
    const sy = cy - py;
    // A point's side is its distance from the edge's line times the edge's length,
    // negative outside the edge (to its right when counterclockwise).
    // `|sx| + |sy|` is at least that length, so the clearance is never less than asked.
    const tolerance = -CLEARANCE_M * (Math.abs(sx) + Math.abs(sy));
    if (winding * (sx * (ay - py) - sy * (ax - px)) < tolerance
        && winding * (sx * (by - py) - sy * (bx - px)) < tolerance) {
      return true;
    }
    px = cx;
    py = cy;
  }
  return false;
}

/**
 * Intervals of the segment's parameter, as starts and ends at the same position in two arrays,
 * the first `count` of which are in use.
 * Shade queries run hundreds of thousands of times per route, so they reuse a few of these
 * instead of allocating an array per interval.
 */
interface Intervals {
  starts: number[];
  ends: number[];
  count: number;
}

function intervals(): Intervals {
  return { starts: [], ends: [], count: 0 };
}

function addInterval(out: Intervals, start: number, end: number): void {
  out.starts[out.count] = start;
  out.ends[out.count] = end;
  out.count++;
}

/**
 * Add to `out` the parameter intervals of the segment `a + t * (b - a)`, t in [0, 1], that lie inside the piece.
 * Holes are respected (even-odd over all rings).
 * The segment is cut at every crossing with a ring edge,
 * and each stretch between crossings is inside or outside as a whole, judged at its midpoint.
 * A stretch running exactly along an edge is a measure-zero tie decided by float noise.
 */
function pieceIntervals(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  piece: ShadowPiece,
  out: Intervals,
): void {
  if (piece.convex !== undefined && clearOfConvex(ax, ay, bx, by, piece.rings[0] ?? [], piece.convex)) {
    return;
  }
  const rx = bx - ax;
  const ry = by - ay;
  // The crossings found, in a buffer reused across calls: this runs millions of times per window.
  const cuts = crossingsBuffer;
  cuts[0] = 0;
  let count = 1;
  const rings = piece.rings;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r] as MetricRing;
    const last = ring[ring.length - 1];
    if (last === undefined) {
      continue;
    }
    let px = last[0];
    let py = last[1];
    for (let k = 0; k < ring.length; k++) {
      const current = ring[k] as MetricPoint;
      const cx = current[0];
      const cy = current[1];
      const sx = cx - px;
      const sy = cy - py;
      const denominator = rx * sy - ry * sx;
      if (denominator !== 0) {
        const qx = px - ax;
        const qy = py - ay;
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
      px = cx;
      py = cy;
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
      addInterval(out, start, end);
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

/** Possibly overlapping intervals merged, in place, into disjoint ones in order. */
function mergeIntervals(found: Intervals): void {
  const { starts, ends, count } = found;
  // By start: insertion sort is faster than `Array.prototype.sort` for the few a segment usually has.
  // Any order of equal starts merges the same.
  if (count > MAX_INSERTION_SORT) {
    const pairs = starts.slice(0, count).map((start, i): [number, number] => [start, ends[i] as number]);
    pairs.sort((p, q) => p[0] - q[0]);
    pairs.forEach(([start, end], i) => {
      starts[i] = start;
      ends[i] = end;
    });
  } else {
    for (let i = 1; i < count; i++) {
      const start = starts[i] as number;
      const end = ends[i] as number;
      let j = i;
      while (j > 0 && (starts[j - 1] as number) > start) {
        starts[j] = starts[j - 1] as number;
        ends[j] = ends[j - 1] as number;
        j--;
      }
      starts[j] = start;
      ends[j] = end;
    }
  }
  // Merged intervals are written over the sorted ones, never ahead of the one being read.
  let merged = 0;
  for (let i = 0; i < count; i++) {
    const start = starts[i] as number;
    const end = ends[i] as number;
    if (merged === 0 || start > (ends[merged - 1] as number)) {
      starts[merged] = start;
      ends[merged] = end;
      merged++;
    } else if (end > (ends[merged - 1] as number)) {
      ends[merged - 1] = end;
    }
  }
  found.count = merged;
}

/** Total length covered by a set of possibly overlapping intervals, which it merges. */
function coveredLength(found: Intervals): number {
  mergeIntervals(found);
  let total = 0;
  for (let i = 0; i < found.count; i++) {
    // Summed as `(total + end) - start`, the order this has always added in, so the sum is the same to the bit.
    total = total + (found.ends[i] as number) - (found.starts[i] as number);
  }
  return total;
}

/** Stretches of the segment under trees' shadows, with the share of sun each tree blocks at the same position. */
interface TreeIntervals extends Intervals {
  opacities: number[];
}

/** Scratch space for {@link combinedShade}: 0, 1, and every interval's ends, sorted. */
let cutsBuffer = new Float64Array(64);

/**
 * Shade along the segment, as a fraction of its length, from building shadows and tree shadows:
 * a stretch in a building's shadow counts fully, and elsewhere a stretch under trees counts as
 * the share of sun they block together, `1 - product(1 - opacity)`, so shade never adds past 1.
 */
function combinedShade(buildingIntervals: Intervals, treeIntervals: TreeIntervals): number {
  mergeIntervals(buildingIntervals);
  const covered = buildingIntervals;
  const size = 2 + 2 * (covered.count + treeIntervals.count);
  if (cutsBuffer.length < size) {
    cutsBuffer = new Float64Array(Math.max(size, 2 * cutsBuffer.length));
  }
  let n = 0;
  cutsBuffer[n++] = 0;
  cutsBuffer[n++] = 1;
  for (let i = 0; i < covered.count; i++) {
    cutsBuffer[n++] = covered.starts[i] as number;
    cutsBuffer[n++] = covered.ends[i] as number;
  }
  for (let i = 0; i < treeIntervals.count; i++) {
    cutsBuffer[n++] = treeIntervals.starts[i] as number;
    cutsBuffer[n++] = treeIntervals.ends[i] as number;
  }
  // Numerically, as the comparator sort before did; the cuts hold no NaN or -0 for the orders to differ on.
  const cuts = cutsBuffer.subarray(0, n).sort();
  let shade = 0;
  for (let i = 0; i + 1 < n; i++) {
    const start = cuts[i] as number;
    const end = cuts[i + 1] as number;
    if (end - start <= MIN_PARAMETER_GAP) {
      continue;
    }
    const mid = (start + end) / 2;
    let inBuilding = false;
    for (let j = 0; j < covered.count; j++) {
      if ((covered.starts[j] as number) <= mid && mid <= (covered.ends[j] as number)) {
        inBuilding = true;
        break;
      }
    }
    if (inBuilding) {
      shade += end - start;
      continue;
    }
    let light = 1;
    for (let j = 0; j < treeIntervals.count; j++) {
      if ((treeIntervals.starts[j] as number) <= mid && mid <= (treeIntervals.ends[j] as number)) {
        light *= 1 - (treeIntervals.opacities[j] as number);
      }
    }
    shade += (end - start) * (1 - light);
  }
  return shade;
}

/** The stretches {@link shadedFractionBetween} finds, reused across calls. */
const buildingFound = intervals();
const treeFound: TreeIntervals = { ...intervals(), opacities: [] };

/** R-tree hits, collected by {@link collectHit} instead of into a new array per query. */
let hitBuffer = new Uint32Array(64);
let hitCount = 0;

/** A Flatbush filter that records each hit in {@link hitBuffer} and keeps none in the result array. */
function collectHit(hit: number): boolean {
  if (hitCount === hitBuffer.length) {
    const grown = new Uint32Array(2 * hitBuffer.length);
    grown.set(hitBuffer);
    hitBuffer = grown;
  }
  hitBuffer[hitCount++] = hit;
  return false;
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
export function shadedFraction(segment: Segment, index: ShadowIndex): number {
  if (index.allShade) {
    return 1;
  }
  if (index.tree === null && index.treeTree === null) {
    return 0;
  }
  return shadedFractionBetween(
    index.projection.project(segment.from[0], segment.from[1]),
    index.projection.project(segment.to[0], segment.to[1]),
    index,
  );
}

/**
 * {@link shadedFraction} of the segment from `a` to `b`, already in the index's local meters,
 * so a path of many segments projects each of its points once.
 */
export function shadedFractionBetween(a: MetricPoint, b: MetricPoint, index: ShadowIndex): number {
  if (index.allShade) {
    return 1;
  }
  const tree = index.tree;
  if (tree === null && index.treeTree === null) {
    return 0;
  }
  const [ax, ay] = a;
  const [bx, by] = b;
  const degenerate = ax === bx && ay === by;
  const minX = Math.min(ax, bx);
  const minY = Math.min(ay, by);
  const maxX = Math.max(ax, bx);
  const maxY = Math.max(ay, by);
  // The R-tree finds the shadows whose boxes in its frame come within `CLEARANCE_M` of the segment's.
  // The rest lie farther than that from it, so they would add no stretch.
  // The building stretches are merged, so the order the R-tree finds them in doesn't matter.
  const [ux, uy] = index.along;
  const au = ax * ux + ay * uy;
  const av = ay * ux - ax * uy;
  const bu = bx * ux + by * uy;
  const bv = by * ux - bx * uy;
  hitCount = 0;
  tree?.search(
    Math.min(au, bu) - CLEARANCE_M,
    Math.min(av, bv) - CLEARANCE_M,
    Math.max(au, bu) + CLEARANCE_M,
    Math.max(av, bv) + CLEARANCE_M,
    collectHit,
  );
  buildingFound.count = 0;
  // Once one piece covers the whole segment, the rest can only add stretches inside `[0, 1]`,
  // which merge into it to the same `[0, 1]`, so they aren't cut.
  // With a low sun, a sidewalk segment is often wholly inside several overlapping pieces of each building's shadow.
  shadows: for (let h = 0; h < hitCount; h++) {
    const shadow = index.shadows[hitBuffer[h] as number];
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
        if (insideRings(ax, ay, piece.rings)) {
          return 1;
        }
      } else {
        const first = buildingFound.count;
        pieceIntervals(ax, ay, bx, by, piece, buildingFound);
        if (buildingFound.count === first + 1 && buildingFound.starts[first] === 0 && buildingFound.ends[first] === 1) {
          buildingFound.starts[0] = 0;
          buildingFound.ends[0] = 1;
          buildingFound.count = 1;
          break shadows;
        }
      }
    }
  }
  // In the order of `treeShadows`, not the R-tree's, so the product of their light comes out the same,
  // to the last bit, from an index over just some of the same trees in the same order
  // (as a route's slice indexes only the trees near the walks it allows).
  hitCount = 0;
  index.treeTree?.search(minX, minY, maxX, maxY, collectHit);
  const treeHits = hitBuffer.subarray(0, hitCount).sort();
  treeFound.count = 0;
  let light = 1;
  for (const hit of treeHits) {
    const shadow = index.treeShadows[hit];
    if (shadow === undefined) {
      continue;
    }
    if (degenerate) {
      if (insideRings(ax, ay, shadow.piece.rings)) {
        light *= 1 - shadow.opacity;
      }
    } else {
      const first = treeFound.count;
      pieceIntervals(ax, ay, bx, by, shadow.piece, treeFound);
      for (let i = first; i < treeFound.count; i++) {
        treeFound.opacities[i] = shadow.opacity;
      }
    }
  }
  if (degenerate) {
    return 1 - light;
  }
  // Float noise in the crossing parameters can push the sum a hair past 1.
  if (treeFound.count === 0) {
    return Math.min(1, coveredLength(buildingFound));
  }
  return Math.min(1, combinedShade(buildingFound, treeFound));
}
