import { union } from "polygon-clipping";
import type { Building } from "./buildings";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import { isSunUp, type SunPosition } from "./sun";
import { TileBuilding, type DecodedTile } from "./tiles";

/** A ring of local-meter points, not closed (the last point is not a repeat of the first). */
export type MetricRing = MetricPoint[];

/** GeoJSON-ready MultiPolygon coordinates: polygons of rings of `[lng, lat]`. */
export type MultiPolygonCoordinates = Array<Array<Array<[lng: number, lat: number]>>>;

/**
 * Default cap on the length of a single shadow, in meters.
 * A sun near the horizon would otherwise throw shadows of many kilometers
 * (height / tan(altitude)), which are useless for walking routes and costly to draw.
 */
export const DEFAULT_MAX_SHADOW_LENGTH_M = 2000;

export interface ShadowOptions {
  /**
   * Longest shadow to cast, in meters, default {@link DEFAULT_MAX_SHADOW_LENGTH_M}.
   * A building whose true shadow would be longer gets one of exactly this length,
   * so shadows of tall buildings with a very low sun are truncated, not exact.
   */
  maxShadowLengthM?: number;
  /**
   * Origin of the local metric projection, default the center of the buildings' bounding box.
   * Only needs to be near the buildings (within a few kilometers).
   */
  reference?: { lng: number; lat: number };
  /** For drawing: cut the shadows off at this box, since the union of the parts out of view is wasted work. */
  clip?: { west: number; south: number; east: number; north: number };
}

/** One convex-or-not piece of a building's shadow; the shadow is the union of its pieces. */
export interface ShadowPiece {
  /** `rings[0]` is the outer ring, the rest are holes. */
  rings: MetricRing[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /**
   * Set when the piece is a single convex ring: 1 when it winds counterclockwise, -1 when clockwise.
   * Segment queries use it to rule the piece out early.
   */
  convex?: 1 | -1;
}

/**
 * The exact ground shadow of one building, as overlapping pieces in local meters:
 * the footprint itself plus the quadrilateral swept by each footprint edge along the offset.
 */
export interface BuildingShadow {
  pieces: ShadowPiece[];
  /** The building's projected footprint (one object for every sun, with a {@link FootprintCache}); absent for a shed's. */
  readonly footprint?: ShadowPiece;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Shadow of everything, or the shadow polygons. */
export type MergedShadow =
  | { allShade: true }
  | { allShade: false; polygons: MultiPolygonCoordinates };

/** Whether the sun is above the horizon, so buildings cast shadows at all (defined in `src/sun.ts`). */
export { isSunUp };

/**
 * Where the top of a building's shadow lands relative to its footprint, in local meters.
 * The shadow points away from the sun (azimuth + 180 degrees) and is
 * `heightM / tan(altitude)` long, capped at `maxShadowLengthM`.
 * The sun must be up (`altitudeDeg > 0`).
 */
export function shadowOffset(
  heightM: number,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
): MetricPoint {
  if (!(sun.altitudeDeg > 0) || !(heightM > 0)) {
    return [0, 0];
  }
  const length = Math.min(heightM / Math.tan((sun.altitudeDeg * Math.PI) / 180), maxShadowLengthM);
  const [dx, dy] = shadowDirection(sun);
  return [length * dx, length * dy];
}

/** Unit vector along the shadows, away from the sun, in meters east and north. */
export function shadowDirection(sun: SunPosition): MetricPoint {
  const bearing = ((sun.azimuthDeg + 180) * Math.PI) / 180;
  return [Math.sin(bearing), Math.cos(bearing)];
}

/** Add `point` to `points` unless it repeats the last one. */
function pushDistinct(points: MetricRing, point: MetricPoint): void {
  const previous = points[points.length - 1];
  if (previous === undefined || previous[0] !== point[0] || previous[1] !== point[1]) {
    points.push(point);
  }
}

/** `points` without a repeated closing point, or null when fewer than 3 are left. */
function closedRing(points: MetricRing): MetricRing | null {
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length > 1 && first !== undefined && last !== undefined
      && first[0] === last[0] && first[1] === last[1]) {
    points.pop();
  }
  return points.length >= 3 ? points : null;
}

/** Project a ring, dropping a repeated closing point and consecutive duplicates. */
function projectRing(
  ring: Array<[number, number]>,
  projection: LocalProjection,
): MetricRing | null {
  const points: MetricRing = [];
  for (const [lng, lat] of ring) {
    pushDistinct(points, projection.project(lng, lat));
  }
  return closedRing(points);
}

/** {@link projectRing} of ring `r` of a decoded tile, read from the tile's arrays. */
function projectTileRing(building: TileBuilding, r: number, projection: LocalProjection): MetricRing | null {
  const { pointStarts, coords } = building.tile;
  const points: MetricRing = [];
  for (let p = pointStarts[r] ?? 0; p < (pointStarts[r + 1] ?? 0); p++) {
    pushDistinct(points, projection.project(coords[2 * p] ?? 0, coords[2 * p + 1] ?? 0));
  }
  return closedRing(points);
}

/**
 * Least area, in square meters, of a ring marked convex:
 * a thinner sliver is left unmarked, since float noise could flip the sign of its area.
 */
const MIN_CONVEX_AREA_M2 = 1e-6;

/**
 * The `convex` mark of a convex ring whose signed area (positive when counterclockwise) is `areaM2`,
 * or none for a ring of almost no area.
 */
export function convexWinding(areaM2: number): 1 | -1 | undefined {
  return areaM2 >= MIN_CONVEX_AREA_M2 ? 1 : areaM2 <= -MIN_CONVEX_AREA_M2 ? -1 : undefined;
}

/**
 * A piece with its bounding box.
 * `convex` marks `rings` as one convex ring (a swept wall, a tree's shadow) with that winding
 * (see {@link convexWinding}), which queries can rule out faster.
 */
export function makePiece(rings: MetricRing[], convex?: 1 | -1): ShadowPiece {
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
  return convex === undefined ? { rings, minX, minY, maxX, maxY } : { rings, minX, minY, maxX, maxY, convex };
}

/**
 * {@link makePiece} of the one ring `[a, b, c, d]`, a swept wall,
 * with its box taken straight from the four corners rather than by walking the ring.
 */
function wallPiece(a: MetricPoint, b: MetricPoint, c: MetricPoint, d: MetricPoint, convex: 1 | -1 | undefined): ShadowPiece {
  const rings = [[a, b, c, d]];
  const minX = Math.min(a[0], b[0], c[0], d[0]);
  const minY = Math.min(a[1], b[1], c[1], d[1]);
  const maxX = Math.max(a[0], b[0], c[0], d[0]);
  const maxY = Math.max(a[1], b[1], c[1], d[1]);
  return convex === undefined ? { rings, minX, minY, maxX, maxY } : { rings, minX, minY, maxX, maxY, convex };
}

/**
 * A building's footprint in local meters, as the first piece of its shadow,
 * or null when the building has no usable outer ring.
 * It depends only on the projection, not on the sun.
 */
export function buildingFootprint(building: Building, projection: LocalProjection): ShadowPiece | null {
  if (building instanceof TileBuilding) {
    return tileBuildingFootprint(building, projection);
  }
  const [outerSource, ...holeSources] = building.rings;
  const outer = outerSource === undefined ? null : projectRing(outerSource, projection);
  if (outer === null) {
    return null;
  }
  const rings: MetricRing[] = [outer];
  for (const holeSource of holeSources) {
    const hole = projectRing(holeSource, projection);
    if (hole !== null) {
      rings.push(hole);
    }
  }
  return makePiece(rings);
}

/** {@link buildingFootprint} of a building of a decoded tile, read from the tile's arrays. */
function tileBuildingFootprint(building: TileBuilding, projection: LocalProjection): ShadowPiece | null {
  const { ringStarts } = building.tile;
  const first = ringStarts[building.index] ?? 0;
  const end = ringStarts[building.index + 1] ?? 0;
  const outer = first < end ? projectTileRing(building, first, projection) : null;
  if (outer === null) {
    return null;
  }
  const rings: MetricRing[] = [outer];
  for (let r = first + 1; r < end; r++) {
    const hole = projectTileRing(building, r, projection);
    if (hole !== null) {
      rings.push(hole);
    }
  }
  return makePiece(rings);
}

/**
 * Footprints already projected, kept across the shadows of several suns (a route plan's time slices):
 * for each projection origin, each building's {@link buildingFootprint}.
 * Its pieces are then shared by those suns' shadows, and must not be changed.
 */
export type FootprintCache = Map<string, OriginFootprints>;

/**
 * One projection origin's footprints in a {@link FootprintCache}.
 * A tile's buildings are keyed by their tile and index, since a tile makes a new `TileBuilding` each time it's read;
 * any other building is keyed by the object itself.
 */
interface OriginFootprints {
  tiles: Map<DecodedTile, Array<ShadowPiece | null | undefined>>;
  others: Map<Building, ShadowPiece | null>;
}

/** The footprints of `cache` for `projection`'s origin, made empty when there are none yet. */
function footprintsFor(cache: FootprintCache, projection: LocalProjection): OriginFootprints {
  // `-0` and `0` give the same key, though `lng - (-0)` and `lng - 0` differ in sign when `lng` is `-0`:
  // that only matters at longitude 0, far from this data.
  const key = `${projection.refLng},${projection.refLat}`;
  let footprints = cache.get(key);
  if (footprints === undefined) {
    footprints = { tiles: new Map(), others: new Map() };
    cache.set(key, footprints);
  }
  return footprints;
}

/**
 * Exact shadow of one building on flat ground for the given offset (see {@link shadowOffset}).
 * Returns null when the building has no usable outer ring.
 * With a zero offset the shadow is just the footprint.
 * The footprint is always its first piece: ground inside a building counts as shaded
 * (arcades, passages), except in a hole such as a courtyard.
 */
export function buildingShadow(
  building: Building,
  projection: LocalProjection,
  offset: MetricPoint,
): BuildingShadow | null {
  const footprint = buildingFootprint(building, projection);
  return footprint === null ? null : footprintShadow(footprint, offset);
}

/** {@link buildingShadow} of a building whose footprint is already projected. */
function footprintShadow(footprint: ShadowPiece, offset: MetricPoint): BuildingShadow {
  return new SweptShadow(footprint, offset[0], offset[1]);
}

/** Whether the edge from `ring[i]` to `ring[j]` sweeps any area along the offset `(dx, dy)`. */
function sweeps(ring: MetricRing, i: number, j: number, dx: number, dy: number): boolean {
  const a = ring[i] as MetricPoint;
  const b = ring[j] as MetricPoint;
  return (b[0] - a[0]) * dy - (b[1] - a[1]) * dx !== 0;
}

/**
 * Call `visit(r, x, y)` for each corner `(x, y)` of `rings[r]`, ring by ring in order, that is on a swept wall.
 * A corner is on a wall when either edge meeting there sweeps any area along the offset `(dx, dy)`.
 * The one rule for which corners a shadow's box is made of, shared by its box and its frame box.
 */
function forEachSweepingCorner(
  rings: readonly MetricRing[],
  dx: number,
  dy: number,
  visit: (r: number, x: number, y: number) => void,
): void {
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r] as MetricRing;
    const n = ring.length;
    let before = n > 0 && sweeps(ring, n - 1, 0, dx, dy);
    for (let i = 0; i < n; i++) {
      const after = sweeps(ring, i, i + 1 === n ? 0 : i + 1, dx, dy);
      if (before || after) {
        const point = ring[i] as MetricPoint;
        visit(r, point[0], point[1]);
      }
      before = after;
    }
  }
}

/**
 * A building's shadow whose walls are swept only once its pieces are first asked for:
 * a route plan's segments come near well under half the shadows of most of its slices,
 * so most are never swept, which saves both the work and the memory.
 * Its box, and its box in a turned frame ({@link SweptShadow.frameBox}), are worked out without sweeping,
 * from the same corners the pieces have, so they come out the same to the bit.
 */
export class SweptShadow implements BuildingShadow {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  /** The pieces, once swept. */
  private swept: ShadowPiece[] | null = null;

  constructor(
    readonly footprint: ShadowPiece,
    private readonly dx: number,
    private readonly dy: number,
  ) {
    let minX = footprint.minX;
    let minY = footprint.minY;
    let maxX = footprint.maxX;
    let maxY = footprint.maxY;
    if (dx !== 0 || dy !== 0) {
      forEachSweepingCorner(footprint.rings, dx, dy, (_r, x, y) => {
        const movedX = x + dx;
        const movedY = y + dy;
        minX = Math.min(minX, x, movedX);
        minY = Math.min(minY, y, movedY);
        maxX = Math.max(maxX, x, movedX);
        maxY = Math.max(maxY, y, movedY);
      });
    }
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
  }

  /** The footprint, then the quadrilateral swept by each footprint edge, ring by ring. */
  get pieces(): ShadowPiece[] {
    this.swept ??= sweptPieces(this.footprint, this.dx, this.dy);
    return this.swept;
  }

  /**
   * Widen `box` (least u, least v, greatest u, greatest v) to take in every piece's outer ring
   * in the frame whose first axis is `(ux, uy)`: a point `(x, y)` is at `u = x * ux + y * uy`, `v = y * ux - x * uy`.
   */
  frameBox(ux: number, uy: number, box: Float64Array): void {
    const { dx, dy } = this;
    const rings = this.footprint.rings;
    const outer = rings[0] ?? [];
    for (let i = 0; i < outer.length; i++) {
      const point = outer[i] as MetricPoint;
      widenFrameBox(box, point[0], point[1], ux, uy);
    }
    if (dx === 0 && dy === 0) {
      return;
    }
    forEachSweepingCorner(rings, dx, dy, (r, x, y) => {
      // The outer ring's corners are in the footprint already.
      if (r > 0) {
        widenFrameBox(box, x, y, ux, uy);
      }
      widenFrameBox(box, x + dx, y + dy, ux, uy);
    });
  }
}

/** Each footprint's walls (see {@link WallShadow.walls}), made once and shared by every sun's shadow of it. */
const wallCache = new WeakMap<ShadowPiece, Float64Array>();

/**
 * A building's shadow on uneven ground, for routing (see `wallIntervals` in `src/shadowIndex.ts`):
 * a point is in it when it is inside the footprint, or when its ray toward the sun
 * crosses one of the walls below the roof, at `roofM` meters of elevation, and within the shadow length cap.
 * `lengthM` bounds how far along the shadows such a point can be from the footprint,
 * and is at least the flat shadow's length, so its boxes take in `flat` too.
 * `flat` is the building's shadow on flat ground, for a stretch whose ground isn't known.
 */
export class WallShadow implements BuildingShadow {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;

  constructor(
    readonly footprint: ShadowPiece,
    readonly flat: SweptShadow,
    readonly roofM: number,
    readonly lengthM: number,
    /** Unit vector along the shadows. */
    dx: number,
    dy: number,
  ) {
    const reachX = lengthM * dx;
    const reachY = lengthM * dy;
    this.minX = Math.min(flat.minX, footprint.minX + Math.min(0, reachX));
    this.minY = Math.min(flat.minY, footprint.minY + Math.min(0, reachY));
    this.maxX = Math.max(flat.maxX, footprint.maxX + Math.max(0, reachX));
    this.maxY = Math.max(flat.maxY, footprint.maxY + Math.max(0, reachY));
  }

  /** The flat shadow's pieces, for a stretch whose ground isn't known. */
  get pieces(): ShadowPiece[] {
    return this.flat.pieces;
  }

  /**
   * Every edge of every ring of the footprint, as `ax, ay, bx - ax, by - ay` in a row.
   * All of them, not only those facing away from the sun: a ray that leaves the building through a wall below the roof
   * entered it lower and nearer, so the extra walls add nothing, and no ring's winding needs to be trusted.
   */
  get walls(): Float64Array {
    let walls = wallCache.get(this.footprint);
    if (walls === undefined) {
      const values: number[] = [];
      for (const ring of this.footprint.rings) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i] as MetricPoint;
          const b = ring[(i + 1) % ring.length] as MetricPoint;
          values.push(a[0], a[1], b[0] - a[0], b[1] - a[1]);
        }
      }
      walls = Float64Array.from(values);
      wallCache.set(this.footprint, walls);
    }
    return walls;
  }

  /** Like {@link SweptShadow.frameBox}, for the footprint swept `lengthM` along the shadows, `(ux, uy)`. */
  frameBox(ux: number, uy: number, box: Float64Array): void {
    this.flat.frameBox(ux, uy, box);
    let maxU = -Infinity;
    for (const [x, y] of this.footprint.rings[0] ?? []) {
      maxU = Math.max(maxU, x * ux + y * uy);
    }
    box[2] = Math.max(box[2] as number, maxU + this.lengthM);
  }
}

/** Widen a frame box (see {@link SweptShadow.frameBox}) to take in the point `(x, y)`. */
export function widenFrameBox(box: Float64Array, x: number, y: number, ux: number, uy: number): void {
  const u = x * ux + y * uy;
  const v = y * ux - x * uy;
  box[0] = Math.min(box[0] as number, u);
  box[1] = Math.min(box[1] as number, v);
  box[2] = Math.max(box[2] as number, u);
  box[3] = Math.max(box[3] as number, v);
}

/** The pieces of a building's shadow: its footprint and every wall swept along the offset `(dx, dy)`. */
function sweptPieces(footprint: ShadowPiece, dx: number, dy: number): ShadowPiece[] {
  const { rings } = footprint;
  const pieces: ShadowPiece[] = [footprint];
  if (dx !== 0 || dy !== 0) {
    for (const ring of rings) {
      // Each corner moved by the offset, made once and shared by the two walls meeting there.
      const moved = ring.map(([x, y]): MetricPoint => [x + dx, y + dy]);
      for (let i = 0; i < ring.length; i++) {
        const next = (i + 1) % ring.length;
        const a = ring[i];
        const b = ring[next];
        const movedA = moved[i];
        const movedB = moved[next];
        if (a === undefined || b === undefined || movedA === undefined || movedB === undefined) {
          continue;
        }
        // An edge parallel to the offset sweeps no area.
        if (!sweeps(ring, i, next, dx, dy)) {
          continue;
        }
        // `cross` is the signed area of the parallelogram swept.
        const cross = (b[0] - a[0]) * dy - (b[1] - a[1]) * dx;
        pieces.push(wallPiece(a, b, movedB, movedA, convexWinding(cross)));
      }
    }
  }
  return pieces;
}

/** Twice a ring's signed area, positive when it runs counterclockwise. */
export function twiceArea(ring: MetricRing): number {
  let twice = 0;
  let [ax, ay] = ring[ring.length - 1] ?? [0, 0];
  for (const [bx, by] of ring) {
    twice += ax * by - ay * bx;
    ax = bx;
    ay = by;
  }
  return twice;
}

/** Where the top of the wall from `a` to `b` casts its shadow: a line from `a`'s to `b`'s, with both ends. */
export type CastWall = (a: MetricPoint, b: MetricPoint) => MetricPoint[];

/**
 * A building's shadow for drawing, as few polygons as cover it, since their union is most of the work of drawing:
 * each run of walls facing away from the sun, `(dx, dy)`, makes one polygon out to where `castWall` puts its top.
 * With just one such run and no courtyard, it's moved out in the footprint itself, which leaves one polygon in all.
 * (The other walls add nothing: their shadow first falls on the building, and leaves it through these.)
 * A ring that crosses itself has no one side indoors, so part of its shadow can be left out;
 * comparing about 14,200 real buildings with every wall swept found none that did.
 */
export function shadowOutlines(footprint: ShadowPiece, [dx, dy]: MetricPoint, castWall: CastWall): MetricRing[][] {
  const outlines: MetricRing[][] = [];
  const { rings } = footprint;
  for (const [r, ring] of rings.entries()) {
    const n = ring.length;
    // With the building on the left, so that one side of every wall is known to be outdoors.
    const forward = (twiceArea(ring) > 0) === (r === 0);
    const at = (i: number): MetricPoint => ring[(((forward ? i : -i) % n) + n) % n] as MetricPoint;
    const facesAway = (i: number): boolean => {
      const a = at(i % n);
      const b = at((i + 1) % n);
      return (b[0] - a[0]) * dy - (b[1] - a[1]) * dx < 0;
    };
    const starts: number[] = [];
    for (let i = 0; i < n; i++) {
      if (facesAway(i) && !facesAway(i + n - 1)) {
        starts.push(i);
      }
    }
    for (const start of starts) {
      let end = start;
      const cast: MetricRing = [];
      while (facesAway(end)) {
        for (const point of castWall(at(end), at(end + 1))) {
          pushDistinct(cast, point);
        }
        end++;
      }
      if (rings.length === 1 && starts.length === 1) {
        // From the run's start out along its shadow, back at its end, and around the walls facing the sun.
        const outline: MetricRing = [at(start), ...cast];
        for (let i = end; i < start + n; i++) {
          outline.push(at(i));
        }
        return [[outline]];
      }
      const run: MetricRing = [];
      for (let i = end; i >= start; i--) {
        run.push(at(i));
      }
      outlines.push([[...run, ...cast]]);
    }
  }
  return [rings, ...outlines];
}

/** Projection centered on the buildings' bounding box, unless the options pin a reference. */
export function projectionFor(buildings: readonly Building[], options: ShadowOptions): LocalProjection {
  if (options.reference !== undefined) {
    return createProjection(options.reference.lng, options.reference.lat);
  }
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  const extend = (lng: number, lat: number): void => {
    minLng = Math.min(minLng, lng);
    minLat = Math.min(minLat, lat);
    maxLng = Math.max(maxLng, lng);
    maxLat = Math.max(maxLat, lat);
  };
  for (const building of buildings) {
    if (building instanceof TileBuilding) {
      // The outer ring's points, read from the tile's arrays.
      const { ringStarts, pointStarts, coords } = building.tile;
      const first = ringStarts[building.index] ?? 0;
      if (first < (ringStarts[building.index + 1] ?? 0)) {
        for (let p = pointStarts[first] ?? 0; p < (pointStarts[first + 1] ?? 0); p++) {
          extend(coords[2 * p] ?? 0, coords[2 * p + 1] ?? 0);
        }
      }
      continue;
    }
    for (const [lng, lat] of building.rings[0] ?? []) {
      extend(lng, lat);
    }
  }
  if (minLng > maxLng) {
    return createProjection(0, 0);
  }
  return createProjection((minLng + maxLng) / 2, (minLat + maxLat) / 2);
}

/** Make a building's shadow from its projected footprint and its flat shadow's offset. */
export type CastShadow = (building: Building, footprint: ShadowPiece, offset: MetricPoint) => BuildingShadow;

/**
 * Per-building shadows for every building, or null when the sun is down.
 * With a `cache`, footprints are projected only once for each projection origin.
 * `cast` makes each shadow, the flat one by default.
 */
export function buildingShadows(
  buildings: readonly Building[],
  projection: LocalProjection,
  sun: SunPosition,
  maxShadowLengthM: number = DEFAULT_MAX_SHADOW_LENGTH_M,
  cache?: FootprintCache,
  cast: CastShadow = (_building, footprint, offset) => footprintShadow(footprint, offset),
): BuildingShadow[] | null {
  if (!isSunUp(sun)) {
    return null;
  }
  const footprints = cache === undefined ? null : footprintsFor(cache, projection);
  const shadows: BuildingShadow[] = [];
  // A tile's buildings come together, so the last tile's footprints are kept at hand.
  let lastTile: DecodedTile | null = null;
  let lastTileFootprints: Array<ShadowPiece | null | undefined> = [];
  for (const building of buildings) {
    let footprint: ShadowPiece | null | undefined;
    if (footprints === null) {
      footprint = buildingFootprint(building, projection);
    } else if (building instanceof TileBuilding) {
      if (building.tile !== lastTile) {
        lastTile = building.tile;
        let tileFootprints = footprints.tiles.get(lastTile);
        if (tileFootprints === undefined) {
          tileFootprints = new Array<ShadowPiece | null | undefined>(lastTile.count);
          footprints.tiles.set(lastTile, tileFootprints);
        }
        lastTileFootprints = tileFootprints;
      }
      footprint = lastTileFootprints[building.index];
      if (footprint === undefined) {
        footprint = buildingFootprint(building, projection);
        lastTileFootprints[building.index] = footprint;
      }
    } else {
      footprint = footprints.others.get(building);
      if (footprint === undefined) {
        footprint = buildingFootprint(building, projection);
        footprints.others.set(building, footprint);
      }
    }
    if (footprint !== null) {
      shadows.push(cast(building, footprint, shadowOffset(building.heightM, sun, maxShadowLengthM)));
    }
  }
  return shadows;
}

/**
 * Snap to a 1 mm grid before the union.
 * Float noise from the lng/lat round trip leaves nearly coincident vertices and edges,
 * which `polygon-clipping` can fail on ("Unable to complete output ring").
 */
export function snap([x, y]: MetricPoint): [number, number] {
  return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
}

export type PolygonClippingPolygon = Array<Array<[number, number]>>;

/**
 * `union`, but for a group it fails on ("Unable to complete output ring"), which float error in nearly parallel edges can cause:
 * then in halves, and two polygons it can't union even so are left as they are, overlapping.
 */
export function safeUnion(polygons: PolygonClippingPolygon[], unite: typeof union = union): PolygonClippingPolygon[] {
  const [first, ...rest] = polygons;
  if (first === undefined) {
    return [];
  }
  try {
    return unite(first, ...rest);
  } catch (error) {
    if (polygons.length === 1) {
      console.warn("a shadow polygon couldn't be cleaned up", error);
      // Closed, as `union` returns its rings.
      return [first.map((ring) => [...ring, ...ring.slice(0, 1)])];
    }
    const half = polygons.length >> 1;
    const halves = [safeUnion(polygons.slice(0, half), unite), safeUnion(polygons.slice(half), unite)] as const;
    try {
      return unite(halves[0], halves[1]);
    } catch {
      return halves.flat();
    }
  }
}

const UNION_CHUNK = 200;
const UNION_FAN_IN = 8;

/**
 * Union many polygons.
 * `polygon-clipping` takes its inputs as arguments, so they go in chunks:
 * first plain polygons, then the (internally disjoint) results of earlier unions.
 */
export function unionAll(polygons: PolygonClippingPolygon[]): PolygonClippingPolygon[] {
  let groups: PolygonClippingPolygon[][] = [];
  for (let i = 0; i < polygons.length; i += UNION_CHUNK) {
    groups.push(safeUnion(polygons.slice(i, i + UNION_CHUNK)));
  }
  while (groups.length > 1) {
    const next: PolygonClippingPolygon[][] = [];
    for (let i = 0; i < groups.length; i += UNION_FAN_IN) {
      next.push(safeUnion(groups.slice(i, i + UNION_FAN_IN).flat()));
    }
    groups = next;
  }
  return groups[0] ?? [];
}

/**
 * Merged (unioned) shadows of many buildings, as `[lng, lat]` polygons ready for a GeoJSON
 * MultiPolygon, for drawing. Building footprints are included, since they are covered too.
 * When the sun is at or below the horizon everything is in shade, so no polygons are returned.
 */
export function mergedShadow(
  buildings: readonly Building[],
  sun: SunPosition,
  options: ShadowOptions = {},
): MergedShadow {
  if (!isSunUp(sun)) {
    return { allShade: true };
  }
  const projection = projectionFor(buildings, options);
  const outlines: MetricRing[][] = [];
  for (const building of buildings) {
    const footprint = buildingFootprint(building, projection);
    if (footprint !== null) {
      const offset = shadowOffset(building.heightM, sun, options.maxShadowLengthM);
      const [dx, dy] = offset;
      outlines.push(...shadowOutlines(footprint, offset, (a, b) => [[a[0] + dx, a[1] + dy], [b[0] + dx, b[1] + dy]]));
    }
  }
  return { allShade: false, polygons: mergeOutlines(outlines, projection, options.clip) };
}

/** Cut a ring to the side of a line across `axis` (0 for x, 1 for y) at `at` where `sign` times the coordinate is less. */
function cutRing(ring: MetricRing, axis: 0 | 1, at: number, sign: 1 | -1): MetricRing {
  const kept: MetricRing = [];
  let a = ring[ring.length - 1];
  for (const b of ring) {
    if (a !== undefined) {
      const da = sign * (a[axis] - at);
      const db = sign * (b[axis] - at);
      if (da * db < 0) {
        const other = a[1 - axis] as number;
        const crossing = other + (da / (da - db)) * ((b[1 - axis] as number) - other);
        kept.push(axis === 0 ? [at, crossing] : [crossing, at]);
      }
      if (db <= 0) {
        kept.push(b);
      }
    }
    a = b;
  }
  return kept;
}

/**
 * Union polygons in local meters, cut off at the box `clip` if there is one, as `[lng, lat]` polygons.
 * A polygon that leaves the box more than once keeps edges along its side in between, which enclose nothing.
 */
export function mergeOutlines(
  outlines: readonly MetricRing[][],
  projection: LocalProjection,
  clip?: ShadowOptions["clip"],
): MultiPolygonCoordinates {
  const polygons: PolygonClippingPolygon[] = [];
  const [minX, minY] = clip === undefined ? [-Infinity, -Infinity] : projection.project(clip.west, clip.south);
  const [maxX, maxY] = clip === undefined ? [Infinity, Infinity] : projection.project(clip.east, clip.north);
  for (const rings of outlines) {
    const box = makePiece(rings);
    if (box.minX >= maxX || box.maxX <= minX || box.minY >= maxY || box.maxY <= minY) {
      continue;
    }
    const cut = (ring: MetricRing): MetricRing => {
      let left = ring;
      left = box.minX < minX ? cutRing(left, 0, minX, -1) : left;
      left = box.maxX > maxX ? cutRing(left, 0, maxX, 1) : left;
      left = box.minY < minY ? cutRing(left, 1, minY, -1) : left;
      return box.maxY > maxY ? cutRing(left, 1, maxY, 1) : left;
    };
    const [outer, ...holes] = rings.map(cut).map((ring) => ring.map(snap));
    if (outer !== undefined && outer.length >= 3) {
      polygons.push([outer, ...holes.filter((hole) => hole.length >= 3)]);
    }
  }
  const merged = polygons.length === 0 ? [] : unionAll(polygons);
  return merged.map((polygon) => polygon.map((ring) => ring.map(([x, y]) => projection.unproject(x, y))));
}
