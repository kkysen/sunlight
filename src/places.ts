import type { Map as MapLibreMap } from "maplibre-gl";
import type { Position } from "geojson";
import { STREET_NAMES, SUBWAY } from "./basemap";
import { createProjection, type LocalProjection, type MetricPoint } from "./projection";
import type { Point } from "./routeMap";

export interface Pin {
  point: Point;
  name: string;
}

interface Place extends Pin {
  kind: string;
  distanceM: number;
}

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

/** Prefer exact or prefix matches and stations, then nearby places. Combine duplicate labels at a stop. */
export function rankPlaces(places: Place[], query: string): Place[] {
  const rank = (place: Place): number => {
    const name = place.name.toLowerCase();
    if (name === query) return 0;
    if (place.kind === "railway") return 1;
    if (name.startsWith(query)) return 2;
    return 3;
  };
  const results: Place[] = [];
  for (const place of places.sort((a, b) => rank(a) - rank(b) || a.distanceM - b.distanceM)) {
    const projection = createProjection(...place.point);
    const duplicate = results.some((p) => p.name === place.name && p.kind === place.kind
      && Math.hypot(...projection.project(...p.point)) < (place.kind === "railway" ? 120 : 25));
    if (!duplicate) results.push(place);
    if (results.length === 4) break;
  }
  return results;
}

/** Filter inside the vector tiles before converting matching features to geographic coordinates. */
export function searchPlaces(map: MapLibreMap, query: string, origin: Point): Place[] {
  if (!map.getSource("openmaptiles")) return [];
  const features = map.querySourceFeatures("openmaptiles", {
    sourceLayer: "poi",
    filter: ["in", query, ["downcase", ["coalesce", ["get", "name_en"], ["get", "name"], ""]]],
  });
  const projection = createProjection(...origin);
  const { clientWidth, clientHeight } = map.getContainer();
  const places: Place[] = [];
  for (const { properties, geometry } of features) {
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
  return rankPlaces(places, query);
}
