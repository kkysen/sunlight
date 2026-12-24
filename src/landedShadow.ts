import { xor } from "polygon-clipping";
import type { LocalProjection, MetricPoint } from "./projection";
import { twiceArea, type MetricRing } from "./shadow";
import type { TerrainShadow } from "./terrainShadow";
import { CELL_UNITS } from "./terrainTiles";
import type { Bounds } from "./tileSource";
import { gridToLat, gridToLng } from "./tiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/**
 * Shadows drawn on the map where they land on uneven ground, as routing casts them (`src/shadowIndex.ts`):
 * a building's walls reach to where the rays past its roof meet the terrain, and hills cast their own.
 * Where a ridge rises out of a building's shadow, the shadow stops at the ridge,
 * and any ground in shade behind it is under the ridge's own ray, so it's in the hills' shadow.
 */

/** How far a drawn shadow's edge may stray from where it lands, in meters: under a pixel at zoom 16. */
const TOLERANCE_M = 1;

/** A wall's landing is sampled at least this often, in meters, and where it bends, spans over a terrain cell are halved. */
const WALL_SAMPLE_M = 15;
const MIN_WALL_SAMPLE_M = 3.6;

/** Spacing of the samples that find the hills' shadow: two terrain cells, about 7 m. */
const HILL_STEP_UNITS = 2 * CELL_UNITS;
/** Halvings that place its edge between two samples, to about 0.2 m. */
const HILL_BISECTIONS = 5;
/** Patches of hill shadow (and of light in it) smaller than about one sample's square are noise in the terrain. */
const MIN_PATCH_M2 = 50;

/** A point along a wall, `w` of the way, whose shadow lands `reachM` away. */
export interface Landing {
  w: number;
  reachM: number;
}

/** Push enough points between `from` and `to`, whose ends the caller keeps, that no dropped one's reach is over {@link TOLERANCE_M} from the line between its neighbors kept. */
function thinned(landings: readonly Landing[], from: number, to: number, kept: Landing[]): void {
  const a = landings[from] as Landing;
  const b = landings[to] as Landing;
  let worst = TOLERANCE_M;
  let at = -1;
  for (let i = from + 1; i < to; i++) {
    const { w, reachM } = landings[i] as Landing;
    const off = Math.abs(reachM - (a.reachM + ((w - a.w) / (b.w - a.w)) * (b.reachM - a.reachM)));
    if (off > worst) {
      worst = off;
      at = i;
    }
  }
  if (at >= 0) {
    thinned(landings, from, at, kept);
    kept.push(landings[at] as Landing);
    thinned(landings, at, to, kept);
  }
}

/**
 * How far the top of the wall from `a` to `b` lands from it:
 * at its corners, and wherever the ground bends the line between.
 */
export function wallLandings(a: MetricPoint, b: MetricPoint, reachAt: (x: number, y: number) => number): Landing[] {
  const [ax, ay] = a;
  const alongX = b[0] - ax;
  const alongY = b[1] - ay;
  const lengthM = Math.hypot(alongX, alongY);
  const landingAt = (w: number): Landing => ({ w, reachM: reachAt(ax + w * alongX, ay + w * alongY) });
  const first = landingAt(0);
  const landings = [first];
  const refine = (from: Landing, to: Landing): void => {
    const spanM = (to.w - from.w) * lengthM;
    if (spanM > MIN_WALL_SAMPLE_M) {
      const middle = landingAt((from.w + to.w) / 2);
      if (spanM > WALL_SAMPLE_M || Math.abs(middle.reachM - (from.reachM + to.reachM) / 2) > TOLERANCE_M) {
        refine(from, middle);
        refine(middle, to);
        return;
      }
    }
    landings.push(to);
  };
  const last = landingAt(1);
  refine(first, last);
  const kept = [first];
  thinned(landings, 0, landings.length - 1, kept);
  kept.push(last);
  return kept;
}

/** Drop the points of `ring` between `from` and `to` that are within {@link TOLERANCE_M} of the line, and push the rest. */
function simplifyBetween(ring: MetricRing, from: number, to: number, kept: MetricRing): void {
  const [ax, ay] = ring[from] as MetricPoint;
  const [bx, by] = ring[to % ring.length] as MetricPoint;
  const lengthM = Math.hypot(bx - ax, by - ay);
  let worst = TOLERANCE_M;
  let at = -1;
  for (let i = from + 1; i < to; i++) {
    const [x, y] = ring[i] as MetricPoint;
    const along = lengthM === 0 ? 0 : Math.min(Math.max(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / lengthM ** 2, 0), 1);
    const off = Math.hypot(x - ax - along * (bx - ax), y - ay - along * (by - ay));
    if (off > worst) {
      worst = off;
      at = i;
    }
  }
  if (at >= 0) {
    simplifyBetween(ring, from, at, kept);
    kept.push(ring[at] as MetricPoint);
    simplifyBetween(ring, at, to, kept);
  }
}

function simplified(ring: MetricRing): MetricRing {
  const kept: MetricRing = [ring[0] as MetricPoint];
  simplifyBetween(ring, 0, ring.length, kept);
  return kept;
}

/**
 * Snap to a 1 mm grid before combining outlines:
 * nearly coincident points and edges can make `polygon-clipping` fail ("Unable to complete output ring").
 */
function snap([x, y]: MetricPoint): MetricPoint {
  return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
}

/**
 * The hills' own shadow over `area`, in local meters:
 * outlines traced around the shaded points of a grid ("marching squares"), each crossing placed by bisection.
 */
export function hillShadow(shadow: TerrainShadow, projection: LocalProjection, area: Bounds): MetricRing[][] {
  const step = HILL_STEP_UNITS;
  const firstX = Math.floor(lngToGrid(area.west) / step);
  // Grid Y grows southward.
  const firstY = Math.floor(latToGrid(area.north) / step);
  // One more sample than the area needs on each side, left lit so that every outline closes.
  const cols = Math.ceil(lngToGrid(area.east) / step) - firstX + 3;
  const rows = Math.ceil(latToGrid(area.south) / step) - firstY + 3;
  const gridX = (col: number): number => (firstX + col - 1) * step;
  const gridY = (row: number): number => (firstY + row - 1) * step;
  const shaded = new Uint8Array(cols * rows);
  for (let row = 1; row < rows - 1; row++) {
    for (let col = 1; col < cols - 1; col++) {
      shaded[row * cols + col] = shadow.groundShaded(gridX(col), gridY(row)) ? 1 : 0;
    }
  }
  // Each side of a square that an outline crosses, by the side it goes to next.
  // A side is numbered by its west or north sample, doubled, plus 1 when it runs south.
  const nextSide = new Map<number, number>();
  for (let row = 0; row < rows - 1; row++) {
    for (let col = 0; col < cols - 1; col++) {
      const i = row * cols + col;
      const corners = [shaded[i], shaded[i + 1], shaded[i + cols + 1], shaded[i + cols]];
      const sum = (corners[0] ?? 0) + (corners[1] ?? 0) + (corners[2] ?? 0) + (corners[3] ?? 0);
      if (sum === 0 || sum === 4) {
        continue;
      }
      // Clockwise from the north, side `k` running from corner `k` to the next.
      const sides = [2 * i, 2 * (i + 1) + 1, 2 * (i + cols), 2 * i + 1];
      for (let k = 0; k < 4; k++) {
        if (corners[k] === 0 && corners[(k + 1) % 4] === 1) {
          // The run of shaded corners entered here is left at the next side whose far corner is lit.
          let out = (k + 1) % 4;
          while (corners[(out + 1) % 4] === 1) {
            out = (out + 1) % 4;
          }
          nextSide.set(sides[out] as number, sides[k] as number);
        }
      }
    }
  }
  const crossing = (side: number): MetricPoint => {
    const from = side >> 1;
    const south = side & 1;
    const col = from % cols;
    const row = Math.floor(from / cols);
    const x = gridX(col);
    const y = gridY(row);
    const before = shaded[from] === 1;
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < HILL_BISECTIONS; k++) {
      const mid = (lo + hi) / 2;
      if (shadow.groundShaded(x + (1 - south) * mid * step, y + south * mid * step) === before) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const at = ((lo + hi) / 2) * step;
    return projection.project(gridToLng(x + (1 - south) * at), gridToLat(y + south * at));
  };
  const outlines: MetricRing[][] = [];
  for (const start of nextSide.keys()) {
    const ring: MetricRing = [];
    let side: number | undefined = start;
    while (side !== undefined) {
      const next: number | undefined = nextSide.get(side);
      if (next !== undefined) {
        ring.push(crossing(side));
        nextSide.delete(side);
      }
      side = next;
    }
    if (Math.abs(twiceArea(ring)) / 2 >= MIN_PATCH_M2) {
      const outline = simplified(ring);
      if (outline.length >= 3) {
        outlines.push([outline.map(snap)]);
      }
    }
  }
  const [first, ...rest] = outlines;
  if (first === undefined) {
    return [];
  }
  try {
    // What is inside an odd number of outlines is in shadow, which makes holes of the lit patches.
    return xor(first, ...rest);
  } catch (error) {
    // It may fail on some shapes; the other shadows are still drawn.
    console.warn("the hills' shadow couldn't be drawn", error);
    return [];
  }
}
