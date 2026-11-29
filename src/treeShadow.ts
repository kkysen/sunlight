import { crownOpacity } from "./leaves";
import { createProjection, type LocalProjection } from "./projection";
import {
  convexWinding,
  DEFAULT_MAX_SHADOW_LENGTH_M,
  isSunUp,
  makePiece,
  shadowDirection,
  snap,
  unionAll,
  type MetricRing,
  type MultiPolygonCoordinates,
  type PolygonClippingPolygon,
  type ShadowOptions,
  type ShadowPiece,
} from "./shadow";
import type { SunPosition } from "./sun";
import type { Tree } from "./treeTiles";

/**
 * Tree shadows: each crown is an ellipsoid, a circle of `radiusM` from `baseM` up to `topM`,
 * whose shadow on flat ground is an ellipse.
 * With `c` half the crown's height and `h` its middle's height,
 * the ellipse is centered `h / tan(altitude)` away from the sun from the trunk,
 * `radiusM` wide across the sun's direction and `sqrt(radiusM^2 + (c / tan(altitude))^2)` along it,
 * so a low sun stretches it.
 * The trunk's own thin shadow is left out.
 * Unlike a building's, a tree's shadow is partial: it blocks {@link crownOpacity} of the sun.
 */

/** Sides of the polygon standing in for each shadow ellipse. */
const SIDES = 12;
/**
 * Scale from an ellipse to the inscribed polygon of the same area: sqrt(2 pi / (n sin(2 pi / n))).
 * The polygon so reaches past the ellipse, and prefilters (`treesForArea`, `treeReachManifest`) allow for it.
 */
export const EQUAL_AREA = Math.sqrt((2 * Math.PI) / (SIDES * Math.sin((2 * Math.PI) / SIDES)));
/** The polygon's vertex directions, computed once: a route plans tens of thousands of tree shadows. */
const COS = Array.from({ length: SIDES }, (_, i) => Math.cos((2 * Math.PI * i) / SIDES));
const SIN = Array.from({ length: SIDES }, (_, i) => Math.sin((2 * Math.PI * i) / SIDES));

/** A tree's shadow and the share of direct sun it blocks. */
export interface TreeShadow {
  piece: ShadowPiece;
  opacity: number;
}

/**
 * The ground shadow of one tree's crown, as a convex polygon in local meters.
 * The sun must be up. Like a building's, a shadow longer than `maxShadowLengthM` is shortened:
 * the treetop's shadow lands at most that far from the trunk.
 */
export function treeShadowPiece(
  tree: Tree,
  projection: LocalProjection,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
): ShadowPiece {
  const [x, y] = projection.project(tree.lng, tree.lat);
  const cotangent = Math.min(1 / Math.tan((sun.altitudeDeg * Math.PI) / 180), maxShadowLengthM / tree.topM);
  // Unit vector along the shadow (away from the sun).
  const [ux, uy] = shadowDirection(sun);
  const middle = (tree.baseM + tree.topM) / 2;
  const half = (tree.topM - tree.baseM) / 2;
  const cx = x + ux * middle * cotangent;
  const cy = y + uy * middle * cotangent;
  const along = Math.hypot(tree.radiusM, half * cotangent) * EQUAL_AREA;
  const across = tree.radiusM * EQUAL_AREA;
  const ring: MetricRing = [];
  for (let i = 0; i < SIDES; i++) {
    const a = along * (COS[i] ?? 0);
    const b = across * (SIN[i] ?? 0);
    // Counterclockwise: along, then across rotated a quarter turn left of it.
    ring.push([cx + a * ux - b * uy, cy + a * uy + b * ux]);
  }
  // Counterclockwise, with an area of three times `along * across`.
  return makePiece([ring], convexWinding(3 * along * across));
}

/** Every tree's shadow with its opacity on `date`, or an empty list with the sun down. */
export function treeShadows(
  trees: readonly Tree[],
  projection: LocalProjection,
  sun: SunPosition,
  date: Date,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
): TreeShadow[] {
  if (!isSunUp(sun)) {
    return [];
  }
  const deciduous = crownOpacity(false, date);
  const evergreen = crownOpacity(true, date);
  return trees.map((tree) => ({
    piece: treeShadowPiece(tree, projection, sun, maxShadowLengthM),
    opacity: tree.evergreen ? evergreen : deciduous,
  }));
}

/** Unioned tree shadows that block the same share of the sun, for drawing. */
export interface TreeShade {
  opacity: number;
  polygons: MultiPolygonCoordinates;
}

/**
 * Tree shadows unioned per opacity (deciduous and evergreen, one group when they're equal),
 * as `[lng, lat]` polygons. Empty with the sun down, when the building shadows already cover everything.
 */
export function mergedTreeShadows(
  trees: readonly Tree[],
  sun: SunPosition,
  date: Date,
  options: ShadowOptions = {},
): TreeShade[] {
  const first = trees[0];
  if (!isSunUp(sun) || first === undefined) {
    return [];
  }
  const reference = options.reference ?? { lng: first.lng, lat: first.lat };
  const projection = createProjection(reference.lng, reference.lat);
  const groups = new Map<number, PolygonClippingPolygon[]>();
  for (const shadow of treeShadows(trees, projection, sun, date, options.maxShadowLengthM)) {
    let group = groups.get(shadow.opacity);
    if (group === undefined) {
      group = [];
      groups.set(shadow.opacity, group);
    }
    group.push(shadow.piece.rings.map((ring) => ring.map(snap)));
  }
  return [...groups].map(([opacity, polygons]) => ({
    opacity,
    polygons: unionAll(polygons).map((polygon) =>
      polygon.map((ring) => ring.map(([x, y]) => projection.unproject(x, y))),
    ),
  }));
}
