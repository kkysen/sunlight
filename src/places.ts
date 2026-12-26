import type { Map as MapLibreMap } from "maplibre-gl";
import type { Position } from "geojson";
import { STREET_NAMES, SUBWAY } from "./basemap";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import type { Address } from "./addressSearch";
import { matchesWords, queryWords, searchWords, type IndexedPlace } from "./placeSearch";
import type { Point } from "./routeMap";

export interface Pin {
  point: Point;
  name: string;
}

export interface Place extends Pin {
  kind: string;
  distanceM: number;
  /** Known well enough to be meant from farther away. */
  notable?: boolean;
  /** An address's borough and zip code. */
  area?: string;
}

/** How many times as far away a notable place can be and still come first. */
const NOTABLE_REACH = 5;
const MAX_RESULTS = 6;
/** What the map's tiles and OpenStreetMap call a station. */
const isStation = (kind: string): boolean => kind === "railway" || kind === "station";

function nameOf(properties: Record<string, unknown> | null): string {
  const name = properties?.name_en ?? properties?.name;
  return typeof name === "string" ? name.trim() : "";
}

/** Distance from a pin at the projection origin to a street, including bends and dead ends. */
export function distanceToStreet(projection: LocalProjection, line: Position[]): number {
  let nearest = Infinity;
  let previous: MetricPoint | null = null;
  for (const [lng, lat] of line) {
    if (lng === undefined || lat === undefined) {
      continue;
    }
    const point = projection.project(lng, lat);
    if (previous !== null) {
      const [x, y] = previous;
      const dx = point[0] - x;
      const dy = point[1] - y;
      const length2 = dx * dx + dy * dy;
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(x * dx + y * dy) / length2));
      nearest = Math.min(nearest, Math.hypot(x + dx * t, y + dy * t));
    }
    previous = point;
  }
  return nearest;
}

/** Labels and streets already in the map supply pin names without sending coordinates to a geocoder. */
export function nearbyName(map: MapLibreMap, point: Point, fallback: string): string {
  if (!map.getLayer(STREET_NAMES) || map.getZoom() < 13) {
    return fallback;
  }
  const { x, y } = map.project(point);
  const labels = map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]]);
  const station = labels.find((f) => f.source === SUBWAY && nameOf(f.properties));
  if (station) {
    return nameOf(station.properties);
  }
  for (const source of ["poi", "park", "place"]) {
    const label = labels.find((f) => f.sourceLayer === source && nameOf(f.properties));
    if (label) {
      return nameOf(label.properties);
    }
  }
  const projection = createProjection(...point);
  const radius = Math.max(12, map.project(projection.unproject(30, 0)).dist(map.project(point)));
  const streets = map.queryRenderedFeatures([[x - radius, y - radius], [x + radius, y + radius]], { layers: [STREET_NAMES] });
  let closest = 30;
  let name = fallback;
  for (const { properties, geometry } of streets) {
    const lines = geometry.type === "MultiLineString" ? geometry.coordinates
      : geometry.type === "LineString" ? [geometry.coordinates] : [];
    for (const line of lines) {
      const distance = distanceToStreet(projection, line);
      if (distance < closest && nameOf(properties)) {
        closest = distance;
        name = nameOf(properties);
      }
    }
  }
  return name;
}

/** Prefer exact or prefix matches and stations, then nearby or notable places. Combine duplicate labels at a stop. */
export function rankPlaces(places: Place[], query: string): Place[] {
  const typed = queryWords(query).join(" ");
  const rank = (place: Place): number => {
    const name = queryWords(place.name).join(" ");
    if (name === typed) return 0;
    if (isStation(place.kind)) return 1;
    if (name.startsWith(typed)) return 2;
    return 3;
  };
  const reach = (place: Place): number => place.distanceM / (place.notable ? NOTABLE_REACH : 1);
  const results: Place[] = [];
  for (const place of places.sort((a, b) => rank(a) - rank(b) || reach(a) - reach(b))) {
    const projection = createProjection(...place.point);
    const duplicate = results.some((p) => p.name === place.name && isStation(p.kind) === isStation(place.kind)
      && Math.hypot(...projection.project(...p.point)) < (isStation(place.kind) ? 120 : 60));
    if (!duplicate) results.push(place);
    if (results.length === MAX_RESULTS) break;
  }
  return results;
}

/** The whole city's matches (`src/placeSearch.ts`), with how far each is from `origin`. */
export function placesFrom(origin: Point, found: readonly IndexedPlace[]): Place[] {
  const projection = createProjection(...origin);
  return found.map(({ name, kind, point, notable }) => ({
    name, kind, point, notable, distanceM: Math.hypot(...projection.project(...point)),
  }));
}

/** A search's results: `places`, already ranked, with addresses, the nearest first, before all but those whose names start with the query. */
export function withAddresses(places: readonly Place[], addresses: readonly Address[], query: string, origin: Point): Place[] {
  const projection = createProjection(...origin);
  const found = addresses
    .map(({ name, area, point }): Place => ({ name, area, point, kind: "address", distanceM: Math.hypot(...projection.project(...point)) }))
    .sort((a, b) => a.distanceM - b.distanceM);
  const typed = queryWords(query).join(" ");
  const named = places.filter((place) => queryWords(place.name).join(" ").startsWith(typed));
  return [...named, ...found, ...places.filter((place) => !named.includes(place))].slice(0, MAX_RESULTS);
}

/** Matches among the labels on screen, which need no download. */
export function searchPlaces(map: MapLibreMap, query: string, origin: Point): Place[] {
  if (!map.getSource("openmaptiles")) return [];
  const typed = queryWords(query);
  const features = map.querySourceFeatures("openmaptiles", { sourceLayer: "poi" });
  const projection = createProjection(...origin);
  const { clientWidth, clientHeight } = map.getContainer();
  const places: Place[] = [];
  for (const feature of features) {
    // Its place is worked out when asked for, so only for the matches.
    if (!matchesWords(typed, searchWords(nameOf(feature.properties)))) continue;
    const { properties, geometry } = feature;
    if (geometry.type !== "Point") continue;
    const [lng, lat] = geometry.coordinates;
    if (lng === undefined || lat === undefined) continue;
    const point: Point = [lng, lat];
    const { x, y } = map.project(point);
    if (x < 0 || x > clientWidth || y < 0 || y > clientHeight) continue;
    const name = nameOf(properties);
    const kind: unknown = properties?.class;
    if (name !== "" && typeof kind === "string" && kind !== "information") {
      places.push({ point, name, kind, distanceM: Math.hypot(...projection.project(...point)) });
    }
  }
  return places;
}
