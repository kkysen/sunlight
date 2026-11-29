import { crownOpacity } from "./leaves";
import { createProjection, type LocalProjection } from "./projection";
import {
  convexWinding,
  DEFAULT_MAX_SHADOW_LENGTH_M,
  isSunUp,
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

/** A tree's shadow and the share of direct sun it blocks, with the shadow's box. */
export interface TreeShadow {
  readonly piece: ShadowPiece;
  readonly opacity: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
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
  // Only the piece is wanted: the opacity of 0 is a placeholder to build a `CastTreeShadow`, which is then discarded.
  return castTreeShadow(tree, projection, treeSun(sun), maxShadowLengthM, 0).piece;
}

/** What every tree's shadow under one sun shares, worked out once for all of them. */
interface TreeSun {
  /** Unit vector along the shadows (away from the sun). */
  ux: number;
  uy: number;
  /** Cotangent of the sun's altitude. */
  cotangent: number;
}

function treeSun(sun: SunPosition): TreeSun {
  const [ux, uy] = shadowDirection(sun);
  return { ux, uy, cotangent: 1 / Math.tan((sun.altitudeDeg * Math.PI) / 180) };
}

/** A tree's {@link TreeShadow} under a sun whose share is precomputed. */
function castTreeShadow(tree: Tree, projection: LocalProjection, sun: TreeSun, maxShadowLengthM: number, opacity: number): CastTreeShadow {
  const [x, y] = projection.project(tree.lng, tree.lat);
  const cotangent = Math.min(sun.cotangent, maxShadowLengthM / tree.topM);
  const { ux, uy } = sun;
  const middle = (tree.baseM + tree.topM) / 2;
  const half = (tree.topM - tree.baseM) / 2;
  const cx = x + ux * middle * cotangent;
  const cy = y + uy * middle * cotangent;
  const along = Math.hypot(tree.radiusM, half * cotangent) * EQUAL_AREA;
  const across = tree.radiusM * EQUAL_AREA;
  return new CastTreeShadow(opacity, cx, cy, ux, uy, along, across);
}

/**
 * A tree's shadow whose polygon is made only once its piece is first asked for:
 * a route plan's segments come near well under half the trees of most of its slices.
 * Its box is worked out from the same corners the polygon has, so it comes out the same to the bit.
 */
class CastTreeShadow implements TreeShadow {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  /** The polygon, once made. */
  private made: ShadowPiece | null = null;

  constructor(
    readonly opacity: number,
    /** Center of the ellipse. */
    private readonly cx: number,
    private readonly cy: number,
    /** Unit vector along the shadows. */
    private readonly ux: number,
    private readonly uy: number,
    /** Half-axes of the polygon, along and across the shadows. */
    private readonly along: number,
    private readonly across: number,
  ) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < SIDES; i++) {
      const px = cornerX(cx, ux, uy, along, across, i);
      const py = cornerY(cy, ux, uy, along, across, i);
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
  }

  /** The polygon, counterclockwise, boxed as `makePiece` boxes it. */
  get piece(): ShadowPiece {
    if (this.made === null) {
      const { cx, cy, ux, uy, along, across } = this;
      const ring: MetricRing = [];
      for (let i = 0; i < SIDES; i++) {
        ring.push([cornerX(cx, ux, uy, along, across, i), cornerY(cy, ux, uy, along, across, i)]);
      }
      const rings = [ring];
      const { minX, minY, maxX, maxY } = this;
      // Counterclockwise, with an area of three times `along * across`.
      const convex = convexWinding(3 * along * across);
      this.made = convex === undefined ? { rings, minX, minY, maxX, maxY } : { rings, minX, minY, maxX, maxY, convex };
    }
    return this.made;
  }
}

/**
 * The polygon's `i`th corner, east and north: counterclockwise, along the shadows,
 * then across them rotated a quarter turn left.
 */
function cornerX(cx: number, ux: number, uy: number, along: number, across: number, i: number): number {
  return cx + along * (COS[i] ?? 0) * ux - across * (SIN[i] ?? 0) * uy;
}

function cornerY(cy: number, ux: number, uy: number, along: number, across: number, i: number): number {
  return cy + along * (COS[i] ?? 0) * uy + across * (SIN[i] ?? 0) * ux;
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
  const shared = treeSun(sun);
  return trees.map((tree) => castTreeShadow(tree, projection, shared, maxShadowLengthM, tree.evergreen ? evergreen : deciduous));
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
