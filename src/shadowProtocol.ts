import type { ShadowMesh } from "./shadowMesh";
import type { SunPosition } from "./sun";
import type { Bounds } from "./tileSource";

/** Messages between the map (`src/shadowLayer.ts`) and the shadow worker (`src/shadowWorker.ts`). */

/**
 * Longest shadow drawn, in meters.
 * Only a sun under about 5 degrees makes a 100 m building's shadow longer,
 * and by then nearly everything is shaded anyway,
 * while the margin of tiles to fetch grows with this length.
 */
export const MAX_DRAWN_SHADOW_M = 1000;

/** How closely a view's shadows are worked out. */
export interface ShadowDetail {
  /** Whether they land on the terrain, and hills cast their own; otherwise they're as on flat ground. */
  terrain: boolean;
  trees: boolean;
}

/**
 * Widest views, in square km, whose shadows land on the terrain, and that show trees' shadows.
 * They're areas, not zooms, since a desktop window covers many times a phone's area at the same zoom.
 */
const MAX_TERRAIN_KM2 = 3;
const MAX_TREES_KM2 = 30;
/** Widest view with shadows at all, in square km. */
export const MAX_SHADOW_KM2 = 160;

/** A box's size in square km. */
export function areaKm2({ west, south, east, north }: Bounds): number {
  const kmPerDegree = 111.195;
  return (east - west) * (north - south) * kmPerDegree ** 2 * Math.cos((((south + north) / 2) * Math.PI) / 180);
}

/** The detail to draw a view's shadows in, or null when it's too wide for any. */
export function shadowDetail(area: Bounds): ShadowDetail | null {
  const km2 = areaKm2(area);
  return km2 > MAX_SHADOW_KM2 ? null : { terrain: km2 <= MAX_TERRAIN_KM2, trees: km2 <= MAX_TREES_KM2 };
}

/** Compute the shadows over `area` for `sun`. */
export interface ShadowRequest {
  id: number;
  area: Bounds;
  sun: SunPosition;
  /** The time the sun is for, in milliseconds since the epoch, for the trees' leaf cover. */
  dateMs: number;
  detail: ShadowDetail;
}

/** Drop a pending view when the map no longer needs shadows. */
export interface ShadowCancel {
  type: "cancel";
}

export function isShadowCancel(value: unknown): value is ShadowCancel {
  return typeof value === "object" && value !== null && "type" in value && value.type === "cancel";
}

export type ShadowResponse =
  | {
    type: "shadow";
    id: number;
    mesh: ShadowMesh;
    buildings: number;
    treeCount: number;
    failedTiles: number;
    ms: number;
  }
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

function isDetail(value: unknown): value is ShadowDetail {
  return typeof value === "object" && value !== null
    && "terrain" in value && typeof value.terrain === "boolean" && "trees" in value && typeof value.trees === "boolean";
}

function isMesh(value: unknown): value is ShadowMesh {
  return hasNumbers(value, ["refLng", "refLat"])
    && "positions" in value && value.positions instanceof Float32Array
    && "indices" in value && value.indices instanceof Uint32Array
    && "ranges" in value && Array.isArray(value.ranges)
    && value.ranges.every((range: unknown) => hasNumbers(range, ["shade", "start", "count"])
      && "roofs" in range && typeof range.roofs === "boolean" && "replaces" in range && typeof range.replaces === "boolean");
}

export function isShadowRequest(value: unknown): value is ShadowRequest {
  if (!hasNumbers(value, ["id"]) || !("area" in value) || !("sun" in value)) {
    return false;
  }
  return hasNumbers(value, ["dateMs"]) && "detail" in value && isDetail(value.detail) && hasNumbers(value.area, ["west", "south", "east", "north"])
    && hasNumbers(value.sun, ["azimuthDeg", "altitudeDeg"]);
}

export function isShadowResponse(value: unknown): value is ShadowResponse {
  if (!hasNumbers(value, ["id"]) || !("type" in value)) {
    return false;
  }
  switch (value.type) {
    case "shadow":
      return "mesh" in value && isMesh(value.mesh) && hasNumbers(value, ["buildings", "treeCount", "failedTiles", "ms"]);
    case "unavailable":
      return "reason" in value && typeof value.reason === "string";
    case "error":
      return "message" in value && typeof value.message === "string";
    default:
      return false;
  }
}
