import { crownOpacity } from "./leaves";
import { createProjection, type LocalProjection } from "./projection";
import {
  convexWinding,
  DEFAULT_MAX_SHADOW_LENGTH_M,
  isSunUp,
  mergeOutlines,
  shadowDirection,
  type MetricRing,
  type MultiPolygonCoordinates,
  type ShadowOptions,
  type ShadowPiece,
} from "./shadow";
import type { SunPosition } from "./sun";
import { TerrainShadow } from "./terrainShadow";
import type { TerrainField } from "./terrainTiles";
import type { Tree } from "./treeTiles";
import { latToGrid, lngToGrid } from "./walkGraph";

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
export interface TreeSun {
  /** Unit vector along the shadows (away from the sun). */
  ux: number;
  uy: number;
  /** Cotangent of the sun's altitude. */
  cotangent: number;
}

export function treeSun(sun: SunPosition): TreeSun {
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

/**
 * A tree's shadow on the level of its trunk's ground, with each corner moved to where the ray through it lands.
 * The ray is followed from where it grazes the crown, so ground rising past the trunk's shortens the shadow.
 * Unchanged where the trunk's ground isn't known.
 */
export function landedRing(
  ring: MetricRing,
  tree: Tree,
  field: TerrainField,
  terrain: TerrainShadow,
  projection: LocalProjection,
  { ux, uy, cotangent }: TreeSun,
  maxShadowLengthM: number,
): MetricRing {
  const groundM = field.groundAt(lngToGrid(tree.lng), latToGrid(tree.lat));
  if (Number.isNaN(groundM)) {
    return ring;
  }
  const flatCotangent = Math.min(cotangent, maxShadowLengthM / tree.topM);
  const middle = (tree.baseM + tree.topM) / 2;
  const half = (tree.topM - tree.baseM) / 2;
  const slant = (half * half * flatCotangent) / Math.hypot(tree.radiusM, half * flatCotangent);
  return ring.map(([x, y], i) => {
    // The corner's place around the ellipse sets how high its ray grazes the crown: highest at the far end.
    const grazeM = middle + slant * (COS[i] ?? 0);
    const backM = grazeM * flatCotangent;
    const fromX = x - backM * ux;
    const fromY = y - backM * uy;
    const [lng, lat] = projection.unproject(fromX, fromY);
    const reachM = terrain.landingM(lngToGrid(lng), latToGrid(lat), groundM + grazeM, maxShadowLengthM, groundM);
    return [fromX + reachM * ux, fromY + reachM * uy];
  });
}

/** Unioned tree shadows that block the same share of the sun, for drawing. */
export interface TreeShade {
  opacity: number;
  polygons: MultiPolygonCoordinates;
}

/**
 * Tree shadows unioned per opacity (deciduous and evergreen, one group when they're equal),
 * as `[lng, lat]` polygons. Empty with the sun down, when the building shadows already cover everything.
 * With a `field`, each corner is moved along the shadows to where its ray meets the terrain ({@link landedRing}).
 */
export function mergedTreeShadows(
  trees: readonly Tree[],
  sun: SunPosition,
  date: Date,
  options: ShadowOptions = {},
  field: TerrainField | null = null,
): TreeShade[] {
  const first = trees[0];
  if (!isSunUp(sun) || first === undefined) {
    return [];
  }
  const reference = options.reference ?? { lng: first.lng, lat: first.lat };
  const projection = createProjection(reference.lng, reference.lat);
  const groups = new Map<number, MetricRing[][]>();
  const maxShadowLengthM = options.maxShadowLengthM ?? DEFAULT_MAX_SHADOW_LENGTH_M;
  const terrain = field === null ? null : new TerrainShadow(field, sun, maxShadowLengthM, projection);
  const shadows = treeShadows(trees, projection, sun, date, maxShadowLengthM);
  const shared = treeSun(sun);
  for (const [i, shadow] of shadows.entries()) {
    let group = groups.get(shadow.opacity);
    if (group === undefined) {
      group = [];
      groups.set(shadow.opacity, group);
    }
    const tree = trees[i] as Tree;
    group.push(shadow.piece.rings.map((ring) =>
      (field === null || terrain === null ? ring : landedRing(ring, tree, field, terrain, projection, shared, maxShadowLengthM))));
  }
  return [...groups].map(([opacity, polygons]) => ({
    opacity,
    polygons: mergeOutlines(polygons, projection, options.clip),
  }));
}

/**
 * A tree's crown on uneven ground, for routing: the ellipsoid of the module comment,
 * standing on the ground at the trunk, `groundM` meters of elevation.
 */
export interface Crown {
  /** The trunk, in local meters. */
  x: number;
  y: number;
  groundM: number;
  /** Elevations of the crown's bottom and top, in meters. */
  bottomM: number;
  topM: number;
  radiusM: number;
}

/**
 * Where `w * w * q2 + w * q1 + q0 <= 0`, for a quadratic with `q2 >= 0` that is `0` only when `q1` is too
 * (a sum of squares of linear functions, minus a constant): `[lo, hi]` of `out`, or false when nowhere.
 */
function convexNonpositive(q2: number, q1: number, q0: number, out: { lo: number; hi: number }): boolean {
  if (q2 === 0) {
    out.lo = -Infinity;
    out.hi = Infinity;
    return q0 <= 0;
  }
  const discriminant = q1 * q1 - 4 * q2 * q0;
  if (discriminant < 0) {
    return false;
  }
  // The root of larger size first, then the other from their product, to keep the smaller one accurate.
  const big = -0.5 * (q1 + (q1 >= 0 ? Math.sqrt(discriminant) : -Math.sqrt(discriminant)));
  if (big === 0) {
    out.lo = 0;
    out.hi = 0;
    return true;
  }
  const first = big / q2;
  const second = q0 / big;
  out.lo = Math.min(first, second);
  out.hi = Math.max(first, second);
  return true;
}

/** Scratch space for {@link crownInterval}. */
const root = { lo: 0, hi: 0 };

/** The interval {@link crownInterval} found, when it returns true. */
export const crownFound = { lo: 0, hi: 0 };

/**
 * Whether a stretch is under a crown, and where: the part of `P(w) = A + w (B - A)`, `w` in `[0, 1]`,
 * with its ground linear from `zA` to `zB`, whose ray toward the sun passes through the crown
 * no more than `maxShadowLengthM` (along the ground) ahead of it, into {@link crownFound}.
 * `(dx, dy)` is the unit vector along the shadows and `t` the tangent of the sun's altitude.
 *
 * A point `P` at height `z` sees the sun along `Q(s) = (P - s d, z + s t)`, `s >= 0`.
 * With `D = P - trunk`, `h = z - center` (the crown's middle), `r` its radius and `c` its half height,
 * `Q(s)` is in the crown where `F(s) = |D - s d|^2 / r^2 + (h + s t)^2 / c^2 - 1 <= 0`,
 * `F(s) = a s^2 + b s + k` with `a = 1 / r^2 + t^2 / c^2`, `b = 2 (h t / c^2 - (D . d) / r^2)`, and `k = F(0)`.
 * The line meets the crown (`s-` to `s+`) when `b^2 - 4 a k >= 0`, which works out to
 * `G = ((D x d) / r)^2 + ((D . d) t + h)^2 / (c^2 + t^2 r^2) - 1 <= 0`: inside the crown's shadow cylinder,
 * whose cut by a level plane is the flat shadow ellipse.
 * It meets it ahead (`s+ >= 0`) when `b <= 0` (the chord's middle is ahead) or `k <= 0` (`P` is in the crown),
 * and within the cap (`s- <= cap`) when the same holds for `P` moved `cap` toward the sun: `b + 2 a cap >= 0` or `F(cap) <= 0`.
 * The points that are shaded so make the crown swept `cap` away from the sun, which is convex,
 * so a stretch (a straight line in 3D, the ground being linear) meets them in at most one interval.
 * Along the stretch `D`, `h`, `b` are linear in `w`, and `G`, `k`, and `F(cap)` are sums of squares of linear functions minus 1,
 * so each condition holds on an interval, found in closed form:
 * `{G <= 0, b <= 0}` and `{k <= 0}` are each an interval whose union is convex, so it is their hull, and likewise for the cap.
 */
export function crownInterval(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  zA: number,
  zB: number,
  crown: Crown,
  dx: number,
  dy: number,
  t: number,
  maxShadowLengthM: number,
): boolean {
  const r = crown.radiusM;
  const c = (crown.topM - crown.bottomM) / 2;
  const center = (crown.topM + crown.bottomM) / 2;
  const ir = 1 / (r * r);
  const ic = 1 / (c * c);
  const iq = 1 / (c * c + t * t * r * r);
  const a = ir + t * t * ic;
  // Along (`al`) and across (`ac`) the shadows from the trunk, and the height above the crown's middle, at `w = 0` and per unit of `w`.
  const px = ax - crown.x;
  const py = ay - crown.y;
  const ex = bx - ax;
  const ey = by - ay;
  const al0 = px * dx + py * dy;
  const al1 = ex * dx + ey * dy;
  const ac0 = px * dy - py * dx;
  const ac1 = ex * dy - ey * dx;
  const h0 = zA - center;
  const h1 = zB - zA;
  // `G`: the cylinder.
  const m0 = al0 * t + h0;
  const m1 = al1 * t + h1;
  const inCylinder = convexNonpositive(
    ac1 * ac1 * ir + m1 * m1 * iq,
    2 * (ac0 * ac1 * ir + m0 * m1 * iq),
    ac0 * ac0 * ir + m0 * m0 * iq - 1,
    root,
  );
  if (!inCylinder) {
    return false;
  }
  const cylinderLo = Math.max(root.lo, 0);
  const cylinderHi = Math.min(root.hi, 1);
  if (cylinderLo > cylinderHi) {
    return false;
  }
  // `b / 2`, linear in `w`.
  const half0 = h0 * t * ic - al0 * ir;
  const half1 = h1 * t * ic - al1 * ir;
  // Ahead: `{G <= 0, b <= 0}` hulled with `{k <= 0}`.
  let lo = Infinity;
  let hi = -Infinity;
  if (clipLinear(half0, half1, cylinderLo, cylinderHi, -1)) {
    lo = clip.lo;
    hi = clip.hi;
  }
  if (crownNonpositive(al0, al1, ac0, ac1, h0, h1, ir, ic)) {
    lo = Math.min(lo, root.lo);
    hi = Math.max(hi, root.hi);
  }
  lo = Math.max(lo, 0);
  hi = Math.min(hi, 1);
  if (!(lo <= hi)) {
    return false;
  }
  // Within the cap: the same for the point moved `cap` toward the sun, where `b / 2` grows by `a cap`.
  const cap = maxShadowLengthM;
  let capLo = Infinity;
  let capHi = -Infinity;
  if (clipLinear(half0 + a * cap, half1, cylinderLo, cylinderHi, 1)) {
    capLo = clip.lo;
    capHi = clip.hi;
  }
  if (crownNonpositive(al0 - cap, al1, ac0, ac1, h0 + cap * t, h1, ir, ic)) {
    capLo = Math.min(capLo, root.lo);
    capHi = Math.max(capHi, root.hi);
  }
  lo = Math.max(lo, capLo);
  hi = Math.min(hi, capHi);
  if (!(lo <= hi)) {
    return false;
  }
  crownFound.lo = lo;
  crownFound.hi = hi;
  return true;
}

/** Scratch space for {@link clipLinear}. */
const clip = { lo: 0, hi: 0 };

/**
 * The part of `[lo, hi]` where `sign * (c0 + c1 w) >= 0`, into {@link clip}, or false when none of it.
 */
function clipLinear(c0: number, c1: number, lo: number, hi: number, sign: 1 | -1): boolean {
  const s0 = sign * c0;
  const s1 = sign * c1;
  if (s1 > 0) {
    lo = Math.max(lo, -s0 / s1);
  } else if (s1 < 0) {
    hi = Math.min(hi, -s0 / s1);
  } else if (s0 < 0) {
    return false;
  }
  clip.lo = lo;
  clip.hi = hi;
  return lo <= hi;
}

/** Where the point along the stretch is inside the crown (`k <= 0`, see {@link crownInterval}), into `root`. */
function crownNonpositive(
  al0: number,
  al1: number,
  ac0: number,
  ac1: number,
  h0: number,
  h1: number,
  ir: number,
  ic: number,
): boolean {
  return convexNonpositive(
    (al1 * al1 + ac1 * ac1) * ir + h1 * h1 * ic,
    2 * ((al0 * al1 + ac0 * ac1) * ir + h0 * h1 * ic),
    (al0 * al0 + ac0 * ac0) * ir + h0 * h0 * ic - 1,
    root,
  );
}
