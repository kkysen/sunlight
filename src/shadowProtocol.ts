import type { MultiPolygonCoordinates } from "./shadow";
import type { SunPosition } from "./sun";
import type { Bounds } from "./tileSource";
import type { TreeShade } from "./treeShadow";

/** Messages between the map (`src/shadowLayer.ts`) and the shadow worker (`src/shadowWorker.ts`). */

/**
 * Longest shadow drawn, in meters.
 * Only a sun under about 5 degrees makes a 100 m building's shadow longer,
 * and by then nearly everything is shaded anyway,
 * while the margin of tiles to fetch grows with this length.
 */
export const MAX_DRAWN_SHADOW_M = 1000;

/**
 * Most buildings to union for one view.
 * `mergedLandedShadow` takes 0.2 to 0.6 ms per building on a desktop (about 1 ms with the sun at 4 degrees),
 * and a phone is several times slower, so this keeps one update to several seconds at worst.
 * It allows zoom 15 in Midtown (about 1,400 buildings, and 2,000 with a low sun) but asks for a zoom-in
 * over the densest blocks of small houses (5,000 at zoom 15, 1,400 at zoom 16).
 * The terrain lengthens some shadows' reach, which adds up to a fifth more buildings than on flat ground.
 */
export const MAX_BUILDINGS = 3600;

/**
 * Most trees to union for one view; beyond it, the largest crowns are drawn.
 * Unioning tree shadows takes about 0.1 ms per tree on a desktop (`src/treeShadow.perf.ts`),
 * and a phone-sized view at zoom 15 holds about 1,100 trees in Midtown, 2,500 in Flushing,
 * and 4,700 in Park Slope (with the edge of Prospect Park).
 */
export const MAX_TREES = 6000;

/** Compute the shadows over `area` for `sun`. */
export interface ShadowRequest {
  id: number;
  area: Bounds;
  sun: SunPosition;
  /** The time the sun is for, in milliseconds since the epoch, for the trees' leaf cover. */
  dateMs: number;
}

export type ShadowResponse =
  | {
    type: "shadow";
    id: number;
    polygons: MultiPolygonCoordinates;
    /** Tree shadows, one entry per opacity; empty without tree data. */
    trees: TreeShade[];
    buildings: number;
    /** The trees drawn: at most `MAX_TREES`, the largest crowns when more are in view. */
    treeCount: number;
    failedTiles: number;
    ms: number;
  }
  | { type: "tooMany"; id: number; buildings: number }
  /** No building data: no data release yet, or offline before it was ever cached. */
  | { type: "unavailable"; id: number; reason: string }
  | { type: "error"; id: number; message: string };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasNumbers<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, number> {
  return typeof value === "object" && value !== null
    && keys.every((key) => isFiniteNumber((value as Record<string, unknown>)[key]));
}

export function isShadowRequest(value: unknown): value is ShadowRequest {
  if (!hasNumbers(value, ["id"]) || !("area" in value) || !("sun" in value)) {
    return false;
  }
  return hasNumbers(value, ["dateMs"]) && hasNumbers(value.area, ["west", "south", "east", "north"])
    && hasNumbers(value.sun, ["azimuthDeg", "altitudeDeg"]);
}

export function isShadowResponse(value: unknown): value is ShadowResponse {
  if (!hasNumbers(value, ["id"]) || !("type" in value)) {
    return false;
  }
  switch (value.type) {
    case "shadow":
      return "polygons" in value && Array.isArray(value.polygons)
        && "trees" in value && Array.isArray(value.trees)
        && value.trees.every((shade: unknown) => hasNumbers(shade, ["opacity"])
          && "polygons" in shade && Array.isArray(shade.polygons))
        && hasNumbers(value, ["buildings", "treeCount", "failedTiles", "ms"]);
    case "tooMany":
      return hasNumbers(value, ["buildings"]);
    case "unavailable":
      return "reason" in value && typeof value.reason === "string";
    case "error":
      return "message" in value && typeof value.message === "string";
    default:
      return false;
  }
}
