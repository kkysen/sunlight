import Flatbush from "flatbush";
import type { Bounds, Fetch } from "./tileSource";

/**
 * Sidewalk sheds: the scaffolding over NYC sidewalks in front of buildings under work,
 * as bands over the sidewalk, from `pipeline/shed_build.py` (`data/sheds/sheds.json`, rebuilt daily in CI).
 * A walk under one is in shade whatever the sun does.
 */

/**
 * Sheds go up and come down every week, so a file older than this (a failed daily build,
 * or an old copy from the offline cache) is left out rather than trusted.
 */
export const MAX_SHED_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** A shed's band: `[0]` is the outer ring, the rest are holes, each of `[lng, lat]` (not closed). */
export type ShedPolygon = Array<Array<[lng: number, lat: number]>>;

export interface ShedData {
  /** When the permits were read, as an ISO date and time. */
  fetched: string;
  polygons: ShedPolygon[];
  /** R-tree over the polygons' bounding boxes; null when there are none. */
  index: Flatbush | null;
}

function isPoint(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "number" && Number.isFinite(v));
}

function parsePolygon(value: unknown): ShedPolygon | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const rings: ShedPolygon = [];
  for (const ring of value) {
    if (!Array.isArray(ring) || ring.length < 3 || !ring.every(isPoint)) {
      return null;
    }
    rings.push(ring);
  }
  return rings;
}

/**
 * The polygons of a `sheds-2` file, whose rings are flat lists of deltas in 1e-6 degrees (`pipeline/SHEDS.md`, "Output").
 * Each point is from the one before in the whole file, so a malformed ring would shift all after it: throws on any.
 */
function decodePolygons(value: unknown): ShedPolygon[] {
  if (!Array.isArray(value)) {
    throw new Error("not a sheds file");
  }
  let x = 0;
  let y = 0;
  return value.map((rings: unknown): ShedPolygon => {
    if (!Array.isArray(rings) || rings.length === 0) {
      throw new Error("sheds: a polygon without rings");
    }
    return rings.map((deltas: unknown) => {
      if (!Array.isArray(deltas) || deltas.length < 6 || deltas.length % 2 !== 0 || !deltas.every(Number.isSafeInteger)) {
        throw new Error("sheds: a malformed ring");
      }
      const ring: Array<[number, number]> = [];
      for (let i = 0; i < deltas.length; i += 2) {
        x += deltas[i] as number;
        y += deltas[i + 1] as number;
        ring.push([x / 1e6, y / 1e6]);
      }
      return ring;
    });
  });
}

/**
 * The polygons of a `sheds-1` file, skipping any that doesn't have the expected shape.
 * A deploy whose shed build failed serves the copy saved with the data release, which may still be one of these.
 */
function parseOldPolygons(sheds: unknown): ShedPolygon[] {
  if (!Array.isArray(sheds)) {
    throw new Error("not a sheds file");
  }
  const polygons: ShedPolygon[] = [];
  for (const shed of sheds as unknown[]) {
    if (typeof shed !== "object" || shed === null || !("polygons" in shed) || !Array.isArray(shed.polygons)) {
      continue;
    }
    for (const value of shed.polygons as unknown[]) {
      const polygon = parsePolygon(value);
      if (polygon !== null) {
        polygons.push(polygon);
      }
    }
  }
  return polygons;
}

/** Read `sheds.json`, in its current shape or the one before. */
export function parseShedData(json: unknown): ShedData {
  if (typeof json !== "object" || json === null) {
    throw new Error("not a sheds file");
  }
  const fetched = "source" in json && typeof json.source === "object" && json.source !== null
      && "fetched" in json.source && typeof json.source.fetched === "string"
    ? json.source.fetched
    : "";
  const polygons = "format" in json && json.format === "sheds-2"
    ? decodePolygons("polygons" in json ? json.polygons : undefined)
    : parseOldPolygons("sheds" in json ? json.sheds : undefined);
  let index: Flatbush | null = null;
  if (polygons.length > 0) {
    index = new Flatbush(polygons.length);
    for (const polygon of polygons) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [lng, lat] of polygon[0] ?? []) {
        minX = Math.min(minX, lng);
        minY = Math.min(minY, lat);
        maxX = Math.max(maxX, lng);
        maxY = Math.max(maxY, lat);
      }
      index.add(minX, minY, maxX, maxY);
    }
    index.finish();
  }
  return { fetched, polygons, index };
}

/**
 * Fetch and read `<dataUrl>sheds.json`.
 * Rejects when it's missing, unreadable, or older than {@link MAX_SHED_AGE_MS} at `nowMs`.
 */
export async function loadShedData(
  dataUrl: string,
  fetchFn: Fetch = (url) => fetch(url),
  nowMs: number = Date.now(),
): Promise<ShedData> {
  const response = await fetchFn(`${dataUrl}sheds.json`);
  if (!response.ok) {
    throw new Error(`sheds: HTTP ${String(response.status)}`);
  }
  const data = parseShedData(await response.json());
  const fetchedMs = Date.parse(data.fetched);
  if (!(nowMs - fetchedMs <= MAX_SHED_AGE_MS)) {
    throw new Error(`sheds: read ${data.fetched || "at an unknown time"}, too old to trust`);
  }
  return data;
}

/** The shed polygons whose bounding boxes reach `area`. */
export function shedsForArea(data: ShedData, area: Bounds): ShedPolygon[] {
  if (data.index === null) {
    return [];
  }
  const found: ShedPolygon[] = [];
  for (const i of data.index.search(area.west, area.south, area.east, area.north)) {
    const polygon = data.polygons[i];
    if (polygon !== undefined) {
      found.push(polygon);
    }
  }
  return found;
}

/** How long a loaded shed file is used before the next route request reloads it. */
export const SHED_RELOAD_MS = 24 * 60 * 60 * 1000;

/** How long after a failed load (none deployed, offline) to wait before trying again, as for forecasts in `src/clouds.ts`. */
export const SHED_FAILURE_RETRY_MS = 5 * 60 * 1000;

/**
 * A getter for the shed data that keeps it fresh for a long-lived page or worker.
 * It reloads once the copy is more than {@link SHED_RELOAD_MS} old, and after a failed load
 * waits {@link SHED_FAILURE_RETRY_MS} before trying again, so a missing file costs one request per wait.
 * While a usable copy is held, the reload runs in the background and the copy is returned at once.
 * A copy whose `fetched` time is past {@link MAX_SHED_AGE_MS} is dropped, so a failed reload then gives null.
 * Never rejects, even if `load` throws.
 */
export function shedDataSource(
  load: (nowMs: number) => Promise<ShedData>,
  now: () => number = Date.now,
): () => Promise<ShedData | null> {
  let current: { data: ShedData; loadedMs: number } | null = null;
  let failedMs: number | null = null;
  let inFlight: Promise<void> | null = null;

  const usable = (): ShedData | null => {
    if (current === null || !(now() - Date.parse(current.data.fetched) <= MAX_SHED_AGE_MS)) {
      return null;
    }
    return current.data;
  };

  return async () => {
    const nowMs = now();
    const fresh = current !== null && nowMs - current.loadedMs < SHED_RELOAD_MS;
    const waiting = failedMs !== null && nowMs - failedMs < SHED_FAILURE_RETRY_MS;
    if (!fresh && !waiting) {
      inFlight ??= Promise.resolve()
        .then(() => load(nowMs))
        .then((data) => {
          current = { data, loadedMs: nowMs };
          failedMs = null;
        })
        .catch(() => {
          failedMs = nowMs;
        })
        .finally(() => {
          inFlight = null;
        });
      if (usable() === null) {
        await inFlight;
      }
    }
    return usable();
  };
}
