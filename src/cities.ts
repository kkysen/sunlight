import { createProjection } from "./projection";
import type { Bounds } from "./tileSource";

/**
 * Where there's data. All of it is one map in one set of tiles, loaded around whatever is on screen,
 * so nothing needs to know which city it's in, except to say what's covered and to lead back to it.
 */
export interface City extends Bounds {
  name: string;
  /** Its name in the pipeline (`pipeline/cities.py`), and its directory of places. */
  id: string;
  /** Somewhere in the middle of it to start from, with both street shadows and trees. */
  center: [lng: number, lat: number];
}

/** New York is first: where a first visit starts, without a location. */
const NEW_YORK: City = {
  name: "NYC", id: "nyc", west: -74.26, south: 40.49, east: -73.7, north: 40.92,
  // Near Columbus Circle.
  center: [-73.9815, 40.7681],
};
const PHILADELPHIA: City = {
  name: "Philadelphia", id: "philly", west: -75.281, south: 39.867, east: -74.955, north: 40.138,
  // Rittenhouse Square.
  center: [-75.1719, 39.9495],
};
const WASHINGTON: City = {
  name: "DC", id: "dc", west: -77.12, south: 38.791, east: -76.909, north: 38.996,
  // Dupont Circle.
  center: [-77.0434, 38.9096],
};
export const CITIES: readonly City[] = [NEW_YORK, PHILADELPHIA, WASHINGTON];

/** Every covered city, as in "NYC, Philadelphia, and DC". */
export const COVERAGE = new Intl.ListFormat("en-US").format(CITIES.map((city) => city.name));
/** The same, as in "NYC, Philadelphia, or DC". */
export const ANY_CITY = new Intl.ListFormat("en-US", { type: "disjunction" }).format(CITIES.map((city) => city.name));

const contains = (city: City, [lng, lat]: readonly [number, number]): boolean =>
  lng >= city.west && lng <= city.east && lat >= city.south && lat <= city.north;

export function isCovered(point: readonly [number, number]): boolean {
  return CITIES.some((city) => contains(city, point));
}

/** The covered city nearest to a point, by its center. */
export function nearestCity(point: readonly [lng: number, lat: number]): City {
  const projection = createProjection(...point);
  const distance = (city: City): number => Math.hypot(...projection.project(...city.center));
  return CITIES.reduce((best, city) => distance(city) < distance(best) ? city : best);
}

/** The last place looked at in the city nearest to a point, or else that city's center. */
export function wayBack(point: readonly [number, number], last: readonly [number, number]): { city: City; center: [number, number] } {
  const city = nearestCity(point);
  return { city, center: contains(city, last) ? [last[0], last[1]] : city.center };
}

const VIEW_KEY = "sunlight-view";
export interface View {
  center: [lng: number, lat: number];
  zoom: number;
}

/** Read a view saved by {@link saveView}, unless it's unreadable or no longer covered. */
export function parseView(text: string | null): View | null {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "null");
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 3 || !value.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return null;
  }
  const [lng, lat, zoom] = value as [number, number, number];
  return isCovered([lng, lat]) ? { center: [lng, lat], zoom: Math.min(18, Math.max(14, zoom)) } : null;
}

/** Where the last visit ended, kept on this device only, so the map opens in the visitor's own city. */
export function savedView(): View | null {
  try {
    return parseView(localStorage.getItem(VIEW_KEY));
  } catch {
    return null;
  }
}

/** Only walking-scale views in a covered city are worth returning to. */
export function saveView({ center, zoom }: View): void {
  if (zoom < 13 || !isCovered(center)) {
    return;
  }
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify([Number(center[0].toFixed(4)), Number(center[1].toFixed(4)), Number(zoom.toFixed(1))]));
  } catch {
    // Private browsing can refuse storage. The next visit starts at the default.
  }
}
